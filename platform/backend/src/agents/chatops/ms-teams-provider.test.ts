import { Activity } from "@microsoft/agents-activity";
import { CloudAdapter, TurnContext } from "@microsoft/agents-hosting";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, describe, expect, test, vi } from "vitest";
import { ChatOpsMsTeamsUserConnectionModel } from "@/models";
import { setupTestCacheManager } from "@/test/cache-manager";
import { useMswServer } from "@/test/msw";
import type {
  ChatThreadMessageFile,
  IncomingChatMessage,
  ThreadFileOutcome,
} from "@/types";
import { readGeneratedImageToken } from "./generated-image-links";
import MSTeamsProvider, {
  buildApprovalDecisionCard,
  buildTeamsMessageLink,
  parseStopReplySubmit,
  splitTeamsReplyText,
} from "./ms-teams-provider";

/**
 * Tests for bot @mention detection (wasBotMentioned).
 *
 * In team channels the bot stays quiet until @mentioned, then keeps replying
 * to the thread. That gating now lives in the webhook route (mention detection
 * + channel-activation); parseWebhookNotification no longer drops un-mentioned
 * channel messages. These tests cover the mention-detection primitive and the
 * fact that parsing itself is mention-agnostic.
 */

function makeActivity(overrides: Record<string, unknown> = {}) {
  return {
    type: "message",
    id: "msg-1",
    text: "<at>TestBot</at> hello world",
    channelId: "msteams",
    conversation: {
      id: "19:abc@thread.tacv2",
      conversationType: "channel",
    },
    from: { id: "user-1", name: "Alice", aadObjectId: "aad-user-1" },
    recipient: { id: "28:app-id-123", name: "TestBot" },
    timestamp: new Date().toISOString(),
    serviceUrl: "https://smba.trafficmanager.net/amer/",
    channelData: {
      team: { id: "19:general@thread.tacv2", aadGroupId: "team-uuid" },
      channel: { id: "19:abc@thread.tacv2" },
      tenant: { id: "tenant-1" },
    },
    entities: [
      {
        type: "mention",
        mentioned: { id: "28:app-id-123", name: "TestBot" },
      },
    ],
    ...overrides,
  };
}

function createProvider(): MSTeamsProvider {
  const provider = new MSTeamsProvider({
    enabled: true,
    appId: "app-id-123",
    appSecret: "test-secret",
    tenantId: "tenant-1",
    graphTenantId: "tenant-1",
    graphClientId: "app-id-123",
    graphClientSecret: "test-secret",
  });
  // Set adapter to truthy value so parseWebhookNotification doesn't bail early.
  // The adapter is only existence-checked (not called) during parsing.
  // oxlint-disable-next-line typescript/no-explicit-any -- test-only — bypass private field
  (provider as any).adapter = {};
  return provider;
}

describe("MSTeamsProvider.wasBotMentioned", () => {
  test("true when the bot is @mentioned", () => {
    const provider = createProvider();
    expect(provider.wasBotMentioned(makeActivity())).toBe(true);
  });

  test("false when there are no mention entities", () => {
    const provider = createProvider();
    expect(provider.wasBotMentioned(makeActivity({ entities: [] }))).toBe(
      false,
    );
  });

  test("false when the entities array is missing", () => {
    const provider = createProvider();
    expect(
      provider.wasBotMentioned(makeActivity({ entities: undefined })),
    ).toBe(false);
  });

  test("false when a DIFFERENT user is mentioned", () => {
    const provider = createProvider();
    expect(
      provider.wasBotMentioned(
        makeActivity({
          entities: [
            {
              type: "mention",
              mentioned: { id: "other-user-id", name: "SomeoneElse" },
            },
          ],
        }),
      ),
    ).toBe(false);
  });

  test("matches when mentioned.id has 28: prefix but recipient.id does not", () => {
    const provider = createProvider();
    expect(
      provider.wasBotMentioned(
        makeActivity({
          recipient: { id: "app-id-123", name: "TestBot" },
          entities: [
            {
              type: "mention",
              mentioned: { id: "28:app-id-123", name: "TestBot" },
            },
          ],
        }),
      ),
    ).toBe(true);
  });

  test("matches IDs case-insensitively", () => {
    const provider = createProvider();
    expect(
      provider.wasBotMentioned(
        makeActivity({
          recipient: { id: "28:APP-ID-123", name: "TestBot" },
          entities: [
            {
              type: "mention",
              mentioned: { id: "28:app-id-123", name: "TestBot" },
            },
          ],
        }),
      ),
    ).toBe(true);
  });

  test("false when the bot has no recipient id", () => {
    const provider = createProvider();
    expect(
      provider.wasBotMentioned(makeActivity({ recipient: { name: "Bot" } })),
    ).toBe(false);
  });
});

describe("MSTeamsProvider.parseMuteReaction", () => {
  const CHANNEL = "19:abcdef@thread.tacv2";
  const ROOT = "1700000000000";
  const channelReaction = (overrides: Record<string, unknown> = {}) => ({
    type: "messageReaction",
    conversation: {
      id: `${CHANNEL};messageid=${ROOT}`,
      conversationType: "channel",
    },
    channelData: { channel: { id: CHANNEL } },
    reactionsAdded: [{ type: "1f507_mutedspeaker" }],
    ...overrides,
  });

  test("returns channel + thread (root from conversation id) for a mute reaction", () => {
    const provider = createProvider();
    expect(provider.parseMuteReaction(channelReaction())).toEqual({
      channelId: CHANNEL,
      threadId: ROOT,
    });
  });

  test("accepts the shushing-face reaction id too", () => {
    const provider = createProvider();
    expect(
      provider.parseMuteReaction(
        channelReaction({ reactionsAdded: [{ type: "lipssealed" }] }),
      ),
    ).not.toBeNull();
  });

  test("derives the thread root from conversation id, NOT replyToId", () => {
    const provider = createProvider();
    // replyToId points at the reacted (bot reply) message, which must be ignored.
    const result = provider.parseMuteReaction(
      channelReaction({ replyToId: "9999-bot-reply-message-id" }),
    );
    expect(result?.threadId).toBe(ROOT);
  });

  test("null for a non-mute reaction", () => {
    const provider = createProvider();
    expect(
      provider.parseMuteReaction(
        channelReaction({ reactionsAdded: [{ type: "like" }] }),
      ),
    ).toBeNull();
  });

  test("null when the activity is not a messageReaction", () => {
    const provider = createProvider();
    expect(
      provider.parseMuteReaction(channelReaction({ type: "message" })),
    ).toBeNull();
  });

  test("null outside team channels (no sticky state to clear)", () => {
    const provider = createProvider();
    expect(
      provider.parseMuteReaction(
        channelReaction({
          conversation: {
            id: `${CHANNEL};messageid=${ROOT}`,
            conversationType: "groupChat",
          },
        }),
      ),
    ).toBeNull();
  });

  test("null when the thread root can't be resolved (no false mute)", () => {
    const provider = createProvider();
    // conversation id without ;messageid= — we must NOT guess a key.
    expect(
      provider.parseMuteReaction(
        channelReaction({
          conversation: { id: CHANNEL, conversationType: "channel" },
        }),
      ),
    ).toBeNull();
  });
});

describe("MSTeamsProvider.parseWebhookNotification is mention-agnostic", () => {
  test("channel message WITH @mention is parsed", async () => {
    const provider = createProvider();
    const result = await provider.parseWebhookNotification(makeActivity(), {});

    expect(result).not.toBeNull();
    expect(result?.text).toBe("hello world");
  });

  test("channel message WITHOUT @mention is still parsed (gating moved to the route)", async () => {
    const provider = createProvider();
    const result = await provider.parseWebhookNotification(
      makeActivity({ entities: [] }),
      {},
    );

    expect(result).not.toBeNull();
  });

  test("group chat message without @mention returns parsed message", async () => {
    const provider = createProvider();
    const result = await provider.parseWebhookNotification(
      makeActivity({
        conversation: {
          id: "19:meeting_abc@thread.v2",
          conversationType: "groupChat",
        },
        entities: [],
        channelData: { tenant: { id: "tenant-1" } },
      }),
      {},
    );

    expect(result).not.toBeNull();
    expect(result?.text).toBe("hello world");
  });

  test("personal chat message without @mention returns parsed message", async () => {
    const provider = createProvider();
    const result = await provider.parseWebhookNotification(
      makeActivity({
        conversation: { id: "a:b", conversationType: "personal" },
        entities: [],
        channelData: { tenant: { id: "tenant-1" } },
      }),
      {},
    );

    expect(result).not.toBeNull();
  });

  // Teams gating (isThreadMuteCommand via applyChannelGate) runs at the route
  // level, not in this method — see chatops.ts. That gate matches on the exact
  // cleaned text, so a literal ":mute:"/":shushing_face:" message must reach it
  // unmangled, the same way any other un-mentioned channel text does.
  test.each([":mute:", ":shushing_face:"])(
    "a literal %j message is parsed unmangled (mute gating happens at the route)",
    async (text) => {
      const provider = createProvider();
      const result = await provider.parseWebhookNotification(
        makeActivity({ text, entities: [] }),
        {},
      );

      expect(result).not.toBeNull();
      expect(result?.text).toBe(text);
    },
  );
});

describe("MSTeamsProvider conversation sessions", () => {
  test("1:1 and group chats keep their history server-side; channel threads read Graph", async () => {
    const provider = createProvider();
    const channel = await provider.parseWebhookNotification(
      makeActivity({ replyToId: "root-1" }),
      {},
    );
    const personal = await provider.parseWebhookNotification(
      makeActivity({
        conversation: { id: "a:b", conversationType: "personal" },
        channelData: { tenant: { id: "tenant-1" } },
      }),
      {},
    );
    const group = await provider.parseWebhookNotification(
      makeActivity({
        conversation: {
          id: "19:meeting_abc@thread.v2",
          conversationType: "groupChat",
        },
        channelData: { tenant: { id: "tenant-1" } },
      }),
      {},
    );
    if (!channel || !personal || !group) throw new Error("not parsed");

    expect(provider.usesServerSideSessionsFor(channel)).toBe(false);
    expect(provider.usesServerSideSessionsFor(personal)).toBe(true);
    expect(provider.usesServerSideSessionsFor(group)).toBe(true);
  });

  test("a quoted reply in a 1:1 chat stays in the chat's single conversation", async () => {
    const provider = createProvider();
    const result = await provider.parseWebhookNotification(
      makeActivity({
        conversation: { id: "a:b", conversationType: "personal" },
        replyToId: "quoted-message-id",
        channelData: { tenant: { id: "tenant-1" } },
      }),
      {},
    );

    expect(result?.threadId).toBeUndefined();
    expect(result?.isThreadReply).toBe(false);
  });

  test("a channel reply keeps its thread", async () => {
    const provider = createProvider();
    const result = await provider.parseWebhookNotification(
      makeActivity({ replyToId: "root-1" }),
      {},
    );

    expect(result?.threadId).toBe("root-1");
    expect(result?.isThreadReply).toBe(true);
  });
});

