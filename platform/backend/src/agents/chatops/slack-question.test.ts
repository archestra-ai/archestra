// oxlint-disable typescript/no-explicit-any -- test doubles for the Slack client
import { ASK_USER_OTHER_ANSWER_FIELD } from "@archestra/shared";
import type { WebClient } from "@slack/web-api";
import { describe, expect, test, vi } from "vitest";
import { setupTestCacheManager } from "@/test/cache-manager";
import {
  createSlackQuestionElicitation,
  handleSlackQuestionAction,
  isSlackQuestionAction,
  parseChoiceQuestion,
} from "./slack-question";

// The real cache, stored in this file's test database: clicks find their
// question there, as they would on another replica.
setupTestCacheManager();

const CHANNEL = "C0123";
const THREAD = "1700000000.000100";
const REQUESTER = "U_REQUESTER";
const QUESTION_TS = "1700000000.000200";

describe("Slack ask_user questions", () => {
  test("posts the options as buttons and answers the run with the requester's click", async () => {
    const client = fakeSlackClient();
    const beforeQuestion = vi.fn(async () => {});
    const asker = createSlackQuestionElicitation({
      client: client.web,
      channelId: CHANNEL,
      threadTs: THREAD,
      requesterId: REQUESTER,
      beforeQuestion,
    });

    const outcome = asker.elicit({
      toolName: "archestra__ask_user",
      message: "Which barcode format?",
      header: "Format",
      requestedSchema: singleChoiceSchema([
        { label: "Code 128", description: "Shipping labels" },
        { label: "QR code" },
      ]),
    });

    const posted = await client.nextPost();
    expect(beforeQuestion).toHaveBeenCalledOnce();
    expect(posted).toMatchObject({
      channel: CHANNEL,
      thread_ts: THREAD,
      text: "Format: Which barcode format?",
    });
    expect(posted.blocks[0].text.text).toBe("*Format*\nWhich barcode format?");
    const buttons = posted.blocks[1].elements;
    expect(buttons.map((button: any) => button.text.text)).toEqual([
      "Code 128",
      "QR code",
    ]);
    expect(posted.blocks[2].elements[0].text).toBe(
      "*Code 128*: Shipping labels",
    );
    expect(posted.blocks.at(-1).elements[0].text).toContain(`<@${REQUESTER}>`);

    // Someone else in the channel is told, privately, that it is not theirs.
    await handleSlackQuestionAction({
      client: client.web,
      payload: click({ user: "U_SOMEONE_ELSE", action: buttons[1] }),
    });
    expect(client.chat.postEphemeral).toHaveBeenCalledWith(
      expect.objectContaining({
        channel: CHANNEL,
        user: "U_SOMEONE_ELSE",
        thread_ts: THREAD,
        text: `Only <@${REQUESTER}> can answer this question.`,
      }),
    );
    expect(client.chat.update).not.toHaveBeenCalled();

    const answerClick = click({ user: REQUESTER, action: buttons[1] });
    expect(isSlackQuestionAction(answerClick)).toBe(true);
    await handleSlackQuestionAction({
      client: client.web,
      payload: answerClick,
    });

    await expect(outcome).resolves.toEqual({
      status: "answered",
      result: { action: "accept", content: { choice: "QR code" } },
    });
    // The buttons are replaced by the answer, so nobody clicks twice.
    const update = client.chat.update.mock.calls[0][0];
    expect(update).toMatchObject({ channel: CHANNEL, ts: QUESTION_TS });
    expect(JSON.stringify(update.blocks)).not.toContain("ask_user_choose_");
    expect(update.blocks.at(-1).elements[0].text).toBe(
      `:white_check_mark: <@${REQUESTER}> picked *QR code*`,
    );

    // A second click finds the question closed.
    client.chat.update.mockClear();
    await handleSlackQuestionAction({
      client: client.web,
      payload: click({ user: REQUESTER, action: buttons[0] }),
    });
    expect(client.chat.update.mock.calls[0][0].blocks.at(-1)).toEqual({
      type: "context",
      elements: [{ type: "mrkdwn", text: "This question is no longer open." }],
    });
  });

  test("collects several picks from checkboxes when the requester submits", async () => {
    const client = fakeSlackClient();
    const asker = createSlackQuestionElicitation({
      client: client.web,
      channelId: CHANNEL,
      threadTs: THREAD,
      requesterId: REQUESTER,
    });
    const labels = Array.from({ length: 12 }, (_, i) => `Carrier ${i + 1}`);

    const outcome = asker.elicit({
      toolName: "archestra__ask_user",
      message: "Which carriers?",
      requestedSchema: multiChoiceSchema(labels),
    });

    const posted = await client.nextPost();
    // Slack takes at most 10 checkboxes per group.
    const groups = posted.blocks.filter(
      (block: any) => block.elements?.[0]?.type === "checkboxes",
    );
    expect(
      groups.map((group: any) => group.elements[0].options.length),
    ).toEqual([10, 2]);
    const submit = posted.blocks.find(
      (block: any) => block.elements?.[0]?.action_id === "ask_user_submit",
    ).elements[0];

    // Ticking a box is not an answer.
    await handleSlackQuestionAction({
      client: client.web,
      payload: click({ user: REQUESTER, action: groups[0].elements[0] }),
    });
    expect(client.chat.update).not.toHaveBeenCalled();

    // Submitting nothing asks for a pick.
    await handleSlackQuestionAction({
      client: client.web,
      payload: click({ user: REQUESTER, action: submit, state: {} }),
    });
    expect(client.chat.postEphemeral).toHaveBeenCalledWith(
      expect.objectContaining({
        text: "Pick at least one option, then press Submit.",
      }),
    );

    await handleSlackQuestionAction({
      client: client.web,
      payload: click({
        user: REQUESTER,
        action: submit,
        state: {
          [groups[0].block_id]: {
            ask_user_toggle: { selected_options: [{ value: "0" }] },
          },
          [groups[1].block_id]: {
            ask_user_toggle: { selected_options: [{ value: "11" }] },
          },
        },
      }),
    });

    const result = await outcome;
    expect(result.status).toBe("answered");
    expect(result.status === "answered" && result.result.content).toEqual(
      Object.fromEntries(
        labels.map((_, i) => [`option_${i}`, i === 0 || i === 11]),
      ),
    );
    expect(
      client.chat.update.mock.calls[0][0].blocks.at(-1).elements[0].text,
    ).toBe(
      `:white_check_mark: <@${REQUESTER}> picked *Carrier 1*, *Carrier 12*`,
    );
  });

  test("closes the question when the run stops waiting", async () => {
    const client = fakeSlackClient();
    const abort = new AbortController();
    const asker = createSlackQuestionElicitation({
      client: client.web,
      channelId: CHANNEL,
      threadTs: THREAD,
      requesterId: REQUESTER,
      abortSignal: abort.signal,
    });

    const outcome = asker.elicit({
      toolName: "archestra__ask_user",
      message: "Ship today?",
      requestedSchema: singleChoiceSchema([{ label: "Yes" }, { label: "No" }]),
    });
    await client.nextPost();
    abort.abort();

    await expect(outcome).rejects.toThrow(/cancelled/);
    await vi.waitFor(() => expect(client.chat.update).toHaveBeenCalled());
    const update = client.chat.update.mock.calls[0][0];
    expect(update.ts).toBe(QUESTION_TS);
    expect(update.blocks.at(-1).elements[0].text).toBe(
      "This question was closed.",
    );
  });

  test("declines at once when the question cannot be posted", async () => {
    const client = fakeSlackClient();
    client.chat.postMessage.mockRejectedValueOnce(new Error("not_in_channel"));
    const asker = createSlackQuestionElicitation({
      client: client.web,
      channelId: CHANNEL,
      threadTs: THREAD,
      requesterId: REQUESTER,
    });

    await expect(
      asker.elicit({
        toolName: "archestra__ask_user",
        message: "Ship today?",
        requestedSchema: singleChoiceSchema([
          { label: "Yes" },
          { label: "No" },
        ]),
      }),
    ).resolves.toEqual({
      status: "answered",
      result: { action: "decline" },
    });
  });

  test("declines a form that is not a choice question without posting it", async () => {
    const client = fakeSlackClient();
    const asker = createSlackQuestionElicitation({
      client: client.web,
      channelId: CHANNEL,
      threadTs: THREAD,
      requesterId: REQUESTER,
    });

    await expect(
      asker.elicit({
        toolName: "archestra__ask_user",
        message: "Your email?",
        requestedSchema: {
          type: "object",
          properties: { email: { type: "string" } },
        },
      }),
    ).resolves.toEqual({
      status: "answered",
      result: { action: "decline" },
    });
    expect(client.chat.postMessage).not.toHaveBeenCalled();
  });

  test("a click on a question the cache no longer holds closes it", async () => {
    const client = fakeSlackClient();
    await handleSlackQuestionAction({
      client: client.web,
      payload: click({
        user: REQUESTER,
        action: {
          action_id: "ask_user_choose_0",
          value: JSON.stringify({ q: crypto.randomUUID(), i: 0 }),
        },
      }),
    });
    expect(client.chat.update.mock.calls[0][0]).toMatchObject({
      channel: CHANNEL,
      ts: QUESTION_TS,
      text: "This question is no longer open.",
    });
  });
});

