/**
 * Model pool failover on the LLM proxy, end to end through the OpenAI route.
 * The provider is stubbed at the adapter-client boundary: the pool's first
 * member is rate limited, the second answers.
 */

import { createHash } from "node:crypto";
import {
  CHAT_API_KEY_ID_HEADER,
  LLM_PROXY_OAUTH_SCOPE,
  MODEL_POOL_ID_HEADER,
} from "@archestra/shared";
import Fastify, { type FastifyInstance } from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import type OpenAI from "openai";
import { onTestFinished, vi } from "vitest";
import { internalCallHeader } from "@/clients/internal-call";
import config from "@/config";
import db, { schema } from "@/database";
import { createFastifyInstance } from "@/fastify-instance";
import {
  AgentModel,
  ModelModel,
  ModelPoolModel,
  OAuthAccessTokenModel,
  OAuthClientModel,
  OrganizationModel,
  VirtualApiKeyModel,
} from "@/models";
import LimitModel from "@/models/limit";
import LlmThroughputModel from "@/models/llm-throughput";
import ModelPoolUsageModel from "@/models/model-pool-usage";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import * as gatewayUtils from "@/routes/mcp-gateway/utils";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { createOpenAiTestClient } from "@/test/llm-provider-stubs";
import type { Agent } from "@/types";
import { kimiCodeAdapterFactory, openaiAdapterFactory } from "./adapters";
import { virtualKeyRateLimiter } from "./llm-proxy-auth";
import anthropicProxyRoutes from "./routes/anthropic";
import githubCopilotProxyRoutes from "./routes/github-copilot";
import openAiProxyRoutes from "./routes/openai";

setupTestCacheManager();

