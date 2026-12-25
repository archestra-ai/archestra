import { SLACK_SLASH_COMMANDS } from "@archestra/shared";
import { WebClient } from "@slack/web-api";
import { HttpResponse, http } from "msw";
import { beforeEach, describe, expect, test, vi } from "vitest";
import { test as dbTest } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { useMswServer } from "@/test/msw";
import type { IncomingChatMessage } from "@/types/chatops";
import SlackProvider from "./slack-provider";

setupTestCacheManager();
const server = useMswServer();

const sourceMessage: IncomingChatMessage = {
  channelId: "D_TEST",
  workspaceId: "T_TEST",
  messageId: "100.000001",
  threadId: "100.000001",
  senderId: "U_TEST",
  senderName: "Test User",
  text: "Help me",
  rawText: "Help me",
  timestamp: new Date(100000),
  isThreadReply: false,
  metadata: { eventType: "message", channelType: "im" },
};

function createProvider() {
  const provider = new SlackProvider({
    enabled: true,
    connectionMode: "webhook",
    botToken: "xoxb-test",
    signingSecret: "test-secret",
    appId: "A_TEST",
  });
  const client = new WebClient("xoxb-test", {
    retryConfig: { retries: 0 },
    rejectRateLimitedCalls: true,
  });
  Reflect.set(provider, "client", client);
  Reflect.set(provider, "bestEffortClient", client);
  return provider;
}

function deletedPayload(params: { ts?: string; changed?: boolean } = {}) {
  const ts = params.ts ?? sourceMessage.messageId;
  return {
    type: "event_callback",
    team_id: sourceMessage.workspaceId,
    event: {
      type: "message",
      channel: sourceMessage.channelId,
      ts: "101.000001",
      ...(params.changed
        ? {
            subtype: "message_changed",
            message: { subtype: "message_deleted", ts },
          }
        : { subtype: "message_deleted", deleted_ts: ts }),
    },
  };
}

function incomingPayload() {
  return {
    type: "event_callback",
    team_id: sourceMessage.workspaceId,
    event: {
      type: "message",
      channel: sourceMessage.channelId,
      channel_type: "im",
      user: sourceMessage.senderId,
      ts: sourceMessage.messageId,
      text: sourceMessage.text,
    },
  };
}