describe("parseChoiceQuestion", () => {
  test("reads a single choice with descriptions and ignores the typed answer field", () => {
    expect(
      parseChoiceQuestion(
        singleChoiceSchema([
          { label: "A", description: "First" },
          { label: "B" },
        ]),
      ),
    ).toEqual({
      multiple: false,
      options: [{ label: "A", description: "First" }, { label: "B" }],
    });
  });

  test("reads one boolean per option as several choices", () => {
    expect(parseChoiceQuestion(multiChoiceSchema(["A", "B"]))).toEqual({
      multiple: true,
      options: [{ label: "A" }, { label: "B" }],
    });
  });

  test.each([
    undefined,
    { type: "object" },
    { type: "object", properties: { name: { type: "string" } } },
    {
      type: "object",
      properties: { option_0: { type: "string", title: "A" } },
    },
  ])("refuses a form it cannot show as choices: %j", (schema) => {
    expect(parseChoiceQuestion(schema)).toBeNull();
  });
});

// =============================================================================
// Helpers
// =============================================================================

/** The schema ask_user builds for one choice, with its typed-answer field. */
function singleChoiceSchema(
  options: Array<{ label: string; description?: string }>,
) {
  return {
    type: "object",
    properties: {
      choice: {
        type: "string",
        title: "Choice",
        enum: options.map((option) => option.label),
        ...(options.some((option) => option.description) && {
          enumDescriptions: options.map((option) => option.description ?? ""),
        }),
      },
      [ASK_USER_OTHER_ANSWER_FIELD]: {
        type: "string",
        title: "Type something",
      },
    },
    required: [],
  };
}