describe("MSTeamsProvider file attachment downloads", () => {
  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  test("message without attachments has no attachments field", async () => {
    const provider = createProvider();
    const result = await provider.parseWebhookNotification(makeActivity(), {});

    expect(result).not.toBeNull();
    expect(result?.attachments).toBeUndefined();
  });

  test("skips Adaptive Card attachments", async () => {
    const provider = createProvider();
    const result = await provider.parseWebhookNotification(
      makeActivity({
        attachments: [
          {
            contentType: "application/vnd.microsoft.card.adaptive",
            content: JSON.stringify({ type: "AdaptiveCard" }),
          },
        ],
      }),
      {},
    );

    expect(result).not.toBeNull();
    expect(result?.attachments).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  test("skips hero card attachments", async () => {
    const provider = createProvider();
    const result = await provider.parseWebhookNotification(
      makeActivity({
        attachments: [
          {
            contentType: "application/vnd.microsoft.card.hero",
            content: "{}",
          },
        ],
      }),
      {},
    );

    expect(result).not.toBeNull();
    expect(result?.attachments).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  test("file-only message (empty text + file attachment) is parsed with attachments", async () => {
    const provider = createProvider();
    const fileContent = Buffer.from("file-only teams message");

    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(fileContent, { status: 200 }),
    );

    const result = await provider.parseWebhookNotification(
      makeActivity({
        text: undefined,
        attachments: [
          {
            contentType: "application/pdf",
            contentUrl: "https://teams.blob.core.windows.net/files/report.pdf",
            name: "report.pdf",
          },
        ],
      }),
      {},
    );

    expect(result).not.toBeNull();
    expect(result?.text).toBe("");
    expect(result?.attachments).toHaveLength(1);
    expect(result?.attachments?.[0].name).toBe("report.pdf");
  });

  test.each([
    "http://contoso.sharepoint.com/sites/Engineering/Documents/file.pdf",
    "https://user:pass@contoso.sharepoint.com/sites/Engineering/Documents/file.pdf",
    "https://contoso.sharepoint.com:444/sites/Engineering/Documents/file.pdf",
    "https://contoso.sharepoint.com.evil.example/sites/Engineering/Documents/file.pdf",
    "https://graph.microsoft.com/v1.0/me/drive/root",
  ])(
    "rejects unsafe reference URL %s without requesting it",
    async (contentUrl) => {
      const message = await createProvider().parseWebhookNotification(
        makeActivity({
          attachments: [
            { contentType: "reference", contentUrl, name: "file.pdf" },
          ],
        }),
        {},
      );
      expect(message?.attachments).toBeUndefined();
      expect(message?.skippedAttachments?.[0].reason).toBe("download_failed");
      expect(fetch).not.toHaveBeenCalled();
    },
  );

  test("rejects a redirect to an untrusted host before requesting it", async () => {
    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(null, {
        status: 302,
        headers: { location: "http://127.0.0.1/private" },
      }),
    );
    const outcomes = await createProvider().downloadFiles([
      {
        url: "https://teams.blob.core.windows.net/files/report.pdf",
        mimetype: "application/pdf",
        name: "report.pdf",
      },
    ]);
    expect(outcomes[0].status).toBe("skipped");
    expect(fetch).toHaveBeenCalledTimes(1);
  });

  test("authenticated downloads strip the bot token on a validated cross-origin redirect", async () => {
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        HttpResponse.json({ access_token: "bot-token-123" }),
      )
      .mockResolvedValueOnce(
        new Response(null, {
          status: 302,
          headers: {
            location: "https://download.files.1drv.com/report.pdf",
          },
        }),
      )
      .mockResolvedValueOnce(
        new Response("%PDF-1.7 file", {
          headers: { "content-type": "application/pdf" },
        }),
      );
    const message = await createProvider().parseWebhookNotification(
      makeActivity({
        attachments: [
          {
            contentType: "application/pdf",
            contentUrl:
              "https://smba.trafficmanager.net/amer/v3/attachments/report.pdf",
            name: "report.pdf",
          },
        ],
      }),
      {},
    );
    expect(message?.attachments).toHaveLength(1);
    expect(vi.mocked(fetch).mock.calls[2]).toEqual([
      "https://download.files.1drv.com/report.pdf",
      { headers: {}, redirect: "manual" },
    ]);
  });

  test("message with neither text nor attachments returns null", async () => {
    const provider = createProvider();

    const result = await provider.parseWebhookNotification(
      makeActivity({ text: undefined, attachments: undefined }),
      {},
    );

    expect(result).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  test("a file whose download fails reaches the agent as skipped, so it can say so", async () => {
    const provider = createProvider();

    // The download fails (e.g. expired), so no attachment survives.
    vi.mocked(fetch).mockResolvedValueOnce(new Response(null, { status: 404 }));

    const result = await provider.parseWebhookNotification(
      makeActivity({
        text: undefined,
        attachments: [
          {
            contentType: "application/pdf",
            contentUrl: "https://teams.blob.core.windows.net/files/report.pdf",
            name: "report.pdf",
          },
        ],
      }),
      {},
    );

    expect(result?.attachments).toBeUndefined();
    expect(result?.skippedAttachments).toEqual([
      { name: "report.pdf", reason: "download_failed" },
    ]);
  });

  test("card-only message with empty text returns null (cards are not files)", async () => {
    const provider = createProvider();

    const result = await provider.parseWebhookNotification(
      makeActivity({
        text: undefined,
        attachments: [
          {
            contentType: "application/vnd.microsoft.card.adaptive",
            content: JSON.stringify({ type: "AdaptiveCard" }),
          },
        ],
      }),
      {},
    );

    expect(result).toBeNull();
    expect(fetch).not.toHaveBeenCalled();
  });

  test("downloads file attachment and returns base64 content", async () => {
    const provider = createProvider();
    const fileContent = Buffer.from("image bytes here");

    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(fileContent, { status: 200 }),
    );

    const result = await provider.parseWebhookNotification(
      makeActivity({
        attachments: [
          {
            contentType: "image/png",
            contentUrl: "https://teams.blob.core.windows.net/files/photo.png",
            name: "photo.png",
          },
        ],
      }),
      {},
    );

    expect(result).not.toBeNull();
    expect(result?.attachments).toHaveLength(1);
    expect(result?.attachments?.[0]).toEqual({
      contentType: "image/png",
      contentBase64: fileContent.toString("base64"),
      name: "photo.png",
    });

    // Blob URLs are not on the serviceUrl domain — no auth header sent
    expect(fetch).toHaveBeenCalledWith(
      "https://teams.blob.core.windows.net/files/photo.png",
      { headers: {}, redirect: "manual" },
    );
  });

  test("sends auth header when contentUrl matches serviceUrl domain", async () => {
    const provider = createProvider();
    const fileContent = Buffer.from("authenticated data");

    // First call: token request to Azure AD
    vi.mocked(fetch)
      .mockResolvedValueOnce(
        new Response(JSON.stringify({ access_token: "bot-token-123" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        }),
      )
      // Second call: actual file download
      .mockResolvedValueOnce(new Response(fileContent, { status: 200 }));

    const result = await provider.parseWebhookNotification(
      makeActivity({
        // serviceUrl is set in makeActivity to https://smba.trafficmanager.net/amer/
        attachments: [
          {
            contentType: "image/png",
            contentUrl:
              "https://smba.trafficmanager.net/amer/v3/attachments/photo.png",
            name: "sharepoint-photo.png",
          },
        ],
      }),
      {},
    );

    expect(result).not.toBeNull();
    expect(result?.attachments).toHaveLength(1);
    expect(result?.attachments?.[0].name).toBe("sharepoint-photo.png");

    // Token request should be first
    expect(vi.mocked(fetch).mock.calls[0][0]).toBe(
      "https://login.microsoftonline.com/tenant-1/oauth2/v2.0/token",
    );

    // File download should include auth header
    expect(vi.mocked(fetch).mock.calls[1]).toEqual([
      "https://smba.trafficmanager.net/amer/v3/attachments/photo.png",
      {
        headers: { Authorization: "Bearer bot-token-123" },
        redirect: "manual",
      },
    ]);
  });

  test("skips attachments without contentUrl", async () => {
    const provider = createProvider();
    const result = await provider.parseWebhookNotification(
      makeActivity({
        attachments: [
          {
            contentType: "image/png",
            name: "no-url.png",
            // no contentUrl
          },
        ],
      }),
      {},
    );

    expect(result).not.toBeNull();
    expect(result?.attachments).toBeUndefined();
    expect(fetch).not.toHaveBeenCalled();
  });

  test("skips file when download returns non-200 status", async () => {
    const provider = createProvider();

    vi.mocked(fetch).mockResolvedValueOnce(
      new Response("Forbidden", { status: 403 }),
    );

    const result = await provider.parseWebhookNotification(
      makeActivity({
        attachments: [
          {
            contentType: "image/jpeg",
            contentUrl: "https://teams.blob.core.windows.net/files/secret.jpg",
            name: "secret.jpg",
          },
        ],
      }),
      {},
    );

    expect(result).not.toBeNull();
    expect(result?.attachments).toBeUndefined();
  });

  test("skips file exceeding individual size limit after download", async () => {
    const provider = createProvider();
    const hugeContent = Buffer.alloc(11 * 1024 * 1024, "x"); // 11MB

    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(hugeContent, { status: 200 }),
    );

    const result = await provider.parseWebhookNotification(
      makeActivity({
        attachments: [
          {
            contentType: "application/octet-stream",
            contentUrl: "https://teams.blob.core.windows.net/files/huge.bin",
            name: "huge.bin",
          },
        ],
      }),
      {},
    );

    expect(result).not.toBeNull();
    expect(result?.attachments).toBeUndefined();
  });

  test("stops downloading when total size exceeds 25MB limit", async () => {
    const provider = createProvider();
    const file1Content = Buffer.alloc(9 * 1024 * 1024, "a"); // 9MB
    const file2Content = Buffer.alloc(9 * 1024 * 1024, "b"); // 9MB
    const file3Content = Buffer.alloc(9 * 1024 * 1024, "c"); // 9MB — exceeds limit

    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(file1Content, { status: 200 }))
      .mockResolvedValueOnce(new Response(file2Content, { status: 200 }))
      .mockResolvedValueOnce(new Response(file3Content, { status: 200 }));

    const result = await provider.parseWebhookNotification(
      makeActivity({
        attachments: [
          {
            contentType: "image/png",
            contentUrl: "https://teams.blob.core.windows.net/f1",
            name: "f1.png",
          },
          {
            contentType: "image/png",
            contentUrl: "https://teams.blob.core.windows.net/f2",
            name: "f2.png",
          },
          {
            contentType: "image/png",
            contentUrl: "https://teams.blob.core.windows.net/f3",
            name: "f3.png",
          },
        ],
      }),
      {},
    );

    expect(result).not.toBeNull();
    // All 3 are downloaded (Teams checks size post-download), but third is discarded
    expect(fetch).toHaveBeenCalledTimes(3);
    expect(result?.attachments).toHaveLength(2);
  });

  test("continues downloading after fetch error on one attachment", async () => {
    const provider = createProvider();
    const file2Content = Buffer.from("ok data");

    vi.mocked(fetch)
      .mockRejectedValueOnce(new Error("Network timeout"))
      .mockResolvedValueOnce(new Response(file2Content, { status: 200 }));

    const result = await provider.parseWebhookNotification(
      makeActivity({
        attachments: [
          {
            contentType: "image/png",
            contentUrl: "https://teams.blob.core.windows.net/fail",
            name: "fail.png",
          },
          {
            contentType: "image/jpeg",
            contentUrl: "https://teams.blob.core.windows.net/ok",
            name: "ok.jpg",
          },
        ],
      }),
      {},
    );

    expect(result).not.toBeNull();
    expect(result?.attachments).toHaveLength(1);
    expect(result?.attachments?.[0].name).toBe("ok.jpg");
  });

  test("downloads multiple files successfully", async () => {
    const provider = createProvider();
    const img1 = Buffer.from("image1");
    const img2 = Buffer.from("image2");

    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(img1, { status: 200 }))
      .mockResolvedValueOnce(new Response(img2, { status: 200 }));

    const result = await provider.parseWebhookNotification(
      makeActivity({
        attachments: [
          {
            contentType: "image/png",
            contentUrl: "https://teams.blob.core.windows.net/img1",
            name: "img1.png",
          },
          {
            contentType: "image/jpeg",
            contentUrl: "https://teams.blob.core.windows.net/img2",
            name: "img2.jpg",
          },
        ],
      }),
      {},
    );

    expect(result).not.toBeNull();
    expect(result?.attachments).toHaveLength(2);
    expect(result?.attachments?.[0]).toEqual({
      contentType: "image/png",
      contentBase64: img1.toString("base64"),
      name: "img1.png",
    });
    expect(result?.attachments?.[1]).toEqual({
      contentType: "image/jpeg",
      contentBase64: img2.toString("base64"),
      name: "img2.jpg",
    });
  });

  test("mixes file and card attachments — only downloads files", async () => {
    const provider = createProvider();
    const imgContent = Buffer.from("img data");

    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(imgContent, { status: 200 }),
    );

    const result = await provider.parseWebhookNotification(
      makeActivity({
        attachments: [
          {
            contentType: "application/vnd.microsoft.card.adaptive",
            content: "{}",
          },
          {
            contentType: "image/png",
            contentUrl: "https://teams.blob.core.windows.net/img",
            name: "screenshot.png",
          },
          {
            contentType: "application/vnd.microsoft.card.hero",
            content: "{}",
          },
        ],
      }),
      {},
    );

    expect(result).not.toBeNull();
    expect(result?.attachments).toHaveLength(1);
    expect(result?.attachments?.[0].name).toBe("screenshot.png");
    expect(fetch).toHaveBeenCalledTimes(1);
  });
});

// =============================================================================
// downloadFiles — positionally aligned per-file outcomes
// =============================================================================