describe("Slack replies to deleted messages", () => {
  let posts: URLSearchParams[];
  let removed: string[];
  let existing: Set<string>;

  beforeEach(() => {
    posts = [];
    removed = [];
    existing = new Set([sourceMessage.messageId]);
    server.use(
      http.post("https://slack.com/api/reactions.get", async ({ request }) => {
        const form = new URLSearchParams(await request.text());
        return HttpResponse.json(
          existing.has(form.get("timestamp") ?? "")
            ? { ok: true, message: { ts: form.get("timestamp") } }
            : { ok: false, error: "message_not_found" },
        );
      }),
      http.post("https://slack.com/api/users.info", () =>
        HttpResponse.json({ ok: true, user: { real_name: "Test User" } }),
      ),
      http.post(
        "https://slack.com/api/chat.postMessage",
        async ({ request }) => {
          posts.push(new URLSearchParams(await request.text()));
          return HttpResponse.json({ ok: true, ts: `200.${posts.length}` });
        },
      ),
      http.post("https://slack.com/api/chat.delete", async ({ request }) => {
        removed.push(new URLSearchParams(await request.text()).get("ts") ?? "");
        return HttpResponse.json({ ok: true });
      }),
    );
  });

  test.for([false, true])(
    "deletion arriving before the original message suppresses admission and replies (changed=%s)",
    async (changed) => {
      const provider = createProvider();
      expect(
        await provider.parseWebhookNotification(
          deletedPayload({ changed }),
          {},
        ),
      ).toBeNull();
      expect(
        await provider.parseWebhookNotification(incomingPayload(), {}),
      ).toBeNull();
      expect(
        await createProvider().sendReply({
          originalMessage: sourceMessage,
          text: "Reply",
        }),
      ).toBe("");
      expect(posts).toEqual([]);
    },
  );

  test("deletion during message parsing prevents starting a turn", async () => {
    let onResolvingUser!: () => void;
    let releaseUser!: () => void;
    const resolvingUser = new Promise<void>((resolve) => {
      onResolvingUser = resolve;
    });
    const userReleased = new Promise<void>((resolve) => {
      releaseUser = resolve;
    });
    server.use(
      http.post("https://slack.com/api/users.info", async () => {
        onResolvingUser();
        await userReleased;
        return HttpResponse.json({
          ok: true,
          user: { real_name: "Test User" },
        });
      }),
    );
    const provider = createProvider();
    const parsing = provider.parseWebhookNotification(incomingPayload(), {});
    await resolvingUser;
    await provider.parseWebhookNotification(deletedPayload(), {});
    releaseUser();
    expect(await parsing).toBeNull();
  });

  test("deletions do not suppress a different channel or workspace", async () => {
    const provider = createProvider();
    await provider.parseWebhookNotification(deletedPayload(), {});
    for (const originalMessage of [
      { ...sourceMessage, channelId: "D_OTHER" },
      { ...sourceMessage, workspaceId: "T_OTHER" },
    ]) {
      await provider.sendReply({ originalMessage, text: "Reply" });
    }
    expect(posts).toHaveLength(2);
  });

  test("deletion during a split reply removes earlier chunks and stops posting", async () => {
    const provider = createProvider();
    server.use(
      http.post(
        "https://slack.com/api/chat.postMessage",
        async ({ request }) => {
          posts.push(new URLSearchParams(await request.text()));
          if (posts.length === 2) {
            await provider.parseWebhookNotification(deletedPayload(), {});
          }
          return HttpResponse.json({ ok: true, ts: `200.${posts.length}` });
        },
      ),
    );
    const text = Array.from(
      { length: 100 },
      (_, index) => `## Section ${index}\n| A | B |\n|---|---|\n| 1 | 2 |`,
    ).join("\n\n");
    expect(
      await provider.sendReply({ originalMessage: sourceMessage, text }),
    ).toBe("");
    expect(posts).toHaveLength(2);
    expect(removed).toEqual(["200.1", "200.2"]);
  });

  test("a deleted root returned as a tombstone is not a valid reply target", async () => {
    server.use(
      http.post("https://slack.com/api/reactions.get", () =>
        HttpResponse.json({
          ok: true,
          message: { ts: sourceMessage.messageId, subtype: "tombstone" },
        }),
      ),
    );
    await createProvider().sendReply({
      originalMessage: sourceMessage,
      text: "Reply",
    });
    expect(posts).toEqual([]);
  });

  test("a missing source is dropped even before its deletion event arrives", async () => {
    existing.clear();
    await createProvider().sendReply({
      originalMessage: sourceMessage,
      text: "Reply",
    });
    expect(posts).toEqual([]);
  });

  test("deleting a triggering thread reply suppresses only that reply", async () => {
    const provider = createProvider();
    const followup = {
      ...sourceMessage,
      messageId: "100.000002",
      isThreadReply: true,
    };
    existing.add(followup.messageId);
    await provider.parseWebhookNotification(
      deletedPayload({ ts: followup.messageId }),
      {},
    );
    await provider.sendReply({
      originalMessage: followup,
      text: "Do not send",
    });
    await provider.sendReply({
      originalMessage: sourceMessage,
      text: "Still valid",
    });
    expect(posts).toHaveLength(1);
    expect(posts[0].get("text")).toBe("Still valid");
  });

  test("a deleted thread root suppresses replies to surviving child messages", async () => {
    const followup = {
      ...sourceMessage,
      messageId: "100.000002",
      isThreadReply: true,
    };
    existing.add(followup.messageId);
    const provider = createProvider();
    await provider.parseWebhookNotification(deletedPayload(), {});
    await provider.sendReply({ originalMessage: followup, text: "Reply" });
    expect(posts).toEqual([]);
  });

  test.for(["internal_error", "ratelimited"])(
    "unconfirmed source availability (%s) safely skips delivery without throwing",
    async (error) => {
      server.use(
        http.post("https://slack.com/api/reactions.get", () =>
          error === "ratelimited"
            ? new HttpResponse(null, {
                status: 429,
                headers: { "retry-after": "1" },
              })
            : HttpResponse.json({ ok: false, error }),
        ),
      );
      await expect(
        createProvider().sendReply({
          originalMessage: sourceMessage,
          text: "Reply",
        }),
      ).resolves.toBe("");
      expect(posts).toEqual([]);
    },
  );

  test("transient verification failures remove accepted chunks without caching a deletion", async () => {
    let failNextRead = false;
    server.use(
      http.post("https://slack.com/api/reactions.get", () => {
        if (failNextRead) {
          failNextRead = false;
          return new HttpResponse(null, { status: 503 });
        }
        return HttpResponse.json({
          ok: true,
          message: { ts: sourceMessage.messageId },
        });
      }),
      http.post(
        "https://slack.com/api/chat.postMessage",
        async ({ request }) => {
          posts.push(new URLSearchParams(await request.text()));
          if (posts.length === 1) failNextRead = true;
          return HttpResponse.json({ ok: true, ts: `200.${posts.length}` });
        },
      ),
    );
    const provider = createProvider();
    const text = Array.from(
      { length: 100 },
      (_, index) => `## Section ${index}\n| A | B |\n|---|---|\n| 1 | 2 |`,
    ).join("\n\n");
    await expect(
      provider.sendReply({ originalMessage: sourceMessage, text }),
    ).resolves.toBe("");
    expect(posts).toHaveLength(1);
    expect(removed).toEqual(["200.1"]);
    await expect(
      provider.sendReply({
        originalMessage: sourceMessage,
        text: "A later reply",
      }),
    ).resolves.toBe("200.2");
    expect(posts).toHaveLength(2);
    expect(
      posts.every((post) => post.get("thread_ts") === sourceMessage.threadId),
    ).toBe(true);
  });

  test("an in-flight post that Slack accepts after deletion is removed", async () => {
    const provider = createProvider();
    server.use(
      http.post(
        "https://slack.com/api/chat.postMessage",
        async ({ request }) => {
          posts.push(new URLSearchParams(await request.text()));
          existing.clear();
          return HttpResponse.json({ ok: true, ts: "200.1" });
        },
      ),
    );
    expect(
      await provider.sendReply({
        originalMessage: sourceMessage,
        text: "Reply",
      }),
    ).toBe("");
    expect(posts[0].get("thread_ts")).toBe(sourceMessage.threadId);
    expect(removed).toEqual(["200.1"]);
  });

  test.for(["thread_not_found", "message_not_found"])(
    "%s is terminal, never retried at channel level",
    async (error) => {
      server.use(
        http.post(
          "https://slack.com/api/chat.postMessage",
          async ({ request }) => {
            posts.push(new URLSearchParams(await request.text()));
            return HttpResponse.json({ ok: false, error });
          },
        ),
      );
      expect(
        await createProvider().sendReply({
          originalMessage: sourceMessage,
          text: "Reply",
        }),
      ).toBe("");
      expect(posts).toHaveLength(1);
      expect(posts[0].get("thread_ts")).toBe(sourceMessage.threadId);
    },
  );

  test("a missing thread id uses the source timestamp, never a channel post", async () => {
    await createProvider().sendReply({
      originalMessage: { ...sourceMessage, threadId: undefined },
      text: "Reply",
    });
    expect(posts).toHaveLength(1);
    expect(posts[0].get("thread_ts")).toBe(sourceMessage.messageId);
  });

  dbTest(
    "select-agent with no accessible agents still posts its command notice",
    async ({ makeUser }) => {
      const user = await makeUser({ email: "slash-user@example.com" });
      server.use(
        http.post("https://slack.com/api/users.info", () =>
          HttpResponse.json({
            ok: true,
            user: { profile: { email: user.email } },
          }),
        ),
      );
      await createProvider().handleSlashCommand({
        command: SLACK_SLASH_COMMANDS.SELECT_AGENT,
        channel_id: "C_TEST",
        team_id: "T_TEST",
        user_id: "U_TEST",
      });
      expect(posts).toHaveLength(1);
      expect(posts[0].get("text")).toContain("No agents are available");
      expect(posts[0].get("thread_ts")).toBeNull();
    },
  );

  test("an explicitly unthreaded slash-command notice stays unthreaded", async () => {
    await createProvider().sendReply({
      originalMessage: {
        ...sourceMessage,
        threadId: undefined,
        messageId: "slack-slash-1",
        metadata: undefined,
      },
      text: "No agents are available",
      replyInThread: false,
    });
    expect(posts).toHaveLength(1);
    expect(posts[0].get("thread_ts")).toBeNull();
  });

  test("a reply with neither thread nor source id is dropped", async () => {
    await createProvider().sendReply({
      originalMessage: { ...sourceMessage, threadId: undefined, messageId: "" },
      text: "Reply",
    });
    expect(posts).toEqual([]);
  });

  test("deletion during a failed stream stop removes the preview when fallback is suppressed", async () => {
    let started = false;
    let firstStop = true;
    server.use(
      http.post("https://slack.com/api/chat.startStream", () => {
        started = true;
        return HttpResponse.json({ ok: true, ts: "200.1" });
      }),
      http.post("https://slack.com/api/chat.stopStream", () => {
        if (firstStop) {
          firstStop = false;
          existing.clear();
          return HttpResponse.json({ ok: false, error: "internal_error" });
        }
        return HttpResponse.json({ ok: true });
      }),
    );
    const stream = createProvider().startReplyStream(sourceMessage);
    stream.push({ type: "text-delta", id: "text", delta: "Reply" });
    await vi.waitFor(() => expect(started).toBe(true), { timeout: 3000 });
    await stream.finish({ text: "Reply" });
    expect(posts).toEqual([]);
    expect(removed).toEqual(["200.1"]);
  });

  test("a deletion event after generation also suppresses the unflushed stream", async () => {
    const provider = createProvider();
    const stream = provider.startReplyStream(sourceMessage);
    stream.push({ type: "text-delta", id: "text", delta: "Reply" });
    await provider.parseWebhookNotification(deletedPayload(), {});
    await stream.finish({ text: "Reply" });
    expect(posts).toEqual([]);
  });
});
