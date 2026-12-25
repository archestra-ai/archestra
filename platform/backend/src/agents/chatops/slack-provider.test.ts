import { createHmac } from "node:crypto";
import {
  SLACK_REQUIRED_BOT_SCOPES,
  SLACK_SLASH_COMMANDS,
} from "@archestra/shared";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";

// The canonical Map-backed fake from src/__mocks__/cache-manager.ts stands in
// for the distributed cache so the sticky-thread activation gate
// (channel-activation.ts) works without starting the real cache manager; the
// store resets before every test. Tests that need specific cache behavior still
// vi.spyOn(cacheManager, ...).
vi.mock("@/cache-manager");

// The native image shrinker is a compiled addon not built in the unit-test
// env. Mock it at the boundary; real conversion is covered by the image-core
// Rust tests. Provider tests here exercise the branching (converted vs skipped).
vi.mock("@archestra/image-rs", () => ({
  shrinkImageToFit: vi.fn(),
}));

// The file-transfer semaphore is a module-level const sized from config at
// import time, so a runtime config mutation can't reach it. Pin a small
// deterministic limit for the concurrency tests below.
vi.mock("@/config", async () =>
  (await import("@/test/mocks/config")).configModuleMock({
    chatops: { maxConcurrentFileTransfers: 2 },
  }),
);

import { shrinkImageToFit } from "@archestra/image-rs";
import { eq } from "drizzle-orm";
import { watchTaskCompletion } from "@/agents/task-completion-watcher";
import { CacheKey, cacheManager } from "@/cache-manager";
import config from "@/config";
import db, { schema } from "@/database";
import {
  A2AContextModel,
  A2ATaskModel,
  AgentRunModel,
  ChatOpsChannelBindingModel,
  UserModel,
} from "@/models";
import { test as dbTest } from "@/test";
import { chatOpsRunRegistry, wasRunSuperseded } from "./chatops-run-registry";
import { CHATOPS_ATTACHMENT_LIMITS } from "./constants";
import SlackProvider, { plainSlackText } from "./slack-provider";

// =============================================================================
// Helpers
// =============================================================================

const SIGNING_SECRET = "test-signing-secret";

function createProvider(overrides?: {
  botUserId?: string;
  pinnedAgentId?: string;
}): SlackProvider {
  const provider = new SlackProvider(
    {
      enabled: true,
      botToken: "xoxb-test",
      signingSecret: SIGNING_SECRET,
      appId: "A12345",
    },
    { pinnedAgentId: overrides?.pinnedAgentId },
  );
  // oxlint-disable-next-line typescript/no-explicit-any -- test-only — bypass private field
  (provider as any).botUserId = overrides?.botUserId || "UBOT123";
  // oxlint-disable-next-line typescript/no-explicit-any -- test-only — bypass private field
  (provider as any).client = {}; // truthy so methods don't bail
  return provider;
}

function makeTimestamp(): string {
  return String(Math.floor(Date.now() / 1000));
}

function computeSignature(
  timestamp: string,
  body: string,
  secret: string = SIGNING_SECRET,
): string {
  const sigBaseString = `v0:${timestamp}:${body}`;
  const hash = createHmac("sha256", secret).update(sigBaseString).digest("hex");
  return `v0=${hash}`;
}

function makeEventPayload(
  overrides: Record<string, unknown> = {},
  eventOverrides: Record<string, unknown> = {},
) {
  return {
    type: "event_callback",
    team_id: "T12345",
    event: {
      type: "app_mention",
      channel: "C12345",
      channel_type: "channel",
      user: "U_SENDER",
      text: "<@UBOT123> hello world",
      ts: "1234567890.123456",
      ...eventOverrides,
    },
    ...overrides,
  };
}

// Slack's composer represents quotes and mentions as rich-text elements.
// Generic data mirrors a quoted report followed by a task request.
const QUOTED_REPORT =
  "A user outside the support team is routed to its server.";
const QUOTE_REQUEST = " create a task from the report above";
const QUOTED_BLOCKS = [
  {
    type: "rich_text",
    elements: [
      {
        type: "rich_text_quote",
        elements: [{ type: "text", text: QUOTED_REPORT }],
      },
      {
        type: "rich_text_section",
        elements: [
          { type: "user", user_id: "UBOT123" },
          { type: "text", text: QUOTE_REQUEST },
        ],
      },
    ],
  },
];

describe("SlackProvider quoted message content", () => {
  test.each([undefined, "", "   "])(
    "keeps the quoted report and request when fallback text is %j",
    async (text) => {
      const provider = createProvider();
      const result = await provider.parseWebhookNotification(
        makeEventPayload(
          {},
          {
            text,
            blocks: QUOTED_BLOCKS,
          },
        ),
        {},
      );
      expect(result?.text).toContain(QUOTED_REPORT);
      expect(result?.text).toContain(QUOTE_REQUEST.trim());
    },
  );

  test("a mention in rich text activates message events and keeps follow-ups addressed", async () => {
    const provider = createProvider();
    const root = makeEventPayload(
      {},
      { type: "message", text: undefined, blocks: QUOTED_BLOCKS },
    );
    const result = await provider.parseWebhookNotification(root, {});
    expect(result?.text).toContain(QUOTED_REPORT);
    expect(result?.metadata?.botMentioned).toBe(true);
    expect(
      await provider.parseWebhookNotification(
        makeEventPayload(
          {},
          {
            type: "message",
            text: "see the report above",
            thread_ts: root.event.ts,
          },
        ),
        {},
      ),
    ).not.toBeNull();
  });

  test("thread history retains a rich-text quoted root for a plain-text follow-up", async () => {
    const provider = createProvider();
    // oxlint-disable-next-line typescript/no-explicit-any -- inject the Slack API boundary
    (provider as any).client = {
      conversations: {
        replies: vi.fn().mockResolvedValue({
          messages: [
            {
              ts: "1234567890.123456",
              user: "U_SENDER",
              blocks: QUOTED_BLOCKS,
            },
            { ts: "1234567890.123457", user: "U_SENDER", text: "see above" },
          ],
        }),
      },
    };
    const history = await provider.getThreadHistory({
      channelId: "C12345",
      workspaceId: "T12345",
      threadId: "1234567890.123456",
      excludeMessageId: "1234567890.123457",
    });
    expect(history).toHaveLength(1);
    expect(history[0]?.text).toContain(QUOTED_REPORT);
    expect(history[0]?.text).toContain(QUOTE_REQUEST.trim());
  });

  test("thread history keeps bot messages that carry content only in attachments or blocks", async () => {
    const provider = createProvider();
    // oxlint-disable-next-line typescript/no-explicit-any -- inject the Slack API boundary
    (provider as any).client = {
      conversations: {
        replies: vi.fn().mockResolvedValue({
          messages: [
            {
              // Alert webhook: empty `text`, everything in a legacy attachment.
              ts: "1234567890.100000",
              subtype: "bot_message",
              bot_id: "B_ALERTS",
              username: "Alertmanager",
              text: "",
              attachments: [
                {
                  id: 1,
                  color: "a30200",
                  fallback: "[FIRING:1] HighErrorRate api",
                  title: "[FIRING:1] HighErrorRate api",
                  title_link: "https://alerts.example.com/alerting/list",
                  text: "*Alert:* 5xx rate above 5% on api-gateway",
                  fields: [
                    { title: "severity", value: "critical", short: true },
                  ],
                  footer: "Alertmanager",
                },
              ],
            },
            {
              // Block Kit only: section, header, and context — no rich_text.
              ts: "1234567890.200000",
              bot_id: "B_DEPLOY",
              bot_profile: { name: "Deploy Bot" },
              text: "",
              blocks: [
                {
                  type: "header",
                  text: { type: "plain_text", text: "Deploy failed" },
                },
                {
                  type: "section",
                  text: { type: "mrkdwn", text: "Rollout of *web* halted" },
                  fields: [{ type: "mrkdwn", text: "*Env:* production" }],
                },
                {
                  type: "context",
                  elements: [{ type: "mrkdwn", text: "build 4821" }],
                },
                {
                  type: "actions",
                  elements: [
                    {
                      type: "button",
                      text: { type: "plain_text", text: "Retry" },
                    },
                  ],
                },
              ],
            },
            {
              // `text` present: the attachment repeating it is not appended.
              ts: "1234567890.300000",
              bot_id: "B_ALERTS",
              text: "[RESOLVED] HighErrorRate api",
              attachments: [
                {
                  fallback: "[RESOLVED] HighErrorRate api",
                  text: "[RESOLVED] HighErrorRate api",
                },
              ],
            },
            {
              ts: "1234567890.400000",
              user: "U_SENDER",
              text: "<@UBOT123> why did this fire?",
            },
          ],
        }),
      },
    };

    const history = await provider.getThreadHistory({
      channelId: "C12345",
      workspaceId: "T12345",
      threadId: "1234567890.100000",
      excludeMessageId: "1234567890.400000",
    });

    expect(history.map((message) => message.text)).toEqual([
      "[FIRING:1] HighErrorRate api\n*Alert:* 5xx rate above 5% on api-gateway\nseverity: critical",
      "Deploy failed\nRollout of *web* halted\n*Env:* production\nbuild 4821",
      "[RESOLVED] HighErrorRate api",
    ]);
  });
});

// =============================================================================
// validateWebhookRequest
// =============================================================================

describe("SlackProvider.validateWebhookRequest", () => {
  test("valid signature returns true", async () => {
    const provider = createProvider();
    const timestamp = makeTimestamp();
    const body = JSON.stringify({ type: "event_callback" });
    const signature = computeSignature(timestamp, body);

    const result = await provider.validateWebhookRequest(body, {
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": signature,
    });

    expect(result).toBe(true);
  });

  test("invalid signature returns false", async () => {
    const provider = createProvider();
    const timestamp = makeTimestamp();
    const body = JSON.stringify({ type: "event_callback" });

    const result = await provider.validateWebhookRequest(body, {
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature":
        "v0=0000000000000000000000000000000000000000000000000000000000000000",
    });

    expect(result).toBe(false);
  });

  test("missing x-slack-request-timestamp returns false", async () => {
    const provider = createProvider();

    const result = await provider.validateWebhookRequest("{}", {
      "x-slack-signature": "v0=abc",
    });

    expect(result).toBe(false);
  });

  test("missing x-slack-signature returns false", async () => {
    const provider = createProvider();

    const result = await provider.validateWebhookRequest("{}", {
      "x-slack-request-timestamp": makeTimestamp(),
    });

    expect(result).toBe(false);
  });

  test("missing both headers returns false", async () => {
    const provider = createProvider();

    const result = await provider.validateWebhookRequest("{}", {});

    expect(result).toBe(false);
  });

  test("replay attack (timestamp >5 min old) returns false", async () => {
    const provider = createProvider();
    const oldTimestamp = String(Math.floor(Date.now() / 1000) - 600); // 10 minutes ago
    const body = JSON.stringify({ type: "event_callback" });
    const signature = computeSignature(oldTimestamp, body);

    const result = await provider.validateWebhookRequest(body, {
      "x-slack-request-timestamp": oldTimestamp,
      "x-slack-signature": signature,
    });

    expect(result).toBe(false);
  });

  test("timestamp exactly at 5 min boundary is accepted", async () => {
    const provider = createProvider();
    // 299 seconds ago — within the 300-second window
    const timestamp = String(Math.floor(Date.now() / 1000) - 299);
    const body = JSON.stringify({ type: "event_callback" });
    const signature = computeSignature(timestamp, body);

    const result = await provider.validateWebhookRequest(body, {
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": signature,
    });

    expect(result).toBe(true);
  });

  test("JSON string payload verifies correctly", async () => {
    const provider = createProvider();
    const timestamp = makeTimestamp();
    const body = JSON.stringify({ type: "event_callback", team_id: "T123" });
    const signature = computeSignature(timestamp, body);

    const result = await provider.validateWebhookRequest(body, {
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": signature,
    });

    expect(result).toBe(true);
  });

  test("wrong signing secret produces invalid signature", async () => {
    const provider = createProvider();
    const timestamp = makeTimestamp();
    const body = JSON.stringify({ type: "event_callback" });
    const wrongSignature = computeSignature(timestamp, body, "wrong-secret");

    const result = await provider.validateWebhookRequest(body, {
      "x-slack-request-timestamp": timestamp,
      "x-slack-signature": wrongSignature,
    });

    expect(result).toBe(false);
  });
});

// =============================================================================
// handleValidationChallenge
// =============================================================================

describe("SlackProvider.handleValidationChallenge", () => {
  test("url_verification payload returns challenge", () => {
    const provider = createProvider();

    const result = provider.handleValidationChallenge({
      type: "url_verification",
      challenge: "abc123challenge",
    });

    expect(result).toEqual({ challenge: "abc123challenge" });
  });

  test("non-url_verification type returns null", () => {
    const provider = createProvider();

    const result = provider.handleValidationChallenge({
      type: "event_callback",
      challenge: "abc123challenge",
    });

    expect(result).toBeNull();
  });

  test("url_verification without challenge field returns null", () => {
    const provider = createProvider();

    const result = provider.handleValidationChallenge({
      type: "url_verification",
    });

    expect(result).toBeNull();
  });

  test("empty payload returns null", () => {
    const provider = createProvider();

    const result = provider.handleValidationChallenge({});

    expect(result).toBeNull();
  });

  test("null payload returns null", () => {
    const provider = createProvider();

    const result = provider.handleValidationChallenge(null);

    expect(result).toBeNull();
  });
});

// =============================================================================
// parseWebhookNotification
// =============================================================================