describe("MSTeamsProvider.downloadFiles", () => {
  const MB = 1024 * 1024;

  beforeEach(() => {
    vi.stubGlobal("fetch", vi.fn());
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  // History files come with pre-authenticated Azure Blob URLs (allowed host,
  // no serviceUrl auth needed).
  function makeFile(name: string): ChatThreadMessageFile {
    return {
      url: `https://teams.blob.core.windows.net/files/${name}`,
      mimetype: "application/pdf",
      name,
    };
  }

  function outcomeName(outcome: ThreadFileOutcome): string | undefined {
    return outcome.status === "delivered"
      ? outcome.attachment.name
      : outcome.skipped.name;
  }

  test("failed download yields a skipped outcome at its position, others delivered", async () => {
    const provider = createProvider();
    const okContent = Buffer.from("pdf bytes");

    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response("Forbidden", { status: 403 }))
      .mockResolvedValueOnce(new Response(okContent, { status: 200 }));

    const outcomes = await provider.downloadFiles([
      makeFile("broken.pdf"),
      makeFile("fine.pdf"),
    ]);

    expect(outcomes).toEqual([
      {
        status: "skipped",
        skipped: { name: "broken.pdf", reason: "download_failed" },
      },
      {
        status: "delivered",
        attachment: {
          contentType: "application/pdf",
          contentBase64: okContent.toString("base64"),
          name: "fine.pdf",
        },
      },
    ]);
  });

  test("oversized Content-Length yields too_large without buffering the body", async () => {
    const provider = createProvider();
    const declaredSize = 11 * MB;

    vi.mocked(fetch).mockResolvedValueOnce(
      new Response(Buffer.from("tiny body"), {
        status: 200,
        headers: { "content-length": String(declaredSize) },
      }),
    );

    const outcomes = await provider.downloadFiles([makeFile("huge.pdf")]);

    expect(outcomes).toEqual([
      {
        status: "skipped",
        skipped: {
          name: "huge.pdf",
          sizeBytes: declaredSize,
          reason: "too_large",
        },
      },
    ]);
  });

  test("crossing the 25MB total budget skips that file and all remaining files without fetching them", async () => {
    const provider = createProvider();
    const nineMb = () => Buffer.alloc(9 * MB, "x");

    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(nineMb(), { status: 200 }))
      .mockResolvedValueOnce(new Response(nineMb(), { status: 200 }))
      .mockResolvedValueOnce(new Response(nineMb(), { status: 200 }));

    const files = [
      makeFile("f1.pdf"),
      makeFile("f2.pdf"),
      makeFile("f3.pdf"), // 9 + 9 + 9 = 27MB > 25MB — crosses the budget
      makeFile("f4.pdf"), // never downloaded, still gets an outcome
    ];
    const outcomes = await provider.downloadFiles(files);

    expect(outcomes).toHaveLength(4);
    expect(outcomes[0].status).toBe("delivered");
    expect(outcomes[1].status).toBe("delivered");
    expect(outcomes[2]).toEqual({
      status: "skipped",
      skipped: {
        name: "f3.pdf",
        sizeBytes: 9 * MB,
        reason: "total_limit_reached",
      },
    });
    expect(outcomes[3]).toEqual({
      status: "skipped",
      skipped: { name: "f4.pdf", reason: "total_limit_reached" },
    });
    // The remaining file after budget exhaustion is not downloaded
    expect(fetch).toHaveBeenCalledTimes(3);
  });

  test("files past the 20-per-message cap are skipped as too_many", async () => {
    const provider = createProvider();

    // A fresh Response per call — response bodies are single-use
    vi.mocked(fetch).mockImplementation(async () => {
      return new Response(Buffer.from("data"), { status: 200 });
    });

    const files = Array.from({ length: 22 }, (_, i) =>
      makeFile(`file-${i}.pdf`),
    );
    const outcomes = await provider.downloadFiles(files);

    expect(outcomes).toHaveLength(22);
    for (let i = 0; i < 20; i++) {
      expect(outcomes[i].status).toBe("delivered");
    }
    expect(outcomes[20]).toEqual({
      status: "skipped",
      skipped: { name: "file-20.pdf", reason: "too_many" },
    });
    expect(outcomes[21]).toEqual({
      status: "skipped",
      skipped: { name: "file-21.pdf", reason: "too_many" },
    });
    expect(fetch).toHaveBeenCalledTimes(20);
  });

  test("mixed branches in one call stay positionally aligned with the input", async () => {
    const provider = createProvider();

    vi.mocked(fetch)
      .mockResolvedValueOnce(new Response(Buffer.from("one"), { status: 200 }))
      .mockResolvedValueOnce(new Response("Not Found", { status: 404 }))
      .mockRejectedValueOnce(new Error("Network timeout"))
      .mockResolvedValueOnce(
        new Response(Buffer.from("four"), { status: 200 }),
      );

    const files = [
      makeFile("delivered-1.pdf"),
      makeFile("http-error.pdf"),
      makeFile("network-error.pdf"),
      makeFile("delivered-2.pdf"),
    ];
    const outcomes = await provider.downloadFiles(files);

    expect(outcomes).toHaveLength(files.length);
    expect(outcomes.map((o) => o.status)).toEqual([
      "delivered",
      "skipped",
      "skipped",
      "delivered",
    ]);
    files.forEach((file, i) => {
      expect(outcomeName(outcomes[i])).toBe(file.name);
    });
  });
});

// =============================================================================
// convertToThreadMessages — file metadata
// =============================================================================

describe("MSTeamsProvider.convertToThreadMessages file metadata", () => {
  test("includes file metadata from Graph API ChatMessage attachments", () => {
    const provider = createProvider();

    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — invoke private method
    const result = (provider as any).convertToThreadMessages(
      [
        {
          id: "msg-1",
          from: { user: { id: "user-1", displayName: "Alice" } },
          body: { content: "Check out this image" },
          createdDateTime: new Date().toISOString(),
          attachments: [
            {
              contentType: "image/png",
              contentUrl: "https://teams.blob.core.windows.net/img/photo.png",
              name: "photo.png",
            },
          ],
        },
        {
          id: "msg-2",
          from: {
            application: { id: "app-id-123", displayName: "TestBot" },
          },
          body: { content: "I see a cat!" },
          createdDateTime: new Date().toISOString(),
          attachments: [],
        },
        {
          id: "msg-3",
          from: { user: { id: "user-1", displayName: "Alice" } },
          body: { content: "What breed?" },
          createdDateTime: new Date().toISOString(),
          attachments: undefined,
        },
      ],
      undefined,
    );

    expect(result).toHaveLength(3);

    // First message should have file metadata
    expect(result[0].files).toEqual([
      {
        url: "https://teams.blob.core.windows.net/img/photo.png",
        mimetype: "image/png",
        name: "photo.png",
      },
    ]);

    // Bot message has no file attachments
    expect(result[1].files).toBeUndefined();

    // Third message has no attachments
    expect(result[2].files).toBeUndefined();
  });

  test("excludes Adaptive Card attachments from file metadata", () => {
    const provider = createProvider();

    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — invoke private method
    const result = (provider as any).convertToThreadMessages(
      [
        {
          id: "msg-1",
          from: { user: { id: "user-1", displayName: "Alice" } },
          body: { content: "Message with card" },
          createdDateTime: new Date().toISOString(),
          attachments: [
            {
              contentType: "application/vnd.microsoft.card.adaptive",
              content: "{}",
            },
            {
              contentType: "image/jpeg",
              contentUrl: "https://teams.blob.core.windows.net/img/photo.jpg",
              name: "vacation.jpg",
            },
          ],
        },
      ],
      undefined,
    );

    expect(result).toHaveLength(1);
    // Only the image should be in files, not the Adaptive Card
    expect(result[0].files).toEqual([
      {
        url: "https://teams.blob.core.windows.net/img/photo.jpg",
        mimetype: "image/jpeg",
        name: "vacation.jpg",
      },
    ]);
  });

  test("retains a file-only (empty text) history message and exposes its files metadata", () => {
    const provider = createProvider();

    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — invoke private method
    const result = (provider as any).convertToThreadMessages(
      [
        {
          id: "msg-1",
          from: { user: { id: "user-1", displayName: "Alice" } },
          body: { content: "" },
          createdDateTime: new Date().toISOString(),
          attachments: [
            {
              contentType: "image/png",
              contentUrl:
                "https://teams.blob.core.windows.net/img/screenshot.png",
              name: "screenshot.png",
            },
          ],
        },
        {
          // Empty text AND no files — this one must still be filtered out
          id: "msg-2",
          from: { user: { id: "user-1", displayName: "Alice" } },
          body: { content: "" },
          createdDateTime: new Date().toISOString(),
          attachments: [],
        },
        {
          // Empty-text BOT message with a file — still filtered out: the
          // manager never downloads bot files, so retaining it would render
          // a turn with no file and no skip note.
          id: "msg-3",
          from: { application: { id: "app-id-123", displayName: "Bot" } },
          body: { content: "" },
          createdDateTime: new Date().toISOString(),
          attachments: [
            {
              contentType: "application/pdf",
              contentUrl:
                "https://teams.blob.core.windows.net/img/bot-report.pdf",
              name: "bot-report.pdf",
            },
          ],
        },
      ],
      undefined,
    );

    expect(result).toHaveLength(1);
    expect(result[0].messageId).toBe("msg-1");
    expect(result[0].text).toBe("");
    expect(result[0].files).toEqual([
      {
        url: "https://teams.blob.core.windows.net/img/screenshot.png",
        mimetype: "image/png",
        name: "screenshot.png",
      },
    ]);
  });
});

describe("MSTeamsProvider.sendReply", () => {
  // Drives a reply through the conversationReference branch (no live
  // turnContext) and returns the text handed to context.sendActivity.
  async function captureReplyText(
    options: Pick<
      Parameters<MSTeamsProvider["sendReply"]>[0],
      "footer" | "hint" | "conversationUrl"
    > & { text?: string },
  ): Promise<string> {
    const provider = createProvider();
    const sendActivity = vi.fn().mockResolvedValue({ id: "reply-1" });
    const continueConversation = vi.fn(
      async (
        _appId: string,
        _ref: unknown,
        callback: (context: {
          sendActivity: typeof sendActivity;
        }) => Promise<void>,
      ) => {
        await callback({ sendActivity });
      },
    );
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock adapter
    (provider as any).adapter = { continueConversation };

    await provider.sendReply({
      originalMessage: {
        messageId: "msg-1",
        channelId: "19:abc@thread.tacv2",
        workspaceId: "team-uuid",
        senderId: "user-1",
        senderName: "Alice",
        text: "hi",
        rawText: "hi",
        timestamp: new Date(),
        isThreadReply: false,
        metadata: { conversationReference: { foo: "bar" } },
      },
      ...options,
      text: options.text ?? "Here is your answer",
    });

    return sendActivity.mock.calls[0][0] as string;
  }

  test("puts the mute hint on its own italic line above the footer", async () => {
    const text = await captureReplyText({
      footer: "🤖 Agent",
      hint: 'Reply "mute" to stop',
    });

    expect(text).toBe(
      'Here is your answer\n\n---\n\n_Reply "mute" to stop_\n\n🤖 Agent',
    );
  });

  test("renders the hint under its own separator when there is no footer", async () => {
    const text = await captureReplyText({ hint: 'Reply "mute" to stop' });

    expect(text).toBe('Here is your answer\n\n---\n\n_Reply "mute" to stop_');
  });

  test("renders a labeled conversation link beside the hint above the footer", async () => {
    const text = await captureReplyText({
      hint: 'Reply "mute" to stop',
      conversationUrl: "https://example.com/chat/runs/session",
      footer: "🤖 Agent",
    });

    expect(text).toBe(
      'Here is your answer\n\n---\n\n_Reply "mute" to stop · [Open conversation](https://example.com/chat/runs/session)_\n\n🤖 Agent',
    );
  });

  test("renders one branding line when the model signed off with the footer itself", async () => {
    const text = await captureReplyText({
      // The model copied the footer off an earlier bot reply in the thread.
      text: "Here is your answer\n\n---\n\n🤖 Agent",
      footer: "🤖 Agent",
    });

    expect(text).toBe("Here is your answer\n\n---\n\n🤖 Agent");
  });
});