describe("Model pools - LLM Proxy", () => {
  let app: FastifyInstance;
  let proxy: Agent;

  beforeEach(async ({ makeAgent }) => {
    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);

    vi.spyOn(openaiAdapterFactory, "createClient").mockImplementation(
      (apiKey) => {
        if (apiKey === "sk-silent") {
          // Never answers: only the pool's timeout moves the request on.
          const silent = () => new Promise(() => {});
          return { chat: { completions: { create: silent } } } as never;
        }
        if (apiKey === "sk-depleted") {
          const depleted = () => {
            throw Object.assign(new Error("You exceeded your current quota"), {
              status: 429,
              code: "insufficient_quota",
              headers: new Headers(),
            });
          };
          return { chat: { completions: { create: depleted } } } as never;
        }
        if (apiKey !== "sk-limited") {
          return createOpenAiTestClient({}) as never;
        }
        const rateLimited = () => {
          throw Object.assign(new Error("Rate limit reached"), {
            status: 429,
            headers: new Headers({ "retry-after": "20" }),
          });
        };
        return { chat: { completions: { create: rateLimited } } } as never;
      },
    );
    vi.spyOn(virtualKeyRateLimiter, "check").mockResolvedValue(undefined);

    proxy = await makeAgent({ name: "pool-proxy", agentType: "llm_proxy" });
    await app.register(openAiProxyRoutes);
    await ModelModel.upsert({
      externalId: "openai/gpt-4o-mini",
      provider: "openai",
      modelId: "gpt-4o-mini",
      inputModalities: null,
      outputModalities: null,
      customPricePerMillionInput: "0.15",
      customPricePerMillionOutput: "0.60",
      lastSyncedAt: new Date(),
    });
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    await app.close();
  });

  for (const authMethod of ["jwks", "oauth_user"] as const) {
    test(`${authMethod} can route by pool name only with a usable member key`, async ({
      makeIdentityProvider,
      makeLlmProviderApiKey,
      makeMember,
      makeSecret,
      makeUser,
    }) => {
      await app.register(anthropicProxyRoutes);
      const organizationId = proxy.organizationId;
      const user = await makeUser();
      await makeMember(user.id, organizationId);
      const makeKey = async (name: string, preset: "use" | "view") =>
        makeLlmProviderApiKey(
          organizationId,
          (await makeSecret({ secret: { apiKey: name } })).id,
          {
            provider: "openai",
            name,
            access: { users: [user.id], preset },
            isPrimary: false,
          },
        );
      const defaultKey = await makeLlmProviderApiKey(
        organizationId,
        (await makeSecret({ secret: { apiKey: "sk-direct" } })).id,
        { provider: "openai", userId: user.id, isPrimary: true },
      );
      const members = [
        { name: "allowed-pool", key: await makeKey("sk-pool", "use") },
        {
          name: "restricted-pool",
          key: await makeKey("sk-restricted", "view"),
        },
      ];
      for (const { name, key } of members) {
        await ModelPoolModel.create({
          organizationId,
          input: {
            name,
            members: [
              {
                providerApiKeyId: key.id,
                modelId: "gpt-4o-mini",
                priority: 0,
                weight: 1,
                enabled: true,
              },
            ],
          },
        });
      }
      let agentId = proxy.id;
      let accessToken: string;
      if (authMethod === "jwks") {
        const idp = await makeIdentityProvider(organizationId);
        agentId = (
          await AgentModel.setOrgLlmProxyIdentityProvider({
            organizationId,
            identityProviderId: idp.id,
          })
        ).id;
        vi.spyOn(gatewayUtils, "validateExternalIdpToken").mockResolvedValue({
          tokenId: "test-idp-token",
          teamId: null,
          isOrganizationToken: false,
          organizationId,
          userId: user.id,
        });
        accessToken = "valid.test.jwt";
      } else {
        const clientId = `https://example.test/${crypto.randomUUID()}/client.json`;
        await OAuthClientModel.upsertFromCimd({
          id: crypto.randomUUID(),
          clientId,
          name: "Pool OAuth App",
          redirectUris: ["http://localhost:3107/callback"],
          grantTypes: ["authorization_code"],
          responseTypes: ["code"],
          scopes: [LLM_PROXY_OAUTH_SCOPE],
          tokenEndpointAuthMethod: "none",
          isPublic: true,
          metadata: {},
        });
        accessToken = `pool-oauth-${crypto.randomUUID()}`;
        await OAuthAccessTokenModel.create({
          tokenHash: createHash("sha256")
            .update(accessToken)
            .digest("base64url"),
          clientId,
          userId: user.id,
          expiresAt: new Date(Date.now() + 60_000),
          scopes: [LLM_PROXY_OAUTH_SCOPE],
        });
      }
      const send = (model: string) =>
        app.inject({
          method: "POST",
          url: `/v1/openai/${agentId}/chat/completions`,
          headers: { authorization: `Bearer ${accessToken}` },
          payload: { model, messages: [{ role: "user", content: "Hello" }] },
        });
      const createClient = vi.mocked(openaiAdapterFactory.createClient);
      // The inbound wire need not have any credential of its own: the
      // caller can use the OpenAI member through the pool's translation.
      const anthropic = await app.inject({
        method: "POST",
        url: `/v1/anthropic/${agentId}/v1/messages`,
        headers: {
          authorization: `Bearer ${accessToken}`,
          "anthropic-version": "2023-06-01",
        },
        payload: {
          model: "allowed-pool",
          max_tokens: 128,
          messages: [{ role: "user", content: "Hello" }],
        },
      });
      expect(anthropic.statusCode, anthropic.body).toBe(200);
      expect(createClient.mock.lastCall?.[0]).toBe("sk-pool");

      createClient.mockClear();
      const allowed = await send("allowed-pool");
      expect(allowed.statusCode, allowed.body).toBe(200);
      expect(createClient.mock.lastCall?.[0]).toBe("sk-pool");

      createClient.mockClear();
      const restricted = await send("restricted-pool");
      expect(restricted.statusCode, restricted.body).toBe(200);
      expect(createClient.mock.lastCall?.[0]).toBe("sk-direct");
      expect(createClient.mock.calls.map(([key]) => key)).not.toContain(
        "sk-restricted",
      );

      const interactions = await db.select().from(schema.interactionsTable);
      expect(interactions).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            authMethod,
            providerApiKeyId: members[0].key.id,
          }),
          expect.objectContaining({
            authMethod,
            providerApiKeyId: defaultKey.id,
          }),
        ]),
      );
    });
  }

  for (const stream of [false, true]) {
    for (const { cappedModel, minute } of [
      "model-a",
      "model-b",
      "pool-alias",
    ].flatMap((cappedModel) =>
      [false, true].map((minute) => ({ cappedModel, minute })),
    )) {
      test(`checks the actual pool attempt against ${cappedModel} without budget-based failover (stream: ${stream}, minute: ${minute})`, async ({
        makeSecret,
        makeLlmProviderApiKey,
      }) => {
        const key = await makeLlmProviderApiKey(
          proxy.organizationId,
          (await makeSecret({ secret: { apiKey: "sk-pool" } })).id,
          { provider: "openai" },
        );
        const { virtualKey, value: token } = await VirtualApiKeyModel.create({
          organizationId: proxy.organizationId,
          name: "budget-pool-key",
          providerApiKeys: [{ provider: "openai", providerApiKeyId: key.id }],
        });
        const modelIds = ["model-a", "model-b", "model-c"];
        for (const modelId of modelIds) {
          await ModelModel.create({
            externalId: `openai/${modelId}`,
            provider: "openai",
            modelId,
            inputModalities: ["text"],
            outputModalities: ["text"],
            customPricePerMillionInput: "1",
            customPricePerMillionOutput: "1",
          });
        }
        const pool = await ModelPoolModel.create({
          organizationId: proxy.organizationId,
          input: {
            name: "pool-alias",
            // Exercise later-order fallback without retry waits, which drain
            // the real throughput bucket while this checks quota accounting.
            retrySettings: { numRetries: 0 },
            members: modelIds.map((modelId, index) => ({
              providerApiKeyId: key.id,
              modelId,
              priority: index + 1,
              weight: 1,
              enabled: true,
            })),
          },
        });
        await ModelPoolModel.setPoolsForVirtualApiKey({
          organizationId: proxy.organizationId,
          virtualApiKeyId: virtualKey.id,
          poolIds: [pool.id],
        });
        await LimitModel.create({
          entityType: "virtual_key",
          entityId: virtualKey.id,
          limitType: "token_cost",
          limitValue: minute ? 1 : 0,
          model: [cappedModel],
          ...(minute ? { cleanupInterval: "minute" as const } : {}),
          lastCleanup: new Date(),
        });
        if (minute) {
          const scope = {
            entities: [
              { entityType: "virtual_key" as const, entityId: virtualKey.id },
            ],
            model: cappedModel,
          };
          const admitted = await LlmThroughputModel.admit(scope);
          if (!("reservation" in admitted) || !admitted.reservation)
            throw new Error("Expected spend receipt");
          await LlmThroughputModel.reconcile({
            reservation: admitted.reservation,
            tokens: 0,
            spend: 2,
            billingMode: "metered",
          });
          expect(await LlmThroughputModel.admit(scope)).toHaveProperty(
            "denied",
          );
        }
        const rpm = await LimitModel.create({
          entityType: "organization",
          entityId: proxy.organizationId,
          limitType: "requests_per_minute",
          limitValue: 1,
        });
        const dispatched: string[] = [];
        vi.mocked(openaiAdapterFactory.createClient).mockImplementation(() => {
          const client = createOpenAiTestClient();
          return {
            chat: {
              completions: {
                create: async (
                  request: OpenAI.Chat.Completions.ChatCompletionCreateParams,
                ) => {
                  dispatched.push(request.model);
                  if (request.model === "model-a")
                    throw Object.assign(new Error("Rate limited"), {
                      status: 429,
                    });
                  return client.chat.completions.create(request);
                },
              },
            },
          } as never;
        });

        const response = await app.inject({
          method: "POST",
          url: `/v1/openai/${proxy.id}/chat/completions`,
          headers: { authorization: `Bearer ${token}` },
          payload: {
            model: "pool-alias",
            stream,
            messages: [{ role: "user", content: "Hello" }],
          },
        });

        expect(response.statusCode, response.body).toBe(
          cappedModel === "pool-alias" ? 200 : 402,
        );
        expect(dispatched).toEqual(
          cappedModel === "model-a"
            ? []
            : cappedModel === "model-b"
              ? ["model-a"]
              : ["model-a", "model-b"],
        );
        if (cappedModel !== "pool-alias") {
          expect(response.json().error).toMatchObject({
            type: "usage_limit_exceeded",
            code: "token_cost_limit_exceeded",
          });
          if (minute) {
            expect(Number(response.headers["retry-after"])).toBeGreaterThan(0);
            expect(response.json().error.quota).toMatchObject({
              entityType: "virtual_key",
              limitType: "token_cost",
              oversized: false,
              retryAfter: Number(response.headers["retry-after"]),
            });
          }
          expect(
            (await LlmThroughputModel.usage([rpm])).get(rpm.id)?.currentUsage,
          ).toBeCloseTo(cappedModel === "model-a" ? 0 : 1, 2);
          const rows = await db.select().from(schema.interactionsTable);
          expect(
            rows.map(({ model, attempt, attemptOutcome, failureReason }) => ({
              model,
              attempt,
              attemptOutcome,
              failureReason,
            })),
          ).toEqual(
            cappedModel === "model-a"
              ? []
              : [
                  {
                    model: "model-a",
                    attempt: 1,
                    attemptOutcome: "failed_over",
                    failureReason: "rate_limited (429)",
                  },
                ],
          );
          const unrelated = await app.inject({
            method: "POST",
            url: `/v1/openai/${proxy.id}/chat/completions`,
            headers: { authorization: `Bearer ${token}` },
            payload: {
              model: "model-c",
              stream,
              messages: [{ role: "user", content: "Hello" }],
            },
          });
          expect(unrelated.statusCode, unrelated.body).toBe(
            cappedModel === "model-a" ? 200 : 429,
          );
        }
      });
    }

    test(`least-token strategy records actual completions and routes the next call to the unused member (stream: ${stream})`, async ({
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const keys = await Promise.all(
        ["sk-one", "sk-two"].map(async (apiKey) =>
          makeLlmProviderApiKey(
            proxy.organizationId,
            (await makeSecret({ secret: { apiKey } })).id,
            { provider: "openai" },
          ),
        ),
      );
      const { value: token, virtualKey } = await VirtualApiKeyModel.create({
        name: "least-tokens-key",
        providerApiKeys: [{ provider: "openai", providerApiKeyId: keys[0].id }],
      });
      const pool = await ModelPoolModel.create({
        organizationId: proxy.organizationId,
        input: {
          name: "gpt-4o-mini",
          routingStrategy: "least-tokens",
          members: keys.map((key) => ({
            providerApiKeyId: key.id,
            modelId: "gpt-4o-mini",
            priority: 1,
            weight: 1,
            enabled: true,
          })),
        },
      });
      await ModelPoolModel.setPoolsForVirtualApiKey({
        organizationId: proxy.organizationId,
        virtualApiKeyId: virtualKey.id,
        poolIds: [pool.id],
      });
      const selected: string[] = [];
      for (let i = 0; i < 2; i++) {
        const response = await app.inject({
          method: "POST",
          url: `/v1/openai/${proxy.id}/chat/completions`,
          headers: { authorization: `Bearer ${token}` },
          payload: {
            model: "gpt-4o-mini",
            stream,
            messages: [{ role: "user", content: "Hello" }],
          },
        });
        expect(response.statusCode, response.body).toBe(200);
        selected.push(String(response.headers["x-archestra-provider-key"]));
      }
      expect(new Set(selected)).toEqual(new Set(keys.map((key) => key.id)));
      const records = await db.select().from(schema.interactionsTable);
      expect(records).toHaveLength(2);
      const counters = await ModelPoolUsageModel.read(
        pool.id,
        pool.members.map((member) => ({ ...member, memberId: member.id })),
      );
      for (const member of pool.members) {
        const record = records.find(
          (row) => row.providerApiKeyId === member.providerApiKeyId,
        );
        expect(counters.get(member.id)).toBe(
          (record?.inputTokens ?? 0) +
            (record?.outputTokens ?? 0) +
            (record?.cacheReadTokens ?? 0) +
            (record?.cacheWriteTokens ?? 0),
        );
      }
      expect(
        records.every(
          (row) => (row.inputTokens ?? 0) + (row.outputTokens ?? 0) > 0,
        ),
      ).toBe(true);
    });

    test(`answers from the next member when the pinned one is rate limited (stream: ${stream})`, async ({
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const limited = await makeLlmProviderApiKey(
        proxy.organizationId,
        (await makeSecret({ secret: { apiKey: "sk-limited" } })).id,
        { provider: "openai" },
      );
      const healthy = await makeLlmProviderApiKey(
        proxy.organizationId,
        (await makeSecret({ secret: { apiKey: "sk-healthy" } })).id,
        { provider: "openai" },
      );
      const { value: virtualKey, virtualKey: virtualKeyRow } =
        await VirtualApiKeyModel.create({
          name: "pinned-to-limited",
          providerApiKeys: [
            { provider: "openai", providerApiKeyId: limited.id },
          ],
        });
      const pool = await ModelPoolModel.create({
        organizationId: proxy.organizationId,
        input: {
          name: "gpt-4o-mini",
          members: [
            {
              providerApiKeyId: limited.id,
              modelId: "gpt-4o-mini",
              priority: 1,
              weight: 1,
              enabled: true,
            },
            {
              providerApiKeyId: healthy.id,
              modelId: "gpt-4o-mini",
              priority: 2,
              weight: 1,
              enabled: true,
            },
          ],
        },
      });
      await ModelPoolModel.setPoolsForVirtualApiKey({
        organizationId: proxy.organizationId,
        virtualApiKeyId: virtualKeyRow.id,
        poolIds: [pool.id],
      });

      const response = await app.inject({
        method: "POST",
        url: `/v1/openai/${proxy.id}/chat/completions`,
        remoteAddress: "203.0.113.5",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${virtualKey}`,
        },
        payload: {
          model: "gpt-4o-mini",
          messages: [{ role: "user", content: "hello" }],
          stream,
        },
      });

      expect(response.statusCode, response.body).toBe(200);
      expect(response.headers["x-archestra-pool"]).toBe("gpt-4o-mini");
      expect(response.headers["x-archestra-attempts"]).toBe("2");
      expect(response.headers["x-archestra-provider-key"]).toBe(healthy.id);

      const rows = await db
        .select()
        .from(schema.interactionsTable)
        .orderBy(schema.interactionsTable.attempt);
      expect(
        rows.map((row) => ({
          providerApiKeyId: row.providerApiKeyId,
          modelPoolId: row.modelPoolId,
          attempt: row.attempt,
          attemptOutcome: row.attemptOutcome,
          failureReason: row.failureReason,
          cost: row.cost === null ? null : Number(row.cost),
        })),
      ).toEqual([
        {
          providerApiKeyId: limited.id,
          modelPoolId: pool.id,
          attempt: 1,
          attemptOutcome: "failed_over",
          failureReason: "rate_limited (429)",
          cost: 0,
        },
        {
          providerApiKeyId: healthy.id,
          modelPoolId: pool.id,
          attempt: 2,
          attemptOutcome: "answered",
          failureReason: null,
          cost: expect.any(Number),
        },
      ]);
    });
  }

  for (const stream of [false, true]) {
    test(`moves past a silent member after the pool's own timeout (stream: ${stream})`, async ({
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const [silent, healthy] = [
        await makeLlmProviderApiKey(
          proxy.organizationId,
          (await makeSecret({ secret: { apiKey: "sk-silent" } })).id,
          { provider: "openai" },
        ),
        await makeLlmProviderApiKey(
          proxy.organizationId,
          (await makeSecret({ secret: { apiKey: "sk-healthy" } })).id,
          { provider: "openai" },
        ),
      ];
      const { value: virtualKey, virtualKey: virtualKeyRow } =
        await VirtualApiKeyModel.create({
          name: "pinned-to-silent",
          providerApiKeys: [
            { provider: "openai", providerApiKeyId: silent.id },
          ],
        });
      for (const modelId of ["silent-model", "healthy-model"]) {
        await ModelModel.create({
          externalId: `openai/${modelId}`,
          provider: "openai",
          modelId,
          inputModalities: ["text"],
          outputModalities: ["text"],
          customPricePerMillionInput: "1000000",
          customPricePerMillionOutput: "1000000",
        });
      }
      const rpm = await LimitModel.create({
        entityType: "organization",
        entityId: proxy.organizationId,
        limitType: "requests_per_minute",
        limitValue: 1,
      });
      const budgets = [];
      for (const model of [
        null,
        ["silent-model", "healthy-model"],
        ["silent-model"],
        ["healthy-model"],
      ]) {
        budgets.push(
          await LimitModel.create({
            entityType: "organization",
            entityId: proxy.organizationId,
            limitType: "token_cost",
            cleanupInterval: "minute",
            limitValue: 100,
            model,
          }),
        );
      }
      // The defaults (30 s first chunk, 3 min response) would outlast the test.
      const pool = await ModelPoolModel.create({
        organizationId: proxy.organizationId,
        input: {
          name: "gpt-4o-mini",
          streamTimeoutSeconds: 1,
          timeoutSeconds: 1,
          members: [silent, healthy].map((key, index) => ({
            providerApiKeyId: key.id,
            modelId: index === 0 ? "silent-model" : "healthy-model",
            priority: index + 1,
            weight: 1,
            enabled: true,
          })),
        },
      });
      await ModelPoolModel.setPoolsForVirtualApiKey({
        organizationId: proxy.organizationId,
        virtualApiKeyId: virtualKeyRow.id,
        poolIds: [pool.id],
      });

      const response = await app.inject({
        method: "POST",
        url: `/v1/openai/${proxy.id}/chat/completions`,
        remoteAddress: "203.0.113.5",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${virtualKey}`,
        },
        payload: {
          model: "gpt-4o-mini",
          messages: [{ role: "user", content: "hello" }],
          stream,
        },
      });

      expect(response.statusCode, response.body).toBe(200);
      expect(response.headers["x-archestra-provider-key"]).toBe(healthy.id);
      const rows = await db
        .select()
        .from(schema.interactionsTable)
        .orderBy(schema.interactionsTable.attempt);
      expect(rows.map((row) => row.failureReason)).toEqual([
        "timeout (408)",
        null,
      ]);
      const costs = rows.map((row) => Number(row.cost));
      expect(costs.every((cost) => cost > 0)).toBe(true);
      const usage = await LlmThroughputModel.usage([rpm, ...budgets]);
      expect(usage.get(rpm.id)?.currentUsage).toBeCloseTo(1, 1);
      // Leaky minute buckets drain during database writes; both billed attempts
      // must contribute once to the shared/global caps and only to their own model.
      for (const [index, expected] of [
        costs[0] + costs[1],
        costs[0] + costs[1],
        ...costs,
      ].entries()) {
        const actual = usage.get(budgets[index].id)?.currentUsage ?? 0;
        expect(actual).toBeGreaterThan(expected - 5);
        expect(actual).toBeLessThanOrEqual(expected);
      }
    });
  }

  for (const route of ["anthropic", "github-copilot"] as const) {
    for (const stream of [false, true]) {
      test(`sends a ${route} Messages request to a Claude member on GitHub Copilot untranslated (stream: ${stream})`, async ({
        makeSecret,
        makeLlmProviderApiKey,
        makeMember,
        makeUser,
      }) => {
        await app.register(
          route === "anthropic"
            ? anthropicProxyRoutes
            : githubCopilotProxyRoutes,
        );
        const reply = {
          id: "msg_copilot",
          type: "message",
          role: "assistant",
          model: "claude-sonnet-4.5",
          content: [
            { type: "thinking", thinking: "Greet back", signature: "sig_1" },
            { type: "text", text: "Hi" },
          ],
          stop_reason: "end_turn",
          stop_sequence: null,
          usage: {
            input_tokens: 4,
            output_tokens: 6,
            cache_read_input_tokens: 30,
            cache_creation_input_tokens: 0,
          },
        };
        const events = [
          {
            type: "message_start",
            message: {
              ...reply,
              content: [],
              usage: { ...reply.usage, output_tokens: 0 },
            },
          },
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "thinking", thinking: "" },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "thinking_delta", thinking: "Greet back" },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "signature_delta", signature: "sig_1" },
          },
          { type: "content_block_stop", index: 0 },
          {
            type: "content_block_start",
            index: 1,
            content_block: { type: "text", text: "" },
          },
          {
            type: "content_block_delta",
            index: 1,
            delta: { type: "text_delta", text: "Hi" },
          },
          { type: "content_block_stop", index: 1 },
          {
            type: "message_delta",
            delta: { stop_reason: "end_turn", stop_sequence: null },
            usage: { output_tokens: 6 },
          },
          { type: "message_stop" },
        ];
        // Copilot itself is the stub: its token exchange, then its API.
        const upstream: { url: string; beta: string | null; body: unknown }[] =
          [];
        const realFetch = globalThis.fetch;
        vi.stubGlobal(
          "fetch",
          async (input: string | URL | Request, init?: RequestInit) => {
            const url = String(input instanceof Request ? input.url : input);
            if (url.includes("copilot_internal"))
              return Response.json({
                token: "copilot-bearer",
                expires_at: Math.floor(Date.now() / 1000) + 1800,
              });
            if (new URL(url).origin !== "https://api.githubcopilot.com")
              return realFetch(input, init);
            upstream.push({
              url,
              beta: new Headers(init?.headers).get("anthropic-beta"),
              body: JSON.parse(String(init?.body)),
            });
            return stream
              ? new Response(
                  events
                    .map(
                      (event) =>
                        `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
                    )
                    .join(""),
                  { headers: { "content-type": "text/event-stream" } },
                )
              : Response.json(reply);
          },
        );

        // A Copilot subscription is its owner's alone, as is the key to it.
        const user = await makeUser();
        await makeMember(user.id, proxy.organizationId);
        const copilot = await makeLlmProviderApiKey(
          proxy.organizationId,
          (await makeSecret({ secret: { apiKey: "gho_pool_member" } })).id,
          { provider: "github-copilot", userId: user.id },
        );
        const { value: virtualKey, virtualKey: virtualKeyRow } =
          await VirtualApiKeyModel.create({
            organizationId: proxy.organizationId,
            name: "claude-code",
            authorId: user.id,
            providerApiKeys: [
              { provider: "github-copilot", providerApiKeyId: copilot.id },
            ],
          });
        const pool = await ModelPoolModel.create({
          organizationId: proxy.organizationId,
          input: {
            name: "claude-pool",
            members: [
              {
                providerApiKeyId: copilot.id,
                modelId: "claude-sonnet-4.5",
                priority: 1,
                weight: 1,
                enabled: true,
              },
            ],
          },
        });
        await ModelPoolModel.setPoolsForVirtualApiKey({
          organizationId: proxy.organizationId,
          virtualApiKeyId: virtualKeyRow.id,
          poolIds: [pool.id],
        });
        const payload = {
          model: "claude-pool",
          max_tokens: 2048,
          thinking: { type: "enabled", budget_tokens: 1024 },
          system: [
            {
              type: "text",
              text: "You are terse.",
              cache_control: { type: "ephemeral" },
            },
          ],
          messages: [
            { role: "user", content: "hello" },
            {
              role: "assistant",
              content: [
                { type: "thinking", thinking: "Greet", signature: "sig_0" },
                { type: "text", text: "Hello" },
              ],
            },
            {
              role: "user",
              content: [
                {
                  type: "text",
                  text: "again",
                  cache_control: { type: "ephemeral" },
                },
              ],
            },
          ],
          stream,
        };

        const response = await app.inject({
          method: "POST",
          url: `/v1/${route}/${proxy.id}/v1/messages`,
          remoteAddress: "203.0.113.5",
          headers: {
            "content-type": "application/json",
            "x-api-key": virtualKey,
            "anthropic-version": "2023-06-01",
            "anthropic-beta": "interleaved-thinking-2025-05-14",
          },
          payload,
        });

        expect(response.statusCode, response.body).toBe(200);
        expect(response.headers["x-archestra-pool"]).toBe("claude-pool");
        expect(response.headers["x-archestra-provider-key"]).toBe(copilot.id);
        // Copilot's Messages endpoint, never its chat completions one.
        expect(upstream).toEqual([
          {
            url: "https://api.githubcopilot.com/v1/messages",
            beta: "interleaved-thinking-2025-05-14",
            body: { ...payload, model: "claude-sonnet-4.5" },
          },
        ]);
        if (stream) {
          expect(response.body).toContain('"type":"thinking_delta"');
          expect(response.body).toContain('"signature":"sig_1"');
          expect(response.body).toContain('"type":"message_stop"');
        } else {
          expect(response.json()).toMatchObject({
            content: reply.content,
            usage: { cache_read_input_tokens: 30 },
          });
        }
        const [row] = await db.select().from(schema.interactionsTable);
        expect(row).toMatchObject({
          providerApiKeyId: copilot.id,
          modelPoolId: pool.id,
          attemptOutcome: "answered",
        });
      });
    }
  }

  for (const stream of [false, true]) {
    test(`answers a caller that named the pool with the pool's name, not the member's model (stream: ${stream})`, async ({
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const memberKey = await makeLlmProviderApiKey(
        proxy.organizationId,
        (await makeSecret({ secret: { apiKey: "sk-healthy" } })).id,
        { provider: "openai" },
      );
      const { value: virtualKey, virtualKey: virtualKeyRow } =
        await VirtualApiKeyModel.create({
          organizationId: proxy.organizationId,
          name: "pool-only",
        });
      const pool = await ModelPoolModel.create({
        organizationId: proxy.organizationId,
        input: {
          name: "acme/coder",
          members: [
            {
              providerApiKeyId: memberKey.id,
              modelId: "gpt-4o-mini",
              priority: 1,
              weight: 1,
              enabled: true,
            },
          ],
        },
      });
      await ModelPoolModel.setPoolsForVirtualApiKey({
        organizationId: proxy.organizationId,
        virtualApiKeyId: virtualKeyRow.id,
        poolIds: [pool.id],
      });

      const response = await app.inject({
        method: "POST",
        url: `/v1/openai/${proxy.id}/chat/completions`,
        remoteAddress: "203.0.113.5",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${virtualKey}`,
        },
        payload: {
          model: "acme/coder",
          messages: [{ role: "user", content: "hello" }],
          stream,
        },
      });

      expect(response.statusCode, response.body).toBe(200);
      const models = stream
        ? response.body
            .split("\n")
            .filter(
              (line) => line.startsWith("data: {") && line.includes('"model"'),
            )
            .map((line) => JSON.parse(line.slice(6)).model)
        : [response.json().model];
      expect(models.length).toBeGreaterThan(0);
      expect(new Set(models)).toEqual(new Set(["acme/coder"]));

      // Logs and costs keep the member's real model.
      const [row] = await db.select().from(schema.interactionsTable);
      expect(row.model).toMatch(/^gpt-4o/);
    });
  }

  test("logs the last member's failure at cost 0 with its reason", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const [first, second] = [
      await makeLlmProviderApiKey(
        proxy.organizationId,
        (await makeSecret({ secret: { apiKey: "sk-limited" } })).id,
        { provider: "openai" },
      ),
      await makeLlmProviderApiKey(
        proxy.organizationId,
        (await makeSecret({ secret: { apiKey: "sk-limited" } })).id,
        { provider: "openai" },
      ),
    ];
    const { value: virtualKey, virtualKey: virtualKeyRow } =
      await VirtualApiKeyModel.create({
        name: "all-limited",
        providerApiKeys: [{ provider: "openai", providerApiKeyId: first.id }],
      });
    const pool = await ModelPoolModel.create({
      organizationId: proxy.organizationId,
      input: {
        name: "gpt-4o-mini",
        members: [first, second].map((key, index) => ({
          providerApiKeyId: key.id,
          modelId: "gpt-4o-mini",
          priority: index + 1,
          weight: 1,
          enabled: true,
        })),
      },
    });
    await ModelPoolModel.setPoolsForVirtualApiKey({
      organizationId: proxy.organizationId,
      virtualApiKeyId: virtualKeyRow.id,
      poolIds: [pool.id],
    });

    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${proxy.id}/chat/completions`,
      remoteAddress: "203.0.113.5",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${virtualKey}`,
      },
      payload: {
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "hello" }],
      },
    });

    expect(response.statusCode).toBe(429);
    const rows = await db
      .select()
      .from(schema.interactionsTable)
      .orderBy(schema.interactionsTable.attempt);
    expect(
      rows.map((row) => ({
        providerApiKeyId: row.providerApiKeyId,
        attemptOutcome: row.attemptOutcome,
        failureReason: row.failureReason,
        cost: row.cost === null ? null : Number(row.cost),
      })),
    ).toEqual([
      {
        providerApiKeyId: first.id,
        attemptOutcome: "failed_over",
        failureReason: "rate_limited (429)",
        cost: 0,
      },
      {
        providerApiKeyId: second.id,
        attemptOutcome: "failed",
        failureReason: "rate_limited (429)",
        cost: 0,
      },
    ]);
  });

  for (const stream of [false, true]) {
    test(`tells clients when a pool out of credit comes back, instead of letting them retry (stream: ${stream})`, async ({
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const makeKey = async () =>
        makeLlmProviderApiKey(
          proxy.organizationId,
          (await makeSecret({ secret: { apiKey: "sk-depleted" } })).id,
          { provider: "openai" },
        );
      const keys = [await makeKey(), await makeKey()];
      const { value: virtualKey, virtualKey: virtualKeyRow } =
        await VirtualApiKeyModel.create({
          name: "depleted",
          providerApiKeys: [
            { provider: "openai", providerApiKeyId: keys[0].id },
          ],
        });
      const pool = await ModelPoolModel.create({
        organizationId: proxy.organizationId,
        input: {
          name: "depleted-pool",
          cooldownSeconds: 600,
          members: keys.map((key, index) => ({
            providerApiKeyId: key.id,
            modelId: "gpt-4o-mini",
            priority: index + 1,
            weight: 1,
            enabled: true,
          })),
        },
      });
      await ModelPoolModel.setPoolsForVirtualApiKey({
        organizationId: proxy.organizationId,
        virtualApiKeyId: virtualKeyRow.id,
        poolIds: [pool.id],
      });
      // The app's error handler serializes the refusal.
      const fastify = createFastifyInstance();
      await fastify.register(openAiProxyRoutes);
      onTestFinished(() => fastify.close());
      const send = () =>
        fastify.inject({
          method: "POST",
          url: `/v1/openai/${proxy.id}/chat/completions`,
          remoteAddress: "203.0.113.5",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${virtualKey}`,
          },
          payload: {
            model: "depleted-pool",
            stream,
            messages: [{ role: "user", content: "hello" }],
          },
        });

      // The request that finds both accounts empty relays the provider's 429.
      expect((await send()).statusCode).toBe(429);

      const createClient = vi.mocked(openaiAdapterFactory.createClient);
      createClient.mockClear();
      const refused = await send();
      expect(refused.statusCode, refused.body).toBe(503);
      expect(refused.json().error.internal_code).toBe(
        "provider_insufficient_balance",
      );
      expect(refused.headers["x-should-retry"]).toBe("false");
      const retryAfter = Number(refused.headers["retry-after"]);
      expect(retryAfter).toBeGreaterThan(500);
      expect(retryAfter).toBeLessThanOrEqual(600);
      expect(createClient).not.toHaveBeenCalled();
    });
  }

  test("passes over an unpriced member while the organization blocks unpriced models", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    await ModelModel.upsert({
      externalId: "openai/unpriced-pool-model",
      provider: "openai",
      modelId: "unpriced-pool-model",
      inputModalities: null,
      outputModalities: null,
      lastSyncedAt: new Date(),
    });
    const [unpriced, priced] = [
      await makeLlmProviderApiKey(
        proxy.organizationId,
        (await makeSecret({ secret: { apiKey: "sk-unpriced" } })).id,
        { provider: "openai" },
      ),
      await makeLlmProviderApiKey(
        proxy.organizationId,
        (await makeSecret({ secret: { apiKey: "sk-priced" } })).id,
        { provider: "openai" },
      ),
    ];
    const { value: virtualKey, virtualKey: virtualKeyRow } =
      await VirtualApiKeyModel.create({
        name: "unpriced-pool",
        providerApiKeys: [
          { provider: "openai", providerApiKeyId: unpriced.id },
        ],
      });
    const makePool = (name: string, models: string[]) =>
      ModelPoolModel.create({
        organizationId: proxy.organizationId,
        input: {
          name,
          members: models.map((modelId, index) => ({
            providerApiKeyId: [unpriced, priced][index].id,
            modelId,
            priority: index + 1,
            weight: 1,
            enabled: true,
          })),
        },
      });
    const mixed = await makePool("mixed-pool", [
      "unpriced-pool-model",
      "gpt-4o-mini",
    ]);
    const allUnpriced = await makePool("unpriced-pool", [
      "unpriced-pool-model",
    ]);
    await ModelPoolModel.setPoolsForVirtualApiKey({
      organizationId: proxy.organizationId,
      virtualApiKeyId: virtualKeyRow.id,
      poolIds: [mixed.id, allUnpriced.id],
    });
    // The app's error handler serializes the refusal.
    const fastify = createFastifyInstance();
    await fastify.register(openAiProxyRoutes);
    const send = (model: string) =>
      fastify.inject({
        method: "POST",
        url: `/v1/openai/${proxy.id}/chat/completions`,
        remoteAddress: "203.0.113.5",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${virtualKey}`,
        },
        payload: { model, messages: [{ role: "user", content: "hello" }] },
      });
    onTestFinished(() => fastify.close());

    // Off, the default: the first member serves at the estimate.
    const off = await send("mixed-pool");
    expect(off.statusCode, off.body).toBe(200);
    expect(off.headers["x-archestra-provider-key"]).toBe(unpriced.id);

    await OrganizationModel.patch(proxy.organizationId, {
      blockUnpricedModels: true,
    });
    const on = await send("mixed-pool");
    expect(on.statusCode, on.body).toBe(200);
    expect(on.headers["x-archestra-provider-key"]).toBe(priced.id);

    const createClient = vi.mocked(openaiAdapterFactory.createClient);
    createClient.mockClear();
    const refused = await send("unpriced-pool");
    expect(refused.statusCode, refused.body).toBe(403);
    expect(refused.json().error.message).toContain(
      'Model "unpriced-pool-model" has no price',
    );
    expect(createClient).not.toHaveBeenCalled();
  });

  test("pools a platform call only when it names the pool", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const limited = await makeLlmProviderApiKey(
      proxy.organizationId,
      (await makeSecret({ secret: { apiKey: "sk-limited" } })).id,
      { provider: "openai" },
    );
    const healthy = await makeLlmProviderApiKey(
      proxy.organizationId,
      (await makeSecret({ secret: { apiKey: "sk-healthy" } })).id,
      { provider: "openai" },
    );
    const pool = await ModelPoolModel.create({
      organizationId: proxy.organizationId,
      input: {
        name: "gpt-4o-mini",
        members: [limited.id, healthy.id].map((providerApiKeyId, i) => ({
          providerApiKeyId,
          modelId: "gpt-4o-mini",
          priority: i + 1,
          weight: 1,
          enabled: true,
        })),
      },
    });
    const post = (headers: Record<string, string> = {}) =>
      app.inject({
        method: "POST",
        url: `/v1/openai/${proxy.id}/chat/completions`,
        remoteAddress: "127.0.0.1",
        headers: {
          ...internalCallHeader(),
          "content-type": "application/json",
          authorization: "Bearer sk-limited",
          [CHAT_API_KEY_ID_HEADER]: limited.id,
          ...headers,
        },
        payload: {
          model: "gpt-4o-mini",
          messages: [{ role: "user", content: "hello" }],
        },
      });

    // A chat on a member key and the pool's model runs on that key alone.
    const direct = await post();
    expect(direct.statusCode, direct.body).toBe(429);
    expect(direct.headers["x-archestra-pool"]).toBeUndefined();

    const pooled = await post({ [MODEL_POOL_ID_HEADER]: pool.id });
    expect(pooled.statusCode, pooled.body).toBe(200);
    expect(pooled.headers["x-archestra-pool"]).toBe("gpt-4o-mini");
    expect(pooled.headers["x-archestra-provider-key"]).toBe(healthy.id);
  });

  test("records the provider key on a call no pool handles", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const key = await makeLlmProviderApiKey(
      proxy.organizationId,
      (await makeSecret({ secret: { apiKey: "sk-healthy" } })).id,
      { provider: "openai" },
    );
    const { value: virtualKey } = await VirtualApiKeyModel.create({
      name: "plain",
      providerApiKeys: [{ provider: "openai", providerApiKeyId: key.id }],
    });

    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${proxy.id}/chat/completions`,
      remoteAddress: "203.0.113.5",
      headers: {
        "content-type": "application/json",
        authorization: `Bearer ${virtualKey}`,
      },
      payload: {
        model: "gpt-4o-mini",
        messages: [{ role: "user", content: "hello" }],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["x-archestra-pool"]).toBeUndefined();
    const [row] = await db.select().from(schema.interactionsTable);
    expect(row).toMatchObject({
      providerApiKeyId: key.id,
      modelPoolId: null,
      attempt: null,
    });
  });

  test("routes a model pool to a kimi-code subscription member and scopes device headers", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const previousAutodetect = config.usage.subscriptionAutodetect;
    config.usage.subscriptionAutodetect = true;
    try {
      const receivedBodies: unknown[] = [];
      const kimiHeaders: Array<Record<string, string> | undefined> = [];
      const fallbackHeaders: Array<Record<string, string> | undefined> = [];
      let failKimi = false;
      vi.spyOn(kimiCodeAdapterFactory, "createClient").mockImplementation(
        (_apiKey, options) => {
          kimiHeaders.push(options?.defaultHeaders);
          if (failKimi) {
            return {
              chat: {
                completions: {
                  create: async () => {
                    throw Object.assign(new Error("Rate limit reached"), {
                      status: 429,
                    });
                  },
                },
              },
            } as never;
          }
          const stub = createOpenAiTestClient({});
          return {
            chat: {
              completions: {
                create: async (body: unknown) => {
                  receivedBodies.push(body);
                  return stub.chat.completions.create(body as never);
                },
              },
            },
          } as never;
        },
      );
      vi.spyOn(openaiAdapterFactory, "createClient").mockImplementation(
        (_apiKey, options) => {
          fallbackHeaders.push(options?.defaultHeaders);
          return createOpenAiTestClient({}) as never;
        },
      );
      const anchor = await makeLlmProviderApiKey(
        proxy.organizationId,
        (await makeSecret({ secret: { apiKey: "sk-healthy" } })).id,
        { provider: "openai" },
      );
      const kimiCodeKey = await makeLlmProviderApiKey(
        proxy.organizationId,
        (await makeSecret({ secret: { apiKey: "sk-kimi-member-key" } })).id,
        { provider: "kimi-code" },
      );
      const pool = await ModelPoolModel.create({
        organizationId: proxy.organizationId,
        input: {
          name: "mixed-subscriptions",
          members: [
            {
              providerApiKeyId: kimiCodeKey.id,
              modelId: "kimi-for-coding",
              priority: 1,
              weight: 1,
              enabled: true,
            },
            {
              providerApiKeyId: anchor.id,
              modelId: "gpt-4o-mini",
              priority: 2,
              weight: 1,
              enabled: true,
            },
          ],
        },
      });
      const { virtualKey: vk, value: virtualKey } =
        await VirtualApiKeyModel.create({
          name: "kimi-pool-client",
          providerApiKeys: [
            { provider: "openai", providerApiKeyId: anchor.id },
          ],
        });
      await ModelPoolModel.setPoolsForVirtualApiKey({
        organizationId: proxy.organizationId,
        virtualApiKeyId: vk.id,
        poolIds: [pool.id],
      });

      const send = () =>
        app.inject({
          method: "POST",
          url: `/v1/openai/${proxy.id}/chat/completions`,
          remoteAddress: "203.0.113.5",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${virtualKey}`,
            "user-agent": "kimi-code-cli/2.3.3",
            "x-msh-device-id": "dev-123",
          },
          payload: {
            model: "mixed-subscriptions",
            messages: [
              { role: "developer", content: "be concise" },
              { role: "user", content: "hello" },
            ],
          },
        });

      const response = await send();

      expect(response.statusCode, response.body).toBe(200);
      expect(response.headers["x-archestra-pool"]).toBe("mixed-subscriptions");
      expect(response.headers["x-archestra-provider-key"]).toBe(kimiCodeKey.id);
      expect(receivedBodies).toHaveLength(1);
      expect(
        (receivedBodies[0] as { messages: { role: string }[] }).messages[0]
          ?.role,
      ).toBe("system");
      expect(kimiHeaders[0]?.["x-msh-device-id"]).toBe("dev-123");
      const [row] = await db.select().from(schema.interactionsTable);
      expect(row).toMatchObject({
        providerApiKeyId: kimiCodeKey.id,
        modelPoolId: pool.id,
        billingMode: "subscription",
      });

      // On failover to a non-kimi-code member, Kimi device headers must not leak.
      failKimi = true;
      const failedOver = await send();
      expect(failedOver.statusCode, failedOver.body).toBe(200);
      expect(failedOver.headers["x-archestra-provider-key"]).toBe(anchor.id);
      expect(fallbackHeaders[0]?.["x-msh-device-id"]).toBeUndefined();
    } finally {
      config.usage.subscriptionAutodetect = previousAutodetect;
    }
  });

  test("forwards session-affinity headers to a member on another wire, but not protocol headers", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    await app.register(anthropicProxyRoutes);
    const memberHeaders: Array<Record<string, string> | undefined> = [];
    vi.spyOn(openaiAdapterFactory, "createClient").mockImplementation(
      (_apiKey, options) => {
        memberHeaders.push(options?.defaultHeaders);
        return createOpenAiTestClient({}) as never;
      },
    );
    const member = await makeLlmProviderApiKey(
      proxy.organizationId,
      (await makeSecret({ secret: { apiKey: "sk-healthy" } })).id,
      { provider: "openai" },
    );
    const pool = await ModelPoolModel.create({
      organizationId: proxy.organizationId,
      input: {
        name: "cross-wire-affinity",
        members: [
          {
            providerApiKeyId: member.id,
            modelId: "gpt-4o-mini",
            priority: 1,
            weight: 1,
            enabled: true,
          },
        ],
      },
    });
    const { virtualKey: vk, value: virtualKey } =
      await VirtualApiKeyModel.create({
        name: "cross-wire-affinity-client",
        providerApiKeys: [{ provider: "openai", providerApiKeyId: member.id }],
      });
    await ModelPoolModel.setPoolsForVirtualApiKey({
      organizationId: proxy.organizationId,
      virtualApiKeyId: vk.id,
      poolIds: [pool.id],
    });

    const response = await app.inject({
      method: "POST",
      url: `/v1/anthropic/${proxy.id}/v1/messages`,
      remoteAddress: "203.0.113.5",
      headers: {
        "content-type": "application/json",
        "x-api-key": virtualKey,
        "anthropic-version": "2023-06-01",
        "anthropic-beta": "interleaved-thinking-2025-05-14",
        "x-claude-code-session-id": "cc-session-1",
        "x-session-affinity": "affinity-1",
      },
      payload: {
        model: "cross-wire-affinity",
        max_tokens: 128,
        messages: [{ role: "user", content: "hello" }],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["x-archestra-provider-key"]).toBe(member.id);
    expect(memberHeaders).toEqual([
      {
        "x-claude-code-session-id": "cc-session-1",
        "x-session-affinity": "affinity-1",
      },
    ]);
  });

  test("enforces the selected pool member model's team-use policy on uncatalogued pool aliases", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const createCompletion = vi.fn();
    vi.spyOn(kimiCodeAdapterFactory, "createClient").mockReturnValue({
      chat: { completions: { create: createCompletion } },
    } as never);

    const anchor = await makeLlmProviderApiKey(
      proxy.organizationId,
      (await makeSecret({ secret: { apiKey: "sk-healthy" } })).id,
      { provider: "openai" },
    );
    const kimiCodeKey = await makeLlmProviderApiKey(
      proxy.organizationId,
      (await makeSecret({ secret: { apiKey: "sk-kimi-restricted" } })).id,
      { provider: "kimi-code" },
    );
    const restrictedModel = await ModelModel.upsert({
      externalId: "kimi-code/kimi-for-coding",
      provider: "kimi-code",
      modelId: "kimi-for-coding",
      inputModalities: null,
      outputModalities: null,
      lastSyncedAt: new Date(),
    });
    const policyKey = {
      organizationId: proxy.organizationId,
      resource: "llmModel" as const,
      scope: restrictedModel.id,
    };
    const current = await ResourcePermissionPolicyModel.find(policyKey);
    await ResourcePermissionPolicyModel.replace({
      ...policyKey,
      revision: current?.revision ?? 0,
      grants: [],
    });

    const pool = await ModelPoolModel.create({
      organizationId: proxy.organizationId,
      input: {
        name: "uncatalogued-kimi-alias",
        members: [
          {
            providerApiKeyId: kimiCodeKey.id,
            modelId: "kimi-for-coding",
            priority: 1,
            weight: 1,
            enabled: true,
          },
        ],
      },
    });
    const { virtualKey: vk, value: virtualKey } =
      await VirtualApiKeyModel.create({
        name: "restricted-pool-client",
        providerApiKeys: [{ provider: "openai", providerApiKeyId: anchor.id }],
      });
    await ModelPoolModel.setPoolsForVirtualApiKey({
      organizationId: proxy.organizationId,
      virtualApiKeyId: vk.id,
      poolIds: [pool.id],
    });

    const fastify = createFastifyInstance();
    await fastify.register(openAiProxyRoutes);
    try {
      const response = await fastify.inject({
        method: "POST",
        url: `/v1/openai/${proxy.id}/chat/completions`,
        remoteAddress: "203.0.113.5",
        headers: {
          "content-type": "application/json",
          authorization: `Bearer ${virtualKey}`,
        },
        payload: {
          model: "uncatalogued-kimi-alias",
          messages: [{ role: "user", content: "hello" }],
        },
      });

      expect(response.statusCode, response.body).toBe(403);
      expect(response.json()).toMatchObject({
        error: {
          type: "api_authorization_error",
          message: expect.stringContaining("kimi-for-coding"),
        },
      });
      expect(createCompletion).not.toHaveBeenCalled();
    } finally {
      await fastify.close();
    }
  });

  for (const affinityHeader of [
    "x-session-id",
    "x-session-affinity",
  ] as const) {
    test(`keeps an unknown client sticky via ${affinityHeader} without changing log provenance`, async ({
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const keys = await Promise.all(
        ["sk-a", "sk-b", "sk-c", "sk-d"].map(async (apiKey) =>
          makeLlmProviderApiKey(
            proxy.organizationId,
            (await makeSecret({ secret: { apiKey } })).id,
            { provider: "openai", name: apiKey },
          ),
        ),
      );
      const pool = await ModelPoolModel.create({
        organizationId: proxy.organizationId,
        input: {
          name: `sticky-pool-${affinityHeader}`,
          members: keys.map((key) => ({
            providerApiKeyId: key.id,
            modelId: "gpt-4o-mini",
            priority: 1,
            weight: 1,
            enabled: true,
          })),
        },
      });
      const { virtualKey: vk, value: virtualKey } =
        await VirtualApiKeyModel.create({
          name: `sticky-client-${affinityHeader}`,
          providerApiKeys: [
            { provider: "openai", providerApiKeyId: keys[0].id },
          ],
        });
      await ModelPoolModel.setPoolsForVirtualApiKey({
        organizationId: proxy.organizationId,
        virtualApiKeyId: vk.id,
        poolIds: [pool.id],
      });

      const send = (headerValue: string, bodyUser?: string) =>
        app.inject({
          method: "POST",
          url: `/v1/openai/${proxy.id}/chat/completions`,
          remoteAddress: "203.0.113.5",
          headers: {
            "content-type": "application/json",
            authorization: `Bearer ${virtualKey}`,
            "user-agent": "custom-reviewer/1.0",
            [affinityHeader]: headerValue,
          },
          payload: {
            model: `sticky-pool-${affinityHeader}`,
            ...(bodyUser ? { user: bodyUser } : {}),
            messages: [{ role: "user", content: "hello" }],
          },
        });

      // Repeated turns with the same header always land on the same member.
      const sameSessionKeys = new Set<string>();
      for (let i = 0; i < 6; i++) {
        const res = await send("review-run-1");
        expect(res.statusCode, res.body).toBe(200);
        sameSessionKeys.add(String(res.headers["x-archestra-provider-key"]));
      }
      expect(sameSessionKeys.size).toBe(1);

      // Distinct header values override a shared OpenAI `user` field so
      // separate sessions of the same end user still spread across the pool.
      const distinctSessionKeys = new Set<string>();
      for (let i = 0; i < 16; i++) {
        const res = await send(`review-run-distinct-${i}`, "same-end-user");
        expect(res.statusCode, res.body).toBe(200);
        distinctSessionKeys.add(
          String(res.headers["x-archestra-provider-key"]),
        );
      }
      expect(distinctSessionKeys.size).toBeGreaterThan(1);

      // Ambiguous comma-coalesced values are ignored (falling back to body.user).
      const coalescedKeys = new Set<string>();
      for (let i = 0; i < 6; i++) {
        const res = await send(`sess-a-${i}, sess-b-${i}`, "same-end-user");
        expect(res.statusCode, res.body).toBe(200);
        coalescedKeys.add(String(res.headers["x-archestra-provider-key"]));
      }
      expect(coalescedKeys.size).toBe(1);

      const rows = await db.select().from(schema.interactionsTable);
      expect(rows).toHaveLength(28);
      const headerOnlyRows = rows.filter(
        (row) => row.sessionId === null && row.sessionSource === null,
      );
      const withUserRows = rows.filter(
        (row) =>
          row.sessionId === "same-end-user" &&
          row.sessionSource === "openai_user",
      );
      expect(headerOnlyRows).toHaveLength(6);
      expect(withUserRows).toHaveLength(22);
    });
  }
});
