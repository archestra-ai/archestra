// oxlint-disable typescript/no-explicit-any -- Teams activity JSON in assertions
import { describe, expect, test, vi } from "vitest";
import {
  createMsTeamsReplyStream,
  type MsTeamsStreamTransport,
} from "./ms-teams-reply-stream";

describe("Teams reply streaming", () => {
  test("streams a 1:1 answer through Teams' streaming API and ends it with the final text", async () => {
    const teams = fakeTransport();
    const metadata: Record<string, unknown> = {};
    const stream = createMsTeamsReplyStream({
      mode: "native",
      transport: teams.transport,
      metadata,
      composeParts: (reply) => [`${reply.text}\n\n${reply.footer}`],
      sendUnstreamed: vi.fn(),
      intervalMs: 0,
    });

    stream.push(delta("Hello"));
    await vi.waitFor(() => expect(teams.sent).toHaveLength(1));
    stream.push(delta(" world"));
    await vi.waitFor(() => expect(teams.sent).toHaveLength(2));
    expect(metadata.streamActive).toBe(true);

    await stream.finish({ text: "Hello world!", footer: "🤖 Helper" });

    const [first, second, final] = teams.sent;
    expect(first).toMatchObject({
      type: "typing",
      text: "Hello",
      entities: [
        { type: "streaminfo", streamType: "streaming", streamSequence: 1 },
      ],
    });
    // Later updates name the stream Teams started.
    expect(second).toMatchObject({
      id: "activity-1",
      text: "Hello world",
      entities: [{ streamId: "activity-1", streamSequence: 2 }],
    });
    expect(final).toMatchObject({
      type: "message",
      id: "activity-1",
      text: "Hello world!\n\n🤖 Helper",
      entities: [
        { streamType: "final", streamId: "activity-1", streamSequence: 3 },
      ],
    });
    expect(metadata.streamActive).toBe(false);
  });

  test("a Stop in Teams stops the run and leaves what was shown", async () => {
    const teams = fakeTransport();
    const onStoppedByUser = vi.fn(async () => {});
    const stream = createMsTeamsReplyStream({
      mode: "native",
      transport: teams.transport,
      metadata: {},
      composeParts: (reply) => [reply.text],
      sendUnstreamed: vi.fn(),
      onStoppedByUser,
      intervalMs: 0,
    });

    stream.push(delta("Partial"));
    await vi.waitFor(() => expect(teams.sent).toHaveLength(1));
    teams.send.mockRejectedValueOnce(
      new Error(
        "Forbidden: ContentStreamNotAllowed: Content stream was cancelled by user.",
      ),
    );
    stream.push(delta(" answer"));
    await vi.waitFor(() => expect(onStoppedByUser).toHaveBeenCalledOnce());

    await stream.abandon({ keepContent: true });
    // Nothing more is sent into a stream the person stopped.
    expect(teams.sent).toHaveLength(1);
  });

  test("posts unstreamed when nothing was streamed", async () => {
    const teams = fakeTransport();
    const sendUnstreamed = vi.fn(async () => {});
    const stream = createMsTeamsReplyStream({
      mode: "native",
      transport: teams.transport,
      metadata: {},
      composeParts: (reply) => [reply.text],
      sendUnstreamed,
    });

    await stream.finish({ text: "Done" });
    expect(sendUnstreamed).toHaveBeenCalledWith({ text: "Done" });
    expect(teams.sent).toHaveLength(0);
  });

  test("in a channel, turns the Thinking placeholder into the answer, with Stop until it is final", async () => {
    const teams = fakeTransport();
    const metadata: Record<string, unknown> = {
      placeholderActivityId: "thinking-1",
    };
    const stopData = {
      action: "stopReply",
      c: "19:abc",
      t: "root",
      u: "aad-1",
    };
    const stream = createMsTeamsReplyStream({
      mode: "edit",
      transport: teams.transport,
      metadata,
      composeParts: (reply) => [reply.text, "part two"],
      sendUnstreamed: vi.fn(),
      stopData,
      intervalMs: 0,
    });

    stream.push(delta("Working on it"));
    await vi.waitFor(() => expect(teams.updated).toHaveLength(1));
    const [id, card] = teams.updated[0];
    expect(id).toBe("thinking-1");
    const content = card.attachments[0].content;
    expect(content.body[0].text).toBe("Working on it");
    expect(content.actions).toEqual([
      { type: "Action.Submit", title: "Stop", data: stopData },
    ]);
    // The placeholder is the answer now; nothing else may delete it.
    expect(metadata.placeholderActivityId).toBeUndefined();

    await stream.finish({ text: "Final answer" });
    expect(teams.updated[1]).toEqual([
      "thinking-1",
      { type: "message", text: "Final answer", attachments: [] },
    ]);
    // A reply over one message's size continues below.
    expect(teams.sent).toEqual([{ type: "message", text: "part two" }]);
  });

  test("a stop before any text removes the placeholder; a superseded answer is deleted", async () => {
    const stopped = fakeTransport();
    const metadata: Record<string, unknown> = {
      placeholderActivityId: "thinking-1",
    };
    await createMsTeamsReplyStream({
      mode: "edit",
      transport: stopped.transport,
      metadata,
      composeParts: (reply) => [reply.text],
      sendUnstreamed: vi.fn(),
    }).abandon({ keepContent: true });
    expect(stopped.removed).toEqual(["thinking-1"]);

    const superseded = fakeTransport();
    const stream = createMsTeamsReplyStream({
      mode: "edit",
      transport: superseded.transport,
      metadata: {},
      composeParts: (reply) => [reply.text],
      sendUnstreamed: vi.fn(),
      intervalMs: 0,
    });
    stream.push(delta("Draft"));
    await vi.waitFor(() => expect(superseded.sent).toHaveLength(1));
    await stream.abandon({ keepContent: false });
    expect(superseded.removed).toEqual(["activity-1"]);
  });

  test("ends the streamed message before a question, so the rest starts below it", async () => {
    const teams = fakeTransport();
    const stream = createMsTeamsReplyStream({
      mode: "native",
      transport: teams.transport,
      metadata: {},
      composeParts: (reply) => [reply.text],
      sendUnstreamed: vi.fn(),
      intervalMs: 0,
    });

    stream.push(delta("Before the question"));
    await vi.waitFor(() => expect(teams.sent).toHaveLength(1));
    await stream.startNewMessage?.();
    expect(teams.sent[1]).toMatchObject({
      type: "message",
      text: "Before the question",
      entities: [{ streamType: "final" }],
    });

    stream.push(delta("After"));
    await vi.waitFor(() => expect(teams.sent).toHaveLength(3));
    // A new stream: no id of the ended one.
    expect(teams.sent[2].id).toBeUndefined();
  });
});

// =============================================================================
// Helpers
// =============================================================================

function delta(text: string) {
  return { type: "text-delta", id: "text-1", delta: text } as const;
}

function fakeTransport() {
  const sent: any[] = [];
  const updated: Array<[string, any]> = [];
  const removed: string[] = [];
  let count = 0;
  const send = vi.fn(async (activity: Record<string, unknown>) => {
    sent.push(structuredClone(activity));
    count += 1;
    return `activity-${count}`;
  });
  const transport: MsTeamsStreamTransport = {
    send,
    update: async (id, activity) => {
      updated.push([id, structuredClone(activity)]);
    },
    remove: async (id) => {
      removed.push(id);
    },
  };
  return { transport, send, sent, updated, removed };
}