describe("MSTeamsProvider detached placeholders", () => {
  const server = useMswServer(
    http.get(
      "https://login.microsoftonline.com/:tenant/v2.0/.well-known/openid-configuration",
      ({ params }) =>
        HttpResponse.json({
          authorization_endpoint: `https://login.microsoftonline.com/${params.tenant}/oauth2/v2.0/authorize`,
          token_endpoint: `https://login.microsoftonline.com/${params.tenant}/oauth2/v2.0/token`,
          issuer: `https://login.microsoftonline.com/${params.tenant}/v2.0`,
          jwks_uri: `https://login.microsoftonline.com/${params.tenant}/discovery/v2.0/keys`,
        }),
    ),
    http.post(
      "https://login.microsoftonline.com/:tenant/oauth2/v2.0/token",
      () =>
        HttpResponse.json({
          token_type: "Bearer",
          access_token: "connector-token",
          expires_in: 3600,
        }),
    ),
  );

  async function detachedReply() {
    const provider = new MSTeamsProvider({
      enabled: true,
      appId: "22222222-2222-4222-8222-222222222222",
      appSecret: "test-secret",
      tenantId: "11111111-1111-4111-8111-111111111111",
      graphTenantId: "",
      graphClientId: "",
      graphClientSecret: "",
    });
    await provider.initialize();
    const activity = makeActivity({
      conversation: { id: "chat", conversationType: "channel" },
    });
    const message = await provider.parseWebhookNotification(activity, {});
    if (!message) throw new Error("Expected message");
    message.metadata = {
      conversationReference:
        Activity.fromObject(activity).getConversationReference(),
      placeholderActivityId: "placeholder",
    };
    return { provider, message };
  }

  test.each([false, true])(
    "finishes a detached placeholder with update failure=%s",
    async (updateFails) => {
      const requests: Array<{ method: string; body?: unknown }> = [];
      server.use(
        http.put(
          "https://smba.trafficmanager.net/amer/v3/conversations/chat/activities/placeholder",
          async ({ request }) => {
            requests.push({ method: "PUT", body: await request.json() });
            return updateFails
              ? HttpResponse.json({ error: "missing" }, { status: 404 })
              : HttpResponse.json({ id: "placeholder" });
          },
        ),
        http.post(
          "https://smba.trafficmanager.net/amer/v3/conversations/chat/activities/msg-1",
          async ({ request }) => {
            requests.push({ method: "POST", body: await request.json() });
            return HttpResponse.json({ id: "replacement" });
          },
        ),
      );
      const { provider, message } = await detachedReply();

      const id = await provider.sendReply({
        originalMessage: message,
        text: "Finished",
        conversationUrl: "https://example.com/chat/runs/session",
      });

      expect(id).toBe(updateFails ? "replacement" : "placeholder");
      expect(requests.map(({ method }) => method)).toEqual(
        updateFails ? ["PUT", "POST"] : ["PUT"],
      );
      expect(requests.at(-1)?.body).toMatchObject({
        type: "message",
        text: "Finished\n\n---\n\n_[Open conversation](https://example.com/chat/runs/session)_",
      });
      if (!updateFails) {
        expect(message.metadata?.placeholderActivityId).toBeUndefined();
      }
    },
  );

  test("removes a detached placeholder when the agent stays silent", async () => {
    const deleted: string[] = [];
    server.use(
      http.delete(
        "https://smba.trafficmanager.net/amer/v3/conversations/chat/activities/:id",
        ({ params }) => {
          deleted.push(String(params.id));
          return new HttpResponse(null, { status: 204 });
        },
      ),
    );
    const { provider, message } = await detachedReply();

    await provider.clearTypingStatus("chat", "", message.metadata);
    await provider.clearTypingStatus("chat", "", message.metadata);

    expect(deleted).toEqual(["placeholder"]);
    expect(message.metadata?.placeholderActivityId).toBeUndefined();
  });
});

describe("MSTeamsProvider.addApprovalRequestForm", () => {
  type Card = {
    fallbackText?: string;
    body: Array<Record<string, unknown>>;
  };
  type Action = {
    type: string;
    title: string;
    data?: Record<string, unknown>;
    targetElements?: string[];
  };

  // Drives the form through the conversationReference branch (no live
  // turnContext) and captures the Adaptive Card sent to the channel.
  async function captureApprovalCard(options: {
    toolName: string;
    toolArgs?: Record<string, unknown>;
    reviewText?: string;
  }): Promise<Card> {
    const provider = createProvider();
    const sendActivity = vi.fn().mockResolvedValue(undefined);
    const continueConversation = vi.fn(
      async (
        _appId: string,
        _ref: unknown,
        callback: (context: {
          sendActivity: typeof sendActivity;
        }) => Promise<void>,
      ) => {
        await callback({ sendActivity });
      },
    );
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock adapter
    (provider as any).adapter = { continueConversation };

    await provider.addApprovalRequestForm({
      channelId: "19:abc@thread.tacv2",
      threadId: "19:abc@thread.tacv2",
      approvalId: "appr-1",
      taskId: "task-1",
      toolName: options.toolName,
      toolArgs: options.toolArgs,
      reviewText: options.reviewText,
      originalMessage: {
        messageId: "msg-1",
        channelId: "19:abc@thread.tacv2",
        workspaceId: "team-uuid",
        senderId: "user-1",
        senderEmail: "user@example.com",
        senderName: "Alice",
        text: "do it",
        rawText: "do it",
        timestamp: new Date(),
        isThreadReply: false,
        metadata: { conversationReference: { foo: "bar" } },
      },
    });

    const activity = sendActivity.mock.calls[0][0];
    return activity.attachments[0].content as Card;
  }

  const actionSets = (card: Card) =>
    card.body.filter((b) => b.type === "ActionSet") as Array<{
      id?: string;
      isVisible?: boolean;
      actions: Action[];
    }>;

  test("shows the tool, a review line, and Approve/Deny submit actions", async () => {
    const card = await captureApprovalCard({
      toolName: "context7__query-docs",
      toolArgs: { libraryId: "/vercel/next.js" },
    });

    const texts = card.body.filter((b) => b.type === "TextBlock");
    expect(texts.map((b) => b.text)).toEqual([
      "Approval required",
      "context7__query-docs",
      "Review this tool call before it can continue.",
    ]);
    expect(texts[1].fontType).toBe("Monospace");

    const [visibleSet] = actionSets(card);
    const submits = visibleSet.actions.filter(
      (a) => a.type === "Action.Submit",
    );
    expect(submits.map((a) => a.title)).toEqual(["Approve", "Deny"]);
    expect(submits.map((a) => a.data?.approved)).toEqual([true, false]);
    expect(submits[1].data).toMatchObject({
      action: "approvalDecision",
      approvalId: "appr-1",
      taskId: "task-1",
      toolName: "context7__query-docs",
      toolLabel: "context7__query-docs",
    });
  });

  test("keeps arguments in a hidden fact set behind a Show/Hide toggle", async () => {
    const card = await captureApprovalCard({
      toolName: "github__create_issue",
      toolArgs: {
        repo: "octo/repo",
        labels: ["bug"],
        body: "x".repeat(600),
      },
    });

    const container = card.body.find((b) => b.type === "Container") as {
      id: string;
      isVisible: boolean;
      items: Array<{ type: string; facts: { title: string; value: string }[] }>;
    };
    expect(container.isVisible).toBe(false);
    const facts = container.items[0].facts;
    expect(facts.map((f) => f.title)).toEqual(["repo", "labels", "body"]);
    expect(facts[0].value).toBe("octo/repo");
    expect(facts[1].value).toBe('["bug"]');
    expect(facts[2].value.length).toBeLessThan(600);
    expect(facts[2].value).toContain("(truncated)");

    const [showSet, hideSet] = actionSets(card);
    expect(showSet.isVisible).not.toBe(false);
    expect(hideSet.isVisible).toBe(false);
    const toggleOf = (set: { actions: Action[] }) =>
      set.actions.find((a) => a.type === "Action.ToggleVisibility");
    expect(toggleOf(showSet)?.title).toBe("Show arguments");
    expect(toggleOf(hideSet)?.title).toBe("Hide arguments");
    // Each toggle flips the arguments and both action sets, so the label
    // swaps along with the arguments.
    for (const set of [showSet, hideSet]) {
      expect(toggleOf(set)?.targetElements?.sort()).toEqual(
        [container.id, showSet.id, hideSet.id].sort(),
      );
    }
  });

  test("omits the toggle and arguments when there are none", async () => {
    const card = await captureApprovalCard({
      toolName: "dangerous_tool",
      toolArgs: {},
    });

    expect(card.body.some((b) => b.type === "Container")).toBe(false);
    const sets = actionSets(card);
    expect(sets).toHaveLength(1);
    expect(sets[0].actions.map((a) => a.title)).toEqual(["Approve", "Deny"]);
  });

  test("falls back to the review text when there is no structured tool", async () => {
    const card = await captureApprovalCard({
      toolName: "execute_remedy_plan",
      reviewText: "Send a Slack message to #general",
    });

    const texts = card.body.filter((b) => b.type === "TextBlock");
    expect(texts.map((b) => b.text)).toEqual([
      "Approval required",
      "Send a Slack message to #general",
    ]);
    expect(texts[1].fontType).toBe("Monospace");
    const [set] = actionSets(card);
    expect(set.actions.map((a) => a.title)).toEqual(["Approve", "Deny"]);
    expect(set.actions[0].data?.toolLabel).toBeUndefined();
  });
});

describe("buildApprovalDecisionCard", () => {
  test("approved: tool and a bold green 'Approved by' line, no actions", () => {
    const card = buildApprovalDecisionCard({
      toolLabel: "context7__query-docs",
      approved: true,
      deciderName: "Alice",
    }) as { body: Array<Record<string, unknown>> };

    expect(card.body).toEqual([
      expect.objectContaining({
        text: "context7__query-docs",
        fontType: "Monospace",
      }),
      expect.objectContaining({
        text: "Approved by Alice",
        color: "Good",
        weight: "Bolder",
      }),
    ]);
    expect(card.body.some((b) => b.type === "ActionSet")).toBe(false);
  });

  test("denied: red 'Denied by' line", () => {
    const card = buildApprovalDecisionCard({
      toolLabel: "context7__query-docs",
      approved: false,
      deciderName: "Bob",
    }) as { body: Array<Record<string, unknown>> };

    expect(card.body[1]).toMatchObject({
      text: "Denied by Bob",
      color: "Attention",
    });
  });

  test("drops the decider and tool when they are unknown", () => {
    const card = buildApprovalDecisionCard({ approved: false }) as {
      body: Array<Record<string, unknown>>;
    };

    expect(card.body).toHaveLength(1);
    expect(card.body[0].text).toBe("Denied");
  });
});

// =============================================================================
// Inline images in thread history
// =============================================================================

/** Entra endpoints the Graph app credential talks to, answering with fixed tokens. */
function graphAuthHandlers() {
  return [
    http.get(
      "https://login.microsoftonline.com/:tenant/v2.0/.well-known/openid-configuration",
      ({ params }) =>
        HttpResponse.json({
          authorization_endpoint: `https://login.microsoftonline.com/${params.tenant}/oauth2/v2.0/authorize`,
          token_endpoint: `https://login.microsoftonline.com/${params.tenant}/oauth2/v2.0/token`,
          issuer: `https://login.microsoftonline.com/${params.tenant}/v2.0`,
          jwks_uri: `https://login.microsoftonline.com/${params.tenant}/discovery/v2.0/keys`,
        }),
    ),
    http.get(
      "https://login.microsoftonline.com/common/discovery/instance",
      () =>
        HttpResponse.json({
          tenant_discovery_endpoint:
            "https://login.microsoftonline.com/tenant/v2.0/.well-known/openid-configuration",
          metadata: [],
        }),
    ),
    http.post(
      "https://login.microsoftonline.com/:tenant/oauth2/v2.0/token",
      async ({ request }) => {
        const scope = new URLSearchParams(await request.text()).get("scope");
        return HttpResponse.json({
          token_type: "Bearer",
          access_token: scope?.includes("graph.microsoft.com")
            ? "graph-token"
            : "connector-token",
          expires_in: 3600,
        });
      },
    ),
  ];
}

describe("MSTeamsProvider inline images in thread history", () => {
  const TEAM_ID = "33333333-3333-4333-8333-333333333333";
  const CHANNEL_ID = "19:history@thread.tacv2";
  const HOSTED_CONTENT_URL = `https://graph.microsoft.com/v1.0/teams/${TEAM_ID}/channels/${CHANNEL_ID}/messages/root-1/hostedContents/aWQ9eF8w/$value`;
  const PNG_BYTES = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x01,
  ]);

  const server = useMswServer(...graphAuthHandlers());

  test("a screenshot pasted into an earlier thread message is delivered with the Graph token", async () => {
    server.use(
      http.get(
        `https://graph.microsoft.com/v1.0/teams/${TEAM_ID}/channels/:channelId/messages/root-1`,
        () =>
          HttpResponse.json({
            id: "root-1",
            from: { user: { id: "user-1", displayName: "Alice" } },
            createdDateTime: "2026-10-20T10:00:00Z",
            body: {
              contentType: "html",
              content: `<p><at id="0">TestBot</at></p><p><img src="${HOSTED_CONTENT_URL}" alt="image"></p><p>what does this show?</p>`,
            },
            attachments: [],
          }),
      ),
      http.get(
        `https://graph.microsoft.com/v1.0/teams/${TEAM_ID}/channels/:channelId/messages/root-1/replies`,
        () => HttpResponse.json({ value: [] }),
      ),
      http.get(
        `https://graph.microsoft.com/v1.0/teams/${TEAM_ID}/channels/:channelId/messages/root-1/hostedContents/aWQ9eF8w/$value`,
        ({ request }) =>
          request.headers.get("authorization") === "Bearer graph-token"
            ? new HttpResponse(PNG_BYTES, {
                headers: { "content-type": "image/png" },
              })
            : new HttpResponse(null, { status: 401 }),
      ),
    );
    const provider = new MSTeamsProvider({
      enabled: true,
      appId: "22222222-2222-4222-8222-222222222222",
      appSecret: "test-secret",
      tenantId: "11111111-1111-4111-8111-111111111111",
      graphTenantId: "11111111-1111-4111-8111-111111111111",
      graphClientId: "22222222-2222-4222-8222-222222222222",
      graphClientSecret: "test-secret",
    });
    await provider.initialize();

    const history = await provider.getThreadHistory({
      channelId: CHANNEL_ID,
      workspaceId: TEAM_ID,
      threadId: "root-1",
      excludeMessageId: "reply-1",
    });
    expect(history).toHaveLength(1);
    expect(history[0].text).toContain("what does this show?");

    const outcomes = await provider.downloadFiles(history[0].files ?? []);

    expect(outcomes).toEqual([
      {
        status: "delivered",
        attachment: {
          contentType: "image/png",
          contentBase64: PNG_BYTES.toString("base64"),
        },
      },
    ]);
  });

  test("only Graph hosted-content images are taken from a message body", () => {
    const provider = createProvider();
    const body = [
      `<img src="${HOSTED_CONTENT_URL}">`,
      // Same image as the asyncgw object, which the bot cannot authenticate to
      '<img src="https://ca-prod.asyncgw.teams.microsoft.com/v1/objects/0-eca/views/imgo">',
      // Look-alike host must never receive the Graph token
      `<img src="${HOSTED_CONTENT_URL.replace("graph.microsoft.com", "graph.microsoft.com.evil.example")}">`,
      '<img src="https://graph.microsoft.com/v1.0/me/photo/$value">',
      "<p>see above</p>",
    ].join("");

    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — invoke private method
    const result = (provider as any).convertToThreadMessages(
      [
        {
          id: "msg-1",
          from: { user: { id: "user-1", displayName: "Alice" } },
          body: { contentType: "html", content: body },
          createdDateTime: new Date().toISOString(),
          attachments: [],
        },
      ],
      undefined,
    );

    expect(result[0].files).toEqual([
      { url: HOSTED_CONTENT_URL, mimetype: "image/*" },
    ]);
  });
});