describe("SlackProvider.parseWebhookNotification", () => {
  test("app_mention event returns parsed IncomingChatMessage", async () => {
    const provider = createProvider();
    const payload = makeEventPayload();

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.text).toBe("hello world");
    expect(result?.rawText).toBe("<@UBOT123> hello world");
    expect(result?.channelId).toBe("C12345");
    expect(result?.senderId).toBe("U_SENDER");
    expect(result?.workspaceId).toBe("T12345");
    expect(result?.messageId).toBe("1234567890.123456");
    expect(result?.isThreadReply).toBe(false);
    expect(result?.metadata).toEqual({
      eventType: "app_mention",
      channelType: "channel",
      conversationType: "channel",
      botMentioned: true,
    });
  });

  test("message event returns parsed IncomingChatMessage", async () => {
    const provider = createProvider();
    const payload = makeEventPayload({}, { type: "message" });

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.text).toBe("hello world");
  });

  test("bot message with bot_id returns null", async () => {
    const provider = createProvider();
    const payload = makeEventPayload({}, { bot_id: "B_OTHER_BOT" });

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).toBeNull();
  });

  test("bot message with subtype bot_message returns null", async () => {
    const provider = createProvider();
    const payload = makeEventPayload({}, { subtype: "bot_message" });

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).toBeNull();
  });

  describe("message an app posted with a user token (bot_id and user)", () => {
    // What Slack sends when n8n, Zapier or a script posts with a person's
    // `xoxp-` token: `user` is the person, `bot_id` is the posting app.
    const throughApp = (eventOverrides: Record<string, unknown> = {}) =>
      makeEventPayload(
        {},
        {
          type: "message",
          user: "U_PERSON",
          bot_id: "B_WORKFLOW_APP",
          app_id: "A_WORKFLOW_APP",
          text: "<@UBOT123> how many transactions today?",
          ...eventOverrides,
        },
      );

    function providerWithUsers(
      users: Record<string, Record<string, unknown> | Error>,
    ) {
      const provider = createProvider();
      const info = vi.fn(async ({ user }: { user: string }) => {
        const found = users[user];
        if (!found) throw new Error("user_not_found");
        if (found instanceof Error) throw found;
        return { ok: true, user: { id: user, ...found } };
      });
      // oxlint-disable-next-line typescript/no-explicit-any -- test-only — stub Slack client
      (provider as any).client = { users: { info } };
      return { provider, info };
    }

    test("is handled when the sender is a person", async () => {
      const { provider } = providerWithUsers({
        U_PERSON: { is_bot: false, real_name: "Pat Person" },
      });

      const result = await provider.parseWebhookNotification(throughApp(), {});

      expect(result?.senderId).toBe("U_PERSON");
      expect(result?.senderName).toBe("Pat Person");
      expect(result?.text).toBe("how many transactions today?");
      expect(result?.metadata?.botMentioned).toBe(true);
    });

    test("is handled as an app_mention event too", async () => {
      const { provider } = providerWithUsers({
        U_PERSON: { is_bot: false, real_name: "Pat Person" },
      });

      const result = await provider.parseWebhookNotification(
        throughApp({ type: "app_mention" }),
        {},
      );

      expect(result?.senderId).toBe("U_PERSON");
    });

    test.each([
      ["a bot user", { is_bot: true }],
      ["a workflow bot", { is_bot: false, is_workflow_bot: true }],
      ["a deleted user", { is_bot: false, deleted: true }],
      ["a user Slack does not describe as a person", {}],
    ])("is ignored when the sender is %s", async (_name, user) => {
      const { provider } = providerWithUsers({ U_PERSON: user });

      const result = await provider.parseWebhookNotification(throughApp(), {});

      expect(result).toBeNull();
    });

    test("is ignored when it has subtype bot_message, without asking Slack", async () => {
      const { provider, info } = providerWithUsers({
        U_PERSON: { is_bot: false },
      });

      const result = await provider.parseWebhookNotification(
        throughApp({ subtype: "bot_message" }),
        {},
      );

      expect(result).toBeNull();
      expect(info).not.toHaveBeenCalled();
    });

    test("is ignored when it has no user", async () => {
      const { provider, info } = providerWithUsers({});

      const result = await provider.parseWebhookNotification(
        throughApp({ user: undefined }),
        {},
      );

      expect(result).toBeNull();
      expect(info).not.toHaveBeenCalled();
    });

    test("is ignored from this bot, a sibling bot, Slackbot, and this bot's own app, without asking Slack", async () => {
      const person = { is_bot: false };
      const { provider, info } = providerWithUsers({
        UBOT123: person,
        U_SIBLING: person,
        USLACKBOT: person,
        U_PERSON: person,
      });
      provider.setSiblingBotUserIds(["UBOT123", "U_SIBLING"]);
      // oxlint-disable-next-line typescript/no-explicit-any -- test-only — bypass private field
      (provider as any).botId = "B_OWN";

      for (const overrides of [
        { user: "UBOT123" },
        { user: "U_SIBLING" },
        { user: "USLACKBOT" },
        { user: "U_PERSON", bot_id: "B_OWN" },
      ]) {
        expect(
          await provider.parseWebhookNotification(throughApp(overrides), {}),
        ).toBeNull();
      }
      expect(info).not.toHaveBeenCalled();
    });

    test("is ignored when Slack cannot be asked, and asked again on the next message", async () => {
      const users: Record<string, Record<string, unknown> | Error> = {
        U_PERSON: new Error("ratelimited"),
      };
      const { provider } = providerWithUsers(users);

      expect(
        await provider.parseWebhookNotification(throughApp(), {}),
      ).toBeNull();

      users.U_PERSON = { is_bot: false, real_name: "Pat Person" };
      const result = await provider.parseWebhookNotification(
        throughApp({ ts: "1234567890.200000" }),
        {},
      );

      expect(result?.senderId).toBe("U_PERSON");
    });

    test("asks Slack once per sender", async () => {
      const { provider, info } = providerWithUsers({
        U_APP_BOT: { is_bot: true },
      });

      for (const ts of ["1234567890.100000", "1234567890.200000"]) {
        expect(
          await provider.parseWebhookNotification(
            throughApp({ user: "U_APP_BOT", ts }),
            {},
          ),
        ).toBeNull();
      }

      expect(info).toHaveBeenCalledTimes(1);
    });

    test("still waits for an @mention in a channel", async () => {
      const { provider } = providerWithUsers({
        U_PERSON: { is_bot: false, real_name: "Pat Person" },
      });

      const result = await provider.parseWebhookNotification(
        throughApp({ text: "nightly report is ready" }),
        {},
      );

      expect(result).toBeNull();
    });
  });

  test("message from the bot itself (matching botUserId) returns null", async () => {
    const provider = createProvider({ botUserId: "UBOT123" });
    const payload = makeEventPayload({}, { user: "UBOT123" });

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).toBeNull();
  });

  test("non-event_callback type returns null", async () => {
    const provider = createProvider();
    const payload = makeEventPayload({ type: "url_verification" });

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).toBeNull();
  });

  test("unsupported event type returns null", async () => {
    const provider = createProvider();
    const payload = makeEventPayload({}, { type: "reaction_added" });

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).toBeNull();
  });

  test("missing event object returns null", async () => {
    const provider = createProvider();

    const result = await provider.parseWebhookNotification(
      { type: "event_callback" },
      {},
    );

    expect(result).toBeNull();
  });

  test.each(["app_mention", "message"])(
    "bare mention delivered as %s is still processed",
    async (type) => {
      const provider = createProvider();
      const payload = makeEventPayload({}, { type, text: "<@UBOT123>" });

      const result = await provider.parseWebhookNotification(payload, {});

      expect(result).not.toBeNull();
      expect(result?.text).toBe("");
    },
  );

  test("empty direct message without a mention is ignored", async () => {
    const provider = createProvider();
    const payload = makeEventPayload(
      {},
      {
        type: "message",
        channel_type: "im",
        text: "   ",
      },
    );
    expect(await provider.parseWebhookNotification(payload, {})).toBeNull();
  });

  test("whitespace-only text after app_mention is still processed", async () => {
    const provider = createProvider();
    const payload = makeEventPayload({}, { text: "<@UBOT123>   " });

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.text).toBe("");
  });

  test("thread reply (has thread_ts) returns isThreadReply=true with correct threadId", async () => {
    const provider = createProvider();
    const payload = makeEventPayload(
      {},
      {
        thread_ts: "1111111111.000000",
        ts: "1234567890.123456",
      },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.isThreadReply).toBe(true);
    expect(result?.threadId).toBe("1111111111.000000");
    expect(result?.messageId).toBe("1234567890.123456");
  });

  test("non-thread message uses ts as threadId", async () => {
    const provider = createProvider();
    const payload = makeEventPayload({}, { ts: "9999999999.999999" });

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.threadId).toBe("9999999999.999999");
    expect(result?.isThreadReply).toBe(false);
  });

  test("bot mention cleaning: <@UBOT123> hello becomes 'hello'", async () => {
    const provider = createProvider({ botUserId: "UBOT123" });
    const payload = makeEventPayload({}, { text: "<@UBOT123> hello" });

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.text).toBe("hello");
  });

  test("multiple bot mentions are all cleaned", async () => {
    const provider = createProvider({ botUserId: "UBOT123" });
    const payload = makeEventPayload(
      {},
      { text: "<@UBOT123> hey <@UBOT123> there" },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.text).toBe("hey  there");
  });

  test("mentions of other users are NOT cleaned", async () => {
    const provider = createProvider({ botUserId: "UBOT123" });
    const payload = makeEventPayload(
      {},
      { text: "<@UBOT123> talk to <@UOTHER456>" },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.text).toBe("talk to <@UOTHER456>");
  });

  test("timestamp is parsed from ts field", async () => {
    const provider = createProvider();
    const payload = makeEventPayload({}, { ts: "1700000000.000000" });

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.timestamp).toEqual(new Date(1700000000 * 1000));
  });

  test("missing team_id returns null workspaceId", async () => {
    const provider = createProvider();
    const payload = makeEventPayload({ team_id: undefined });

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.workspaceId).toBeNull();
  });

  test("missing user defaults to 'unknown' senderId", async () => {
    const provider = createProvider();
    const payload = makeEventPayload({}, { user: undefined });

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.senderId).toBe("unknown");
    expect(result?.senderName).toBe("Unknown User");
  });

  test("channel message metadata carries conversationType and botMentioned", async () => {
    const provider = createProvider();
    const payload = makeEventPayload();

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result?.metadata?.conversationType).toBe("channel");
    expect(result?.metadata?.botMentioned).toBe(true);
  });

  test("DM metadata carries conversationType=personal and botMentioned=false", async () => {
    const provider = createProvider();
    const payload = makeEventPayload(
      {},
      {
        type: "message",
        channel: "D12345",
        channel_type: "im",
        text: "no mention needed",
      },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result?.metadata?.conversationType).toBe("personal");
    expect(result?.metadata?.botMentioned).toBe(false);
  });

  test("group DM (mpim) maps to conversationType=groupChat", async () => {
    const provider = createProvider();
    const payload = makeEventPayload(
      {},
      {
        channel: "G_MPIM",
        channel_type: "mpim",
        text: "<@UBOT123> hello",
      },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result?.metadata?.conversationType).toBe("groupChat");
  });

  test("mentionedOthers resolves other mentioned users, excluding the bot", async () => {
    const provider = createProvider();
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — stub Slack client
    (provider as any).client = {
      users: {
        info: vi.fn(async ({ user }: { user: string }) => ({
          user: { real_name: user === "UALICE1" ? "Alice" : "Bob" },
        })),
      },
    };
    const payload = makeEventPayload(
      {},
      { text: "<@UBOT123> ask <@UALICE1> and <@UBOB22>" },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result?.metadata?.mentionedOthers).toEqual(["Alice", "Bob"]);
  });

  test("mentionedOthers is omitted when only the bot is mentioned", async () => {
    const provider = createProvider();
    const payload = makeEventPayload();

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result?.metadata?.mentionedOthers).toBeUndefined();
  });

  test("botName carries the bot's Slack display name when resolvable", async () => {
    const provider = createProvider();
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — stub Slack client
    (provider as any).client = {
      users: {
        info: vi.fn(async () => ({ user: { real_name: "Ildestra" } })),
      },
    };
    const payload = makeEventPayload();

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result?.metadata?.botName).toBe("Ildestra");
  });

  test("botName is omitted when the display name can't be resolved", async () => {
    // Default test client has no users.info — resolution falls back to the
    // raw user id, which must NOT be surfaced as a display name.
    const provider = createProvider();
    const payload = makeEventPayload();

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result?.metadata?.botName).toBeUndefined();
  });
});

// =============================================================================
// Sticky channel auto-reply (mention once, then reply to the whole thread)
// =============================================================================

describe("SlackProvider.parseWebhookNotification — sticky thread auto-reply", () => {
  test("un-mentioned channel message in an inactive thread returns null", async () => {
    const provider = createProvider();
    const payload = makeEventPayload(
      {},
      {
        type: "message",
        channel: "C_STICKY_INACTIVE",
        text: "no mention here",
        thread_ts: "5555555555.000001",
      },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).toBeNull();
  });

  test("after a mention activates a thread, un-mentioned replies in it are processed", async () => {
    const provider = createProvider();
    const threadTs = "5555555555.000002";

    // First message @mentions the bot → activates the thread.
    const mention = await provider.parseWebhookNotification(
      makeEventPayload(
        {},
        {
          channel: "C_STICKY_ACTIVE",
          text: "<@UBOT123> help me",
          thread_ts: threadTs,
        },
      ),
      {},
    );
    expect(mention).not.toBeNull();

    // Follow-up in the same thread without a mention → still processed.
    const followUp = await provider.parseWebhookNotification(
      makeEventPayload(
        {},
        {
          type: "message",
          channel: "C_STICKY_ACTIVE",
          text: "and another thing",
          ts: "5555555555.000003",
          thread_ts: threadTs,
        },
      ),
      {},
    );
    expect(followUp).not.toBeNull();
    expect(followUp?.text).toBe("and another thing");
  });

  test("activation does not leak to other threads in the same channel", async () => {
    const provider = createProvider();

    await provider.parseWebhookNotification(
      makeEventPayload(
        {},
        {
          channel: "C_STICKY_SCOPED",
          text: "<@UBOT123> hi",
          thread_ts: "5555555555.000004",
        },
      ),
      {},
    );

    const otherThread = await provider.parseWebhookNotification(
      makeEventPayload(
        {},
        {
          type: "message",
          channel: "C_STICKY_SCOPED",
          text: "unrelated message",
          ts: "5555555555.000006",
          thread_ts: "5555555555.000005",
        },
      ),
      {},
    );

    expect(otherThread).toBeNull();
  });

  test("DMs are processed without any mention or activation", async () => {
    const provider = createProvider();
    const payload = makeEventPayload(
      {},
      {
        type: "message",
        channel: "D_STICKY_DM",
        channel_type: "im",
        text: "direct message, no mention",
        thread_ts: undefined,
      },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.text).toBe("direct message, no mention");
  });

  test("top-level channel messages without a mention stay gated even after a thread was activated", async () => {
    const provider = createProvider();

    await provider.parseWebhookNotification(
      makeEventPayload(
        {},
        {
          channel: "C_STICKY_TOPLEVEL",
          text: "<@UBOT123> hi",
          thread_ts: "5555555555.000007",
        },
      ),
      {},
    );

    // New top-level message (its own ts becomes the thread id) → not active.
    const topLevel = await provider.parseWebhookNotification(
      makeEventPayload(
        {},
        {
          type: "message",
          channel: "C_STICKY_TOPLEVEL",
          text: "new top-level post",
          ts: "5555555555.000008",
        },
      ),
      {},
    );

    expect(topLevel).toBeNull();
  });
});

describe("SlackProvider.parseWebhookNotification — answer-all channels", () => {
  // Seed a channel binding with "answer all messages" enabled. create() does not
  // persist the flag (only the toggle route does), so set it with a follow-up
  // update — the same path the UI takes.
  async function seedAnswerAllChannel(channelId: string): Promise<void> {
    const binding = await ChatOpsChannelBindingModel.create({
      organizationId: "org-answer-all",
      provider: "slack",
      channelId,
      workspaceId: "T12345",
    });
    await ChatOpsChannelBindingModel.update(binding.id, {
      answerAllMessages: true,
    });
  }

  test("an un-mentioned message in an answer-all channel is processed", async () => {
    const provider = createProvider();
    const channel = "C_ANSWER_ALL";
    await seedAnswerAllChannel(channel);

    const result = await provider.parseWebhookNotification(
      makeEventPayload(
        {},
        {
          type: "message",
          channel,
          text: "just chatting, no mention",
          ts: "7777777777.000001",
        },
      ),
      {},
    );

    expect(result).not.toBeNull();
    expect(result?.text).toBe("just chatting, no mention");
    expect(result?.metadata).toMatchObject({
      botMentioned: false,
      conversationType: "channel",
    });
  });

  test("an un-mentioned message in a mentions-only channel is still ignored", async () => {
    const provider = createProvider();

    // No binding for this channel → the flag defaults to off.
    const result = await provider.parseWebhookNotification(
      makeEventPayload(
        {},
        {
          type: "message",
          channel: "C_MENTIONS_ONLY",
          text: "just chatting, no mention",
          ts: "7777777777.000002",
        },
      ),
      {},
    );

    expect(result).toBeNull();
  });

  test("the Stop button keeps answer-all enabled for later messages", async () => {
    const provider = createProvider();
    const apiCall = vi.fn().mockResolvedValue({ ok: true });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — inject client mock
    (provider as any).client = { apiCall };
    const channel = "C_ANSWER_ALL_STOP";
    const threadTs = "7777777777.000010";
    await seedAnswerAllChannel(channel);

    const message = (text: string, ts: string) =>
      provider.parseWebhookNotification(
        makeEventPayload(
          {},
          { type: "message", channel, text, ts, thread_ts: threadTs },
        ),
        {},
      );

    // Un-mentioned message flows because the channel answers all.
    expect(await message("hi", "7777777777.000011")).not.toBeNull();

    expect(
      await provider.parseWebhookNotification(
        stopPayload({ channel, thread_ts: threadTs }),
        {},
      ),
    ).toBeNull();

    // Stop cancels a turn without muting later messages.
    expect(await message("still there?", "7777777777.000013")).not.toBeNull();

    // A new mention still works too.
    expect(
      await provider.parseWebhookNotification(
        makeEventPayload(
          {},
          {
            channel,
            text: "<@UBOT123> back please",
            ts: "7777777777.000014",
            thread_ts: threadTs,
          },
        ),
        {},
      ),
    ).not.toBeNull();
    expect(await message("more", "7777777777.000015")).not.toBeNull();
  });
});

describe("SlackProvider — bots pinned to an agent sharing a channel", () => {
  const CHANNEL = "C_SHARED";
  const THREAD = "5555555555.000001";
  const MAIN_BOT = "UBOT123";
  const MARKETING_BOT = "UMARKETING";

  // The main app and a bot pinned to the Marketing agent, both in CHANNEL.
  function createBots() {
    const main = createProvider({ botUserId: MAIN_BOT });
    const marketing = new SlackProvider(
      {
        enabled: true,
        botToken: "xoxb-marketing",
        signingSecret: SIGNING_SECRET,
        appId: "A_MARKETING",
      },
      { pinnedAgentId: "11111111-1111-4111-8111-111111111111" },
    );
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — bypass private field
    (marketing as any).botUserId = MARKETING_BOT;
    const apiCall = vi.fn().mockResolvedValue({ ok: true });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — inject client mock
    (marketing as any).client = { apiCall };
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — inject client mock
    (main as any).client = { apiCall };
    for (const bot of [main, marketing]) {
      bot.setSiblingBotUserIds([MAIN_BOT, MARKETING_BOT]);
    }
    return { main, marketing };
  }

  const message = (text: string, ts: string, type = "message") =>
    makeEventPayload(
      {},
      { type, channel: CHANNEL, text, ts, thread_ts: THREAD },
    );

  test("mentioning one bot wakes only that bot for the rest of the thread", async () => {
    const { main, marketing } = createBots();

    // Marketing is mentioned: it answers; the main app leaves it to Marketing.
    const mention = message(
      `<@${MARKETING_BOT}> draft a launch post`,
      "5555555555.000002",
    );
    expect(
      await marketing.parseWebhookNotification(mention, {}),
    ).not.toBeNull();
    expect(await main.parseWebhookNotification(mention, {})).toBeNull();

    // A follow-up without a mention reaches Marketing only.
    const followUp = message("make it shorter", "5555555555.000003");
    expect((await marketing.parseWebhookNotification(followUp, {}))?.text).toBe(
      "make it shorter",
    );
    expect(await main.parseWebhookNotification(followUp, {})).toBeNull();
  });

  test("a bot already active in a thread stays out of a message for its sibling", async () => {
    const { main } = createBots();
    await main.parseWebhookNotification(
      message(`<@${MAIN_BOT}> hello`, "5555555555.000010"),
      {},
    );

    expect(
      await main.parseWebhookNotification(
        message(`<@${MARKETING_BOT}> your turn`, "5555555555.000011"),
        {},
      ),
    ).toBeNull();
  });

  test.each(["stop", "command", "reaction"])(
    "%s on one bot leaves the other answering the thread",
    async (control) => {
      const { main, marketing } = createBots();
      await main.parseWebhookNotification(
        message(`<@${MAIN_BOT}> start`, "5555555555.000020"),
        {},
      );
      await marketing.parseWebhookNotification(
        message(`<@${MARKETING_BOT}> start`, "5555555555.000021"),
        {},
      );

      const mutePayload =
        control === "stop"
          ? stopPayload({ channel: CHANNEL, thread_ts: THREAD })
          : control === "command"
            ? message(`<@${MARKETING_BOT}> mute`, "5555555555.000023")
            : makeEventPayload(
                {},
                {
                  type: "reaction_added",
                  reaction: "mute",
                  item: { type: "message", channel: CHANNEL, ts: THREAD },
                },
              );
      await marketing.parseWebhookNotification(mutePayload, {});

      const next = message("anyone there?", "5555555555.000022");
      expect(await marketing.parseWebhookNotification(next, {})).toEqual(
        control === "stop" ? expect.any(Object) : null,
      );
      expect(await main.parseWebhookNotification(next, {})).not.toBeNull();
    },
  );

  dbTest(
    "only the bot of the channel's agent answers every message",
    async ({ makeAgent }) => {
      const [marketingAgent, codingAgent] = [
        await makeAgent(),
        await makeAgent(),
      ];
      const pinnedBot = (agentId: string, botUserId: string) => {
        const bot = new SlackProvider(
          {
            enabled: true,
            botToken: `xoxb-${botUserId}`,
            signingSecret: SIGNING_SECRET,
            appId: `A_${botUserId}`,
          },
          { pinnedAgentId: agentId },
        );
        // oxlint-disable-next-line typescript/no-explicit-any -- test-only — bypass private field
        (bot as any).botUserId = botUserId;
        // oxlint-disable-next-line typescript/no-explicit-any -- test-only — inject client mock
        (bot as any).client = {
          apiCall: vi.fn().mockResolvedValue({ ok: true }),
          reactions: {
            get: vi
              .fn()
              .mockResolvedValue({ message: { ts: "5555555555.000030" } }),
          },
        };
        return bot;
      };
      const marketing = pinnedBot(marketingAgent.id, MARKETING_BOT);
      const coding = pinnedBot(codingAgent.id, "UCODINGBOT");
      const binding = await ChatOpsChannelBindingModel.create({
        organizationId: marketingAgent.organizationId,
        provider: "slack",
        channelId: CHANNEL,
        workspaceId: "T12345",
        agentId: marketingAgent.id,
      });
      await ChatOpsChannelBindingModel.update(binding.id, {
        answerAllMessages: true,
      });

      const chatter = makeEventPayload(
        {},
        {
          type: "message",
          channel: CHANNEL,
          text: "just chatting",
          ts: "5555555555.000030",
        },
      );
      expect(
        await marketing.parseWebhookNotification(chatter, {}),
      ).not.toBeNull();
      expect(await coding.parseWebhookNotification(chatter, {})).toBeNull();
      for (const control of ["command", "reaction"]) {
        const mutePayload =
          control === "command"
            ? makeEventPayload({}, { ...chatter.event, text: "mute" })
            : makeEventPayload(
                {},
                {
                  type: "reaction_added",
                  reaction: "mute",
                  item: {
                    type: "message",
                    channel: CHANNEL,
                    ts: chatter.event.ts,
                  },
                },
              );
        expect(
          await marketing.parseWebhookNotification(mutePayload, {}),
        ).toBeNull();
        expect(
          await marketing.parseWebhookNotification(chatter, {}),
        ).toBeNull();
        expect(
          await marketing.parseWebhookNotification(
            makeEventPayload(
              {},
              {
                ...chatter.event,
                text: `<@${MARKETING_BOT}> resume`,
              },
            ),
            {},
          ),
        ).not.toBeNull();
        expect(
          await marketing.parseWebhookNotification(chatter, {}),
        ).not.toBeNull();
      }
    },
  );
});

