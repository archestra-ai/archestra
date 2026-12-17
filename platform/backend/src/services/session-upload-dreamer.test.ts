import { gzipSync } from "node:zlib";
import { eq } from "drizzle-orm";
import { HttpResponse, http } from "msw";
import { vi } from "vitest";
import config from "@/config";
import db, { schema } from "@/database";
import {
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
  OrganizationModel,
} from "@/models";
import CodingSessionModel from "@/models/coding-session";
import {
  signedInDevice,
  sha256,
} from "@/routes/session-upload/session-upload.test-helpers";
import { encodeOpenAiCodexCredential } from "@/services/openai-codex-credentials";
import { describe, expect, test } from "@/test";
import { useMswServer } from "@/test/msw";
import { mineSession, resolveMiner } from "./session-upload-dreamer";

const BASE_URL = "https://llm.test/v1";
const MODEL = "dreamer-model";
const server = useMswServer();

describe("mineSession", () => {
  test("reviews an uploaded session into a dreamer record, then only the prompts that came after", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const { organizationId, userId, deviceId } = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const model = serveModel(
      '{"tasks": [{"id": "", "did": "built the page", "steps": "ran the tests"}]}',
    );
    const id = await upload({ organizationId, userId, deviceId, prompts: 3 });

    await mine(id);

    expect(model.prompts).toHaveLength(1);
    const [record] = await db.select().from(schema.dreamerRecordsTable);
    expect(record).toMatchObject({
      organizationId,
      userId,
      sessionId: "s1",
      repo: "git@example.com:org/demo.git",
      project: "demo",
      day: "2026-12-01",
      title: "prompt 0",
      promptsReviewed: 3,
      tasks: [
        {
          id: "t0",
          did: "built the page",
          skill: null,
          steps: "ran the tests",
        },
      ],
    });

    // The session grew to 12 prompts: one review, from the fourth prompt on.
    await upload({ organizationId, userId, deviceId, prompts: 12 });
    await mine(id);

    expect(model.prompts).toHaveLength(2);
    expect(model.prompts[1]).toContain("built the page");
    expect(model.prompts[1]).toContain("the first 3 prompts were reviewed");
    const [grown] = await db.select().from(schema.dreamerRecordsTable);
    expect(grown.promptsReviewed).toBe(12);

    // Logs show each call of the Miner, with its model but not its text.
    await vi.waitFor(async () => {
      const calls = await db
        .select()
        .from(schema.interactionsTable)
        .where(eq(schema.interactionsTable.source, "dreamer:miner"));
      expect(calls).toHaveLength(2);
      expect(calls[0].model).toBe(MODEL);
      expect(JSON.stringify(calls[0].request)).not.toContain("prompt 0");
      expect(JSON.stringify(calls[0].response)).not.toContain("built the page");
    });
  });

  test("keeps no record of a session the Miner finds private, and never reviews it again", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const owner = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const model = serveModel('{"skip": "medical"}');
    const id = await upload({ ...owner, prompts: 3 });

    await mine(id);
    await upload({ ...owner, prompts: 12 });
    await mine(id);

    expect(model.prompts).toHaveLength(1);
    expect(await db.select().from(schema.dreamerRecordsTable)).toEqual([]);
    const [session] = await db
      .select({ minerState: schema.codingSessionsTable.minerState })
      .from(schema.codingSessionsTable)
      .where(eq(schema.codingSessionsTable.id, id));
    expect(session.minerState).toMatchObject({
      pieces: { s1: { skipped: "medical" } },
    });
  });

  test("reviews each piece between two compactions as a session of its own", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const owner = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const model = serveModel(
      '{"tasks": [{"id": "", "did": "built the page"}]}',
    );
    const id = await upload({ ...owner, prompts: 6, compactAfter: 3 });

    await mine(id);

    expect(model.prompts).toHaveLength(2);
    expect(model.prompts[0]).toContain("[User]: prompt 2\n");
    expect(model.prompts[0]).not.toContain("prompt 3");
    expect(model.prompts[1]).toContain("[User]: prompt 3\n");
    expect(model.prompts[1]).not.toContain("continued");
    const records = await db
      .select({
        sessionId: schema.dreamerRecordsTable.sessionId,
        promptsReviewed: schema.dreamerRecordsTable.promptsReviewed,
      })
      .from(schema.dreamerRecordsTable);
    expect(records).toEqual(
      expect.arrayContaining([
        { sessionId: "s1", promptsReviewed: 3 },
        { sessionId: "s1-c1", promptsReviewed: 3 },
      ]),
    );
    expect(records).toHaveLength(2);
  });
  test("reviews a session with a ChatGPT subscription key on its Codex backend", async ({
    makeOrganization,
    makeUser,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const owner = await setup({
      makeOrganization,
      makeUser,
      makeSecret,
      makeLlmProviderApiKey,
      apiKey: encodeOpenAiCodexCredential({
        refreshToken: "refresh-token",
        accessToken: "access-token",
        accessTokenExpiresAtMs: Date.now() + 3_600_000,
        accountId: "account-1",
      }),
    });
    const codex = serveCodex(
      '{"tasks": [{"id": "", "did": "built the page"}]}',
    );
    const id = await upload({ ...owner, prompts: 3 });

    await mine(id);

    const [record] = await db.select().from(schema.dreamerRecordsTable);
    expect(record.tasks).toMatchObject([{ did: "built the page" }]);
    expect(codex.calls).toHaveLength(1);
    const [{ body, headers }] = codex.calls;
    expect(headers.get("authorization")).toBe("Bearer access-token");
    expect(headers.get("chatgpt-account-id")).toBe("account-1");
    expect(body).toMatchObject({ model: MODEL, stream: true, store: false });
    expect(
      body,
      "the Codex backend refuses max_output_tokens",
    ).not.toHaveProperty("max_output_tokens");
    expect(
      body.input[0].role,
      "the system prompt goes as a developer message",
    ).toBe("developer");
  });
});

