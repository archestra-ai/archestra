import type { WebClient } from "@slack/web-api";
import type { UIMessageChunk } from "ai";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { SlackReplyStream, updatePausedTasks } from "./slack-reply-stream";

// The Slack Web API is the process boundary: a fake client records every call,
// and keeps the thread's stored messages for reads and edits.
function createStream(
  options: {
    recipient?: boolean;
    startError?: Error;
    canReply?: () => Promise<boolean>;
  } = {},
) {
  const thread: SlackMessage[] = [];
  const chat = {
    startStream: options.startError
      ? vi.fn().mockRejectedValue(options.startError)
      : vi.fn().mockResolvedValue({ ok: true, ts: "STREAM.1" }),
    appendStream: vi.fn().mockResolvedValue({ ok: true }),
    stopStream: vi.fn().mockResolvedValue({ ok: true }),
    delete: vi.fn().mockResolvedValue({ ok: true }),
    update: vi.fn(
      async (args: { ts: string; text: string; blocks: unknown[] }) => {
        const message = thread.find((m) => m.ts === args.ts);
        if (!message) throw new Error("message_not_found");
        message.text = args.text;
        message.blocks = args.blocks as SlackMessage["blocks"];
        return { ok: true };
      },
    ),
  };
  const conversations = {
    replies: vi.fn(async (args: { oldest?: string; latest?: string }) => ({
      ok: true,
      messages: thread.filter(
        (m) =>
          (!args.oldest || m.ts >= args.oldest) &&
          (!args.latest || m.ts <= args.latest),
      ),
    })),
  };
  const client = { chat, conversations } as unknown as WebClient;
  const postReply = vi.fn().mockResolvedValue(true);
  const stream = new SlackReplyStream({
    client,
    canReply: options.canReply,
    channelId: "C1",
    threadTs: "100.1",
    ...(options.recipient && {
      recipient: { userId: "U1", teamId: "T1" },
    }),
    fitsOneMessage: (text) => text.length <= 200,
    buildTrailingBlocks: ({ footer }) =>
      footer
        ? [
            {
              type: "context",
              elements: [{ type: "plain_text", text: footer }],
            },
          ]
        : [],
    postReply,
  });
  return { stream, chat, postReply, thread, client };
}

interface SlackMessage {
  ts: string;
  text: string;
  blocks: {
    type: string;
    title?: string;
    tasks?: { task_id: string; title: string; status: string }[];
  }[];
}

/** What Slack stores for a stream stopped with a task still pending. */
function stoppedWithPendingTask(ts: string, taskId: string): SlackMessage {
  return {
    ts,
    text: "Checking the policy.",
    blocks: [
      { type: "rich_text" },
      {
        type: "plan",
        title: "Something went wrong",
        tasks: [{ task_id: taskId, title: "remedy", status: "error" }],
      },
    ],
  };
}

function planOf(message: SlackMessage | undefined) {
  const plan = message?.blocks.find((block) => block.type === "plan");
  return {
    title: plan?.title,
    statuses: plan?.tasks?.map((task) => task.status),
  };
}

const text = (delta: string): UIMessageChunk => ({
  type: "text-delta",
  id: "t",
  delta,
});

async function flush(): Promise<void> {
  await vi.advanceTimersByTimeAsync(1_000);
}

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  vi.useRealTimers();
});