describe("SlackProvider.parseWebhookNotification — thread mute controls", () => {
  function createStopProvider(apiCall = vi.fn().mockResolvedValue({})) {
    const provider = createProvider();
    const setStatus = vi.fn().mockResolvedValue({ ok: true });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — inject client mock
    (provider as any).client = {
      apiCall,
      assistant: { threads: { setStatus } },
    };
    return { provider, apiCall, setStatus };
  }

  test("Stop preserves auto-replies and moves the session out of processing", async () => {
    const { provider, apiCall } = createStopProvider();
    const channel = "C_STOP";
    const threadTs = "6666666666.000001";

    expect(
      await provider.parseWebhookNotification(
        makeEventPayload(
          {},
          { channel, text: "<@UBOT123> help me", thread_ts: threadTs },
        ),
        {},
      ),
    ).not.toBeNull();

    await provider.parseWebhookNotification(
      stopPayload({ channel, thread_ts: threadTs }),
      {},
    );

    // Slack leaves the session "processing" after Stop; moving it on is ours.
    expect(apiCall).toHaveBeenCalledWith("agents.sessions.setStatus", {
      channel_id: channel,
      thread_ts: threadTs,
      status: "active",
    });
    expect(
      await provider.parseWebhookNotification(
        makeEventPayload(
          {},
          {
            type: "message",
            channel,
            text: "are you still there?",
            ts: "6666666666.000002",
            thread_ts: threadTs,
          },
        ),
        {},
      ),
    ).not.toBeNull();
  });

  test("Stop aborts the thread's in-flight runs as stopped, not superseded", async () => {
    const { provider } = createStopProvider();
    const key = {
      provider: "slack" as const,
      channelId: "D_STOP",
      threadId: "6666666666.000010",
    };
    const run = chatOpsRunRegistry.register(key);
    const otherThread = chatOpsRunRegistry.register({
      ...key,
      threadId: "6666666666.000099",
    });
    try {
      await provider.parseWebhookNotification(
        stopPayload({ channel: key.channelId, thread_ts: key.threadId }),
        {},
      );
      expect(run.signal.aborted).toBe(true);
      expect(wasRunSuperseded(run.signal)).toBe(false);
      expect(otherThread.signal.aborted).toBe(false);
    } finally {
      run.unregister();
      otherThread.unregister();
    }
  });

  dbTest.for([false, true])(
    "a follow-up and foreground Stop leave a delegated runtime working without posting a cancellation (pinned: %s)",
    async (pinned, { makeOrganization, makeUser, makeAgent }) => {
      const organization = await makeOrganization();
      const user = await makeUser();
      const router = await makeAgent({ organizationId: organization.id });
      const worker = await makeAgent({ organizationId: organization.id });
      const provider = createProvider({
        pinnedAgentId: pinned ? router.id : undefined,
      });
      const channelId = "C_RUNTIME_FOLLOWUP";
      const threadId = "6666666666.000011";
      const binding = await ChatOpsChannelBindingModel.create({
        organizationId: organization.id,
        provider: "slack",
        channelId,
        agentId: router.id,
      });
      const context = await A2AContextModel.create({
        actorKind: "user",
        actorId: user.id,
      });
      const task = await A2ATaskModel.create({
        contextId: context.id,
        agentId: worker.id,
        state: "TASK_STATE_WORKING",
      });
      const target = {
        type: "chatops" as const,
        bindingId: binding.id,
        threadId,
        ...(pinned && { pinnedAgentId: router.id }),
      };
      await AgentRunModel.create({
        organizationId: organization.id,
        agentId: worker.id,
        actorKind: "user",
        actorId: user.id,
        actorUserId: user.id,
        taskId: task.id,
        workloadName: `followup-${task.id}`,
        backend: "kubernetes",
        runtimeScope: "test",
        completionTarget: target,
      });
      const postMessage = vi.fn().mockResolvedValue({ ok: true });
      Object.assign(provider, {
        client: {
          apiCall: vi.fn().mockResolvedValue({}),
          reactions: { get: vi.fn().mockResolvedValue({ ok: true }) },
          chat: { postMessage },
        },
      });
      const thread = {
        provider: "slack" as const,
        channelId,
        threadId,
        scope: provider.stateScope,
      };
      const foreground = chatOpsRunRegistry.register(thread);
      try {
        const followup = await provider.parseWebhookNotification(
          makeEventPayload(
            {},
            {
              channel: channelId,
              thread_ts: threadId,
              text: "<@UBOT123> How is it going?",
              ts: "6666666666.000012",
            },
          ),
          {},
        );
        expect(followup?.text).toContain("How is it going?");
        expect((await A2ATaskModel.findById(task.id))?.state).toBe(
          "TASK_STATE_WORKING",
        );
        await provider.parseWebhookNotification(
          stopPayload({ channel: channelId, thread_ts: threadId }),
          {},
        );
        expect(foreground.signal.aborted).toBe(true);
        expect((await A2ATaskModel.findById(task.id))?.state).toBe(
          "TASK_STATE_WORKING",
        );
        await A2ATaskModel.updateState(task.id, "TASK_STATE_COMPLETED");
        const { chatOpsManager } = await import("./chatops-manager");
        vi.spyOn(chatOpsManager, "getChatOpsProvider").mockReturnValue(
          provider,
        );
        const agentBots = (
          chatOpsManager as unknown as {
            slackAgentBots: Map<string, SlackProvider>;
          }
        ).slackAgentBots;
        if (pinned) agentBots.set(router.id, provider);
        try {
          await watchTaskCompletion({
            taskId: task.id,
            target,
            agentName: worker.name,
          });
        } finally {
          if (pinned) agentBots.delete(router.id);
        }
        expect(postMessage).toHaveBeenCalledOnce();
        expect(postMessage.mock.calls[0][0].text).toContain("Task finished.");
        expect(JSON.stringify(postMessage.mock.calls)).not.toContain(
          "Task was canceled",
        );
      } finally {
        foreground.unregister();
      }
    },
  );

  test("an app not yet on agent sessions falls back to assistant.threads.setStatus", async () => {
    const apiCall = vi.fn().mockRejectedValue(
      Object.assign(new Error("An API error occurred: not_agent_app"), {
        code: "slack_webapi_platform_error",
      }),
    );
    const { provider, setStatus } = createStopProvider(apiCall);

    await provider.setTypingStatus("C_LEGACY", "6666666666.000020");
    await provider.clearTypingStatus("C_LEGACY", "6666666666.000020");

    expect(setStatus).toHaveBeenNthCalledWith(1, {
      channel_id: "C_LEGACY",
      thread_ts: "6666666666.000020",
      status: "is thinking...",
    });
    expect(setStatus).toHaveBeenNthCalledWith(2, {
      channel_id: "C_LEGACY",
      thread_ts: "6666666666.000020",
      status: "",
    });
    // The rejection is remembered rather than retried on every status change.
    expect(apiCall).toHaveBeenCalledTimes(1);
  });

  test.each(["mute", ":mute:", ":shushing_face:", "<@UBOT123> mute"])(
    "%s mutes an active thread, cancels its run, and stays quiet until re-mentioned",
    async (text) => {
      const { provider } = createStopProvider();
      const channel = "C_MUTE_TEXT";
      const threadTs = "6666666666.000030";
      const message = (text: string) =>
        makeEventPayload(
          {},
          {
            type: "message",
            channel,
            text,
            thread_ts: threadTs,
          },
        );
      await provider.parseWebhookNotification(message("<@UBOT123> start"), {});
      const run = chatOpsRunRegistry.register({
        provider: "slack",
        channelId: channel,
        threadId: threadTs,
      });
      expect(
        await provider.parseWebhookNotification(message(text), {}),
      ).toBeNull();
      expect(run.signal.aborted).toBe(true);
      expect(
        await provider.parseWebhookNotification(message("follow up"), {}),
      ).toBeNull();
      expect(
        await provider.parseWebhookNotification(
          message("<@UBOT123> resume"),
          {},
        ),
      ).not.toBeNull();
      expect(
        await provider.parseWebhookNotification(message("follow up"), {}),
      ).not.toBeNull();
      run.unregister();
    },
  );

  test.each(["mute", "shushing_face"])(
    "%s reaction on a reply resolves the root and mutes it",
    async (reaction) => {
      const { provider } = createStopProvider();
      const threadTs = "6666666666.000040";
      const getReaction = vi.fn().mockResolvedValue({
        message: { ts: "6666666666.000041", thread_ts: threadTs },
      });
      // oxlint-disable-next-line typescript/no-explicit-any -- test-only — inject Slack boundary
      (provider as any).client.reactions = { get: getReaction };
      await provider.parseWebhookNotification(
        makeEventPayload({}, { thread_ts: threadTs }),
        {},
      );
      const result = await provider.parseWebhookNotification(
        makeEventPayload(
          {},
          {
            type: "reaction_added",
            reaction,
            item: {
              type: "message",
              channel: "C12345",
              ts: "6666666666.000041",
            },
          },
        ),
        {},
      );
      expect(result).toBeNull();
      expect(getReaction).toHaveBeenCalledWith({
        channel: "C12345",
        timestamp: "6666666666.000041",
      });
      expect(
        await provider.parseWebhookNotification(
          makeEventPayload(
            {},
            {
              type: "message",
              text: "follow up",
              thread_ts: threadTs,
            },
          ),
          {},
        ),
      ).toBeNull();
    },
  );

  test("a reaction on a tracked root mutes without a Slack lookup", async () => {
    const { provider } = createStopProvider();
    const threadTs = "6666666666.000050";
    await provider.parseWebhookNotification(
      makeEventPayload({}, { thread_ts: threadTs }),
      {},
    );
    await provider.parseWebhookNotification(
      makeEventPayload(
        {},
        {
          type: "reaction_added",
          reaction: "mute",
          item: { type: "message", channel: "C12345", ts: threadTs },
        },
      ),
      {},
    );
    expect(
      await provider.parseWebhookNotification(
        makeEventPayload(
          {},
          {
            type: "message",
            text: "follow up",
            thread_ts: threadTs,
          },
        ),
        {},
      ),
    ).toBeNull();
  });

  test.each([
    { reaction: "thumbsup", user: "U_SENDER" },
    { reaction: "mute", user: "UBOT123" },
  ])(
    "unrelated and self reactions leave activation intact: %j",
    async (event) => {
      const { provider } = createStopProvider();
      const threadTs = "6666666666.000060";
      await provider.parseWebhookNotification(
        makeEventPayload({}, { thread_ts: threadTs }),
        {},
      );
      await provider.parseWebhookNotification(
        makeEventPayload(
          {},
          {
            type: "reaction_added",
            ...event,
            item: { type: "message", channel: "C12345", ts: threadTs },
          },
        ),
        {},
      );
      expect(
        await provider.parseWebhookNotification(
          makeEventPayload(
            {},
            {
              type: "message",
              text: "follow up",
              thread_ts: threadTs,
            },
          ),
          {},
        ),
      ).not.toBeNull();
    },
  );
});

function stopPayload(event: { channel: string; thread_ts: string }) {
  return {
    type: "event_callback",
    team_id: "T12345",
    event: {
      type: "agent_session_stopped",
      user: "U_SENDER",
      event_ts: "6666666666.999999",
      streaming_message_ts: [],
      ...event,
    },
  };
}

// =============================================================================
// sendReply
// =============================================================================

describe("SlackProvider.postGeneratedImages", () => {
  test("uploads the images a run drew into the sender's thread, in one message", async () => {
    const provider = createProvider();
    const uploadV2 = vi.fn().mockResolvedValue({ ok: true });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = { files: { uploadV2 } };
    const image = (name: string) => ({
      fileId: `file-${name}`,
      organizationId: "org-1",
      userId: "user-1",
      filename: `${name}.png`,
      mimeType: "image/png",
      data: Buffer.from(name),
    });

    await provider.postGeneratedImages({
      originalMessage: {
        messageId: "1234567890.123456",
        channelId: "C12345",
        workspaceId: "T12345",
        threadId: "1111111111.000000",
        senderId: "U_SENDER",
        senderName: "Test User",
        text: "draw two bananas",
        rawText: "draw two bananas",
        timestamp: new Date(),
        isThreadReply: false,
      },
      images: [image("one"), image("two")],
    });

    expect(uploadV2).toHaveBeenCalledExactlyOnceWith({
      channel_id: "C12345",
      thread_ts: "1111111111.000000",
      file_uploads: [
        { file: Buffer.from("one"), filename: "one.png" },
        { file: Buffer.from("two"), filename: "two.png" },
      ],
    });
  });
});

describe("SlackProvider.postRunFiles", () => {
  test("uploads the files a run saved into the sender's thread, in one message", async () => {
    const provider = createProvider();
    const uploadV2 = vi.fn().mockResolvedValue({ ok: true });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = { files: { uploadV2 } };

    await provider.postRunFiles({
      originalMessage: {
        messageId: "1234567890.123456",
        channelId: "C12345",
        workspaceId: "T12345",
        threadId: "1111111111.000000",
        senderId: "U_SENDER",
        senderName: "Test User",
        text: "build an HTML report and send it here",
        rawText: "build an HTML report and send it here",
        timestamp: new Date(),
        isThreadReply: false,
      },
      files: [
        {
          filename: "report.html",
          mimeType: "text/html",
          data: Buffer.from("<h1>Report</h1>"),
        },
        {
          filename: "data.csv",
          mimeType: "text/csv",
          data: Buffer.from("a,b"),
        },
      ],
    });

    expect(uploadV2).toHaveBeenCalledExactlyOnceWith({
      channel_id: "C12345",
      thread_ts: "1111111111.000000",
      file_uploads: [
        { file: Buffer.from("<h1>Report</h1>"), filename: "report.html" },
        { file: Buffer.from("a,b"), filename: "data.csv" },
      ],
    });
  });
});

describe("SlackProvider.postReplyImages", () => {
  const originalMessage = {
    messageId: "1234567890.123456",
    channelId: "C12345",
    workspaceId: "T12345",
    threadId: "1111111111.000000",
    senderId: "U_SENDER",
    senderName: "Test User",
    text: "hello",
    rawText: "hello",
    timestamp: new Date(),
    isThreadReply: false,
  };

  test("shows the reply's linked images as image blocks in its thread", async () => {
    const provider = createProvider();
    const postMessage = vi.fn().mockResolvedValue({ ts: "2.0" });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = { chat: { postMessage } };

    await provider.postReplyImages({
      originalMessage,
      text: "Here is your label:\n\n![Shipping barcode](https://barcodes.example/128/ABC.png)\n\nAnd ![](https://charts.example/c.png)",
    });

    expect(postMessage).toHaveBeenCalledExactlyOnceWith({
      channel: "C12345",
      thread_ts: "1111111111.000000",
      text: "Shipping barcode, Image",
      blocks: [
        {
          type: "image",
          image_url: "https://barcodes.example/128/ABC.png",
          alt_text: "Shipping barcode",
        },
        {
          type: "image",
          image_url: "https://charts.example/c.png",
          alt_text: "Image",
        },
      ],
      unfurl_links: false,
      unfurl_media: false,
    });
  });

  test("posts nothing for a reply without images", async () => {
    const provider = createProvider();
    const postMessage = vi.fn();
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = { chat: { postMessage } };
    await provider.postReplyImages({
      originalMessage,
      text: "A [link](https://example.com/a.png) is not an image.",
    });
    expect(postMessage).not.toHaveBeenCalled();
  });

  test("when Slack refuses one image, still shows the others", async () => {
    const provider = createProvider();
    const postMessage = vi.fn(
      async (args: { blocks: { image_url: string }[] }) => {
        if (args.blocks.some((block) => block.image_url.includes("private"))) {
          throw new Error("invalid_blocks: downloading image failed");
        }
        return { ts: "2.0" };
      },
    );
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = { chat: { postMessage } };

    await provider.postReplyImages({
      originalMessage,
      text: "![a](https://example.com/a.png) ![b](https://private.example/b.png) ![c](https://example.com/c.png)",
    });

    const shown = postMessage.mock.settledResults
      .map((result, index) => ({
        result,
        args: postMessage.mock.calls[index][0],
      }))
      .filter(({ result }) => result.type === "fulfilled")
      .flatMap(({ args }) => args.blocks.map((block) => block.image_url));
    // One attempt with all three, then each alone; the refused one is skipped.
    expect(postMessage).toHaveBeenCalledTimes(4);
    expect(shown).toEqual([
      "https://example.com/a.png",
      "https://example.com/c.png",
    ]);
  });
});