// =============================================================================
// Agent-selection card keeps the first message's files
// =============================================================================

describe("MSTeamsProvider agent-selection card attachments", () => {
  setupTestCacheManager();

  const screenshot = {
    contentType: "image/png",
    contentBase64: Buffer.from("png-bytes").toString("base64"),
  };

  function firstMessage(
    overrides: Partial<IncomingChatMessage> = {},
  ): IncomingChatMessage {
    return {
      messageId: "msg-1",
      channelId: "a:dm-conversation",
      workspaceId: null,
      senderId: "aad-user-1",
      senderName: "Alice",
      text: "",
      rawText: "",
      timestamp: new Date(),
      isThreadReply: false,
      attachments: [screenshot],
      ...overrides,
    };
  }

  /** Send the card and return the data its Confirm button submits. */
  async function sendCard(message: IncomingChatMessage) {
    const sent: Activity[] = [];
    const adapter = new CloudAdapter();
    adapter.sendActivities = async (_context, activities) => {
      sent.push(...activities);
      return activities.map(() => ({ id: "card" }));
    };
    const context = new TurnContext(
      adapter,
      Activity.fromObject({
        type: "message",
        channelId: "msteams",
        serviceUrl: "https://smba.trafficmanager.net/amer/",
        conversation: { id: message.channelId, conversationType: "personal" },
        from: { id: "29:user-1", aadObjectId: message.senderId },
        recipient: { id: "28:app-id-123", name: "TestBot" },
      }),
    );
    await createProvider().sendAgentSelectionCard({
      message,
      agents: [{ id: "agent-1", name: "Helper" }],
      isWelcome: true,
      providerContext: context,
    });
    const card = sent[0]?.attachments?.[0]?.content as {
      actions: { data: Record<string, unknown> }[];
    };
    return card.actions[0].data;
  }

  test("an image-only first message is replayed with its files, once, to its sender", async () => {
    const provider = createProvider();
    const data = await sendCard(firstMessage());

    // The card carries a key, never the file itself.
    expect(JSON.stringify(data)).not.toContain(screenshot.contentBase64);
    const key = String(data.pendingAttachmentsKey);

    expect(
      await provider.takeAgentSelectionAttachments({
        key,
        senderId: "aad-someone-else",
        channelId: "a:dm-conversation",
      }),
    ).toEqual([]);
    expect(
      await provider.takeAgentSelectionAttachments({
        key,
        senderId: "aad-user-1",
        channelId: "a:other-conversation",
      }),
    ).toEqual([]);
    expect(
      await provider.takeAgentSelectionAttachments({
        key,
        senderId: "aad-user-1",
        channelId: "a:dm-conversation",
      }),
    ).toEqual([screenshot]);
    expect(
      await provider.takeAgentSelectionAttachments({
        key,
        senderId: "aad-user-1",
        channelId: "a:dm-conversation",
      }),
    ).toEqual([]);
  });

  test("a first message without files adds no key to the card", async () => {
    const data = await sendCard(
      firstMessage({ text: "hello", attachments: undefined }),
    );

    expect(data.pendingAttachmentsKey).toBeUndefined();
    expect(data.originalMessageText).toBe("hello");
  });
});

describe("MSTeamsProvider files sent in Teams messages", () => {
  const TEAM_ID = "33333333-3333-4333-8333-333333333333";
  const CHANNEL_ID = "19:files@thread.tacv2";
  const CHAT_ID = "19:group-chat@thread.v2";
  // Teams message ids are the message's epoch-millisecond timestamp.
  const GROUP_MESSAGE_ID = "1792632504796";
  const ROOT_MESSAGE_ID = "1792632400000";
  const REPLY_MESSAGE_ID = "1792632504797";
  const PDF_BYTES = Buffer.from("%PDF-1.7 test document");
  const server = useMswServer(...graphAuthHandlers());

  function makeGraphProvider(): MSTeamsProvider {
    return new MSTeamsProvider({
      enabled: true,
      appId: "22222222-2222-4222-8222-222222222222",
      appSecret: "test-secret",
      tenantId: "11111111-1111-4111-8111-111111111111",
      graphTenantId: "11111111-1111-4111-8111-111111111111",
      graphClientId: "22222222-2222-4222-8222-222222222222",
      graphClientSecret: "test-secret",
    });
  }

  /** Graph's site, library and file endpoints for one SharePoint file. */
  function sharePointFile(params: {
    host: string;
    sitePath: string;
    libraryUrl: string;
    itemPath: string;
    status?: number;
  }) {
    return [
      http.get(
        "https://graph.microsoft.com/v1.0/sites/:host/:kind/:name",
        ({ request }) => {
          if (request.headers.get("authorization") !== "Bearer graph-token") {
            return new HttpResponse(null, { status: 401 });
          }
          if (params.status)
            return new HttpResponse(null, { status: params.status });
          const path = decodeURIComponent(new URL(request.url).pathname);
          return path === `/v1.0/sites/${params.host}:/${params.sitePath}`
            ? HttpResponse.json({ id: "site-1" })
            : new HttpResponse(null, { status: 404 });
        },
      ),
      http.get("https://graph.microsoft.com/v1.0/sites/site-1/drives", () =>
        HttpResponse.json({
          value: [
            {
              id: "drive-other",
              webUrl: `https://${params.host}/${params.sitePath}/Other`,
            },
            { id: "drive-1", webUrl: params.libraryUrl },
          ],
        }),
      ),
      http.get(
        "https://graph.microsoft.com/v1.0/drives/drive-1/:root/:folder/:file/content",
        ({ request }) => {
          const path = decodeURIComponent(new URL(request.url).pathname);
          return request.headers.get("authorization") ===
            "Bearer graph-token" &&
            path === `/v1.0/drives/drive-1/root:/${params.itemPath}:/content`
            ? new HttpResponse(PDF_BYTES, {
                headers: { "content-type": "application/octet-stream" },
              })
            : new HttpResponse(null, { status: 404 });
        },
      ),
    ];
  }

  test.each([
    "https://contoso-my.sharepoint.com/download.aspx?UniqueId=abc&tempauth=signed",
    "https://contoso-my.sharepoint.com/personal/alice_contoso_com/Documents/Microsoft%20Teams%20Chat%20Files/report.pdf?sig=signed",
  ])(
    "a DM file is downloaded directly from its supplied signed link %s",
    async (downloadUrl) => {
      server.use(
        // The page URL needs a SharePoint login the bot does not have.
        http.get(
          "https://contoso-my.sharepoint.com/personal/:user/:library/:folder/:file",
          ({ request }) =>
            new URL(request.url).searchParams.has("sig")
              ? new HttpResponse(PDF_BYTES, {
                  headers: { "content-type": "application/octet-stream" },
                })
              : new HttpResponse(null, { status: 403 }),
        ),
        http.get(
          "https://contoso-my.sharepoint.com/download.aspx",
          ({ request }) =>
            request.headers.get("authorization")
              ? new HttpResponse(null, { status: 400 })
              : new HttpResponse(PDF_BYTES, {
                  headers: { "content-type": "application/octet-stream" },
                }),
        ),
      );
      const provider = createProvider();

      const message = await provider.parseWebhookNotification(
        makeActivity({
          text: "summarize this",
          conversation: { id: "a:dm-1", conversationType: "personal" },
          attachments: [
            {
              contentType: "application/vnd.microsoft.teams.file.download.info",
              contentUrl:
                "https://contoso-my.sharepoint.com/personal/alice_contoso_com/Documents/Microsoft Teams Chat Files/report.pdf",
              name: "report.pdf",
              content: {
                downloadUrl,
                uniqueId: "abc",
                fileType: "pdf",
              },
            },
          ],
        }),
        {},
      );

      expect(message?.attachments).toEqual([
        {
          contentType: "application/pdf",
          contentBase64: PDF_BYTES.toString("base64"),
          name: "report.pdf",
        },
      ]);
    },
  );

  test.each([
    { mode: "post", reply: false },
    { mode: "thread reply", reply: true },
  ])(
    "a file sent in a channel $mode is read from SharePoint with the Graph token",
    async ({ reply }) => {
      server.use(
        http.get(
          `https://graph.microsoft.com/v1.0/teams/${TEAM_ID}/channels/:channelId/messages/${reply ? `${ROOT_MESSAGE_ID}/replies/${REPLY_MESSAGE_ID}` : REPLY_MESSAGE_ID}`,
          () =>
            HttpResponse.json({
              id: REPLY_MESSAGE_ID,
              attachments: [
                {
                  id: "att-1",
                  contentType: "reference",
                  contentUrl:
                    "https://contoso.sharepoint.com/sites/Engineering/Shared%20Documents/General/Design%20spec.pdf",
                  name: "Design spec.pdf",
                },
              ],
            }),
        ),
        ...sharePointFile({
          host: "contoso.sharepoint.com",
          sitePath: "sites/Engineering",
          libraryUrl:
            "https://contoso.sharepoint.com/sites/Engineering/Shared%20Documents",
          itemPath: "General/Design spec.pdf",
        }),
      );
      const provider = makeGraphProvider();
      await provider.initialize();

      const outcomes = await provider.downloadMessageFiles({
        messageId: REPLY_MESSAGE_ID,
        channelId: CHANNEL_ID,
        workspaceId: TEAM_ID,
        threadId: reply ? ROOT_MESSAGE_ID : undefined,
        senderId: "user-1",
        senderName: "Alice",
        text: "",
        rawText: "",
        timestamp: new Date(),
        isThreadReply: true,
        metadata: { conversationType: "channel" },
      });

      expect(outcomes).toEqual([
        {
          status: "delivered",
          attachment: {
            contentType: "application/pdf",
            contentBase64: PDF_BYTES.toString("base64"),
            name: "Design spec.pdf",
          },
        },
      ]);
    },
  );

  test.each([
    { contentType: "reference", prefix: "" },
    { contentType: "application/pdf", prefix: "" },
    { contentType: "reference", prefix: "/:b:/r" },
  ])(
    "activity SharePoint files with $contentType and $prefix use Graph, including private-channel sites",
    async ({ contentType, prefix }) => {
      server.use(
        ...sharePointFile({
          host: "contoso.sharepoint.com",
          sitePath: "sites/Engineering-Private",
          libraryUrl:
            "https://contoso.sharepoint.com/sites/Engineering-Private/Shared%20Documents",
          itemPath: "General/Design spec.pdf",
        }),
      );
      const provider = makeGraphProvider();
      await provider.initialize();
      const message = await provider.parseWebhookNotification(
        makeActivity({
          attachments: [
            {
              contentType,
              contentUrl: `https://contoso.sharepoint.com${prefix}/sites/Engineering-Private/Shared%20Documents/General/Design%20spec.pdf`,
              name: "Design spec.pdf",
            },
          ],
        }),
        {},
      );
      expect(message?.attachments?.[0]).toEqual({
        contentType: "application/pdf",
        contentBase64: PDF_BYTES.toString("base64"),
        name: "Design spec.pdf",
      });
    },
  );

  test("missing site consent reports a skipped file without fetching the SharePoint page", async () => {
    server.use(
      ...sharePointFile({
        host: "contoso.sharepoint.com",
        sitePath: "sites/Engineering",
        libraryUrl:
          "https://contoso.sharepoint.com/sites/Engineering/Shared%20Documents",
        itemPath: "General/Design spec.pdf",
        status: 403,
      }),
    );
    const provider = makeGraphProvider();
    await provider.initialize();
    const message = await provider.parseWebhookNotification(
      makeActivity({
        attachments: [
          {
            contentType: "application/pdf",
            contentUrl:
              "https://contoso.sharepoint.com/sites/Engineering/Shared%20Documents/General/Design%20spec.pdf",
            name: "Design spec.pdf",
          },
        ],
      }),
      {},
    );
    expect(message?.attachments).toBeUndefined();
    expect(message?.skippedAttachments).toEqual([
      {
        name: "Design spec.pdf",
        reason: "download_failed",
        sizeBytes: undefined,
      },
    ]);
  });

  test("file-only channel activities survive parsing for the later Graph lookup", async () => {
    const provider = makeGraphProvider();
    await provider.initialize();
    const message = await provider.parseWebhookNotification(
      makeActivity({ text: undefined, attachments: undefined }),
      {},
    );
    expect(message?.text).toBe("");
    expect(message?.metadata?.conversationType).toBe("channel");
  });

  test("files processed from the activity are not downloaded again from Graph", async () => {
    const fileUrl =
      "https://contoso.sharepoint.com/sites/Engineering/Shared%20Documents/General/report.pdf";
    server.use(
      http.get(
        `https://graph.microsoft.com/v1.0/teams/${TEAM_ID}/channels/:channelId/messages/${ROOT_MESSAGE_ID}`,
        () =>
          HttpResponse.json({
            attachments: [
              {
                contentType: "reference",
                contentUrl: fileUrl,
                name: "report.pdf",
              },
            ],
          }),
      ),
    );
    const provider = makeGraphProvider();
    await provider.initialize();
    const outcomes = await provider.downloadMessageFiles({
      messageId: ROOT_MESSAGE_ID,
      channelId: CHANNEL_ID,
      workspaceId: TEAM_ID,
      senderId: "user-1",
      senderName: "Alice",
      text: "summarize",
      rawText: "summarize",
      timestamp: new Date(),
      isThreadReply: false,
      metadata: {
        conversationType: "channel",
        teamsActivityFileUrls: [fileUrl],
      },
    });
    expect(outcomes).toEqual([]);
  });

  test("a file sent in a group chat is read from the sender's OneDrive", async () => {
    server.use(
      http.get(
        `https://graph.microsoft.com/v1.0/chats/:chatId/messages/${GROUP_MESSAGE_ID}`,
        () =>
          HttpResponse.json({
            id: GROUP_MESSAGE_ID,
            attachments: [
              {
                id: "att-1",
                contentType: "reference",
                contentUrl:
                  "https://contoso-my.sharepoint.com/personal/alice_contoso_com/Documents/Microsoft%20Teams%20Chat%20Files/report.pdf",
                name: "report.pdf",
              },
            ],
          }),
      ),
      ...sharePointFile({
        host: "contoso-my.sharepoint.com",
        sitePath: "personal/alice_contoso_com",
        libraryUrl:
          "https://contoso-my.sharepoint.com/personal/alice_contoso_com/Documents",
        itemPath: "Microsoft Teams Chat Files/report.pdf",
      }),
    );
    const provider = makeGraphProvider();
    await provider.initialize();

    const outcomes = await provider.downloadMessageFiles({
      messageId: GROUP_MESSAGE_ID,
      channelId: CHAT_ID,
      workspaceId: null,
      senderId: "user-1",
      senderName: "Alice",
      text: "what's in this?",
      rawText: "what's in this?",
      timestamp: new Date(),
      isThreadReply: false,
      metadata: { conversationType: "groupChat" },
    });

    expect(outcomes).toEqual([
      {
        status: "delivered",
        attachment: {
          contentType: "application/pdf",
          contentBase64: PDF_BYTES.toString("base64"),
          name: "report.pdf",
        },
      },
    ]);
  });

  test("without a Graph file permission the file is reported as not downloaded", async () => {
    server.use(
      http.get(
        `https://graph.microsoft.com/v1.0/chats/:chatId/messages/${GROUP_MESSAGE_ID}`,
        () =>
          HttpResponse.json({
            id: GROUP_MESSAGE_ID,
            attachments: [
              {
                contentType: "reference",
                contentUrl:
                  "https://contoso-my.sharepoint.com/personal/alice_contoso_com/Documents/Microsoft%20Teams%20Chat%20Files/report.pdf",
                name: "report.pdf",
              },
            ],
          }),
      ),
      ...sharePointFile({
        host: "contoso-my.sharepoint.com",
        sitePath: "personal/alice_contoso_com",
        libraryUrl:
          "https://contoso-my.sharepoint.com/personal/alice_contoso_com/Documents",
        itemPath: "Microsoft Teams Chat Files/report.pdf",
        status: 403,
      }),
    );
    const provider = makeGraphProvider();
    await provider.initialize();

    const outcomes = await provider.downloadMessageFiles({
      messageId: GROUP_MESSAGE_ID,
      channelId: CHAT_ID,
      workspaceId: null,
      senderId: "user-1",
      senderName: "Alice",
      text: "what's in this?",
      rawText: "what's in this?",
      timestamp: new Date(),
      isThreadReply: false,
      metadata: { conversationType: "groupChat" },
    });

    expect(outcomes).toEqual([
      {
        status: "skipped",
        skipped: { name: "report.pdf", reason: "download_failed" },
      },
    ]);
  });

  test("a direct message has no Graph files to read", async () => {
    const provider = makeGraphProvider();
    await provider.initialize();

    const outcomes = await provider.downloadMessageFiles({
      messageId: GROUP_MESSAGE_ID,
      channelId: "a:dm-1",
      workspaceId: null,
      senderId: "user-1",
      senderName: "Alice",
      text: "hi",
      rawText: "hi",
      timestamp: new Date(),
      isThreadReply: false,
      metadata: { conversationType: "personal" },
    });

    expect(outcomes).toEqual([]);
  });
});