describe("SlackReplyStream", () => {
  test.each([
    "Hello",
    "",
  ])("a reply completed before the first flush posts once (%j)", async (preview) => {
    const { stream, chat, postReply } = createStream();
    if (preview) stream.push(text(preview));
    const final = { text: "Hello there", footer: "🤖 Agent" };
    await stream.finish(final);
    stream.push(text("late chunk"));
    await flush();
    await stream.finish(final);
    expect(postReply).toHaveBeenCalledExactlyOnceWith(final);
    expect(chat.startStream).not.toHaveBeenCalled();
  });

  test.each([
    false,
    true,
  ])("cancellation during a pending start is not finalized afterward (keepContent=%s)", async (keepContent) => {
    const { stream, chat, postReply } = createStream();
    let releaseStart!: (result: { ok: boolean; ts: string }) => void;
    chat.startStream.mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          releaseStart = resolve;
        }),
    );
    stream.push(text("Partial answer"));
    await flush();
    const finishing = stream.finish({ text: "Complete answer" });
    const cancelling = stream.abandon({ keepContent });
    releaseStart({ ok: true, ts: "STREAM.1" });
    await Promise.all([finishing, cancelling]);
    expect(postReply).not.toHaveBeenCalled();
    expect(chat.stopStream).toHaveBeenCalledTimes(1);
    expect(chat.delete).toHaveBeenCalledTimes(keepContent ? 0 : 1);
  });

  test("streams text and tool cards in order, then appends only the tail", async () => {
    const { stream, chat, postReply } = createStream({ recipient: true });

    stream.push(text("Looking "));
    stream.push(text("it up."));
    stream.push({
      type: "tool-input-available",
      toolCallId: "call-1",
      toolName: "github__search_issues",
      input: {},
    });
    await flush();
    expect(chat.startStream).toHaveBeenCalledWith({
      channel: "C1",
      thread_ts: "100.1",
      task_display_mode: "plan",
      recipient_user_id: "U1",
      recipient_team_id: "T1",
      chunks: [
        { type: "markdown_text", text: "Looking it up." },
        {
          type: "task_update",
          id: "call-1",
          title: "github__search_issues",
          status: "in_progress",
        },
      ],
    });

    stream.push({
      type: "tool-output-available",
      toolCallId: "call-1",
      output: {},
    });
    await flush();
    expect(chat.appendStream).toHaveBeenCalledWith({
      channel: "C1",
      ts: "STREAM.1",
      chunks: [
        {
          type: "task_update",
          id: "call-1",
          title: "github__search_issues",
          status: "complete",
        },
      ],
    });

    await stream.finish({
      text: "Looking it up. Found 3 issues.",
      footer: "🤖 Agent",
    });
    expect(chat.stopStream).toHaveBeenCalledWith({
      channel: "C1",
      ts: "STREAM.1",
      chunks: [{ type: "markdown_text", text: " Found 3 issues." }],
      blocks: [
        {
          type: "context",
          elements: [{ type: "plain_text", text: "🤖 Agent" }],
        },
      ],
    });
    expect(postReply).not.toHaveBeenCalled();
  });

  test("names the tool a run_tool call dispatches to", async () => {
    const { stream, chat } = createStream();
    stream.push({
      type: "tool-input-available",
      toolCallId: "call-1",
      toolName: "archestra__run_tool",
      input: { tool_name: "jira__create_issue", tool_args: {} },
    });
    await flush();
    expect(chat.startStream.mock.calls[0][0].chunks[0].title).toBe(
      "jira__create_issue",
    );
  });

  test("never shows the no-reply sentinel or inline thinking", async () => {
    const { stream, chat } = createStream();
    stream.push(text("<thinking>should I answer?</thinking>"));
    stream.push(text("[NO_"));
    await flush();
    stream.push(text("REPLY]"));
    await flush();
    expect(chat.startStream).not.toHaveBeenCalled();
  });

  test("an unclosed thinking block is held back until it closes", async () => {
    const { stream, chat } = createStream();
    stream.push(text("Sure. <think"));
    await flush();
    stream.push(text("ing>hmm"));
    await flush();
    stream.push(text("</thinking> Done."));
    await flush();
    const shown = [
      ...chat.startStream.mock.calls.map((call) => call[0].chunks),
      ...chat.appendStream.mock.calls.map((call) => call[0].chunks),
    ]
      .flat()
      .map((chunk: { text: string }) => chunk.text)
      .join("");
    expect(shown).toBe("Sure.  Done.");
  });

  test("replaces the streamed message when the final reply is not its continuation", async () => {
    const { stream, chat, postReply } = createStream();
    stream.push(text("Run abc started, here is the full log..."));
    await flush();

    const final = { text: "Run abc started — I'll post the result here." };
    await stream.finish(final);

    expect(chat.stopStream).toHaveBeenCalledWith({
      channel: "C1",
      ts: "STREAM.1",
    });
    expect(postReply).toHaveBeenCalledWith(final, "STREAM.1");
  });

  test("replaces the streamed message when the reply outgrows one message", async () => {
    const { stream, postReply } = createStream();
    stream.push(text("Short start. "));
    await flush();
    stream.push(text("x".repeat(500)));
    await flush();

    const final = { text: `Short start. ${"x".repeat(500)}` };
    await stream.finish(final);
    expect(postReply).toHaveBeenCalledWith(final, "STREAM.1");
  });

  test("a stream Slack refuses to start leaves the reply to the ordinary path", async () => {
    const { stream, postReply } = createStream({
      startError: new Error("not_allowed"),
    });
    stream.push(text("Hello"));
    await flush();

    await stream.finish({ text: "Hello there" });
    expect(postReply).toHaveBeenCalledWith({ text: "Hello there" });
  });

  test("abandoning without keeping content deletes the streamed message", async () => {
    const { stream, chat } = createStream();
    stream.push(text("Half an answer"));
    await flush();

    await stream.abandon({ keepContent: false });
    expect(chat.delete).toHaveBeenCalledWith({ channel: "C1", ts: "STREAM.1" });
  });

  test("an approval pause shows the paused tool card as waiting, and the decision settles it", async () => {
    const { stream, chat, thread, client } = createStream();
    thread.push({ ts: "100.1", text: "user asks", blocks: [] });
    stream.push(text("Checking the policy."));
    stream.push({
      type: "tool-input-available",
      toolCallId: "call-1",
      toolName: "archestra__execute_remedy_plan",
      input: {},
    });
    stream.push({
      type: "tool-approval-request",
      approvalId: "approval-1",
      toolCallId: "call-1",
    });
    await flush();
    chat.stopStream.mockImplementationOnce(async () => {
      thread.push(stoppedWithPendingTask("STREAM.1", "call-1"));
      return { ok: true };
    });

    await stream.finish({ text: "Checking the policy." });
    expect(planOf(thread[1])).toEqual({
      title: "Waiting for approval",
      statuses: ["pending"],
    });

    // The resumed run answers in a new message; the decision finds the paused
    // reply in the thread by its tool call.
    thread.push({ ts: "STREAM.2", text: "approval form", blocks: [] });
    await updatePausedTasks({
      client,
      channelId: "C1",
      threadTs: "100.1",
      taskIds: ["call-1"],
      outcome: "approved",
    });
    expect(planOf(thread[1])).toEqual({
      title: "Approved",
      statuses: ["complete"],
    });
    expect(thread[1].text).toBe("Checking the policy.");
  });

  test("a declined approval marks the paused tool card failed", async () => {
    const { thread, client } = createStream();
    thread.push(stoppedWithPendingTask("STREAM.1", "call-1"));

    await updatePausedTasks({
      client,
      channelId: "C1",
      threadTs: "100.1",
      taskIds: ["call-1"],
      outcome: "declined",
    });
    expect(planOf(thread[0])).toEqual({
      title: "Declined",
      statuses: ["error"],
    });
  });

  test("a tool card left open without an approval request is not rewritten", async () => {
    const { stream, chat } = createStream();
    stream.push(text("Working on it."));
    stream.push({
      type: "tool-input-available",
      toolCallId: "call-1",
      toolName: "slow_tool",
      input: {},
    });
    await flush();

    await stream.finish({ text: "Working on it." });
    expect(chat.stopStream).toHaveBeenCalledTimes(1);
    expect(chat.update).not.toHaveBeenCalled();
  });

  test("a stopped stream keeps its content and marks open tool cards stopped", async () => {
    const { stream, chat } = createStream();
    stream.push({
      type: "tool-input-available",
      toolCallId: "call-1",
      toolName: "slow_tool",
      input: {},
    });
    await flush();

    await stream.abandon({ keepContent: true });
    expect(chat.delete).not.toHaveBeenCalled();
    expect(chat.stopStream).toHaveBeenCalledWith({
      channel: "C1",
      ts: "STREAM.1",
      chunks: [
        {
          type: "task_update",
          id: "call-1",
          title: "slow_tool",
          status: "error",
          output: "Stopped",
        },
      ],
    });
  });
});