describe("SlackProvider.sendReply", () => {
  test("sends native markdown blocks and includes footer in fallback text", async () => {
    const provider = createProvider();
    const postMessage = vi.fn().mockResolvedValue({ ts: "2222222222.000000" });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = {
      reactions: { get: vi.fn().mockResolvedValue({ ok: true }) },
      chat: { postMessage },
    };

    const result = await provider.sendReply({
      originalMessage: {
        messageId: "1234567890.123456",
        channelId: "C12345",
        workspaceId: "T12345",
        threadId: "1111111111.000000",
        senderId: "U_SENDER",
        senderName: "Test User",
        text: "hello",
        rawText: "hello",
        timestamp: new Date(),
        isThreadReply: false,
      },
      text: "# Heading\n\n- [x] Done\n| A | B |",
      footer: "Footer text",
    });

    expect(result).toBe("2222222222.000000");
    expect(postMessage).toHaveBeenCalledWith({
      channel: "C12345",
      text: "# Heading\n\n- [x] Done\n| A | B |\n\nFooter text",
      blocks: [
        {
          type: "markdown",
          text: "# Heading\n\n- [x] Done\n| A | B |",
        },
        {
          type: "context",
          elements: [
            {
              type: "plain_text",
              text: "Footer text",
              emoji: true,
            },
          ],
        },
      ],
      thread_ts: "1111111111.000000",
    });
  });

  test("delimits bare PR URLs without changing existing links or code", async () => {
    const provider = createProvider();
    const postMessage = vi.fn().mockResolvedValue({ ts: "2222222222.000000" });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only Slack network boundary
    (provider as any).client = {
      reactions: { get: vi.fn().mockResolvedValue({ ok: true }) },
      chat: { postMessage },
    };
    const url = "https://github.com/example/project/pull/42";
    const unchanged = `Inline ${url} stays inline.\n[PR](${url})\n<${url}>\n\`${url}\`\n\`\`\`sh\ncurl ${url}\n\`\`\``;
    await provider.sendReply({
      originalMessage: {
        messageId: "1234567890.123456",
        channelId: "C12345",
        workspaceId: "T12345",
        threadId: "1111111111.000000",
        senderId: "U_SENDER",
        senderName: "Test User",
        text: "hello",
        rawText: "hello",
        timestamp: new Date(),
        isThreadReply: true,
      },
      text: `PR: ${url}\nNext: review.\nReport: ${url}.\n${unchanged}`,
    });
    expect(postMessage.mock.calls[0][0].blocks[0].text).toBe(
      `PR: <${url}>\nNext: review.\nReport: <${url}>.\n${unchanged}`,
    );
  });

  test("renders the conversation link and hint beneath the answer above the footer", async () => {
    const provider = createProvider();
    const postMessage = vi.fn().mockResolvedValue({ ts: "2222222222.000000" });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = {
      reactions: { get: vi.fn().mockResolvedValue({ ok: true }) },
      chat: { postMessage },
    };

    await provider.sendReply({
      originalMessage: {
        messageId: "1234567890.123456",
        channelId: "C12345",
        workspaceId: "T12345",
        threadId: "1111111111.000000",
        senderId: "U_SENDER",
        senderName: "Test User",
        text: "hello",
        rawText: "hello",
        timestamp: new Date(),
        isThreadReply: false,
      },
      text: "hi there",
      footer: "🤖 Agent",
      hint: "Started a new conversation",
      conversationUrl: "https://example.test/chat/runs/session-id",
    });

    const { blocks } = postMessage.mock.calls[0][0];
    expect(blocks).toEqual([
      { type: "markdown", text: "hi there" },
      {
        type: "context",
        elements: [
          {
            type: "mrkdwn",
            text: "<https://example.test/chat/runs/session-id|Open conversation>",
          },
        ],
      },
      {
        type: "context",
        elements: [
          {
            type: "plain_text",
            text: "Started a new conversation",
            emoji: true,
          },
        ],
      },
      {
        type: "context",
        elements: [{ type: "plain_text", text: "🤖 Agent", emoji: true }],
      },
    ]);
  });

  test("a bot pinned to an agent leaves its name out of the footer", async () => {
    const provider = new SlackProvider(
      {
        enabled: true,
        botToken: "xoxb-pinned",
        signingSecret: SIGNING_SECRET,
        appId: "A_PINNED",
      },
      { pinnedAgentId: "11111111-1111-4111-8111-111111111111" },
    );
    const postMessage = vi.fn().mockResolvedValue({ ts: "2222222222.000000" });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = {
      reactions: { get: vi.fn().mockResolvedValue({ ok: true }) },
      chat: { postMessage },
    };
    const reply = (footer: string) =>
      provider.sendReply({
        originalMessage: {
          messageId: "1234567890.123456",
          channelId: "C12345",
          workspaceId: "T12345",
          threadId: "1111111111.000000",
          senderId: "U_SENDER",
          senderName: "Test User",
          text: "hello",
          rawText: "hello",
          timestamp: new Date(),
          isThreadReply: false,
        },
        text: "Filed it.\n\n🤖 Agent",
        footer,
      });

    await reply("🤖 Agent");
    await reply("🤖 Agent · conversation started by Ann");

    expect(postMessage.mock.calls[0][0].blocks).toEqual([
      { type: "markdown", text: "Filed it." },
    ]);
    expect(postMessage.mock.calls[1][0].blocks).toEqual([
      { type: "markdown", text: "Filed it." },
      {
        type: "context",
        elements: [
          {
            type: "plain_text",
            text: "conversation started by Ann",
            emoji: true,
          },
        ],
      },
    ]);
  });

  test("renders one branding line when the model signed off with the footer itself", async () => {
    const provider = createProvider();
    const postMessage = vi.fn().mockResolvedValue({ ts: "2222222222.000000" });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = {
      reactions: { get: vi.fn().mockResolvedValue({ ok: true }) },
      chat: { postMessage },
    };

    await provider.sendReply({
      originalMessage: {
        messageId: "1234567890.123456",
        channelId: "C12345",
        workspaceId: "T12345",
        threadId: "1111111111.000000",
        senderId: "U_SENDER",
        senderName: "Test User",
        text: "hello",
        rawText: "hello",
        timestamp: new Date(),
        isThreadReply: false,
      },
      // The model copied the footer off an earlier bot reply in the thread.
      text: "Here you go.\n\n🤖 Agent",
      footer: "🤖 Agent",
      hint: "Started a new conversation",
    });

    const { blocks, text } = postMessage.mock.calls[0][0];
    expect(blocks).toEqual([
      { type: "markdown", text: "Here you go." },
      {
        type: "context",
        elements: [
          {
            type: "plain_text",
            text: "Started a new conversation",
            emoji: true,
          },
        ],
      },
      {
        type: "context",
        elements: [{ type: "plain_text", text: "🤖 Agent", emoji: true }],
      },
    ]);
    // The notification fallback carries the branding once too.
    expect(text).toBe("Here you go.\n\n🤖 Agent");
  });

  test.each([
    // Slack stores emoji in colon notation, so the footer the model is replayed
    // — and copies — is spelled ":robot_face:", not "🤖".
    ["shortcode on its own line", "Here you go.\n\n:robot_face: Agent"],
    ["run onto the last sentence", "Here you go. 🤖 Agent"],
    ["both at once", "Here you go. :robot_face: Agent\n\n:robot_face: Agent"],
  ])(
    "renders one branding line when the model signed off with %s",
    async (_shape, replyText) => {
      const provider = createProvider();
      const postMessage = vi
        .fn()
        .mockResolvedValue({ ts: "2222222222.000000" });
      // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
      (provider as any).client = {
        reactions: { get: vi.fn().mockResolvedValue({ ok: true }) },
        chat: { postMessage },
      };

      await provider.sendReply({
        originalMessage: {
          messageId: "1234567890.123456",
          channelId: "C12345",
          workspaceId: "T12345",
          threadId: "1111111111.000000",
          senderId: "U_SENDER",
          senderName: "Test User",
          text: "hello",
          rawText: "hello",
          timestamp: new Date(),
          isThreadReply: false,
        },
        text: replyText,
        footer: "🤖 Agent",
      });

      const { blocks, text } = postMessage.mock.calls[0][0];
      expect(blocks).toEqual([
        { type: "markdown", text: "Here you go." },
        {
          type: "context",
          elements: [{ type: "plain_text", text: "🤖 Agent", emoji: true }],
        },
      ]);
      expect(text).toBe("Here you go.\n\n🤖 Agent");
    },
  );

  test("posts the footer alone when the reply was nothing but an echoed footer", async () => {
    const provider = createProvider();
    const postMessage = vi.fn().mockResolvedValue({ ts: "2222222222.000000" });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = {
      reactions: { get: vi.fn().mockResolvedValue({ ok: true }) },
      chat: { postMessage },
    };

    await provider.sendReply({
      originalMessage: {
        messageId: "1234567890.123456",
        channelId: "C12345",
        workspaceId: "T12345",
        threadId: "1111111111.000000",
        senderId: "U_SENDER",
        senderName: "Test User",
        text: "hello",
        rawText: "hello",
        timestamp: new Date(),
        isThreadReply: false,
      },
      text: "🤖 Agent",
      footer: "🤖 Agent",
    });

    // Slack rejects an empty `markdown` block, so the body block is dropped
    // rather than posted blank.
    const { blocks, text } = postMessage.mock.calls[0][0];
    expect(blocks).toEqual([
      {
        type: "context",
        elements: [{ type: "plain_text", text: "🤖 Agent", emoji: true }],
      },
    ]);
    expect(text).toBe("🤖 Agent");
  });

  test("splits into thread follow-ups when markdown expansion would exceed Slack's 50-block cap", async () => {
    const provider = createProvider();
    const postMessage = vi
      .fn()
      .mockResolvedValueOnce({ ts: "1000.000001" })
      .mockResolvedValueOnce({ ts: "1000.000002" })
      .mockResolvedValueOnce({ ts: "1000.000003" })
      .mockResolvedValueOnce({ ts: "1000.000004" });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = {
      reactions: { get: vi.fn().mockResolvedValue({ ok: true }) },
      chat: { postMessage },
    };

    // Mirrors the actual repro from prod logs: 1 H1 + 55 sections of
    // (H2 heading + 5-row table). Slack expands the markdown block into one
    // Block Kit block per heading and one per table → 1 + 55*2 = 111 expanded
    // blocks, which exceeds Slack's 50-per-message cap.
    const section = (n: number) =>
      `## Table ${n}\n| A | B | C |\n|---|---|---|\n| 1 | 2 | 3 |\n| 4 | 5 | 6 |\n| 7 | 8 | 9 |`;
    const text = `# 55 Markdown Tables\n\n${Array.from({ length: 55 }, (_, i) =>
      section(i + 1),
    ).join("\n\n")}`;

    const result = await provider.sendReply({
      originalMessage: {
        messageId: "9999999999.000000",
        channelId: "C12345",
        workspaceId: "T12345",
        threadId: "1111111111.000000",
        senderId: "U_SENDER",
        senderName: "Test User",
        text: "give me 55 tables",
        rawText: "give me 55 tables",
        timestamp: new Date(),
        isThreadReply: false,
      },
      text,
      footer: "🤖 Agent",
    });

    // First message's ts is returned to callers.
    expect(result).toBe("1000.000001");

    // Must have split into at least 2 messages (single message would expand
    // to 111+ blocks server-side and Slack would reject with invalid_blocks).
    const callCount = postMessage.mock.calls.length;
    expect(callCount).toBeGreaterThanOrEqual(2);

    // All messages thread under the original thread.
    for (const [args] of postMessage.mock.calls) {
      expect(args.thread_ts).toBe("1111111111.000000");
      expect(args.channel).toBe("C12345");
    }

    // Non-final messages carry a "continued in a message below" context block.
    for (let i = 0; i < callCount - 1; i++) {
      const args = postMessage.mock.calls[i][0];
      const lastBlock = args.blocks[args.blocks.length - 1];
      expect(lastBlock).toEqual({
        type: "context",
        elements: [
          {
            type: "plain_text",
            text: "continued in a message below",
            emoji: true,
          },
        ],
      });
    }

    // Final message carries the agent footer.
    const finalArgs = postMessage.mock.calls[callCount - 1][0];
    const finalFooter = finalArgs.blocks[finalArgs.blocks.length - 1];
    expect(finalFooter).toEqual({
      type: "context",
      elements: [{ type: "plain_text", text: "🤖 Agent", emoji: true }],
    });

    // Every section's heading should appear exactly once across the split
    // messages — no content lost, no duplication.
    const allMarkdownText = postMessage.mock.calls
      .flatMap(([args]) => args.blocks)
      .filter((b: { type: string }) => b.type === "markdown")
      .map((b: { text: string }) => b.text)
      .join("\n\n");
    for (let i = 1; i <= 55; i++) {
      const occurrences = allMarkdownText.split(`## Table ${i}\n`).length - 1;
      expect(occurrences).toBe(1);
    }
  });

  test("all chunks thread under the source when the thread id is missing", async () => {
    const provider = createProvider();
    const postMessage = vi
      .fn()
      .mockResolvedValueOnce({ ts: "2000.000001" })
      .mockResolvedValueOnce({ ts: "2000.000002" })
      .mockResolvedValueOnce({ ts: "2000.000003" });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = {
      reactions: { get: vi.fn().mockResolvedValue({ ok: true }) },
      chat: { postMessage },
    };

    const section = (n: number) =>
      `## Table ${n}\n| A | B |\n|---|---|\n| 1 | 2 |`;
    const text = Array.from({ length: 55 }, (_, i) => section(i + 1)).join(
      "\n\n",
    );

    await provider.sendReply({
      originalMessage: {
        messageId: "9999999999.000000",
        channelId: "C12345",
        workspaceId: "T12345",
        senderId: "U_SENDER",
        senderName: "Test User",
        text: "long reply",
        rawText: "long reply",
        timestamp: new Date(),
        isThreadReply: false,
      },
      text,
    });

    expect(postMessage.mock.calls.length).toBeGreaterThanOrEqual(2);
    const firstArgs = postMessage.mock.calls[0][0];
    const secondArgs = postMessage.mock.calls[1][0];

    expect(firstArgs.thread_ts).toBe("9999999999.000000");
    expect(secondArgs.thread_ts).toBe("9999999999.000000");
  });

  test("truncates the text fallback for large replies to avoid msg_too_large", async () => {
    const provider = createProvider();
    const postMessage = vi.fn().mockResolvedValue({ ts: "3333333333.000000" });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = {
      reactions: { get: vi.fn().mockResolvedValue({ ok: true }) },
      chat: { postMessage },
    };

    // 8,000 chars in a single paragraph → one chunk (under the 12k block cap),
    // so the rendered markdown block carries the full text but the notification
    // `text` fallback must be bounded.
    const text = "A ".repeat(4000);
    expect(text.length).toBe(8000);

    await provider.sendReply({
      originalMessage: {
        messageId: "9999999999.000000",
        channelId: "C12345",
        workspaceId: "T12345",
        threadId: "1111111111.000000",
        senderId: "U_SENDER",
        senderName: "Test User",
        text: "long single paragraph",
        rawText: "long single paragraph",
        timestamp: new Date(),
        isThreadReply: false,
      },
      text,
    });

    const args = postMessage.mock.calls[0][0];
    // Fallback text is bounded well below Slack's text-length limit.
    expect(args.text.length).toBeLessThanOrEqual(3000);
    // Rendered content (the markdown block) is NOT truncated.
    expect(args.blocks[0].text).toBe(text);
  });
});

// =============================================================================
// addApprovalRequestForm
// =============================================================================