describe("MSTeamsProvider group-chat files read with the sender's sign-in", () => {
  const TENANT_ID = "11111111-1111-4111-8111-111111111111";
  const APP_ID = "22222222-2222-4222-8222-222222222222";
  const SENDER_ID = "44444444-4444-4444-8444-444444444444";
  const CHAT_ID = "19:group-chat@thread.v2";
  const MESSAGE_ID = "1792632504796";
  const ONEDRIVE =
    "https://contoso-my.sharepoint.com/personal/alice_contoso_com";
  const PDF_BYTES = Buffer.from("%PDF-1.7 group chat document");
  const server = useMswServer(...graphAuthHandlers());
  setupTestCacheManager();

  function makeProvider(groupChatFileSignIn = true): MSTeamsProvider {
    return new MSTeamsProvider({
      enabled: true,
      appId: APP_ID,
      appSecret: "test-secret",
      tenantId: TENANT_ID,
      graphTenantId: TENANT_ID,
      graphClientId: APP_ID,
      graphClientSecret: "test-secret",
      groupChatFileSignIn,
    });
  }

  function groupChatMessage(
    overrides: Partial<IncomingChatMessage> = {},
  ): IncomingChatMessage {
    return {
      messageId: MESSAGE_ID,
      channelId: CHAT_ID,
      workspaceId: null,
      senderId: SENDER_ID,
      senderName: "Alice",
      senderEmail: "alice@contoso.com",
      text: "what's in this?",
      rawText: "what's in this?",
      timestamp: new Date(),
      isThreadReply: false,
      metadata: { conversationType: "groupChat", tenantId: TENANT_ID },
      ...overrides,
    };
  }

  /** The Graph message, the sender's drive, and its file, readable only with `user-token`. */
  function groupChatFile(fileUrl: string) {
    return [
      http.get(
        `https://graph.microsoft.com/v1.0/chats/:chatId/messages/${MESSAGE_ID}`,
        () =>
          HttpResponse.json({
            id: MESSAGE_ID,
            attachments: [
              {
                contentType: "reference",
                contentUrl: fileUrl,
                name: "report.pdf",
              },
            ],
          }),
      ),
      http.get("https://graph.microsoft.com/v1.0/me/drive", ({ request }) =>
        request.headers.get("authorization") === "Bearer user-token"
          ? HttpResponse.json({
              id: "drive-alice",
              webUrl: `${ONEDRIVE}/Documents`,
            })
          : new HttpResponse(null, { status: 401 }),
      ),
      http.get(
        "https://graph.microsoft.com/v1.0/drives/drive-alice/:root/:folder/:file/content",
        ({ request }) => {
          const path = decodeURIComponent(new URL(request.url).pathname);
          return request.headers.get("authorization") === "Bearer user-token" &&
            path ===
              "/v1.0/drives/drive-alice/root:/Microsoft Teams Chat Files/report.pdf:/content"
            ? new HttpResponse(PDF_BYTES, {
                headers: { "content-type": "application/octet-stream" },
              })
            : new HttpResponse(null, { status: 404 });
        },
      ),
    ];
  }

  async function signInSender(): Promise<void> {
    await ChatOpsMsTeamsUserConnectionModel.save({
      tenantId: TENANT_ID,
      aadObjectId: SENDER_ID,
      scope: "Files.Read",
      tokens: {
        accessToken: "user-token",
        refreshToken: "user-refresh",
        accessTokenExpiresAt: Date.now() + 60 * 60 * 1000,
      },
    });
  }

  test("a sender who has not signed in gets their file marked as needing sign-in", async () => {
    server.use(
      ...groupChatFile(
        `${ONEDRIVE}/Documents/Microsoft%20Teams%20Chat%20Files/report.pdf`,
      ),
    );
    const provider = makeProvider();
    await provider.initialize();

    const outcomes = await provider.downloadMessageFiles(groupChatMessage());

    expect(outcomes).toEqual([
      {
        status: "skipped",
        skipped: { name: "report.pdf", reason: "sign_in_required" },
      },
    ]);
  });

  test("a signed-in sender's file is read from their own OneDrive with their token", async () => {
    server.use(
      ...groupChatFile(
        `${ONEDRIVE}/Documents/Microsoft%20Teams%20Chat%20Files/report.pdf`,
      ),
    );
    await signInSender();
    const provider = makeProvider();
    await provider.initialize();

    const outcomes = await provider.downloadMessageFiles(groupChatMessage());

    expect(outcomes).toEqual([
      {
        status: "delivered",
        attachment: {
          contentType: "application/pdf",
          contentBase64: PDF_BYTES.toString("base64"),
          name: "report.pdf",
        },
      },
    ]);
  });

  test("the sender's token never reads a file from someone else's OneDrive", async () => {
    server.use(
      ...groupChatFile(
        "https://contoso-my.sharepoint.com/personal/bob_contoso_com/Documents/Microsoft%20Teams%20Chat%20Files/report.pdf",
      ),
    );
    await signInSender();
    const provider = makeProvider();
    await provider.initialize();

    const outcomes = await provider.downloadMessageFiles(groupChatMessage());

    expect(outcomes).toEqual([
      {
        status: "skipped",
        skipped: { name: "report.pdf", reason: "download_failed" },
      },
    ]);
  });

  test("with sign-in off, a group-chat file is tried with the app's own grant only", async () => {
    server.use(
      ...groupChatFile(
        `${ONEDRIVE}/Documents/Microsoft%20Teams%20Chat%20Files/report.pdf`,
      ),
      http.get(
        "https://graph.microsoft.com/v1.0/sites/:host/:kind/:name",
        () => new HttpResponse(null, { status: 403 }),
      ),
    );
    await signInSender();
    const provider = makeProvider(false);
    await provider.initialize();

    const outcomes = await provider.downloadMessageFiles(groupChatMessage());

    expect(outcomes).toEqual([
      {
        status: "skipped",
        skipped: { name: "report.pdf", reason: "download_failed" },
      },
    ]);
  });

  test("the sign-in card goes to the chat and its link starts the sender's Microsoft sign-in", async () => {
    const provider = makeProvider();
    await provider.initialize();
    const sent: Activity[] = [];
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — bypass private field
    (provider as any).adapter = {
      continueConversation: async (
        _appId: string,
        _ref: unknown,
        logic: (context: {
          sendActivity: (a: Activity) => void;
        }) => Promise<void>,
      ) => logic({ sendActivity: (activity) => sent.push(activity) }),
    };

    const posted = await provider.requestFileSignIn({
      message: groupChatMessage({
        metadata: {
          conversationType: "groupChat",
          tenantId: TENANT_ID,
          conversationReference: { conversation: { id: CHAT_ID } },
        },
      }),
      fileNames: ["report.pdf"],
    });

    expect(posted).toBe(true);
    const card = sent[0]?.attachments?.[0]?.content as {
      body: Array<{ text: string }>;
      actions: Array<{ url: string }>;
    };
    expect(card.body[0].text).toContain("Alice");
    expect(card.body[0].text).toContain("report.pdf");
    const key = new URL(card.actions[0].url).searchParams.get("key") ?? "";
    const authorize = new URL((await provider.beginUserSignIn(key)) ?? "");
    expect(authorize.origin).toBe("https://login.microsoftonline.com");
    expect(authorize.searchParams.get("client_id")).toBe(APP_ID);
    expect(authorize.searchParams.get("login_hint")).toBe("alice@contoso.com");
  });

  test("no sign-in is offered to someone from another tenant", async () => {
    const provider = makeProvider();
    await provider.initialize();

    const posted = await provider.requestFileSignIn({
      message: groupChatMessage({
        metadata: { conversationType: "groupChat", tenantId: "other-tenant" },
      }),
      fileNames: ["report.pdf"],
    });

    expect(posted).toBe(false);
  });
});

