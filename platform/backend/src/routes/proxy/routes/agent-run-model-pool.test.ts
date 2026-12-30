import { EventStreamCodec } from "@smithy/eventstream-codec";
import { fromUtf8, toUtf8 } from "@smithy/util-utf8";
import type { LightMyRequestResponse } from "fastify";
import { HttpResponse, http } from "msw";
import { vi } from "vitest";
import config from "@/config";
import { createFastifyInstance } from "@/fastify-instance";
import {
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
  ModelPoolModel,
  VirtualApiKeyModel,
} from "@/models";
import { accessGrants, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { useMswServer } from "@/test/msw";
import anthropicProxyRoutes from "./anthropic";
import bedrockProxyRoutes from "./bedrock";
import modelRouterRoutes from "./model-router";

// The key of an Agent Runtime run whose agent is on a model pool. The run's
// client names the one model it was started on, on its one provider key; the
// proxy serves that model through the pool, so the same model on a second
// connection stands behind the first. The real routes, auth and pool logic:
// only the providers' HTTP endpoints are stubbed.
const server = useMswServer();
setupTestCacheManager();

const firstAnthropic = "https://anthropic-first.example.test";
const secondAnthropic = "https://anthropic-second.example.test";
const firstOpenAi = "https://openai-first.example.test/v1";
const secondOpenAi = "https://openai-second.example.test/v1";
const firstBedrock = "https://bedrock-first.example.test";
const secondBedrock = "https://bedrock-second.example.test";
const claude = "claude-sonnet-4-6";
const gpt = "gpt-5.2";
const bedrockClaude = "us.anthropic.claude-sonnet-4-6-v1:0";

type Provider = "anthropic" | "openai" | "bedrock";

const runTest = test.extend<{
  run: {
    /**
     * A run key on `provider`'s first connection. With `pooled`, the launch
     * bound it to a pool of `members` and to the first connection's model,
     * the pool's first member unless `startMemberLeft`. A member is on a
     * second connection of its provider, or with `onFirstKey` on the run's.
     */
    key: (params: {
      provider: Provider;
      pooled: boolean;
      members?: Array<{
        provider: Provider;
        modelId: string;
        onFirstKey?: boolean;
      }>;
      /** The pool lost the member the run started on. */
      startMemberLeft?: boolean;
      /** The run started on the same-named model of this other provider. */
      startedOn?: Provider;
    }) => Promise<{
      token: string;
      firstKeyId: string;
      memberKeyIds: string[];
    }>;
    ask: (params: {
      url: string;
      token: string;
      payload: Record<string, unknown>;
    }) => Promise<LightMyRequestResponse>;
    /** Calls each upstream received, by origin. */
    upstream: Record<string, ReturnType<typeof vi.fn>>;
  };
}>({
  run: async (
    { makeOrganization, makeAgent, makeSecret, makeLlmProviderApiKey },
    use,
  ) => {
    const original = { ...config.llm.bedrock };
    config.llm.bedrock.iamAuthEnabled = false;
    const org = await makeOrganization();
    const agent = await makeAgent({
      organizationId: org.id,
      agentType: "agent",
    });
    const origins: Record<Provider, [string, string]> = {
      anthropic: [firstAnthropic, secondAnthropic],
      openai: [firstOpenAi, secondOpenAi],
      bedrock: [firstBedrock, secondBedrock],
    };
    const firstModel: Record<Provider, string> = {
      anthropic: claude,
      openai: gpt,
      bedrock: bedrockClaude,
    };
    const createKey = async (provider: Provider, baseUrl: string) =>
      makeLlmProviderApiKey(
        org.id,
        (await makeSecret({ secret: { apiKey: `key-for-${baseUrl}` } })).id,
        { provider, baseUrl },
      );

    const unavailable = () =>
      HttpResponse.json({ message: "Synthetic outage" }, { status: 503 });
    const upstream = Object.fromEntries(
      Object.values(origins)
        .flat()
        .map((origin) => [origin, vi.fn((_body: unknown) => unavailable())]),
    );
    server.use(
      ...[firstAnthropic, secondAnthropic].map((origin) =>
        http.post(`${origin}/v1/messages`, async ({ request }) =>
          upstream[origin](await request.json()),
        ),
      ),
      ...[firstOpenAi, secondOpenAi].flatMap((origin) =>
        ["chat/completions", "responses"].map((path) =>
          http.post(`${origin}/${path}`, async ({ request }) =>
            upstream[origin](await request.json()),
          ),
        ),
      ),
      ...[firstBedrock, secondBedrock].map((origin) =>
        http.post(`${origin}/model/:modelId/:operation`, async ({ request }) =>
          upstream[origin](await request.json()),
        ),
      ),
    );

    const app = createFastifyInstance();
    await app.register(anthropicProxyRoutes);
    await app.register(bedrockProxyRoutes);
    await app.register(modelRouterRoutes);
    try {
      await use({
        key: async ({
          provider,
          pooled,
          members,
          startMemberLeft,
          startedOn,
        }) => {
          const first = await createKey(provider, origins[provider][0]);
          // The Unified Model API routes to a model its key's connection lists.
          const model = await ModelModel.upsert({
            externalId: `${provider}/${firstModel[provider]}`,
            provider,
            modelId: firstModel[provider],
            inputModalities: ["text"],
            outputModalities: ["text"],
            lastSyncedAt: new Date(),
          });
          await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(first.id, [
            model.id,
          ]);
          const others = await Promise.all(
            (members ?? [{ provider, modelId: firstModel[provider] }]).map(
              async (member) => ({
                key: member.onFirstKey
                  ? first
                  : await createKey(
                      member.provider,
                      origins[member.provider][1],
                    ),
                modelId: member.modelId,
              }),
            ),
          );
          const pool = await ModelPoolModel.create({
            organizationId: org.id,
            input: {
              name: `run-pool-${crypto.randomUUID()}`,
              members: [
                ...(startMemberLeft
                  ? []
                  : [{ key: first, modelId: firstModel[provider] }]),
                ...others,
              ].map(({ key, modelId }, index) => ({
                providerApiKeyId: key.id,
                modelId,
                priority: index + 1,
                weight: 1,
                enabled: true,
              })),
            },
          });
          const { value } = await VirtualApiKeyModel.create({
            organizationId: org.id,
            name: "agent-run",
            ...accessGrants("org"),
            providerApiKeys: [{ provider, providerApiKeyId: first.id }],
            runModelPool: pooled
              ? {
                  id: pool.id,
                  model: `${startedOn ?? provider}:${firstModel[provider]}`,
                }
              : null,
          });
          return {
            token: value,
            firstKeyId: first.id,
            memberKeyIds: others.map(({ key }) => key.id),
          };
        },
        ask: ({ url, token, payload }) =>
          app.inject({
            method: "POST",
            url: url.replace(":agentId", agent.id),
            headers: {
              authorization: `Bearer ${token}`,
              "anthropic-version": "2023-06-01",
            },
            payload,
          }),
        upstream,
      });
    } finally {
      Object.assign(config.llm.bedrock, original);
      await app.close();
    }
  },
});

const anthropicMessage = (model: string) => ({
  id: "msg_synthetic",
  type: "message",
  role: "assistant",
  model,
  content: [{ type: "text", text: "from the second connection" }],
  stop_reason: "end_turn",
  stop_sequence: null,
  usage: { input_tokens: 7, output_tokens: 4 },
});

const anthropicEvents = (model: string) => [
  {
    type: "message_start",
    message: {
      ...anthropicMessage(model),
      content: [],
      stop_reason: null,
    },
  },
  {
    type: "content_block_start",
    index: 0,
    content_block: { type: "text", text: "" },
  },
  {
    type: "content_block_delta",
    index: 0,
    delta: { type: "text_delta", text: "from the second connection" },
  },
  { type: "content_block_stop", index: 0 },
  {
    type: "message_delta",
    delta: { stop_reason: "end_turn", stop_sequence: null },
    usage: { output_tokens: 4 },
  },
  { type: "message_stop" },
];

const anthropicRequest = (model: string) => ({
  url: "/v1/anthropic/:agentId/v1/messages",
  payload: {
    model,
    max_tokens: 64,
    messages: [{ role: "user", content: "hello" }],
  },
});

runTest(
  "an Anthropic run fails over to the pool's next connection",
  async ({ run }) => {
    const { token, firstKeyId, memberKeyIds } = await run.key({
      provider: "anthropic",
      pooled: true,
    });
    run.upstream[secondAnthropic].mockImplementation(() =>
      HttpResponse.json(anthropicMessage(claude)),
    );

    const response = await run.ask({ token, ...anthropicRequest(claude) });

    expect(response.statusCode, response.body).toBe(200);
    expect(run.upstream[firstAnthropic]).toHaveBeenCalled();
    expect(run.upstream[secondAnthropic]).toHaveBeenCalledWith(
      expect.objectContaining({ model: claude }),
    );
    expect(response.headers["x-archestra-provider-key"]).toBe(memberKeyIds[0]);
    expect(response.headers["x-archestra-provider-key"]).not.toBe(firstKeyId);
    expect(response.json()).toMatchObject({
      model: claude,
      content: [{ type: "text", text: "from the second connection" }],
    });
  },
);

runTest(
  "a run whose key is bound to no pool stays on its one connection",
  async ({ run }) => {
    const { token } = await run.key({ provider: "anthropic", pooled: false });
    run.upstream[secondAnthropic].mockImplementation(() =>
      HttpResponse.json(anthropicMessage(claude)),
    );

    const response = await run.ask({ token, ...anthropicRequest(claude) });

    expect(response.statusCode, response.body).toBeGreaterThanOrEqual(500);
    expect(run.upstream[firstAnthropic]).toHaveBeenCalled();
    expect(run.upstream[secondAnthropic]).not.toHaveBeenCalled();
  },
);

runTest(
  "a pooled run asking for a model outside its pool stays on its one connection",
  async ({ run }) => {
    const { token } = await run.key({ provider: "anthropic", pooled: true });
    run.upstream[firstAnthropic].mockImplementation(() =>
      HttpResponse.json(anthropicMessage("claude-haiku-4-5")),
    );

    const response = await run.ask({
      token,
      ...anthropicRequest("claude-haiku-4-5"),
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(run.upstream[firstAnthropic]).toHaveBeenCalledWith(
      expect.objectContaining({ model: "claude-haiku-4-5" }),
    );
    // A request the pool serves names the key that answered; this one is not.
    expect(response.headers["x-archestra-provider-key"]).toBeUndefined();
    expect(run.upstream[secondAnthropic]).not.toHaveBeenCalled();
  },
);

runTest(
  "a pooled run asking for a pool model it did not start on stays on its one connection",
  async ({ run }) => {
    const { token } = await run.key({
      provider: "anthropic",
      pooled: true,
      members: [
        {
          provider: "anthropic",
          modelId: "claude-haiku-4-5",
          onFirstKey: true,
        },
        { provider: "anthropic", modelId: claude },
      ],
    });
    run.upstream[firstAnthropic].mockImplementation(() =>
      HttpResponse.json(anthropicMessage("claude-haiku-4-5")),
    );

    const response = await run.ask({
      token,
      ...anthropicRequest("claude-haiku-4-5"),
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(run.upstream[firstAnthropic]).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ model: "claude-haiku-4-5" }),
    );
    expect(response.headers["x-archestra-provider-key"]).toBeUndefined();
    expect(run.upstream[secondAnthropic]).not.toHaveBeenCalled();
  },
);

runTest(
  "a run stays on its pool after the pool loses the model the run started on",
  async ({ run }) => {
    const { token, memberKeyIds } = await run.key({
      provider: "anthropic",
      pooled: true,
      startMemberLeft: true,
    });
    run.upstream[secondAnthropic].mockImplementation(() =>
      HttpResponse.json(anthropicMessage(claude)),
    );

    const response = await run.ask({ token, ...anthropicRequest(claude) });

    expect(response.statusCode, response.body).toBe(200);
    expect(run.upstream[firstAnthropic]).not.toHaveBeenCalled();
    expect(response.headers["x-archestra-provider-key"]).toBe(memberKeyIds[0]);
  },
);

for (const surface of ["chat/completions", "responses"] as const) {
  for (const model of [gpt, `openai:${gpt}`]) {
    runTest(
      `a Unified Model API run fails over to the pool's next connection (${surface}, model ${model})`,
      async ({ run }) => {
        const { token, memberKeyIds } = await run.key({
          provider: "openai",
          pooled: true,
        });
        run.upstream[secondOpenAi].mockImplementation(() =>
          HttpResponse.json(
            surface === "responses"
              ? {
                  id: "resp_synthetic",
                  object: "response",
                  created_at: 1,
                  status: "completed",
                  model: gpt,
                  output: [
                    {
                      id: "msg_synthetic",
                      type: "message",
                      role: "assistant",
                      status: "completed",
                      content: [
                        {
                          type: "output_text",
                          text: "from the second connection",
                          annotations: [],
                        },
                      ],
                    },
                  ],
                  usage: {
                    input_tokens: 7,
                    output_tokens: 4,
                    total_tokens: 11,
                  },
                }
              : {
                  id: "chatcmpl-synthetic",
                  object: "chat.completion",
                  created: 1,
                  model: gpt,
                  choices: [
                    {
                      index: 0,
                      finish_reason: "stop",
                      message: {
                        role: "assistant",
                        content: "from the second connection",
                      },
                    },
                  ],
                  usage: {
                    prompt_tokens: 7,
                    completion_tokens: 4,
                    total_tokens: 11,
                  },
                },
          ),
        );

        const response = await run.ask({
          token,
          url: `/v1/model-router/:agentId/${surface}`,
          payload:
            surface === "responses"
              ? { model, input: "hello" }
              : { model, messages: [{ role: "user", content: "hello" }] },
        });

        expect(response.statusCode, response.body).toBe(200);
        expect(run.upstream[firstOpenAi]).toHaveBeenCalled();
        expect(run.upstream[secondOpenAi]).toHaveBeenCalledWith(
          expect.objectContaining({ model: gpt }),
        );
        expect(response.headers["x-archestra-provider-key"]).toBe(
          memberKeyIds[0],
        );
        expect(response.body).toContain("from the second connection");
      },
    );
  }
}

runTest(
  "a Unified Model API run whose key is bound to no pool stays on its one connection",
  async ({ run }) => {
    const { token } = await run.key({ provider: "openai", pooled: false });

    const response = await run.ask({
      token,
      url: "/v1/model-router/:agentId/chat/completions",
      payload: { model: gpt, messages: [{ role: "user", content: "hello" }] },
    });

    expect(response.statusCode, response.body).toBeGreaterThanOrEqual(500);
    expect(run.upstream[firstOpenAi]).toHaveBeenCalled();
    expect(run.upstream[secondOpenAi]).not.toHaveBeenCalled();
  },
);

runTest(
  "a Unified Model API run asking another provider for a model named like the one it started on stays on its one connection",
  async ({ run }) => {
    const { token } = await run.key({
      provider: "openai",
      pooled: true,
      startedOn: "anthropic",
    });

    const response = await run.ask({
      token,
      url: "/v1/model-router/:agentId/chat/completions",
      payload: { model: gpt, messages: [{ role: "user", content: "hello" }] },
    });

    expect(response.statusCode, response.body).toBeGreaterThanOrEqual(500);
    expect(run.upstream[firstOpenAi]).toHaveBeenCalled();
    expect(run.upstream[secondOpenAi]).not.toHaveBeenCalled();
  },
);

const invokeRequest = (stream: boolean) => ({
  url: `/v1/bedrock/:agentId/model/${encodeURIComponent(bedrockClaude)}/${
    stream ? "invoke-with-response-stream" : "invoke"
  }`,
  payload: {
    anthropic_version: "bedrock-2023-05-31",
    max_tokens: 64,
    messages: [{ role: "user", content: "hello" }],
  },
});

/** Bedrock's InvokeModel stream: one AWS event-stream frame per Anthropic event. */
function invokeStream(events: unknown[]) {
  const codec = new EventStreamCodec(toUtf8, fromUtf8);
  return new HttpResponse(
    Buffer.concat(
      events.map((event) =>
        codec.encode({
          headers: {
            ":message-type": { type: "string", value: "event" },
            ":event-type": { type: "string", value: "chunk" },
            ":content-type": { type: "string", value: "application/json" },
          },
          body: fromUtf8(
            JSON.stringify({
              bytes: Buffer.from(JSON.stringify(event)).toString("base64"),
            }),
          ),
        }),
      ),
    ),
    { headers: { "content-type": "application/vnd.amazon.eventstream" } },
  );
}

function decodeInvokeStream(payload: Buffer): Array<{ type: string }> {
  const codec = new EventStreamCodec(toUtf8, fromUtf8);
  const events = [];
  for (let start = 0; start < payload.length;) {
    const size = payload.readUInt32BE(start);
    const frame = codec.decode(payload.subarray(start, start + size));
    const { bytes } = JSON.parse(toUtf8(frame.body)) as { bytes: string };
    events.push(JSON.parse(Buffer.from(bytes, "base64").toString("utf8")));
    start += size;
  }
  return events;
}

for (const stream of [false, true]) {
  runTest(
    `a Claude Code run on Bedrock fails over to the pool's next Bedrock connection (stream=${stream})`,
    async ({ run }) => {
      const secondModel = "eu.anthropic.claude-sonnet-4-6-v1:0";
      const { token, memberKeyIds } = await run.key({
        provider: "bedrock",
        pooled: true,
        members: [{ provider: "bedrock", modelId: secondModel }],
      });
      run.upstream[secondBedrock].mockImplementation(() =>
        stream
          ? invokeStream(anthropicEvents(claude))
          : HttpResponse.json(anthropicMessage(claude)),
      );

      const response = await run.ask({ token, ...invokeRequest(stream) });

      expect(response.statusCode, response.body).toBe(200);
      expect(run.upstream[firstBedrock]).toHaveBeenCalled();
      // InvokeModel names its model in the path; the body stays Anthropic's.
      expect(run.upstream[secondBedrock]).toHaveBeenCalledWith(
        expect.objectContaining({
          anthropic_version: "bedrock-2023-05-31",
          messages: [{ role: "user", content: "hello" }],
        }),
      );
      expect(response.headers["x-archestra-provider-key"]).toBe(
        memberKeyIds[0],
      );
      if (stream) {
        expect(
          decodeInvokeStream(response.rawPayload).map((event) => event.type),
        ).toEqual(anthropicEvents(claude).map((event) => event.type));
      } else {
        expect(response.json()).toMatchObject({
          content: [{ type: "text", text: "from the second connection" }],
        });
      }
    },
  );
}

runTest(
  "a Claude Code run on Bedrock is refused when its pool holds a member InvokeModel cannot reach",
  async ({ run }) => {
    const { token } = await run.key({
      provider: "bedrock",
      pooled: true,
      members: [{ provider: "anthropic", modelId: claude }],
    });
    run.upstream[secondAnthropic].mockImplementation(() =>
      HttpResponse.json(anthropicMessage(claude)),
    );

    const response = await run.ask({ token, ...invokeRequest(false) });

    expect(response.statusCode, response.body).toBe(400);
    expect(run.upstream[firstBedrock]).not.toHaveBeenCalled();
    expect(run.upstream[secondAnthropic]).not.toHaveBeenCalled();
  },
);

runTest(
  "a Claude Code run on Bedrock is refused when its pool holds a Bedrock model that is not Claude",
  async ({ run }) => {
    const { token } = await run.key({
      provider: "bedrock",
      pooled: true,
      members: [{ provider: "bedrock", modelId: "amazon.nova-pro-v1:0" }],
    });

    const response = await run.ask({ token, ...invokeRequest(false) });

    expect(response.statusCode, response.body).toBe(400);
    expect(run.upstream[firstBedrock]).not.toHaveBeenCalled();
    expect(run.upstream[secondBedrock]).not.toHaveBeenCalled();
  },
);