describe("SlackProvider.addApprovalRequestForm", () => {
  test("embeds only a slimmed-down original message in the button value (msg_too_large guard)", async () => {
    const provider = createProvider();
    const postMessage = vi.fn().mockResolvedValue({ ts: "4444444444.000000" });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = { chat: { postMessage } };

    await provider.addApprovalRequestForm({
      channelId: "C1",
      threadId: "T1",
      approvalId: "appr-1",
      taskId: "task-1",
      toolName: "dangerous_tool",
      originalMessage: {
        messageId: "1234567890.123456",
        channelId: "C1",
        workspaceId: "W1",
        threadId: "T1",
        senderId: "U_SENDER",
        senderEmail: "user@example.com",
        senderName: "Test User",
        text: "x".repeat(100_000),
        rawText: "x".repeat(100_000),
        timestamp: new Date(),
        isThreadReply: false,
      },
    });

    const callArgs = postMessage.mock.calls[0][0];
    const actionsBlock = callArgs.blocks.find(
      (b: { type: string }) => b.type === "actions",
    );
    expect(actionsBlock).toBeDefined();
    expect(actionsBlock.elements.length).toBeGreaterThan(0);

    for (const btn of actionsBlock.elements) {
      const parsed = JSON.parse(btn.value);
      expect(parsed.originalMessage.text).toBeUndefined();
      expect(parsed.originalMessage.rawText).toBeUndefined();
      expect(parsed.originalMessage.attachments).toBeUndefined();
      expect(parsed.originalMessage.senderEmail).toBe("user@example.com");
      expect(parsed.originalMessage.channelId).toBe("C1");
      expect(parsed.originalMessage.threadId).toBe("T1");
      expect(btn.value.length).toBeLessThan(2000);
    }
  });

  test("asks for approval of the tool, with arguments behind a View arguments button", async () => {
    const provider = createProvider();
    const postMessage = vi.fn().mockResolvedValue({ ts: "4444444444.000000" });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = { chat: { postMessage } };

    await provider.addApprovalRequestForm({
      ...approvalFormOptions(),
      toolName: "github__create_issue",
      toolArgs: { repo: "octo/repo", title: "Bug" },
    });

    const { blocks } = postMessage.mock.calls[0][0];
    expect(blocks).toHaveLength(2);
    expect(blocks[0].text.text).toBe(
      "*Approval required*\n`github__create_issue`\nReview this tool call before it can continue.",
    );
    // The arguments are not in the message.
    expect(JSON.stringify(blocks[0])).not.toContain("octo/repo");
    const buttons = blocks[1].elements;
    expect(
      buttons.map((b: { text: { text: string }; style?: string }) => [
        b.text.text,
        b.style,
      ]),
    ).toEqual([
      ["Approve", "primary"],
      ["Deny", "danger"],
      ["View arguments", undefined],
    ]);
    expect(JSON.parse(buttons[1].value).approved).toBe(false);
  });

  test("lists what approving also accepts as escaped text", async () => {
    const provider = createProvider();
    const postMessage = vi.fn().mockResolvedValue({ ts: "4444444444.000000" });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = { chat: { postMessage } };

    await provider.addApprovalRequestForm({
      ...approvalFormOptions(),
      toolName: "send_email",
      alsoAccepts: ["readers <!channel>"],
    });

    const { blocks } = postMessage.mock.calls[0][0];
    expect(blocks[1].text.text).toBe(
      "Approving also accepts:\n- readers &lt;!channel&gt;",
    );
  });

  test("escapes review text that closes its code fence", async () => {
    const provider = createProvider();
    const postMessage = vi.fn().mockResolvedValue({ ts: "4444444444.000000" });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = { chat: { postMessage } };

    await provider.addApprovalRequestForm({
      ...approvalFormOptions(),
      toolName: "archestra__execute_remedy_plan",
      reviewText: "```\n<!channel>",
    });

    const { blocks } = postMessage.mock.calls[0][0];
    expect(blocks[0].text.text).not.toContain("<!channel>");
  });

  test("omits View arguments when there are no arguments", async () => {
    const provider = createProvider();
    const postMessage = vi.fn().mockResolvedValue({ ts: "4444444444.000000" });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = { chat: { postMessage } };

    await provider.addApprovalRequestForm({
      ...approvalFormOptions(),
      toolArgs: {},
    });

    const { blocks } = postMessage.mock.calls[0][0];
    expect(
      blocks[1].elements.map((b: { text: { text: string } }) => b.text.text),
    ).toEqual(["Approve", "Deny"]);
  });

  test("shows a review without a structured tool as its text, without View arguments", async () => {
    const provider = createProvider();
    const postMessage = vi.fn().mockResolvedValue({ ts: "4444444444.000000" });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = { chat: { postMessage } };

    await provider.addApprovalRequestForm({
      ...approvalFormOptions(),
      toolName: "execute_remedy_plan",
      toolArgs: { plan: "narrow" },
      reviewText: "Allow sending to #general?",
    });

    const { blocks } = postMessage.mock.calls[0][0];
    expect(blocks[0].text.text).toBe(
      "*Approval required*\n```\nAllow sending to #general?\n```\nReview this tool call before it can continue.",
    );
    expect(
      blocks[1].elements.map((b: { text: { text: string } }) => b.text.text),
    ).toEqual(["Approve", "Deny"]);
  });
});

// =============================================================================
// View arguments
// =============================================================================

describe("SlackProvider View arguments", () => {
  async function postForm(provider: SlackProvider, toolArgs: object) {
    const postMessage = vi.fn().mockResolvedValue({ ts: "4444444444.000000" });
    const open = vi.fn().mockResolvedValue({ ok: true });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = { chat: { postMessage }, views: { open } };
    await provider.addApprovalRequestForm({
      ...approvalFormOptions(),
      toolName: "context7__query-docs",
      toolArgs: toolArgs as Record<string, unknown>,
    });
    const button = postMessage.mock.calls[0][0].blocks[1].elements[2];
    return { button, open };
  }

  function clickPayload(button: { action_id: string; value: string }) {
    return {
      type: "block_actions",
      trigger_id: "trigger-1",
      actions: [{ action_id: button.action_id, value: button.value }],
      channel: { id: "C1" },
      team: { id: "W1" },
      user: { id: "U2", name: "Approver" },
      message: { ts: "9.9", thread_ts: "T1" },
    };
  }

  test("opens the stored arguments in a modal, not as a decision", async () => {
    const provider = createProvider();
    const handleInteractiveApprovalDecision = vi.fn();
    const handleInteractiveSelection = vi.fn();
    provider.setEventHandler({
      handleInteractiveApprovalDecision,
      handleInteractiveSelection,
    } as unknown as Parameters<SlackProvider["setEventHandler"]>[0]);
    // Larger than a button value may hold, so only the cache can carry it.
    const query = "q".repeat(3000);
    const { button, open } = await postForm(provider, {
      libraryId: "/vercel/next.js",
      query,
    });
    expect(button.value.length).toBeLessThan(100);

    await provider.handleInteractivePayload(clickPayload(button));

    expect(handleInteractiveApprovalDecision).not.toHaveBeenCalled();
    expect(handleInteractiveSelection).not.toHaveBeenCalled();
    expect(open).toHaveBeenCalledTimes(1);
    const { trigger_id, view } = open.mock.calls[0][0];
    expect(trigger_id).toBe("trigger-1");
    expect(view.type).toBe("modal");
    expect(view.title.text).toBe("Arguments");
    expect(view.close.text).toBe("Close");
    expect(view.submit).toBeUndefined();
    expect(view.blocks[0].text.text).toBe("`context7__query-docs`");
    const argsText: string = view.blocks[1].text.text;
    expect(argsText.startsWith("```\n{\n")).toBe(true);
    expect(argsText).toContain('"libraryId": "/vercel/next.js"');
    expect(argsText).toContain("… (truncated)");
    expect(argsText.length).toBeLessThanOrEqual(3000);
  });

  test("says the arguments are gone once the cache entry expired", async () => {
    const provider = createProvider();
    const { button, open } = await postForm(provider, { a: 1 });
    await cacheManager.delete(
      `${CacheKey.SlackApprovalArguments}-${button.value}`,
    );

    await provider.handleInteractivePayload(clickPayload(button));

    expect(open.mock.calls[0][0].view.blocks[0].text.text).toBe(
      "These arguments are no longer available.",
    );
  });
});

// =============================================================================
// updateApprovalRequest
// =============================================================================

describe("SlackProvider.updateApprovalRequest", () => {
  test.each([
    [
      true,
      "U9",
      "`context7__query-docs`: :white_check_mark: Approved by <@U9>",
    ],
    [false, "U9", "`context7__query-docs`: :x: Denied by <@U9>"],
    [false, undefined, "`context7__query-docs`: :x: Denied"],
  ])("approved=%s decidedBy=%s", async (approved, decidedByUserId, text) => {
    const provider = createProvider();
    const update = vi.fn().mockResolvedValue({ ok: true });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = { chat: { update } };

    await provider.updateApprovalRequest({
      channelId: "C1",
      messageKey: "9.9",
      toolName: "context7__query-docs",
      approved,
      decidedByUserId,
    });

    expect(update.mock.calls[0][0].blocks).toEqual([
      { type: "section", text: { type: "mrkdwn", text } },
    ]);
  });
});

function approvalFormOptions() {
  return {
    channelId: "C1",
    threadId: "T1",
    approvalId: "appr-1",
    taskId: "task-1",
    toolName: "dangerous_tool",
    originalMessage: {
      messageId: "1234567890.123456",
      channelId: "C1",
      workspaceId: "W1",
      threadId: "T1",
      senderId: "U_SENDER",
      senderEmail: "user@example.com",
      senderName: "Test User",
      text: "do it",
      rawText: "do it",
      timestamp: new Date(),
      isThreadReply: false,
    },
  };
}

// =============================================================================
// parseApprovalPayload
// =============================================================================

describe("SlackProvider.parseApprovalPayload", () => {
  test("reconstructs the original message from a slimmed button value, preserving sender email", () => {
    const provider = createProvider();

    const value = JSON.stringify({
      taskId: "task-1",
      approvalId: "appr-1",
      toolName: "dangerous_tool",
      approved: true,
      originalMessage: {
        channelId: "C1",
        threadId: "T1",
        senderEmail: "user@example.com",
      },
    });

    const decision = provider.parseApprovalPayload({
      type: "block_actions",
      actions: [{ action_id: "approval_decision_appr-1_approve", value }],
      channel: { id: "C1" },
      team: { id: "W1" },
      user: { id: "U2", name: "Approver" },
      message: { ts: "9.9", thread_ts: "T1" },
      response_url: "https://hooks.slack.test/x",
    });

    expect(decision).not.toBeNull();
    expect(decision?.originalMessage.senderEmail).toBe("user@example.com");
    expect(decision?.originalMessage.channelId).toBe("C1");
    expect(decision?.originalMessage.threadId).toBe("T1");
    expect(decision?.approved).toBe(true);
    expect(decision?.taskId).toBe("task-1");
  });

  test("still parses a legacy full-message button value", () => {
    const provider = createProvider();

    const value = JSON.stringify({
      taskId: "task-1",
      approvalId: "appr-1",
      toolName: "dangerous_tool",
      approved: true,
      originalMessage: {
        messageId: "1234567890.123456",
        channelId: "C1",
        workspaceId: "W1",
        threadId: "T1",
        senderId: "U_SENDER",
        senderEmail: "legacy@example.com",
        senderName: "Legacy User",
        text: "do the thing",
        rawText: "do the thing",
        timestamp: new Date(),
        isThreadReply: false,
      },
    });

    const decision = provider.parseApprovalPayload({
      type: "block_actions",
      actions: [{ action_id: "approval_decision_appr-1_approve", value }],
      channel: { id: "C1" },
      team: { id: "W1" },
      user: { id: "U2", name: "Approver" },
      message: { ts: "9.9", thread_ts: "T1" },
      response_url: "https://hooks.slack.test/x",
    });

    expect(decision).not.toBeNull();
    expect(decision?.originalMessage.senderEmail).toBe("legacy@example.com");
  });
});

// =============================================================================
// sendAgentSelectionCard
// =============================================================================

describe("SlackProvider.sendAgentSelectionCard", () => {
  test("uses shared Slack command names in the welcome card", async () => {
    const provider = createProvider();
    const postEphemeral = vi.fn().mockResolvedValue({ ok: true });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = {
      chat: { postEphemeral },
    };

    await provider.sendAgentSelectionCard({
      message: {
        messageId: "1234567890.123456",
        channelId: "C12345",
        workspaceId: "T12345",
        senderId: "U_SENDER",
        senderName: "Test User",
        text: "hello",
        rawText: "hello",
        timestamp: new Date(),
        isThreadReply: false,
      },
      agents: [{ id: "agent-1", name: "Sales" }],
      isWelcome: true,
    });

    const callArgs = postEphemeral.mock.calls[0][0];
    expect(JSON.stringify(callArgs.blocks)).toContain(
      SLACK_SLASH_COMMANDS.SELECT_AGENT,
    );
    expect(JSON.stringify(callArgs.blocks)).toContain(
      SLACK_SLASH_COMMANDS.STATUS,
    );
    expect(JSON.stringify(callArgs.blocks)).toContain(
      SLACK_SLASH_COMMANDS.HELP,
    );
  });

  test("keeps the agent picker within Slack's option limits", async () => {
    const provider = createProvider();
    const postEphemeral = vi.fn().mockResolvedValue({ ok: true });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = { chat: { postEphemeral } };

    await provider.sendAgentSelectionCard({
      message: {
        messageId: "1234567890.123456",
        channelId: "C12345",
        workspaceId: "T12345",
        senderId: "U_SENDER",
        senderName: "Test User",
        text: "",
        rawText: "",
        timestamp: new Date(),
        isThreadReply: false,
      },
      agents: Array.from({ length: 150 }, (_, index) => ({
        id: `agent-${index}`,
        name: `${"Agent ".repeat(20)}${index}`,
      })),
      isWelcome: false,
    });

    const select = postEphemeral.mock.calls[0][0].blocks
      .flatMap((block: { elements?: unknown[] }) => block.elements ?? [])
      .find((element: { type: string }) => element.type === "static_select");
    expect(select.options).toHaveLength(100);
    for (const option of select.options) {
      expect(option.text.text.length).toBeLessThanOrEqual(75);
    }
  });
});

// =============================================================================
// parseInteractivePayload
// =============================================================================

describe("SlackProvider.parseInteractivePayload", () => {
  test("valid block_actions with select_agent dropdown returns agent ID and context", () => {
    const provider = createProvider();

    const result = provider.parseInteractivePayload({
      type: "block_actions",
      actions: [
        {
          action_id: "select_agent",
          selected_option: { value: "agent-uuid-123" },
        },
      ],
      user: { id: "U_CLICKER", name: "Alice" },
      channel: { id: "C12345" },
      team: { id: "T12345" },
      message: { ts: "1234567890.123456", thread_ts: "1111111111.000000" },
      response_url: "https://hooks.slack.com/actions/T12345/response",
    });

    expect(result).not.toBeNull();
    expect(result?.agentId).toBe("agent-uuid-123");
    expect(result?.channelId).toBe("C12345");
    expect(result?.workspaceId).toBe("T12345");
    expect(result?.threadTs).toBe("1111111111.000000");
    expect(result?.userId).toBe("U_CLICKER");
    expect(result?.userName).toBe("Alice");
    expect(result?.responseUrl).toBe(
      "https://hooks.slack.com/actions/T12345/response",
    );
  });

  test("non-block_actions type returns null", () => {
    const provider = createProvider();

    const result = provider.parseInteractivePayload({
      type: "view_submission",
      actions: [
        { action_id: "select_agent", selected_option: { value: "abc" } },
      ],
    });

    expect(result).toBeNull();
  });

  test("block_actions with no actions array returns null", () => {
    const provider = createProvider();

    const result = provider.parseInteractivePayload({
      type: "block_actions",
    });

    expect(result).toBeNull();
  });

  test("block_actions with empty actions array returns null", () => {
    const provider = createProvider();

    const result = provider.parseInteractivePayload({
      type: "block_actions",
      actions: [],
    });

    expect(result).toBeNull();
  });

  test("block_actions with non-select_agent action_id returns null", () => {
    const provider = createProvider();

    const result = provider.parseInteractivePayload({
      type: "block_actions",
      actions: [{ action_id: "some_other_action", value: "abc" }],
    });

    expect(result).toBeNull();
  });

  test("block_actions with select_agent but no selected_option returns null", () => {
    const provider = createProvider();

    const result = provider.parseInteractivePayload({
      type: "block_actions",
      actions: [{ action_id: "select_agent" }],
    });

    expect(result).toBeNull();
  });

  test("message without thread_ts falls back to ts", () => {
    const provider = createProvider();

    const result = provider.parseInteractivePayload({
      type: "block_actions",
      actions: [
        { action_id: "select_agent", selected_option: { value: "abc" } },
      ],
      message: { ts: "9999999999.000000" },
    });

    expect(result).not.toBeNull();
    expect(result?.threadTs).toBe("9999999999.000000");
  });

  test("missing optional fields default gracefully", () => {
    const provider = createProvider();

    const result = provider.parseInteractivePayload({
      type: "block_actions",
      actions: [
        { action_id: "select_agent", selected_option: { value: "abc" } },
      ],
    });

    expect(result).not.toBeNull();
    expect(result?.channelId).toBe("");
    expect(result?.workspaceId).toBeNull();
    expect(result?.threadTs).toBeUndefined();
    expect(result?.userId).toBe("unknown");
    expect(result?.userName).toBe("Unknown");
    expect(result?.responseUrl).toBe("");
  });
});