// === helpers ===

async function mine(codingSessionId: string) {
  const [session] = await db
    .select({ organizationId: schema.codingSessionsTable.organizationId })
    .from(schema.codingSessionsTable)
    .where(eq(schema.codingSessionsTable.id, codingSessionId));
  await mineSession({
    codingSessionId,
    ask: await resolveMiner(session.organizationId),
    signal: new AbortController().signal,
  });
}

/** The model, giving the same answer to every prompt. */
function serveModel(content: string) {
  const prompts: string[] = [];
  server.use(
    http.post(`${BASE_URL}/chat/completions`, async ({ request }) => {
      const body = (await request.json()) as {
        messages: Array<{ role: string; content: string }>;
      };
      prompts.push(
        body.messages.find(({ role }) => role === "user")?.content ?? "",
      );
      return HttpResponse.json({
        id: "chatcmpl-test",
        object: "chat.completion",
        created: 0,
        model: MODEL,
        choices: [
          {
            index: 0,
            message: { role: "assistant", content },
            finish_reason: "stop",
          },
        ],
        usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 },
      });
    }),
  );
  return { prompts };
}

/**
 * An organization with a default model, and a person with a connected client.
 * The model's key holds `apiKey`, a test key unless given.
 */
async function setup(fixtures: {
  makeOrganization: () => Promise<{ id: string }>;
  makeUser: () => Promise<{ id: string }>;
  makeSecret: (input: {
    secret: Record<string, string>;
  }) => Promise<{ id: string }>;
  makeLlmProviderApiKey: (
    organizationId: string,
    secretId: string,
    input: { provider: "openai"; baseUrl: string },
  ) => Promise<{ id: string }>;
  apiKey?: string;
}) {
  const organizationId = (await fixtures.makeOrganization()).id;
  const userId = (await fixtures.makeUser()).id;
  const secret = await fixtures.makeSecret({
    secret: { apiKey: fixtures.apiKey ?? "test-key" },
  });
  const key = await fixtures.makeLlmProviderApiKey(organizationId, secret.id, {
    provider: "openai",
    baseUrl: BASE_URL,
  });
  const model = await ModelModel.create({
    provider: "openai",
    modelId: MODEL,
    externalId: `openai/${MODEL}`,
    inputModalities: ["text"],
    outputModalities: ["text"],
    outputLength: 4096,
  });
  await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [model.id]);
  await OrganizationModel.patch(organizationId, {
    defaultLlmApiKeyId: key.id,
    defaultModelId: model.id,
  });
  const { deviceId } = await signedInDevice({ organizationId, userId });
  return { organizationId, userId, deviceId };
}