/** The schema ask_user builds for several choices. */
function multiChoiceSchema(labels: string[]) {
  return {
    type: "object",
    properties: Object.fromEntries(
      labels.map((label, index) => [
        `option_${index}`,
        { type: "boolean", title: label, default: false },
      ]),
    ),
  };
}

function click(params: {
  user: string;
  action: { action_id: string; value?: string };
  state?: Record<string, unknown>;
}) {
  return {
    type: "block_actions",
    user: { id: params.user },
    channel: { id: CHANNEL },
    message: { ts: QUESTION_TS, thread_ts: THREAD },
    actions: [
      { action_id: params.action.action_id, value: params.action.value },
    ],
    ...(params.state && { state: { values: params.state } }),
  };
}

function fakeSlackClient() {
  const chat = {
    postMessage: vi.fn(async (_args: any) => ({ ok: true, ts: QUESTION_TS })),
    update: vi.fn(async (_args: any) => ({ ok: true })),
    postEphemeral: vi.fn(async (_args: any) => ({ ok: true })),
  };
  return {
    chat,
    web: { chat } as unknown as WebClient,
    /** The arguments of the next chat.postMessage, once it has been made. */
    async nextPost(): Promise<any> {
      await vi.waitFor(() => expect(chat.postMessage).toHaveBeenCalled());
      return chat.postMessage.mock.calls.at(-1)?.[0];
    },
  };
}