describe("SlackProvider file attachment downloads", () => {
  function createProviderWithConfig(overrides?: {
    botUserId?: string;
  }): SlackProvider {
    const provider = new SlackProvider({
      enabled: true,
      botToken: "xoxb-test-bot-token",
      signingSecret: SIGNING_SECRET,
      appId: "A12345",
    });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — bypass private field
    (provider as any).botUserId = overrides?.botUserId || "UBOT123";
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — bypass private field
    (provider as any).client = {}; // truthy so methods don't bail
    return provider;
  }

  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("message without files has no attachments field", async () => {
    const provider = createProviderWithConfig();
    const payload = makeEventPayload();

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.attachments).toBeUndefined();
  });

  test("message with empty files array has no attachments field", async () => {
    const provider = createProviderWithConfig();
    const payload = makeEventPayload({}, { files: [] });

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.attachments).toBeUndefined();
  });

  test("file-only DM (empty text + files) is parsed with attachments", async () => {
    const provider = createProviderWithConfig();
    const fileContent = Buffer.from("file-only dm");

    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(fileContent, { status: 200 }),
    );

    const payload = makeEventPayload(
      {},
      {
        type: "message",
        channel: "D_FILE_ONLY",
        channel_type: "im",
        text: "",
        files: [
          {
            id: "F_DM",
            name: "report.pdf",
            mimetype: "application/pdf",
            size: fileContent.length,
            url_private: "https://files.slack.com/files-pri/T123/report.pdf",
          },
        ],
      },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.text).toBe("");
    expect(result?.attachments).toHaveLength(1);
    expect(result?.attachments?.[0].name).toBe("report.pdf");
  });

  test("file-only DM whose download fails is kept as a skipped attachment", async () => {
    const provider = createProviderWithConfig();

    // The download fails (e.g. expired/oversized). The message is kept (not
    // dropped) so the model can explain the file rather than denying it.
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 404 }));

    const payload = makeEventPayload(
      {},
      {
        type: "message",
        channel: "D_FILE_ONLY",
        channel_type: "im",
        text: "",
        files: [
          {
            id: "F_DM",
            name: "report.pdf",
            mimetype: "application/pdf",
            size: 1234,
            url_private: "https://files.slack.com/files-pri/T123/report.pdf",
          },
        ],
      },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.attachments).toBeUndefined();
    expect(result?.skippedAttachments).toEqual([
      { name: "report.pdf", sizeBytes: 1234, reason: "download_failed" },
    ]);
  });

  test("file-only app_mention (empty text + files) is parsed with attachments", async () => {
    const provider = createProviderWithConfig();
    const fileContent = Buffer.from("file-only mention");

    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(fileContent, { status: 200 }),
    );

    const payload = makeEventPayload(
      {},
      {
        type: "app_mention",
        text: "<@UBOT123>",
        files: [
          {
            id: "F_MENTION",
            name: "diagram.png",
            mimetype: "image/png",
            size: fileContent.length,
            url_private: "https://files.slack.com/files-pri/T123/diagram.png",
          },
        ],
      },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.text).toBe("");
    expect(result?.attachments).toHaveLength(1);
    expect(result?.attachments?.[0].name).toBe("diagram.png");
  });

  test("file-only UNADDRESSED channel message (no mention, inactive thread) is dropped", async () => {
    const provider = createProviderWithConfig();

    const payload = makeEventPayload(
      {},
      {
        type: "message",
        channel: "C_FILE_ONLY_UNADDRESSED",
        channel_type: "channel",
        text: "",
        thread_ts: "7777777777.000001",
        files: [
          {
            id: "F_UNADDRESSED",
            name: "leak.png",
            mimetype: "image/png",
            size: 100,
            url_private: "https://files.slack.com/files-pri/T123/leak.png",
          },
        ],
      },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).toBeNull();
    // Dropped before any download is attempted.
    expect(fetch).not.toHaveBeenCalled();
  });

  test("downloads file and returns attachment with base64 content", async () => {
    const provider = createProviderWithConfig();
    const fileContent = Buffer.from("hello image data");

    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(fileContent, { status: 200 }),
    );

    const payload = makeEventPayload(
      {},
      {
        files: [
          {
            id: "F123",
            name: "screenshot.png",
            mimetype: "image/png",
            size: fileContent.length,
            url_private:
              "https://files.slack.com/files-pri/T123/screenshot.png",
          },
        ],
      },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.attachments).toHaveLength(1);
    expect(result?.attachments?.[0]).toEqual({
      contentType: "image/png",
      contentBase64: fileContent.toString("base64"),
      name: "screenshot.png",
    });

    // Verify auth header was sent (fetchSlackFile uses redirect: "manual")
    expect(fetch).toHaveBeenCalledWith(
      "https://files.slack.com/files-pri/T123/screenshot.png",
      {
        headers: { Authorization: "Bearer xoxb-test-bot-token" },
        redirect: "manual",
      },
    );
  });

  test("prefers url_private_download over url_private", async () => {
    const provider = createProviderWithConfig();
    const fileContent = Buffer.from("file data");

    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(fileContent, { status: 200 }),
    );

    const payload = makeEventPayload(
      {},
      {
        files: [
          {
            id: "F123",
            name: "doc.pdf",
            mimetype: "application/pdf",
            size: fileContent.length,
            url_private: "https://files.slack.com/url_private",
            url_private_download:
              "https://files.slack.com/url_private_download",
          },
        ],
      },
    );

    await provider.parseWebhookNotification(payload, {});

    expect(fetch).toHaveBeenCalledWith(
      "https://files.slack.com/url_private_download",
      expect.any(Object),
    );
  });

  test("skips files without download URL", async () => {
    const provider = createProviderWithConfig();

    const payload = makeEventPayload(
      {},
      {
        files: [
          {
            id: "F123",
            name: "no-url.txt",
            mimetype: "text/plain",
            size: 100,
            // no url_private or url_private_download
          },
        ],
      },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.attachments).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
    // A file with no usable URL is still reported, not silently dropped.
    expect(result?.skippedAttachments).toEqual([
      { name: "no-url.txt", sizeBytes: 100, reason: "download_failed" },
    ]);
  });

  test("skips files exceeding individual size limit (10MB)", async () => {
    const provider = createProviderWithConfig();

    const payload = makeEventPayload(
      {},
      {
        files: [
          {
            id: "F_BIG",
            name: "huge.bin",
            mimetype: "application/octet-stream",
            size: 11 * 1024 * 1024, // 11MB > 10MB limit
            url_private: "https://files.slack.com/huge",
          },
        ],
      },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.attachments).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
    // Oversized file is recorded so the model is told it existed.
    expect(result?.skippedAttachments).toEqual([
      { name: "huge.bin", sizeBytes: 11 * 1024 * 1024, reason: "too_large" },
    ]);
  });

  test("downloads an oversized image and includes the shrunk version", async () => {
    const provider = createProviderWithConfig();
    const bigImage = Buffer.alloc(16 * 1024 * 1024, 1); // 16MB — over the 10MB flat limit
    const shrunk = Buffer.from("small-jpeg-bytes");

    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(bigImage, { status: 200 }),
    );
    vi.mocked(shrinkImageToFit).mockResolvedValue({
      bytes: shrunk,
      contentType: "image/jpeg",
    });

    const payload = makeEventPayload(
      {},
      {
        files: [
          {
            id: "F_IMG",
            name: "IMG_0354.png",
            mimetype: "image/png",
            size: bigImage.length,
            url_private: "https://files.slack.com/big.png",
          },
        ],
      },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    // The image is downloaded despite exceeding the 10MB flat limit, then shrunk.
    expect(fetch).toHaveBeenCalled();
    expect(result?.attachments).toEqual([
      {
        contentType: "image/jpeg",
        contentBase64: shrunk.toString("base64"),
        name: "IMG_0354.png",
      },
    ]);
    expect(result?.skippedAttachments).toBeUndefined();
  });

  test("records an oversized image that cannot be shrunk as too large", async () => {
    const provider = createProviderWithConfig();
    const bigImage = Buffer.alloc(16 * 1024 * 1024, 1);

    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(bigImage, { status: 200 }),
    );
    vi.mocked(shrinkImageToFit).mockResolvedValue(null);

    const payload = makeEventPayload(
      {},
      {
        files: [
          {
            id: "F_IMG",
            name: "IMG_0356.png",
            mimetype: "image/png",
            size: bigImage.length,
            url_private: "https://files.slack.com/big2.png",
          },
        ],
      },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result?.attachments).toBeUndefined();
    expect(result?.skippedAttachments).toEqual([
      { name: "IMG_0356.png", sizeBytes: bigImage.length, reason: "too_large" },
    ]);
  });

  test("skips files when total size would exceed 25MB limit", async () => {
    const provider = createProviderWithConfig();

    const file1Content = Buffer.alloc(9 * 1024 * 1024, "a"); // 9MB
    const file2Content = Buffer.alloc(9 * 1024 * 1024, "b"); // 9MB

    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(file1Content, { status: 200 }))
      .mockResolvedValueOnce(new Response(file2Content, { status: 200 }));

    const payload = makeEventPayload(
      {},
      {
        files: [
          {
            id: "F1",
            name: "file1.bin",
            mimetype: "application/octet-stream",
            size: 9 * 1024 * 1024,
            url_private: "https://files.slack.com/f1",
          },
          {
            id: "F2",
            name: "file2.bin",
            mimetype: "application/octet-stream",
            size: 9 * 1024 * 1024,
            url_private: "https://files.slack.com/f2",
          },
          {
            id: "F3",
            name: "file3.bin",
            mimetype: "application/octet-stream",
            size: 9 * 1024 * 1024,
            url_private: "https://files.slack.com/f3",
          },
        ],
      },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    // Only first 2 files should be downloaded (18MB total), 3rd skipped (would be 27MB)
    expect(result?.attachments).toHaveLength(2);
    expect(fetch).toHaveBeenCalledTimes(2);
    // The over-budget file is recorded, not silently dropped.
    expect(result?.skippedAttachments).toEqual([
      {
        name: "file3.bin",
        sizeBytes: 9 * 1024 * 1024,
        reason: "total_limit_reached",
      },
    ]);
  });

  test("continues downloading after fetch error on one file", async () => {
    const provider = createProviderWithConfig();
    const file2Content = Buffer.from("file2 data");

    vi.mocked(fetch)
      .mockRejectedValueOnce(new Error("Network error"))
      .mockResolvedValueOnce(new Response(file2Content, { status: 200 }));

    const payload = makeEventPayload(
      {},
      {
        files: [
          {
            id: "F1",
            name: "fail.png",
            mimetype: "image/png",
            size: 100,
            url_private: "https://files.slack.com/f1",
          },
          {
            id: "F2",
            name: "ok.png",
            mimetype: "image/png",
            size: file2Content.length,
            url_private: "https://files.slack.com/f2",
          },
        ],
      },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.attachments).toHaveLength(1);
    expect(result?.attachments?.[0].name).toBe("ok.png");
    // The thrown-error file is recorded so the model is told it existed.
    expect(result?.skippedAttachments).toEqual([
      { name: "fail.png", sizeBytes: 100, reason: "download_failed" },
    ]);
  });

  test("skips file when fetch returns non-200 status", async () => {
    const provider = createProviderWithConfig();

    vi.mocked(fetch).mockResolvedValueOnce(
      new Response("Not Found", { status: 404 }),
    );

    const payload = makeEventPayload(
      {},
      {
        files: [
          {
            id: "F404",
            name: "missing.png",
            mimetype: "image/png",
            size: 100,
            url_private: "https://files.slack.com/missing",
          },
        ],
      },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.attachments).toBeUndefined();
    expect(result?.skippedAttachments).toEqual([
      { name: "missing.png", sizeBytes: 100, reason: "download_failed" },
    ]);
  });

  test("records an HTML response (missing files:read scope) as a skipped download", async () => {
    const provider = createProviderWithConfig();

    // Slack serves an HTML login page instead of the file when the bot lacks
    // files:read — must not be treated as file content.
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response("<html>login</html>", {
        status: 200,
        headers: { "content-type": "text/html; charset=utf-8" },
      }),
    );

    const payload = makeEventPayload(
      {},
      {
        files: [
          {
            id: "F_HTML",
            name: "chart.png",
            mimetype: "image/png",
            size: 500,
            url_private: "https://files.slack.com/chart",
          },
        ],
      },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.attachments).toBeUndefined();
    expect(result?.skippedAttachments).toEqual([
      { name: "chart.png", sizeBytes: 500, reason: "download_failed" },
    ]);
  });

  test("records files beyond the per-message cap as skipped", async () => {
    const provider = createProviderWithConfig();
    const fileContent = Buffer.from("small");

    const files = Array.from({ length: 22 }, (_, i) => ({
      id: `F${i}`,
      name: `file${i}.txt`,
      mimetype: "text/plain",
      size: fileContent.length,
      url_private: `https://files.slack.com/f${i}`,
    }));
    for (let i = 0; i < 20; i++) {
      vi.mocked(fetch).mockResolvedValueOnce(
        new Response(fileContent, { status: 200 }),
      );
    }

    const payload = makeEventPayload({}, { files });

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result?.attachments).toHaveLength(20);
    expect(result?.skippedAttachments).toHaveLength(2);
    expect(
      result?.skippedAttachments?.every((s) => s.reason === "too_many"),
    ).toBe(true);
  });

  test("uses application/octet-stream when mimetype is missing", async () => {
    const provider = createProviderWithConfig();
    const fileContent = Buffer.from("mystery data");

    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(fileContent, { status: 200 }),
    );

    const payload = makeEventPayload(
      {},
      {
        files: [
          {
            id: "F_NO_MIME",
            name: "unknown",
            size: fileContent.length,
            url_private: "https://files.slack.com/unknown",
            // no mimetype
          },
        ],
      },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.attachments).toHaveLength(1);
    expect(result?.attachments?.[0].contentType).toBe(
      "application/octet-stream",
    );
  });

  test("limits to max 20 files per message", async () => {
    const provider = createProviderWithConfig();
    const fileContent = Buffer.from("small");

    // Create 25 files
    const files = Array.from({ length: 25 }, (_, i) => ({
      id: `F${i}`,
      name: `file${i}.txt`,
      mimetype: "text/plain",
      size: fileContent.length,
      url_private: `https://files.slack.com/f${i}`,
    }));

    // Mock fetch for exactly 20 calls (the max limit)
    for (let i = 0; i < 20; i++) {
      vi.mocked(fetch).mockResolvedValueOnce(
        new Response(fileContent, { status: 200 }),
      );
    }

    const payload = makeEventPayload({}, { files });

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.attachments).toHaveLength(20);
    expect(fetch).toHaveBeenCalledTimes(20);
  });

  test("downloads multiple files successfully", async () => {
    const provider = createProviderWithConfig();
    const img1 = Buffer.from("image1 data");
    const img2 = Buffer.from("image2 data");

    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(img1, { status: 200 }))
      .mockResolvedValueOnce(new Response(img2, { status: 200 }));

    const payload = makeEventPayload(
      {},
      {
        files: [
          {
            id: "F1",
            name: "photo1.jpg",
            mimetype: "image/jpeg",
            size: img1.length,
            url_private: "https://files.slack.com/f1",
          },
          {
            id: "F2",
            name: "photo2.png",
            mimetype: "image/png",
            size: img2.length,
            url_private: "https://files.slack.com/f2",
          },
        ],
      },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.attachments).toHaveLength(2);
    expect(result?.attachments?.[0]).toEqual({
      contentType: "image/jpeg",
      contentBase64: img1.toString("base64"),
      name: "photo1.jpg",
    });
    expect(result?.attachments?.[1]).toEqual({
      contentType: "image/png",
      contentBase64: img2.toString("base64"),
      name: "photo2.png",
    });
  });

  test("skips file when actual download size exceeds limit (post-download check)", async () => {
    const provider = createProviderWithConfig();
    // File reports small size but actual content is huge
    const hugeContent = Buffer.alloc(11 * 1024 * 1024, "x"); // 11MB

    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(hugeContent, { status: 200 }),
    );

    const payload = makeEventPayload(
      {},
      {
        files: [
          {
            id: "F_LIE",
            name: "lying-file.bin",
            mimetype: "application/octet-stream",
            size: 100, // Claims small but actually huge
            url_private: "https://files.slack.com/liar",
          },
        ],
      },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.attachments).toBeUndefined();
  });

  test("skips files from non-Slack domains (SSRF protection)", async () => {
    const provider = createProviderWithConfig();

    const payload = makeEventPayload(
      {},
      {
        files: [
          {
            id: "F_EVIL",
            name: "evil.png",
            mimetype: "image/png",
            size: 100,
            url_private: "https://evil.attacker.com/steal-token",
          },
        ],
      },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    expect(result?.attachments).toBeUndefined();
    // Should not have sent any request (no Slack domain)
    expect(fetch).not.toHaveBeenCalled();
  });

  test("stops when post-download total size exceeds 25MB (file.size was missing)", async () => {
    const provider = createProviderWithConfig();
    const file1Content = Buffer.alloc(9 * 1024 * 1024, "a"); // 9MB (under 10MB individual limit)
    const file2Content = Buffer.alloc(9 * 1024 * 1024, "b"); // 9MB
    const file3Content = Buffer.alloc(9 * 1024 * 1024, "c"); // 9MB — would push total to 27MB

    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(file1Content, { status: 200 }))
      .mockResolvedValueOnce(new Response(file2Content, { status: 200 }))
      .mockResolvedValueOnce(new Response(file3Content, { status: 200 }));

    const payload = makeEventPayload(
      {},
      {
        files: [
          {
            id: "F1",
            name: "big1.bin",
            mimetype: "application/octet-stream",
            // size intentionally omitted — pre-download check can't catch this
            url_private: "https://files.slack.com/f1",
          },
          {
            id: "F2",
            name: "big2.bin",
            mimetype: "application/octet-stream",
            url_private: "https://files.slack.com/f2",
          },
          {
            id: "F3",
            name: "big3.bin",
            mimetype: "application/octet-stream",
            url_private: "https://files.slack.com/f3",
          },
        ],
      },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).not.toBeNull();
    // All 3 downloaded but third discarded because post-download total exceeds 25MB
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(result?.attachments).toHaveLength(2);
    expect(result?.attachments?.[0]?.name).toBe("big1.bin");
    expect(result?.attachments?.[1]?.name).toBe("big2.bin");
    // The post-download over-budget file is recorded (on its actual bytes),
    // not silently dropped.
    expect(result?.skippedAttachments).toEqual([
      {
        name: "big3.bin",
        sizeBytes: 9 * 1024 * 1024,
        reason: "total_limit_reached",
      },
    ]);
  });

  test("returns no outcomes when client is null", async () => {
    const provider = new SlackProvider({
      enabled: true,
      botToken: "xoxb-test",
      signingSecret: SIGNING_SECRET,
      appId: "A12345",
    });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — bypass private field
    (provider as any).botUserId = "UBOT123";
    // client is null (not initialized) — downloadSlackFiles bails with []
    // (the current-message path treats it as "no attachments").
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — invoke private method
    const result = await (provider as any).downloadSlackFiles([
      {
        id: "F1",
        name: "test.png",
        mimetype: "image/png",
        size: 100,
        url_private: "https://files.slack.com/f1",
      },
    ]);

    expect(result).toEqual([]);
    expect(fetch).not.toHaveBeenCalled();
  });

  test("file-only DM on an uninitialized provider (client null) is dropped", async () => {
    // Regression: with no client the files can neither be delivered nor
    // recorded as skipped, so a text-less non-mention message stays a blank
    // turn and must be dropped — same behavior as before the outcome rework.
    const provider = new SlackProvider({
      enabled: true,
      botToken: "xoxb-test",
      signingSecret: SIGNING_SECRET,
      appId: "A12345",
    });

    const payload = makeEventPayload(
      {},
      {
        type: "message",
        channel: "D_UNINITIALIZED",
        channel_type: "im",
        text: "",
        files: [
          {
            id: "F1",
            name: "orphan.png",
            mimetype: "image/png",
            size: 100,
            url_private: "https://files.slack.com/f1",
          },
        ],
      },
    );

    const result = await provider.parseWebhookNotification(payload, {});

    expect(result).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });
});