describe("MSTeamsProvider channel files read with the sender's sign-in", () => {
  const TENANT_ID = "11111111-1111-4111-8111-111111111111";
  const APP_ID = "22222222-2222-4222-8222-222222222222";
  const TEAM_ID = "33333333-3333-4333-8333-333333333333";
  const SENDER_ID = "44444444-4444-4444-8444-444444444444";
  const CHANNEL_ID = "19:files@thread.tacv2";
  const MESSAGE_ID = "1792632504796";
  const SITE = "https://contoso.sharepoint.com/sites/Engineering";
  const CHANNEL_FILE = `${SITE}/Shared%20Documents/General/Design%20spec.pdf`;
  const OTHER_SITE_FILE =
    "https://contoso.sharepoint.com/sites/Finance/Shared%20Documents/Budget/Design%20spec.pdf";
  const APP_PDF = Buffer.from("%PDF-1.7 read with the app's site grant");
  const USER_PDF = Buffer.from("%PDF-1.7 read with the sender's sign-in");
  const server = useMswServer(...graphAuthHandlers());
  setupTestCacheManager();

  function makeProvider(): MSTeamsProvider {
    return new MSTeamsProvider({
      enabled: true,
      appId: APP_ID,
      appSecret: "test-secret",
      tenantId: TENANT_ID,
      graphTenantId: TENANT_ID,
      graphClientId: APP_ID,
      graphClientSecret: "test-secret",
      groupChatFileSignIn: true,
    });
  }

  function channelMessage(): IncomingChatMessage {
    return {
      messageId: MESSAGE_ID,
      channelId: CHANNEL_ID,
      workspaceId: TEAM_ID,
      senderId: SENDER_ID,
      senderName: "Alice",
      senderEmail: "alice@contoso.com",
      text: "summarize this",
      rawText: "summarize this",
      timestamp: new Date(),
      isThreadReply: false,
      metadata: {
        conversationType: "channel",
        tenantId: TENANT_ID,
        conversationReference: { conversation: { id: CHANNEL_ID } },
      },
    };
  }

  /**
   * A channel message sharing `fileUrl`. The app reads the team's site only
   * when `appGranted`; the sender's token opens the channel's General folder.
   */
  function channelFile(params: { fileUrl: string; appGranted: boolean }) {
    return [
      http.get(
        `https://graph.microsoft.com/v1.0/teams/${TEAM_ID}/channels/:channelId/messages/${MESSAGE_ID}`,
        () =>
          HttpResponse.json({
            id: MESSAGE_ID,
            attachments: [
              {
                contentType: "reference",
                contentUrl: params.fileUrl,
                name: "Design spec.pdf",
              },
            ],
          }),
      ),
      http.get(
        "https://graph.microsoft.com/v1.0/sites/:host/:kind/:name",
        ({ request }) =>
          params.appGranted &&
          request.headers.get("authorization") === "Bearer graph-token"
            ? HttpResponse.json({ id: "site-1" })
            : new HttpResponse(null, { status: 403 }),
      ),
      http.get("https://graph.microsoft.com/v1.0/sites/site-1/drives", () =>
        HttpResponse.json({
          value: [{ id: "drive-app", webUrl: `${SITE}/Shared%20Documents` }],
        }),
      ),
      http.get(
        "https://graph.microsoft.com/v1.0/drives/drive-app/:root/:folder/:file/content",
        () =>
          new HttpResponse(APP_PDF, {
            headers: { "content-type": "application/octet-stream" },
          }),
      ),
      http.get(
        `https://graph.microsoft.com/v1.0/teams/${TEAM_ID}/channels/:channelId/filesFolder`,
        ({ request }) =>
          request.headers.get("authorization") === "Bearer user-token"
            ? HttpResponse.json({
                id: "folder-general",
                webUrl: `${SITE}/Shared%20Documents/General`,
                parentReference: { driveId: "drive-user" },
              })
            : new HttpResponse(null, { status: 403 }),
      ),
      http.get(
        "https://graph.microsoft.com/v1.0/drives/drive-user/items/:folder/:file/content",
        ({ request }) => {
          const path = decodeURIComponent(new URL(request.url).pathname);
          return request.headers.get("authorization") === "Bearer user-token" &&
            path ===
              "/v1.0/drives/drive-user/items/folder-general:/Design spec.pdf:/content"
            ? new HttpResponse(USER_PDF, {
                headers: { "content-type": "application/octet-stream" },
              })
            : new HttpResponse(null, { status: 404 });
        },
      ),
    ];
  }

  async function signInSender(scope: string): Promise<void> {
    await ChatOpsMsTeamsUserConnectionModel.save({
      tenantId: TENANT_ID,
      aadObjectId: SENDER_ID,
      scope,
      tokens: {
        accessToken: "user-token",
        refreshToken: "user-refresh",
        accessTokenExpiresAt: Date.now() + 60 * 60 * 1000,
      },
    });
  }

  function delivered(bytes: Buffer) {
    return [
      {
        status: "delivered",
        attachment: {
          contentType: "application/pdf",
          contentBase64: bytes.toString("base64"),
          name: "Design spec.pdf",
        },
      },
    ];
  }

  test("a channel file the app has no site grant for asks its sender to sign in", async () => {
    server.use(...channelFile({ fileUrl: CHANNEL_FILE, appGranted: false }));
    const provider = makeProvider();
    await provider.initialize();

    const outcomes = await provider.downloadMessageFiles(channelMessage());

    expect(outcomes).toEqual([
      {
        status: "skipped",
        skipped: { name: "Design spec.pdf", reason: "sign_in_required" },
      },
    ]);
  });

  test("a team the app's site grant covers needs no sign-in", async () => {
    server.use(...channelFile({ fileUrl: CHANNEL_FILE, appGranted: true }));
    const provider = makeProvider();
    await provider.initialize();

    const outcomes = await provider.downloadMessageFiles(channelMessage());

    expect(outcomes).toEqual(delivered(APP_PDF));
  });

  test("a sender signed in for channel files has the file read from the channel's folder with their token", async () => {
    server.use(...channelFile({ fileUrl: CHANNEL_FILE, appGranted: false }));
    await signInSender("openid https://graph.microsoft.com/Files.Read.All");
    const provider = makeProvider();
    await provider.initialize();

    const outcomes = await provider.downloadMessageFiles(channelMessage());

    expect(outcomes).toEqual(delivered(USER_PDF));
  });

  test("a sign-in made for group-chat files still asks the sender to sign in for a channel file", async () => {
    server.use(...channelFile({ fileUrl: CHANNEL_FILE, appGranted: false }));
    await signInSender("openid Files.Read");
    const provider = makeProvider();
    await provider.initialize();

    const outcomes = await provider.downloadMessageFiles(channelMessage());

    expect(outcomes).toEqual([
      {
        status: "skipped",
        skipped: { name: "Design spec.pdf", reason: "sign_in_required" },
      },
    ]);
  });

  test("the sender's token never reads a file outside the channel's folder", async () => {
    server.use(...channelFile({ fileUrl: OTHER_SITE_FILE, appGranted: false }));
    await signInSender("openid Files.Read.All");
    const provider = makeProvider();
    await provider.initialize();

    const outcomes = await provider.downloadMessageFiles(channelMessage());

    expect(outcomes).toEqual([
      {
        status: "skipped",
        skipped: { name: "Design spec.pdf", reason: "download_failed" },
      },
    ]);
  });

  test.each([
    ["another team's site", OTHER_SITE_FILE, "download_failed"],
    ["the channel's folder", CHANNEL_FILE, "sign_in_required"],
    [
      "a OneDrive",
      "https://contoso-my.sharepoint.com/personal/bob_contoso_com/Documents/Design%20spec.pdf",
      "sign_in_required",
    ],
  ])(
    "once the channel's folder is known, a denied file in %s gets %s",
    async (_where, fileUrl, reason) => {
      // A signed-in sender's message shows the bot where the channel's folder is.
      server.use(...channelFile({ fileUrl: CHANNEL_FILE, appGranted: false }));
      await signInSender("openid https://graph.microsoft.com/Files.Read.All");
      const provider = makeProvider();
      await provider.initialize();
      await provider.downloadMessageFiles(channelMessage());

      server.use(...channelFile({ fileUrl, appGranted: false }));
      const outcomes = await provider.downloadMessageFiles({
        ...channelMessage(),
        senderId: "55555555-5555-4555-8555-555555555555",
      });

      expect(outcomes).toEqual([
        { status: "skipped", skipped: { name: "Design spec.pdf", reason } },
      ]);
    },
  );

  test("the sign-in card in a channel asks Microsoft for every file the sender can open", async () => {
    const provider = makeProvider();
    await provider.initialize();
    const sent: Activity[] = [];
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — bypass private field
    (provider as any).adapter = {
      continueConversation: async (
        _appId: string,
        _ref: unknown,
        logic: (context: {
          sendActivity: (a: Activity) => void;
        }) => Promise<void>,
      ) => logic({ sendActivity: (activity) => sent.push(activity) }),
    };

    const posted = await provider.requestFileSignIn({
      message: channelMessage(),
      fileNames: ["Design spec.pdf"],
    });

    expect(posted).toBe(true);
    const card = sent[0]?.attachments?.[0]?.content as {
      actions: Array<{ url: string }>;
    };
    const key = new URL(card.actions[0].url).searchParams.get("key") ?? "";
    const authorize = new URL((await provider.beginUserSignIn(key)) ?? "");
    expect(authorize.searchParams.get("scope")?.split(" ")).toContain(
      "https://graph.microsoft.com/Files.Read.All",
    );
  });
});

test.each([
  ["Change which agent handles the conversation", "/select-agent"],
  ["Change which agent handles this conversation", "/select-agent"],
  ["Show current agent for this conversation", "/status"],
  ["Show available commands", "/help"],
  ["Stop the bot reading your group-chat files", "/sign-out"],
  ["Stop the bot reading your files", "/sign-out"],
])(
  "old menu text %s invokes %s after removing the mention",
  async (description, command) => {
    const message = await createProvider().parseWebhookNotification(
      makeActivity({ text: `<at>TestBot</at> ${description}` }),
      {},
    );
    expect(message?.text).toBe(command);
    expect(message?.rawText).toContain(description);
  },
);

test("ordinary prose mentioning agent selection stays ordinary prose", async () => {
  const message = await createProvider().parseWebhookNotification(
    makeActivity({
      text: "Please change which agent handles this conversation later",
    }),
    {},
  );
  expect(message?.text).toBe(
    "Please change which agent handles this conversation later",
  );
});

describe("MSTeamsProvider follow-ups", () => {
  const messageIn = (conversationType: string): IncomingChatMessage => ({
    messageId: "msg-1",
    channelId: "19:abc@thread.tacv2",
    workspaceId: null,
    senderId: "aad-user-1",
    senderName: "Alice",
    text: "",
    rawText: "",
    timestamp: new Date(),
    isThreadReply: true,
    metadata: { conversationType },
  });

  test("a newer message replaces the sender's run wherever the new run still sees the earlier one", () => {
    const provider = createProvider();
    // Chats keep the earlier message in their server-side session.
    expect(provider.supersedesFollowUpsFor(messageIn("personal"))).toBe(true);
    expect(provider.supersedesFollowUpsFor(messageIn("groupChat"))).toBe(true);
    // A channel thread returns it from Graph, so only when Graph is set up.
    expect(provider.supersedesFollowUpsFor(messageIn("channel"))).toBe(false);
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — Graph stand-in
    (provider as any).graphClient = {};
    expect(provider.supersedesFollowUpsFor(messageIn("channel"))).toBe(true);
  });
});