describe("deleted Slack reply targets", () => {
  test.for([
    "thread_not_found",
    "message_not_found",
  ])("does not fall back after startStream reports %s", async (error) => {
    const { stream, postReply } = createStream({
      startError: Object.assign(new Error(error), { data: { error } }),
    });
    stream.push({ type: "text-delta", id: "text", delta: "Hello" });
    await vi.advanceTimersByTimeAsync(800);
    await stream.finish({ text: "Hello" });
    expect(postReply).not.toHaveBeenCalled();
  });

  test("removes a stream that starts while the source is being deleted", async () => {
    let available = true;
    const { stream, chat, postReply } = createStream({
      canReply: async () => available,
    });
    chat.startStream.mockImplementationOnce(async () => {
      available = false;
      return { ok: true, ts: "STREAM.1" };
    });
    stream.push({ type: "text-delta", id: "text", delta: "Hello" });
    await vi.advanceTimersByTimeAsync(800);
    await stream.finish({ text: "Hello" });
    expect(chat.delete).toHaveBeenCalledWith({ channel: "C1", ts: "STREAM.1" });
    expect(postReply).not.toHaveBeenCalled();
  });

  test("removes an active stream and suppresses its final reply after deletion", async () => {
    let available = true;
    const { stream, chat, postReply } = createStream({
      canReply: async () => available,
    });
    stream.push({ type: "text-delta", id: "text", delta: "Hello" });
    await vi.advanceTimersByTimeAsync(800);
    available = false;
    stream.push({ type: "text-delta", id: "text", delta: " again" });
    await vi.advanceTimersByTimeAsync(800);
    await stream.finish({ text: "Hello again" });
    expect(chat.appendStream).not.toHaveBeenCalled();
    expect(chat.delete).toHaveBeenCalledWith({ channel: "C1", ts: "STREAM.1" });
    expect(postReply).not.toHaveBeenCalled();
  });

  test.for([
    "appendStream",
    "stopStream",
  ] as const)("a missing message during %s never causes a new post", async (method) => {
    const { stream, chat, postReply } = createStream();
    stream.push({ type: "text-delta", id: "text", delta: "Hello" });
    await vi.advanceTimersByTimeAsync(800);
    chat[method].mockRejectedValueOnce(
      Object.assign(new Error("gone"), {
        data: { error: "message_not_found" },
      }),
    );
    stream.push({ type: "text-delta", id: "text", delta: " again" });
    if (method === "appendStream") await vi.advanceTimersByTimeAsync(800);
    await stream.finish({ text: "Hello again" });
    expect(postReply).not.toHaveBeenCalled();
    expect(chat.delete).toHaveBeenCalledWith({
      channel: "C1",
      ts: "STREAM.1",
    });
  });

  test("deletion during stopStream removes the settled preview", async () => {
    let available = true;
    const { stream, chat, postReply } = createStream({
      canReply: async () => available,
    });
    stream.push({ type: "text-delta", id: "text", delta: "Hello" });
    await vi.advanceTimersByTimeAsync(800);
    chat.stopStream.mockImplementationOnce(async () => {
      available = false;
      return { ok: true };
    });
    await stream.finish({ text: "Hello" });
    expect(chat.delete).toHaveBeenCalledWith({ channel: "C1", ts: "STREAM.1" });
    expect(postReply).not.toHaveBeenCalled();
  });

  test.for([
    false,
    true,
  ])("a suppressed fallback removes the earlier preview (fresh post=%s)", async (freshPost) => {
    const { stream, chat, postReply } = createStream();
    stream.push({ type: "text-delta", id: "text", delta: "Hello" });
    await vi.advanceTimersByTimeAsync(800);
    chat.stopStream.mockRejectedValueOnce(new Error("transient failure"));
    if (freshPost)
      postReply.mockRejectedValueOnce(
        new Error("transient replacement failure"),
      );
    postReply.mockResolvedValueOnce(false);
    await stream.finish({ text: "Hello" });
    expect(postReply).toHaveBeenCalledTimes(freshPost ? 2 : 1);
    expect(chat.delete).toHaveBeenCalledWith({
      channel: "C1",
      ts: "STREAM.1",
    });
  });

  test("a missing replacement message never causes a new post", async () => {
    const { stream, postReply } = createStream();
    stream.push({ type: "text-delta", id: "text", delta: "Hello" });
    await vi.advanceTimersByTimeAsync(800);
    postReply.mockRejectedValueOnce(
      Object.assign(new Error("gone"), {
        data: { error: "message_not_found" },
      }),
    );
    await stream.finish({ text: "Rewritten reply" });
    expect(postReply).toHaveBeenCalledTimes(1);
    expect(postReply).toHaveBeenCalledWith(
      { text: "Rewritten reply" },
      "STREAM.1",
    );
  });
});