// =============================================================================
// downloadFiles — positional outcome contract
// =============================================================================

describe("SlackProvider.downloadFiles", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("returns exactly one outcome per input file, positionally aligned across mixed branches", async () => {
    const provider = createProvider();
    const cap = CHATOPS_ATTACHMENT_LIMITS.MAX_ATTACHMENTS_PER_MESSAGE;

    // cap+1 files: index 1 too large by metadata, index 2 fails to download,
    // index `cap` is over the per-message cap, everything else delivers.
    const files = Array.from({ length: cap + 1 }, (_, i) => ({
      url: `https://files.slack.com/${i === 2 ? "fail" : "ok"}-${i}`,
      mimetype: "application/octet-stream",
      name: `file-${i}.bin`,
      size: i === 1 ? CHATOPS_ATTACHMENT_LIMITS.MAX_ATTACHMENT_SIZE + 1 : 4,
    }));

    vi.mocked(fetch).mockImplementation(async (url) =>
      String(url).includes("fail")
        ? new Response(null, { status: 404 })
        : new Response(Buffer.from("data"), { status: 200 }),
    );

    const outcomes = await provider.downloadFiles(files);

    expect(outcomes).toHaveLength(files.length);
    // outcomes[i] describes files[i] regardless of branch.
    outcomes.forEach((outcome, i) => {
      const name =
        outcome.status === "delivered"
          ? outcome.attachment.name
          : outcome.skipped.name;
      expect(name).toBe(files[i].name);
    });
    expect(outcomes[1]).toEqual({
      status: "skipped",
      skipped: {
        name: "file-1.bin",
        sizeBytes: CHATOPS_ATTACHMENT_LIMITS.MAX_ATTACHMENT_SIZE + 1,
        reason: "too_large",
      },
    });
    expect(outcomes[2]).toEqual({
      status: "skipped",
      skipped: { name: "file-2.bin", sizeBytes: 4, reason: "download_failed" },
    });
    // The over-cap skip sits at ITS input position (the end), after the
    // in-range skips — input order, not "too_many first".
    expect(outcomes[cap]).toEqual({
      status: "skipped",
      skipped: { name: `file-${cap}.bin`, sizeBytes: 4, reason: "too_many" },
    });
    const deliveredIndexes = outcomes.flatMap((o, i) =>
      o.status === "delivered" ? [i] : [],
    );
    expect(deliveredIndexes).toEqual(
      Array.from({ length: cap + 1 }, (_, i) => i).filter(
        (i) => i !== 1 && i !== 2 && i !== cap,
      ),
    );
  });

  test("uninitialized client yields one download_failed skip per input file", async () => {
    const provider = new SlackProvider({
      enabled: true,
      botToken: "xoxb-test",
      signingSecret: SIGNING_SECRET,
      appId: "A12345",
    });

    const outcomes = await provider.downloadFiles([
      {
        url: "https://files.slack.com/a",
        mimetype: "image/png",
        name: "a.png",
        size: 10,
      },
      {
        url: "https://files.slack.com/b",
        mimetype: "application/pdf",
        name: "b.pdf",
        size: 20,
      },
    ]);

    expect(outcomes).toEqual([
      {
        status: "skipped",
        skipped: { name: "a.png", sizeBytes: 10, reason: "download_failed" },
      },
      {
        status: "skipped",
        skipped: { name: "b.pdf", sizeBytes: 20, reason: "download_failed" },
      },
    ]);
    expect(fetch).not.toHaveBeenCalled();
  });
});

// =============================================================================
// File transfer concurrency (module-level semaphore, limit pinned to 2 via
// the @/config mock at the top of this file)
// =============================================================================

describe("SlackProvider file transfer concurrency", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("caps concurrent downloads at the configured limit", async () => {
    const provider = createProvider();
    const resolvers: Array<(response: Response) => void> = [];
    vi.mocked(fetch).mockImplementation(
      () =>
        new Promise<Response>((resolve) => {
          resolvers.push(resolve);
        }),
    );

    const downloads = [0, 1, 2, 3].map((i) =>
      provider.downloadFiles([
        {
          url: `https://files.slack.com/concurrent-${i}`,
          mimetype: "text/plain",
          name: `concurrent-${i}.txt`,
          size: 5,
        },
      ]),
    );

    // Only 2 permits exist, so only 2 downloads may reach fetch...
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(2));
    // ...and no third may start while both permits are held.
    await new Promise((resolve) => setImmediate(resolve));
    expect(fetch).toHaveBeenCalledTimes(2);

    // Releasing the first wave lets the remaining two proceed.
    for (const resolve of resolvers.splice(0)) {
      resolve(new Response(Buffer.from("x"), { status: 200 }));
    }
    await vi.waitFor(() => expect(fetch).toHaveBeenCalledTimes(4));
    for (const resolve of resolvers.splice(0)) {
      resolve(new Response(Buffer.from("x"), { status: 200 }));
    }

    const outcomes = (await Promise.all(downloads)).flat();
    expect(outcomes).toHaveLength(4);
    expect(outcomes.every((o) => o.status === "delivered")).toBe(true);
  });

  test("releases the permit when reading the response body fails", async () => {
    const provider = createProvider();
    // A response whose body read rejects mid-transfer. Two failing files —
    // enough to exhaust both permits if the error path leaked them.
    vi.mocked(fetch).mockResolvedValue({
      ok: true,
      status: 200,
      headers: new Headers(),
      arrayBuffer: () => Promise.reject(new Error("stream reset")),
    } as unknown as Response);

    const failed = await provider.downloadFiles([
      {
        url: "https://files.slack.com/broken-1",
        mimetype: "text/plain",
        name: "broken-1.txt",
        size: 5,
      },
      {
        url: "https://files.slack.com/broken-2",
        mimetype: "text/plain",
        name: "broken-2.txt",
        size: 5,
      },
    ]);
    expect(failed).toEqual([
      {
        status: "skipped",
        skipped: {
          name: "broken-1.txt",
          sizeBytes: 5,
          reason: "download_failed",
        },
      },
      {
        status: "skipped",
        skipped: {
          name: "broken-2.txt",
          sizeBytes: 5,
          reason: "download_failed",
        },
      },
    ]);

    // If a permit leaked, this await would hang and time the test out.
    vi.mocked(fetch).mockResolvedValue(
      new Response(Buffer.from("ok"), { status: 200 }),
    );
    const followUp = await provider.downloadFiles([
      {
        url: "https://files.slack.com/after-error",
        mimetype: "text/plain",
        name: "after-error.txt",
        size: 2,
      },
    ]);
    expect(followUp).toEqual([
      {
        status: "delivered",
        attachment: expect.objectContaining({ name: "after-error.txt" }),
      },
    ]);
  });

  test("releases the permit when an oversized image cannot be shrunk", async () => {
    const provider = createProvider();
    const oversized = Buffer.alloc(4 * 1024 * 1024, 1); // > 3.75MB inline limit

    vi.mocked(fetch).mockImplementation(
      async () => new Response(oversized, { status: 200 }),
    );
    vi.mocked(shrinkImageToFit).mockResolvedValue(null);

    // Two unshrinkable images — enough to exhaust both permits if leaked.
    const skippedOutcomes = await provider.downloadFiles([
      {
        url: "https://files.slack.com/huge-1.png",
        mimetype: "image/png",
        name: "huge-1.png",
        size: oversized.length,
      },
      {
        url: "https://files.slack.com/huge-2.png",
        mimetype: "image/png",
        name: "huge-2.png",
        size: oversized.length,
      },
    ]);
    expect(skippedOutcomes).toEqual([
      {
        status: "skipped",
        skipped: {
          name: "huge-1.png",
          sizeBytes: oversized.length,
          reason: "too_large",
        },
      },
      {
        status: "skipped",
        skipped: {
          name: "huge-2.png",
          sizeBytes: oversized.length,
          reason: "too_large",
        },
      },
    ]);

    // If a permit leaked, this await would hang and time the test out.
    vi.mocked(fetch).mockImplementation(
      async () => new Response(Buffer.from("ok"), { status: 200 }),
    );
    const followUp = await provider.downloadFiles([
      {
        url: "https://files.slack.com/after-shrink",
        mimetype: "text/plain",
        name: "after-shrink.txt",
        size: 2,
      },
    ]);
    expect(followUp).toEqual([
      {
        status: "delivered",
        attachment: expect.objectContaining({ name: "after-shrink.txt" }),
      },
    ]);
  });
});

// =============================================================================
// getThreadHistory — file metadata
// =============================================================================

describe("SlackProvider.getThreadHistory file metadata", () => {
  test("includes file metadata from thread messages", async () => {
    const provider = createProvider();

    // Mock conversations.replies to return messages with files
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = {
      conversations: {
        replies: vi.fn().mockResolvedValue({
          messages: [
            {
              ts: "1000.001",
              user: "U_ALICE",
              text: "Check out this image",
              files: [
                {
                  id: "F1",
                  name: "photo.png",
                  mimetype: "image/png",
                  size: 5000,
                  url_private_download:
                    "https://files.slack.com/files-pri/T123/photo.png",
                },
              ],
            },
            {
              ts: "1000.002",
              user: "UBOT123",
              bot_id: "B123",
              text: "I see a cat!",
            },
            {
              ts: "1000.003",
              user: "U_ALICE",
              text: "What breed is it?",
            },
          ],
        }),
      },
    };

    const result = await provider.getThreadHistory({
      channelId: "C_TEST",
      workspaceId: "T_TEST",
      threadId: "1000.001",
    });

    expect(result).toHaveLength(3);

    // First message should have file metadata
    expect(result[0].files).toEqual([
      {
        url: "https://files.slack.com/files-pri/T123/photo.png",
        mimetype: "image/png",
        name: "photo.png",
        size: 5000,
      },
    ]);

    // Bot message should have no files
    expect(result[1].files).toBeUndefined();

    // Third message should have no files
    expect(result[2].files).toBeUndefined();
  });

  test("skips files without download URL", async () => {
    const provider = createProvider();

    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = {
      conversations: {
        replies: vi.fn().mockResolvedValue({
          messages: [
            {
              ts: "1000.001",
              user: "U_ALICE",
              text: "Some message",
              files: [
                {
                  id: "F1",
                  name: "no-url.png",
                  mimetype: "image/png",
                  // No url_private or url_private_download
                },
              ],
            },
          ],
        }),
      },
    };

    const result = await provider.getThreadHistory({
      channelId: "C_TEST",
      workspaceId: "T_TEST",
      threadId: "1000.001",
    });

    expect(result).toHaveLength(1);
    expect(result[0].files).toBeUndefined();
  });

  test("retains a text-less message that carries a downloadable file", async () => {
    const provider = createProvider();

    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = {
      conversations: {
        replies: vi.fn().mockResolvedValue({
          messages: [
            {
              ts: "1000.001",
              user: "U_ALICE",
              text: "look at this",
            },
            {
              // A screenshot posted alone: no text, one downloadable file.
              ts: "1000.002",
              user: "U_ALICE",
              text: "",
              files: [
                {
                  id: "F_SHOT",
                  name: "screenshot.png",
                  mimetype: "image/png",
                  size: 4096,
                  url_private_download:
                    "https://files.slack.com/files-pri/T123/screenshot.png",
                },
              ],
            },
            {
              // Text-less AND file-less — still filtered out.
              ts: "1000.003",
              user: "U_ALICE",
              text: "",
            },
            {
              // Text-less BOT message with a file — still filtered out: the
              // manager never downloads bot files, so retaining it would
              // render a turn with no file and no skip note.
              ts: "1000.004",
              bot_id: "B_OTHER",
              text: "",
              files: [
                {
                  id: "F_BOT",
                  name: "bot-report.pdf",
                  mimetype: "application/pdf",
                  size: 2048,
                  url_private_download:
                    "https://files.slack.com/files-pri/T123/bot-report.pdf",
                },
              ],
            },
          ],
        }),
      },
    };

    const result = await provider.getThreadHistory({
      channelId: "C_TEST",
      workspaceId: "T_TEST",
      threadId: "1000.001",
    });

    expect(result).toHaveLength(2);
    const fileTurn = result[1];
    expect(fileTurn.messageId).toBe("1000.002");
    expect(fileTurn.text).toBe("");
    expect(fileTurn.files).toEqual([
      {
        url: "https://files.slack.com/files-pri/T123/screenshot.png",
        mimetype: "image/png",
        name: "screenshot.png",
        size: 4096,
      },
    ]);
  });

  test("a message an app posted with a person's user token is that person's turn", async () => {
    const provider = createProvider();
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — bypass private field
    (provider as any).botId = "B_OWN";
    const file = {
      id: "F1",
      name: "report.pdf",
      mimetype: "application/pdf",
      size: 2048,
      url_private_download: "https://files.slack.com/files-pri/T123/report.pdf",
    };
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — stub Slack client
    (provider as any).client = {
      users: {
        info: vi.fn(async ({ user }: { user: string }) => ({
          user:
            user === "U_PERSON"
              ? { id: user, is_bot: false, real_name: "Pat Person" }
              : { id: user, is_bot: true, real_name: "Deploy Bot" },
        })),
      },
      conversations: {
        replies: vi.fn().mockResolvedValue({
          messages: [
            {
              ts: "1000.001",
              user: "U_PERSON",
              bot_id: "B_WORKFLOW_APP",
              bot_profile: { name: "Workflow App" },
              text: "<@UBOT123> nightly numbers?",
            },
            {
              // Text-less, file only: kept, as for a typed message.
              ts: "1000.002",
              user: "U_PERSON",
              bot_id: "B_WORKFLOW_APP",
              bot_profile: { name: "Workflow App" },
              text: "",
              files: [file],
            },
            {
              ts: "1000.003",
              user: "U_DEPLOY_BOT",
              bot_id: "B_DEPLOY",
              bot_profile: { name: "Deploy Bot" },
              text: "Deploy finished",
            },
            {
              ts: "1000.004",
              user: "UBOT123",
              bot_id: "B_OWN",
              text: "Here are the numbers",
            },
          ],
        }),
      },
    };

    const history = await provider.getThreadHistory({
      channelId: "C12345",
      workspaceId: "T12345",
      threadId: "1000.001",
    });

    expect(
      history.map(({ senderId, senderName, isFromBot }) => ({
        senderId,
        senderName,
        isFromBot,
      })),
    ).toEqual([
      { senderId: "U_PERSON", senderName: "Pat Person", isFromBot: false },
      { senderId: "U_PERSON", senderName: "Pat Person", isFromBot: false },
      { senderId: "U_DEPLOY_BOT", senderName: "Deploy Bot", isFromBot: false },
      { senderId: "UBOT123", senderName: "UBOT123", isFromBot: true },
    ]);
    expect(history[1]?.files).toHaveLength(1);
  });
});

// =============================================================================
// parseGrantedScopes
// =============================================================================

describe("SlackProvider scope detection", () => {
  function createUninitializedProvider(): SlackProvider {
    return new SlackProvider({
      enabled: true,
      botToken: "xoxb-test",
      signingSecret: SIGNING_SECRET,
      appId: "A12345",
    });
  }

  test("detects missing scopes from x-oauth-scopes header", () => {
    const provider = createUninitializedProvider();

    const grantedScopes = SLACK_REQUIRED_BOT_SCOPES.filter(
      (s) => s !== "files:read" && s !== "users:read.email",
    ).join(",");

    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — invoke private method
    (provider as any).parseGrantedScopes(grantedScopes);

    expect(provider.hasMissingScopes()).toBe(true);
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — access private field
    const missing = (provider as any).missingScopes as string[];
    expect(missing).toEqual(
      expect.arrayContaining(["files:read", "users:read.email"]),
    );
    expect(missing).toHaveLength(2);
  });

  test("reports no missing scopes when all are granted", () => {
    const provider = createUninitializedProvider();

    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — invoke private method
    (provider as any).parseGrantedScopes(SLACK_REQUIRED_BOT_SCOPES.join(","));

    expect(provider.hasMissingScopes()).toBe(false);
  });

  test("handles null header gracefully", () => {
    const provider = createUninitializedProvider();

    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — invoke private method
    (provider as any).parseGrantedScopes(null);

    expect(provider.hasMissingScopes()).toBe(false);
  });

  test("handles extra scopes beyond required without error", () => {
    const provider = createUninitializedProvider();

    const scopeHeader = [...SLACK_REQUIRED_BOT_SCOPES, "extra:scope"].join(",");

    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — invoke private method
    (provider as any).parseGrantedScopes(scopeHeader);

    expect(provider.hasMissingScopes()).toBe(false);
  });
});

// =============================================================================
// notifyMissingScopes
// =============================================================================