describe("MSTeamsProvider.postGeneratedImages", () => {
  test("shows the images a run drew in a card, each from its signed link", async () => {
    const provider = createProvider();
    const sent: Activity[] = [];
    const adapter = new CloudAdapter();
    adapter.sendActivities = async (_context, activities) => {
      sent.push(...activities);
      return activities.map(() => ({ id: "sent-1" }));
    };
    const context = new TurnContext(
      adapter,
      Activity.fromObject({
        type: "message",
        channelId: "msteams",
        serviceUrl: "https://smba.trafficmanager.net/amer/",
        conversation: {
          id: "19:abc@thread.tacv2",
          conversationType: "channel",
        },
        from: { id: "29:user-1", aadObjectId: "aad-user-1" },
        recipient: { id: "28:app-id-123", name: "TestBot" },
      }),
    );

    await provider.postGeneratedImages({
      originalMessage: {
        messageId: "1700000000001",
        channelId: "19:abc@thread.tacv2",
        workspaceId: null,
        senderId: "aad-user-1",
        senderName: "Test User",
        text: "draw a banana",
        rawText: "draw a banana",
        timestamp: new Date(),
        isThreadReply: false,
        metadata: { turnContext: context },
      },
      images: [
        {
          fileId: "6f0b7c1e-8a33-4c4b-9d4b-0c6f0f9d2f11",
          organizationId: "org-1",
          userId: "user-1",
          filename: "banana.png",
          mimeType: "image/png",
          data: Buffer.from("png"),
        },
      ],
    });

    expect(sent).toHaveLength(1);
    const card = sent[0].attachments?.[0]?.content as {
      body: { type: string; url: string; altText: string }[];
    };
    expect(card.body).toHaveLength(1);
    expect(card.body[0]).toMatchObject({
      type: "Image",
      altText: "banana.png",
    });
    const token = card.body[0].url.split("/images/")[1];
    expect(readGeneratedImageToken(token)).toEqual({
      fileId: "6f0b7c1e-8a33-4c4b-9d4b-0c6f0f9d2f11",
      organizationId: "org-1",
      userId: "user-1",
    });
  });
});

describe("MSTeamsProvider working indicator", () => {
  function turnIn(conversationType: string) {
    const sent: Activity[] = [];
    const adapter = new CloudAdapter();
    adapter.sendActivities = async (_context, activities) => {
      sent.push(...activities);
      return activities.map((_, i) => ({ id: `sent-${sent.length + i}` }));
    };
    const context = new TurnContext(
      adapter,
      Activity.fromObject({
        type: "message",
        channelId: "msteams",
        serviceUrl: "https://smba.trafficmanager.net/amer/",
        conversation: { id: "19:abc@thread.tacv2", conversationType },
        from: { id: "29:user-1", aadObjectId: "aad-user-1" },
        recipient: { id: "28:app-id-123", name: "TestBot" },
      }),
    );
    return {
      sent,
      metadata: { turnContext: context } as Record<string, unknown>,
    };
  }

  test("in a chat, shows typing until the answer, a question, or a stream shows instead", async () => {
    const provider = createProvider();
    const { sent, metadata } = turnIn("personal");

    await provider.setTypingStatus("chat", "", metadata);
    await provider.setTypingStatus("chat", "", metadata);
    expect(sent.map((a) => a.type)).toEqual(["typing", "typing"]);

    for (const state of [
      { questionsOpen: 1 },
      { streamActive: true },
      { replySent: true },
    ]) {
      await provider.setTypingStatus("chat", "", { ...metadata, ...state });
    }
    expect(sent).toHaveLength(2);
  });

  test("in a channel, posts one Thinking card whose Stop names the asker's thread", async () => {
    const provider = createProvider();
    const { sent, metadata } = turnIn("channel");

    await provider.setTypingStatus(
      "19:abc@thread.tacv2",
      "1700000000001",
      metadata,
    );
    await provider.setTypingStatus(
      "19:abc@thread.tacv2",
      "1700000000001",
      metadata,
    );

    expect(sent).toHaveLength(1);
    expect(metadata.placeholderActivityId).toBe("sent-1");
    const card = sent[0].attachments?.[0]?.content as {
      body: { text: string }[];
      actions: { data: unknown }[];
    };
    expect(card.body[0].text).toBe("Thinking...");
    expect(parseStopReplySubmit(card.actions[0].data)).toEqual({
      channelId: "19:abc@thread.tacv2",
      threadId: "1700000000001",
      requesterId: "aad-user-1",
    });
  });

  test("a superseded run deletes its own Thinking card, and only that one", async () => {
    const provider = createProvider();
    const turns = { first: turnIn("channel"), second: turnIn("channel") };
    const deleted: string[] = [];
    for (const [name, turn] of Object.entries(turns)) {
      const context = turn.metadata.turnContext as TurnContext;
      context.adapter.deleteActivity = async (_context, reference) => {
        deleted.push(`${name}:${reference.activityId}`);
      };
      await provider.setTypingStatus("19:abc@thread.tacv2", "1", turn.metadata);
    }

    await provider.removeRunPlaceholder(turns.first.metadata);

    expect(deleted).toEqual(["first:sent-1"]);
    expect(turns.first.metadata.placeholderActivityId).toBeUndefined();
    expect(turns.second.metadata.placeholderActivityId).toBe("sent-1");
  });
});

describe("MSTeamsProvider message links and Stop", () => {
  test("links a channel reply under its thread, and a group-chat message as a chat", () => {
    const channel = new URL(
      buildTeamsMessageLink({
        channelId: "19:abc@thread.tacv2;messageid=1700000000001",
        messageId: "1700000000002",
        threadId: "1700000000001",
        workspaceId: "6f0b7c1e-8a33-4c4b-9d4b-0c6f0f9d2f11",
        tenantId: "tenant-1",
      })!,
    );
    expect(channel.pathname).toBe(
      "/l/message/19%3Aabc%40thread.tacv2/1700000000002",
    );
    expect(Object.fromEntries(channel.searchParams)).toEqual({
      tenantId: "tenant-1",
      groupId: "6f0b7c1e-8a33-4c4b-9d4b-0c6f0f9d2f11",
      parentMessageId: "1700000000001",
    });

    const chat = new URL(
      buildTeamsMessageLink({
        channelId: "19:xyz@thread.v2",
        messageId: "1700000000003",
      })!,
    );
    expect(chat.searchParams.get("context")).toBe('{"contextType":"chat"}');

    // A bot's 1:1 chat has no id the Teams client can open.
    expect(
      buildTeamsMessageLink({
        channelId: "a:1abc",
        messageId: "1700000000004",
      }),
    ).toBeNull();
  });

  test("reads only well-formed Stop submits", () => {
    expect(
      parseStopReplySubmit({
        action: "stopReply",
        c: "19:abc",
        t: "1",
        u: "aad-1",
      }),
    ).toEqual({ channelId: "19:abc", threadId: "1", requesterId: "aad-1" });
    expect(
      parseStopReplySubmit({ action: "stopReply", c: "19:abc" }),
    ).toBeNull();
    expect(
      parseStopReplySubmit({ action: "askUserAnswer", q: "x" }),
    ).toBeNull();
  });
});

describe("MSTeamsProvider long replies", () => {
  test("splits between paragraphs, then lines, keeping every part under the limit", () => {
    const paragraph = (char: string) => char.repeat(40);
    const text = ["a", "b", "c"].map(paragraph).join("\n\n");
    expect(splitTeamsReplyText(text, 100)).toEqual([
      `${paragraph("a")}\n\n${paragraph("b")}`,
      paragraph("c"),
    ]);

    const lines = `${"x".repeat(60)}\n${"y".repeat(60)}`;
    expect(splitTeamsReplyText(lines, 100)).toEqual([
      "x".repeat(60),
      "y".repeat(60),
    ]);

    // Measured in bytes: "é" takes two.
    const parts = splitTeamsReplyText("é".repeat(120), 100);
    expect(parts.join("")).toBe("é".repeat(120));
    for (const part of parts) {
      expect(Buffer.byteLength(part)).toBeLessThanOrEqual(100);
    }
  });

  test("sends a reply too big for one message as several, the footer on the last", async () => {
    const provider = createProvider();
    const sent: string[] = [];
    const context = {
      sendActivity: vi.fn(async (text: string) => {
        sent.push(text);
        return { id: `reply-${sent.length}` };
      }),
    };
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock adapter
    (provider as any).adapter = {
      continueConversation: async (
        _appId: string,
        _ref: unknown,
        callback: (context: unknown) => Promise<void>,
      ) => callback(context),
    };
    const paragraph = "word ".repeat(3000).trim();

    const id = await provider.sendReply({
      originalMessage: {
        messageId: "msg-1",
        channelId: "a:dm",
        workspaceId: null,
        senderId: "aad-user-1",
        senderName: "Alice",
        text: "",
        rawText: "",
        timestamp: new Date(),
        isThreadReply: false,
        metadata: { conversationReference: { conversation: { id: "a:dm" } } },
      },
      text: [paragraph, paragraph].join("\n\n"),
      footer: "🤖 Helper",
    });

    expect(id).toBe("reply-1");
    expect(sent).toHaveLength(2);
    expect(sent[0]).toMatch(/_\(continued below\)_$/);
    expect(sent[0]).not.toContain("🤖 Helper");
    expect(sent[1].endsWith("🤖 Helper")).toBe(true);
  });
});

describe("MSTeamsProvider rich replies", () => {
  setupTestCacheManager();

  function withConversation() {
    const provider = createProvider();
    const sendActivity = vi.fn(async (_activity: unknown) => ({
      id: "card-1",
    }));
    const updateActivity = vi.fn(async (_activity: unknown) => undefined);
    const deleteActivity = vi.fn(async (_id: string) => undefined);
    const continueConversation = vi.fn(
      async (
        _appId: string,
        _ref: unknown,
        callback: (context: unknown) => Promise<void>,
      ) => {
        await callback({ sendActivity, updateActivity, deleteActivity });
      },
    );
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — mock adapter
    (provider as any).adapter = { continueConversation };
    const message: IncomingChatMessage = {
      messageId: "msg-1",
      channelId: "19:abc@thread.tacv2",
      workspaceId: "team-uuid",
      threadId: "19:abc@thread.tacv2;messageid=root-1",
      senderId: "aad-user-1",
      senderName: "Alice",
      text: "",
      rawText: "",
      timestamp: new Date(),
      isThreadReply: true,
      metadata: {
        conversationReference: { conversation: { id: "19:abc" } },
        placeholderActivityId: "thinking-1",
      },
    };
    return {
      provider,
      message,
      sendActivity,
      updateActivity,
      deleteActivity,
    };
  }

  // oxlint-disable-next-line typescript/no-explicit-any -- Adaptive Card JSON
  const cardOf = (activity: any) => activity.attachments[0].content;

  test("asks a question as a card below the reply and shows the requester's answer", async () => {
    const { provider, message, sendActivity, deleteActivity } =
      withConversation();
    const asker = provider.createQuestionElicitation({ message });
    expect(asker).toBeDefined();

    const outcome = asker!.elicit({
      toolName: "archestra__ask_user",
      message: "Which format?",
      requestedSchema: {
        type: "object",
        properties: {
          choice: { type: "string", enum: ["Code 128", "QR code"] },
        },
      },
    });

    await vi.waitFor(() => expect(sendActivity).toHaveBeenCalled());
    // The "Thinking..." placeholder goes, so the answer is posted below.
    expect(deleteActivity).toHaveBeenCalledWith("thinking-1");
    expect(message.metadata?.placeholderActivityId).toBeUndefined();
    const card = cardOf(sendActivity.mock.calls[0][0]);
    const qrButton = card.body
      // oxlint-disable-next-line typescript/no-explicit-any -- Adaptive Card JSON
      .find((item: any) => item.type === "ActionSet")
      // oxlint-disable-next-line typescript/no-explicit-any -- Adaptive Card JSON
      .actions.find((action: any) => action.title === "QR code");

    // The click arrives as an ordinary card submit on the webhook.
    const clickUpdate = vi.fn(async (_activity: unknown) => undefined);
    const clickContext = {
      activity: {
        value: qrButton.data,
        replyToId: "card-1",
        from: { id: "user-1", name: "Alice", aadObjectId: "aad-user-1" },
      },
      updateActivity: clickUpdate,
      sendActivity: vi.fn(),
    };
    // oxlint-disable-next-line typescript/no-explicit-any -- test-only — private method
    await (provider as any).handleQuestionSubmit(
      clickContext,
      qrButton.data && {
        id: qrButton.data.q,
        index: qrButton.data.i,
      },
    );

    await expect(outcome).resolves.toEqual({
      status: "answered",
      result: { action: "accept", content: { choice: "QR code" } },
    });
    // oxlint-disable-next-line typescript/no-explicit-any -- Activity JSON
    const updated = clickUpdate.mock.calls[0][0] as any;
    expect(updated.id).toBe("card-1");
    expect(JSON.stringify(cardOf(updated))).toContain(
      "✅ Alice picked **QR code**",
    );
  });
});
