import {
  RESPONSE_CACHE_HEADER,
  RESPONSE_CACHE_TTL_HEADER,
} from "@archestra/shared";
import { HttpResponse, http } from "msw";
import { afterEach, beforeEach, vi } from "vitest";
import config from "@/config";
import db, { schema } from "@/database";
import { createFastifyInstance } from "@/fastify-instance";
import {
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
  VirtualApiKeyModel,
} from "@/models";
import LimitModel from "@/models/limit";
import LlmThroughputModel from "@/models/llm-throughput";
import { accessGrants, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { useMswServer } from "@/test/msw";
import { planResponseCache } from "./response-cache";
import openAiProxyRoutes from "./routes/openai";

const server = useMswServer();
setupTestCacheManager();

const UPSTREAM = "http://response-cache.example.test/v1";

/**
 * The response cache as a caller meets it: real proxy routes, with a stand-in
 * for the provider that counts how often it is called.
 */
const cacheTest = test.extend<{
  proxy: {
    organizationId: string;
    /** Requests the provider received. */
    upstreamCalls: () => number;
    /** Make the provider fail from now on. */
    breakProvider: () => void;
    ask: (options?: {
      prompt?: string;
      stream?: boolean;
      ttl?: string | null;
      key?: "first" | "second";
    }) => Promise<{
      statusCode: number;
      body: string;
      cache: string | undefined;
    }>;
  };
}>({
  proxy: async (
    { makeOrganization, makeAgent, makeSecret, makeLlmProviderApiKey },
    use,
  ) => {
    const org = await makeOrganization();
    const agent = await makeAgent({
      organizationId: org.id,
      agentType: "llm_proxy",
    });
    const model = await ModelModel.create({
      provider: "openai",
      modelId: "cached-model",
      externalId: "openai/cached-model",
      customPricePerMillionInput: "2",
      customPricePerMillionOutput: "10",
      inputModalities: ["text"],
      outputModalities: ["text"],
    });
    // Two connections to one provider: an answer is never shared between them.
    const tokens: Record<string, string> = {};
    for (const name of ["first", "second"]) {
      const key = await makeLlmProviderApiKey(
        org.id,
        (await makeSecret({ secret: { apiKey: `provider-key-${name}` } })).id,
        { provider: "openai", baseUrl: UPSTREAM },
      );
      await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [
        model.id,
      ]);
      tokens[name] = (
        await VirtualApiKeyModel.create({
          organizationId: org.id,
          name,
          ...accessGrants("org"),
          providerApiKeys: [{ provider: "openai", providerApiKeyId: key.id }],
        })
      ).value;
    }
    let calls = 0;
    let broken = false;
    server.use(
      http.post(`${UPSTREAM}/chat/completions`, async ({ request }) => {
        calls++;
        if (broken)
          return HttpResponse.json(
            { error: { message: "provider is down" } },
            { status: 500 },
          );
        const body = (await request.json()) as { stream?: boolean };
        const common = {
          id: `completion-${calls}`,
          created: 1,
          model: "cached-model",
        };
        // Each call answers differently, so a repeat is told from a fresh one.
        const content = `answer ${calls}`;
        if (body.stream)
          return new HttpResponse(
            [
              {
                ...common,
                object: "chat.completion.chunk",
                choices: [
                  { index: 0, delta: { content }, finish_reason: null },
                ],
              },
              {
                ...common,
                object: "chat.completion.chunk",
                choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
                usage: {
                  prompt_tokens: 5,
                  completion_tokens: 2,
                  total_tokens: 7,
                },
              },
            ]
              .map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`)
              .join("")
              .concat("data: [DONE]\n\n"),
            { headers: { "content-type": "text/event-stream" } },
          );
        return HttpResponse.json({
          ...common,
          object: "chat.completion",
          choices: [
            {
              index: 0,
              message: { role: "assistant", content },
              finish_reason: "stop",
            },
          ],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 7 },
        });
      }),
    );
    const app = createFastifyInstance();
    await app.register(openAiProxyRoutes);
    try {
      await use({
        organizationId: org.id,
        upstreamCalls: () => calls,
        breakProvider: () => {
          broken = true;
        },
        ask: async ({
          prompt = "Hello",
          stream = false,
          ttl = "60",
          key = "first",
        } = {}) => {
          const response = await app.inject({
            method: "POST",
            url: `/v1/openai/${agent.id}/chat/completions`,
            headers: {
              authorization: `Bearer ${tokens[key]}`,
              ...(ttl === null ? {} : { [RESPONSE_CACHE_TTL_HEADER]: ttl }),
            },
            payload: {
              model: "cached-model",
              stream,
              messages: [{ role: "user", content: prompt }],
            },
          });
          const header = response.headers[RESPONSE_CACHE_HEADER];
          return {
            statusCode: response.statusCode,
            body: response.body,
            cache: typeof header === "string" ? header : undefined,
          };
        },
      });
    } finally {
      await app.close();
    }
  },
});

let enabled: boolean;
beforeEach(() => {
  enabled = config.llmProxy.responseCacheEnabled;
  config.llmProxy.responseCacheEnabled = true;
});
afterEach(() => {
  config.llmProxy.responseCacheEnabled = enabled;
});

cacheTest(
  "answers an exact repeat from the cache without calling the provider",
  async ({ proxy }) => {
    const first = await proxy.ask();
    const second = await proxy.ask();

    expect(first).toMatchObject({ statusCode: 200, cache: "miss" });
    expect(second).toMatchObject({ statusCode: 200, cache: "hit" });
    expect(second.body).toBe(first.body);
    expect(proxy.upstreamCalls()).toBe(1);
  },
);

cacheTest(
  "records a cached answer as a request that used no tokens and cost nothing",
  async ({ proxy }) => {
    const requests = await LimitModel.create({
      entityType: "organization",
      entityId: proxy.organizationId,
      limitType: "requests",
      cleanupInterval: "calendar_day",
      limitValue: 100,
    });
    const tokens = await LimitModel.create({
      entityType: "organization",
      entityId: proxy.organizationId,
      limitType: "tokens",
      cleanupInterval: "calendar_day",
      limitValue: 1_000_000,
    });

    expect(await proxy.ask()).toMatchObject({ statusCode: 200, cache: "miss" });
    expect(await proxy.ask()).toMatchObject({ statusCode: 200, cache: "hit" });

    const rows = await db.select().from(schema.interactionsTable);
    expect(rows).toHaveLength(2);
    const fresh = rows.find((row) => row.inputTokens === 5);
    const cached = rows.find((row) => row !== fresh);
    expect(Number(fresh?.cost)).toBeGreaterThan(0);
    expect(cached).toMatchObject({
      inputTokens: 0,
      outputTokens: 0,
      failed: false,
    });
    expect(Number(cached?.cost)).toBe(0);
    const usage = await LlmThroughputModel.usage([requests, tokens]);
    expect(usage.get(requests.id)?.currentUsage).toBe(2);
    expect(usage.get(tokens.id)?.currentUsage).toBe(7);
  },
);

cacheTest(
  "replays a stream chunk for chunk, and keeps streamed and whole answers apart",
  async ({ proxy }) => {
    const first = await proxy.ask({ stream: true });
    const second = await proxy.ask({ stream: true });
    const whole = await proxy.ask();

    expect(first.cache).toBe("miss");
    expect(second.cache).toBe("hit");
    expect(second.body).toBe(first.body);
    expect(second.body).toContain("answer 1");
    expect(second.body).toContain("[DONE]");
    // The same request without streaming is a different answer shape.
    expect(whole.cache).toBe("miss");
    expect(proxy.upstreamCalls()).toBe(2);
  },
);

cacheTest(
  "calls the provider when the request, the connection or the opt-in differs",
  async ({ proxy }) => {
    await proxy.ask();

    expect((await proxy.ask({ prompt: "Something else" })).cache).toBe("miss");
    expect((await proxy.ask({ key: "second" })).cache).toBe("miss");
    // A caller that does not ask gets a fresh answer and no header.
    const plain = await proxy.ask({ ttl: null });
    expect(plain.cache).toBeUndefined();
    expect(plain.body).toContain("answer 4");
    expect(proxy.upstreamCalls()).toBe(4);
  },
);

cacheTest("does not keep a failed answer", async ({ proxy }) => {
  proxy.breakProvider();

  const first = await proxy.ask();
  const second = await proxy.ask();

  expect(first.statusCode).toBeGreaterThanOrEqual(500);
  expect(second.statusCode).toBeGreaterThanOrEqual(500);
  expect(proxy.upstreamCalls()).toBeGreaterThanOrEqual(2);
});

cacheTest("refuses a time-to-live it cannot honour", async ({ proxy }) => {
  for (const ttl of ["0", "soon", "1.5", "604801"])
    expect((await proxy.ask({ ttl })).statusCode).toBe(400);
  expect(proxy.upstreamCalls()).toBe(0);
});

cacheTest("ignores the header while the feature is off", async ({ proxy }) => {
  config.llmProxy.responseCacheEnabled = false;

  await proxy.ask();
  const second = await proxy.ask();

  expect(second.cache).toBeUndefined();
  expect(proxy.upstreamCalls()).toBe(2);
});

cacheTest(
  "gives back the bytes of a stream event as bytes",
  async ({ proxy }) => {
    // A Bedrock stream event carries raw bytes, which JSON alone would lose.
    const plan = () =>
      planResponseCache({
        requestHeaders: { [RESPONSE_CACHE_TTL_HEADER]: "60" },
        eligible: true,
        organizationId: proxy.organizationId,
        provider: "bedrock",
        interactionType: "bedrock:converse",
        upstream: { providerApiKeyId: "connection" },
        streaming: true,
        request: { modelId: "a-model" },
        onOutcome: () => {},
      });
    const event = { delta: { text: "hi" }, raw: new Uint8Array([0, 255, 7]) };
    const read = async (cache: ReturnType<typeof plan>) => {
      const chunks: unknown[] = [];
      const stream = await cache
        ?.wrap({
          execute: async () => null,
          executeStream: async () =>
            (async function* () {
              yield event;
            })(),
        })
        .executeStream({});
      for await (const chunk of stream ?? []) chunks.push(chunk);
      return chunks;
    };

    const first = plan();
    await read(first);
    await first?.commit();
    const second = plan();
    const [replayed] = (await read(second)) as [typeof event];

    expect(second?.hit).toBe(true);
    expect(replayed.delta).toEqual({ text: "hi" });
    expect(replayed.raw).toBeInstanceOf(Uint8Array);
    expect([...replayed.raw]).toEqual([0, 255, 7]);
  },
);

cacheTest(
  "does not give a caller an answer older than it asked for",
  async ({ proxy }) => {
    await proxy.ask({ ttl: "600" });
    const now = Date.now();
    const clock = vi.spyOn(Date, "now").mockReturnValue(now + 120_000);
    try {
      const impatient = await proxy.ask({ ttl: "60" });
      expect(impatient.cache).toBe("miss");
    } finally {
      clock.mockRestore();
    }
    expect(proxy.upstreamCalls()).toBe(2);
  },
);