describe("SlackProvider.notifyMissingScopes", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  function createProviderWithMissingScopes(
    missingScopes: string[],
  ): SlackProvider {
    const provider = new SlackProvider({
      enabled: true,
      botToken: "xoxb-test",
      signingSecret: SIGNING_SECRET,
      appId: "A12345",
    });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — set private fields
    (provider as any).botUserId = "UBOT123";
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — set private fields
    (provider as any).teamId = "T12345";
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — set private fields
    (provider as any).missingScopes = missingScopes;
    const mockPostMessage = vi.fn().mockResolvedValue({ ok: true });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = {
      chat: { postMessage: mockPostMessage },
    };
    return provider;
  }

  const fakeMessage = {
    messageId: "1234567890.123456",
    channelId: "C12345",
    workspaceId: "T12345",
    threadId: "1111111111.000000",
    senderId: "U_SENDER",
    senderName: "Test User",
    text: "hello",
    rawText: "hello",
    timestamp: new Date(),
    isThreadReply: false,
  };

  test("sends notification with missing scopes list", async () => {
    const provider = createProviderWithMissingScopes(["files:read"]);

    // Ensure cache returns undefined (not notified yet)
    vi.spyOn(cacheManager, "get").mockResolvedValue(undefined);
    vi.spyOn(cacheManager, "set").mockResolvedValue(true);

    await provider.notifyMissingScopes(fakeMessage);

    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — access mock
    const mockPostMessage = (provider as any).client.chat.postMessage;
    expect(mockPostMessage).toHaveBeenCalledTimes(1);

    const callArgs = mockPostMessage.mock.calls[0][0];
    expect(callArgs.channel).toBe("C12345");
    expect(callArgs.thread_ts).toBe("1111111111.000000");
    expect(callArgs.text).toContain("`files:read`");
    expect(callArgs.text).toContain("Reinstall this Slack app");
    expect(callArgs.text).toContain("https://api.slack.com/apps/A12345/oauth");
    expect(callArgs.text).toContain("Reinstall to Workspace");
  });

  test("does not send notification when already notified (cache hit)", async () => {
    const provider = createProviderWithMissingScopes(["files:read"]);

    vi.spyOn(cacheManager, "get").mockResolvedValue(true);

    await provider.notifyMissingScopes(fakeMessage);

    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — access mock
    const mockPostMessage = (provider as any).client.chat.postMessage;
    expect(mockPostMessage).not.toHaveBeenCalled();
  });

  test("sets cache with 30-day TTL after sending", async () => {
    const provider = createProviderWithMissingScopes(["files:read"]);

    vi.spyOn(cacheManager, "get").mockResolvedValue(undefined);
    const setSpy = vi.spyOn(cacheManager, "set").mockResolvedValue(true);

    await provider.notifyMissingScopes(fakeMessage);

    expect(setSpy).toHaveBeenCalledWith(
      `${CacheKey.SlackScopeNotification}-T12345-A12345`,
      true,
      30 * 24 * 60 * 60 * 1000, // 30 days in ms
    );
  });

  test("does nothing when no missing scopes", async () => {
    const provider = createProviderWithMissingScopes([]);

    vi.spyOn(cacheManager, "get").mockResolvedValue(undefined);

    await provider.notifyMissingScopes(fakeMessage);

    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — access mock
    const mockPostMessage = (provider as any).client.chat.postMessage;
    expect(mockPostMessage).not.toHaveBeenCalled();
  });

  test("lists multiple missing scopes", async () => {
    const provider = createProviderWithMissingScopes([
      "files:read",
      "users:read.email",
    ]);

    vi.spyOn(cacheManager, "get").mockResolvedValue(undefined);
    vi.spyOn(cacheManager, "set").mockResolvedValue(true);

    await provider.notifyMissingScopes(fakeMessage);

    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — access mock
    const callArgs = (provider as any).client.chat.postMessage.mock.calls[0][0];
    expect(callArgs.text).toContain("`files:read`");
    expect(callArgs.text).toContain("`users:read.email`");
  });

  test("handles postMessage failure gracefully", async () => {
    const provider = createProviderWithMissingScopes(["files:read"]);

    vi.spyOn(cacheManager, "get").mockResolvedValue(undefined);
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — access mock
    (provider as any).client.chat.postMessage.mockRejectedValue(
      new Error("channel_not_found"),
    );

    // Should not throw
    await provider.notifyMissingScopes(fakeMessage);
  });

  test("a reinstall that granted the scopes clears the warning on the next check", async () => {
    const provider = createProviderWithMissingScopes(["files:write"]);
    expect(provider.getReinstallUrl()).toBe(
      "https://api.slack.com/apps/A12345/oauth",
    );
    vi.stubGlobal(
      "fetch",
      vi.fn().mockResolvedValue(
        new Response(JSON.stringify({ ok: true }), {
          headers: { "x-oauth-scopes": SLACK_REQUIRED_BOT_SCOPES.join(",") },
        }),
      ),
    );

    await provider.refreshGrantedScopes();

    expect(provider.getMissingScopes()).toEqual([]);
    expect(provider.hasMissingScopes()).toBe(false);
  });

  test("uses fallback URL when appId is not set", async () => {
    const provider = new SlackProvider({
      enabled: true,
      botToken: "xoxb-test",
      signingSecret: SIGNING_SECRET,
      appId: "",
    });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — set private fields
    (provider as any).botUserId = "UBOT123";
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — set private fields
    (provider as any).teamId = "T12345";
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — set private fields
    (provider as any).missingScopes = ["files:read"];
    const mockPostMessage = vi.fn().mockResolvedValue({ ok: true });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = {
      chat: { postMessage: mockPostMessage },
    };

    vi.spyOn(cacheManager, "get").mockResolvedValue(undefined);
    vi.spyOn(cacheManager, "set").mockResolvedValue(true);

    await provider.notifyMissingScopes(fakeMessage);

    const callArgs = mockPostMessage.mock.calls[0][0];
    expect(callArgs.text).toContain(
      "<https://api.slack.com/apps|OAuth & Permissions page>",
    );
    expect(callArgs.text).not.toContain("A12345");
  });
});

// =============================================================================
// handleSlashCommandSocket — ack failure handling
// =============================================================================

describe("SlackProvider.handleSlashCommandSocket", () => {
  const slashBody = {
    command: "/test",
    text: "",
    user_id: "U_SENDER",
    user_name: "tester",
    channel_id: "C12345",
    team_id: "T12345",
    response_url: "https://hooks.slack.com/commands/T12345/123/abc",
    trigger_id: "trigger-1",
  };

  function setup() {
    const provider = createProvider();
    const response = { response_type: "ephemeral", text: "ok" };
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — stub method
    vi.spyOn(provider as any, "handleSlashCommand").mockResolvedValue(response);
    const fetchSpy = vi
      .spyOn(globalThis, "fetch")
      .mockResolvedValue(new Response(null, { status: 200 }));
    return { provider, response, fetchSpy };
  }

  test("ack succeeds → no response_url fallback POST", async () => {
    const { provider, response, fetchSpy } = setup();
    const ack = vi.fn().mockResolvedValue(undefined);

    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — call private
    await (provider as any).handleSlashCommandSocket(slashBody, ack);

    expect(ack).toHaveBeenCalledWith(response);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("ack rejects → falls back to response_url POST without throwing", async () => {
    const { provider, response, fetchSpy } = setup();
    const ack = vi.fn().mockRejectedValue(new Error("socket not ready"));

    await expect(
      // oxlint-disable-next-line typescript/no-explicit-any -- test-only — call private
      (provider as any).handleSlashCommandSocket(slashBody, ack),
    ).resolves.toBeUndefined();

    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0];
    expect(url).toBe(slashBody.response_url);
    expect(init?.method).toBe("POST");
    expect(JSON.parse(init?.body as string)).toEqual(response);
  });

  test("ack rejects with no response_url → swallowed (no throw, no fetch)", async () => {
    const { provider, fetchSpy } = setup();
    const ack = vi.fn().mockRejectedValue(new Error("socket not ready"));
    const bodyWithoutUrl = { ...slashBody, response_url: undefined };

    await expect(
      // oxlint-disable-next-line typescript/no-explicit-any -- test-only — call private
      (provider as any).handleSlashCommandSocket(bodyWithoutUrl, ack),
    ).resolves.toBeUndefined();

    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test("slow command → acked empty before Slack's deadline, reply sent by response_url", async () => {
    vi.useFakeTimers();
    try {
      const provider = createProvider();
      const response = { response_type: "ephemeral", text: "ok" };
      // oxlint-disable-next-line typescript/no-explicit-any -- test-only — stub method
      vi.spyOn(provider as any, "handleSlashCommand").mockImplementation(
        () =>
          new Promise((resolve) => setTimeout(() => resolve(response), 5_000)),
      );
      const fetchSpy = vi
        .spyOn(globalThis, "fetch")
        .mockResolvedValue(new Response(null, { status: 200 }));
      const ack = vi.fn().mockResolvedValue(undefined);

      // oxlint-disable-next-line typescript/no-explicit-any -- test-only — call private
      const done = (provider as any).handleSlashCommandSocket(slashBody, ack);
      await vi.advanceTimersByTimeAsync(2_500);
      expect(ack).toHaveBeenCalledTimes(1);
      expect(ack).toHaveBeenCalledWith();
      expect(fetchSpy).not.toHaveBeenCalled();

      await vi.advanceTimersByTimeAsync(3_000);
      await done;
      expect(ack).toHaveBeenCalledTimes(1);
      expect(fetchSpy).toHaveBeenCalledTimes(1);
      expect(JSON.parse(fetchSpy.mock.calls[0][1]?.body as string)).toEqual(
        response,
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test("handleSlashCommand throws → error response delivered", async () => {
    const provider = createProvider();
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — stub method
    vi.spyOn(provider as any, "handleSlashCommand").mockRejectedValue(
      new Error("boom"),
    );
    const ack = vi.fn().mockResolvedValue(undefined);

    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — call private
    await (provider as any).handleSlashCommandSocket(slashBody, ack);

    expect(ack).toHaveBeenCalledWith(
      expect.objectContaining({ response_type: "ephemeral" }),
    );
  });
});

// =============================================================================
// handleSlashCommand — auto-provision signup welcome
// =============================================================================

describe("SlackProvider.handleSlashCommand — signup welcome", () => {
  // Real path end to end: the slash command auto-provisions the sender in the
  // database (user + member + invitation) and fires the welcome DM. Only the
  // Slack Web API client is faked; assertions are on the outbound Slack calls.
  function createSlashSetup(email: string) {
    const provider = createProvider();
    const postMessage = vi.fn().mockResolvedValue({ ok: true });
    const conversationsOpen = vi
      .fn()
      .mockResolvedValue({ channel: { id: "D_WELCOME" } });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — fake Slack client boundary
    (provider as any).client = {
      users: {
        info: vi.fn().mockResolvedValue({
          user: { real_name: "Slash User", profile: { email } },
        }),
      },
      conversations: { open: conversationsOpen },
      chat: { postMessage },
    };
    return { provider, postMessage, conversationsOpen };
  }

  async function makeOrg() {
    const orgId = crypto.randomUUID();
    await db.insert(schema.organizationsTable).values({
      id: orgId,
      name: `Welcome Org ${orgId.substring(0, 8)}`,
      slug: `welcome-org-${orgId.substring(0, 8)}`,
      createdAt: new Date(),
      theme: "cosmic-night",
      customFont: "lato",
    });
  }

  function slashBody(userId: string) {
    return {
      command: SLACK_SLASH_COMMANDS.HELP,
      text: "",
      user_id: userId,
      user_name: "slash.user",
      channel_id: "C12345",
      team_id: "T12345",
    };
  }

  // The gate reads config at call time (unlike the import-time semaphore
  // above), so runtime mutation of the file's mocked config works here.
  beforeEach(() => {
    config.chatops.signupWelcomeEnabled = true;
    config.auth.disableInvitations = false;
    config.auth.disableBasicAuth = false;
  });

  test("first slash command provisions the user and DMs the signup link — once", async () => {
    await makeOrg();
    const email = `slash-${crypto.randomUUID()}@example.com`;
    const { provider, postMessage, conversationsOpen } =
      createSlashSetup(email);
    const userId = `U_NEW_${crypto.randomUUID().substring(0, 8)}`;

    const response = await provider.handleSlashCommand(slashBody(userId));
    expect(response?.response_type).toBe("ephemeral");

    // Provisioned in the real database
    const user = await UserModel.findByEmail(email);
    expect(user).toBeTruthy();
    const [invitation] = await db
      .select()
      .from(schema.invitationsTable)
      .where(eq(schema.invitationsTable.email, email));
    expect(invitation).toBeTruthy();

    // The welcome DM is fire-and-forget — wait for the Slack calls to land,
    // then check the DM carries this user's actual signup link.
    await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1));
    expect(conversationsOpen).toHaveBeenCalledWith({ users: userId });
    expect(JSON.stringify(postMessage.mock.calls[0][0])).toContain(
      `/auth/sign-up-with-invitation?invitationId=${invitation.id}`,
    );

    // Same sender again: already provisioned, no second welcome
    postMessage.mockClear();
    conversationsOpen.mockClear();
    await provider.handleSlashCommand(slashBody(userId));
    expect(conversationsOpen).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();
  });

  test("ARCHESTRA_CHATOPS_SIGNUP_WELCOME_ENABLED=false suppresses the DM but still provisions", async () => {
    await makeOrg();
    config.chatops.signupWelcomeEnabled = false;
    const email = `slash-off-${crypto.randomUUID()}@example.com`;
    const { provider, postMessage, conversationsOpen } =
      createSlashSetup(email);

    const response = await provider.handleSlashCommand(
      slashBody(`U_OFF_${crypto.randomUUID().substring(0, 8)}`),
    );

    expect(response?.response_type).toBe("ephemeral");
    expect(await UserModel.findByEmail(email)).toBeTruthy();
    // The gate is awaited before the handler returns, so no send is in flight
    expect(conversationsOpen).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();
  });

  test("disabled invitations suppress the DM — its signup link would be a dead end", async () => {
    await makeOrg();
    config.auth.disableInvitations = true;
    const email = `slash-noinv-${crypto.randomUUID()}@example.com`;
    const { provider, postMessage, conversationsOpen } =
      createSlashSetup(email);

    const response = await provider.handleSlashCommand(
      slashBody(`U_NOINV_${crypto.randomUUID().substring(0, 8)}`),
    );

    expect(response?.response_type).toBe("ephemeral");
    expect(await UserModel.findByEmail(email)).toBeTruthy();
    expect(conversationsOpen).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();
  });

  test("configured SSO switches the DM to a sign-in link — no invitation to complete", async () => {
    await makeOrg();
    // Typical SSO-enforced deployment: IdP is the only way in
    config.auth.disableBasicAuth = true;
    const idpId = crypto.randomUUID();
    await db.insert(schema.identityProvidersTable).values({
      id: idpId,
      issuer: "https://idp.example.com",
      providerId: `idp-${idpId.substring(0, 8)}`,
      domain: "example.com",
    });
    try {
      const email = `slash-sso-${crypto.randomUUID()}@example.com`;
      const { provider, postMessage } = createSlashSetup(email);

      const response = await provider.handleSlashCommand(
        slashBody(`U_SSO_${crypto.randomUUID().substring(0, 8)}`),
      );

      expect(response?.response_type).toBe("ephemeral");
      expect(await UserModel.findByEmail(email)).toBeTruthy();

      await vi.waitFor(() => expect(postMessage).toHaveBeenCalledTimes(1));
      const dm = JSON.stringify(postMessage.mock.calls[0][0]);
      expect(dm).toContain("/auth/sign-in");
      expect(dm).not.toContain("sign-up-with-invitation");
    } finally {
      await db
        .delete(schema.identityProvidersTable)
        .where(eq(schema.identityProvidersTable.id, idpId));
    }
  });

  test("basic sign-in disabled without SSO suppresses the DM — signup can't set a password", async () => {
    await makeOrg();
    config.auth.disableBasicAuth = true;
    const email = `slash-nobasic-${crypto.randomUUID()}@example.com`;
    const { provider, postMessage, conversationsOpen } =
      createSlashSetup(email);

    const response = await provider.handleSlashCommand(
      slashBody(`U_NOBASIC_${crypto.randomUUID().substring(0, 8)}`),
    );

    expect(response?.response_type).toBe("ephemeral");
    expect(await UserModel.findByEmail(email)).toBeTruthy();
    expect(conversationsOpen).not.toHaveBeenCalled();
    expect(postMessage).not.toHaveBeenCalled();
  });
});

describe("SlackProvider bot handle", () => {
  test("is the display name people @mention, not Slack's shortened username", async () => {
    const provider = createProvider();
    Object.assign(provider, {
      client: {
        users: {
          info: vi.fn().mockResolvedValue({
            user: {
              name: "archestrastagingmyass",
              profile: { display_name: "archestra_staging_my_assistant" },
            },
          }),
        },
      },
    });

    const handle = await (
      provider as unknown as {
        fetchUserHandle: (userId: string) => Promise<string | null>;
      }
    ).fetchUserHandle("U1");

    expect(handle).toBe("archestra_staging_my_assistant");
  });

  test("falls back to the bot's real name when its display name is empty", async () => {
    const provider = createProvider();
    Object.assign(provider, {
      client: {
        users: {
          info: vi.fn().mockResolvedValue({
            user: {
              name: "archestraclaudecode",
              real_name: "archestra_claude_code",
              profile: {
                display_name: "",
                real_name: "archestra_claude_code",
              },
            },
          }),
        },
      },
    });

    const handle = await (
      provider as unknown as {
        fetchUserHandle: (userId: string) => Promise<string | null>;
      }
    ).fetchUserHandle("U1");

    expect(handle).toBe("archestra_claude_code");
  });
});

describe("plainSlackText", () => {
  test("drops Slack's link and channel markup and unescapes text", () => {
    expect(
      plainSlackText(
        "Alerts from <https://alerts.example.com/issues?project=4|the tracker>, see <#C123|ops> &amp; <https://example.com>",
      ),
    ).toBe("Alerts from the tracker, see #ops & https://example.com");
    expect(plainSlackText(null)).toBe("");
  });
});

describe("SlackProvider.getChannelDescription", () => {
  test("reads the channel's purpose once, until Slack reports it changed", async () => {
    const provider = createProvider();
    const info = vi
      .fn()
      .mockResolvedValueOnce({
        channel: { purpose: { value: " Release coordination " } },
      })
      .mockResolvedValueOnce({ channel: { purpose: { value: "Incidents" } } });
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = { conversations: { info } };

    expect(await provider.getChannelDescription("C1")).toBe(
      "Release coordination",
    );
    expect(await provider.getChannelDescription("C1")).toBe(
      "Release coordination",
    );
    expect(info).toHaveBeenCalledTimes(1);

    await provider.parseWebhookNotification(
      makeEventPayload(
        {},
        {
          type: "message",
          subtype: "channel_purpose",
          channel: "C1",
          text: "set the channel description: Incidents",
        },
      ),
      {},
    );

    expect(await provider.getChannelDescription("C1")).toBe("Incidents");
    expect(info).toHaveBeenCalledTimes(2);
  });

  test("a channel without a purpose has no description", async () => {
    const provider = createProvider();
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock Slack client
    (provider as any).client = {
      conversations: {
        info: vi
          .fn()
          .mockResolvedValue({ channel: { purpose: { value: "" } } }),
      },
    };

    expect(await provider.getChannelDescription("C2")).toBeNull();
  });
});