/**
 * The Codex backend of a ChatGPT subscription, streaming the same answer to
 * every call.
 */
function serveCodex(content: string) {
  const calls: Array<{
    body: { input: Array<{ role: string }> } & Record<string, unknown>;
    headers: Headers;
  }> = [];
  server.use(
    http.post(
      `${config.llm.openai.codex.apiBaseUrl}/responses`,
      async ({ request }) => {
        calls.push({
          body: (await request.json()) as (typeof calls)[number]["body"],
          headers: request.headers,
        });
        const message = {
          type: "message",
          id: "msg_test",
          role: "assistant",
          status: "completed",
          content: [{ type: "output_text", text: content, annotations: [] }],
        };
        const response = {
          id: "resp_test",
          object: "response",
          created_at: 1,
          model: MODEL,
          status: "completed",
          output: [message],
          usage: { input_tokens: 10, output_tokens: 5 },
        };
        const events = [
          {
            type: "response.created",
            response: { ...response, status: "in_progress", output: [] },
          },
          {
            type: "response.output_item.added",
            output_index: 0,
            item: { ...message, content: [] },
          },
          {
            type: "response.output_text.delta",
            item_id: "msg_test",
            output_index: 0,
            content_index: 0,
            delta: content,
          },
          { type: "response.output_item.done", output_index: 0, item: message },
          { type: "response.completed", response },
        ];
        return new HttpResponse(
          events.map((event) => `data: ${JSON.stringify(event)}\n\n`).join(""),
          { headers: { "content-type": "text/event-stream" } },
        );
      },
    ),
  );
  return { calls };
}

/**
 * Uploads session `s1` with `prompts` typed prompts, five minutes apart, and
 * a compaction after prompt `compactAfter`, if given.
 */
async function upload(params: {
  organizationId: string;
  userId: string;
  deviceId: string;
  prompts: number;
  compactAfter?: number;
}): Promise<string> {
  const at = (minutes: number) =>
    new Date(Date.UTC(2026, 11, 1, 10, minutes)).toISOString();
  const lines = Array.from({ length: params.prompts }, (_, n) =>
    JSON.stringify({
      type: "user",
      timestamp: at(5 * n),
      message: { role: "user", content: `prompt ${n}` },
    }),
  );
  if (params.compactAfter !== undefined) {
    lines.splice(
      params.compactAfter,
      0,
      JSON.stringify({
        type: "user",
        timestamp: at(5 * params.compactAfter - 1),
        isCompactSummary: true,
        message: {
          role: "user",
          content: "This session is being continued from a previous one.",
        },
      }),
    );
  }
  const text = `${lines.join("\n")}\n`;
  const entry = {
    path: "s1.jsonl",
    size: Buffer.byteLength(text),
    sha256: sha256(text),
  };
  const owner = {
    organizationId: params.organizationId,
    userId: params.userId,
  };
  await CodingSessionModel.upsert({
    owner,
    desktopDeviceId: params.deviceId,
    clientId: "claude-code",
    sessionId: "s1",
    body: {
      repo: "git@example.com:org/demo.git",
      project: "demo",
      title: "",
      startedAt: null,
      endedAt: null,
      checkout: "",
      files: [entry],
    },
  });
  const session = await CodingSessionModel.find({
    owner,
    clientId: "claude-code",
    sessionId: "s1",
  });
  if (!session) throw new Error("the session was not stored");
  await CodingSessionModel.putFile({
    codingSessionId: session.id,
    ...entry,
    gzip: gzipSync(text),
  });
  return session.id;
}
