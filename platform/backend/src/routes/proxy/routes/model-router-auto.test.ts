import { createHash } from "node:crypto";
import { plan as fitPlan } from "@archestra/router-rs";
import {
  AUTO_ROUTER_ID_HEADER,
  CHAT_API_KEY_ID_HEADER,
  LLM_PROXY_OAUTH_SCOPE,
  MEMBER_ROLE_NAME,
  OPENCODE_AGENT_HEADER,
  PROVIDER_BASE_URL_HEADER,
  type ResourcePermissionGrant,
  USER_ID_HEADER,
} from "@archestra/shared";
import { and, eq } from "drizzle-orm";
import Fastify from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { delay, HttpResponse, http } from "msw";
import { onTestFinished, vi } from "vitest";
import { serviceAccountUserId } from "@/auth/service-account-user-id";
import { activeSourceVersion } from "@/auto-routing/signals";
import { type Trio, tiersFingerprint } from "@/auto-routing/tiers";
import { internalCallHeader } from "@/clients/internal-call";
import { modelsDevClient } from "@/clients/models-dev-client";
import config from "@/config";
import db, { schema } from "@/database";
import {
  AgentModel,
  LimitModel,
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
  ModelPoolModel,
  OAuthAccessTokenModel,
  VirtualApiKeyModel,
} from "@/models";
import AutoRouterModel from "@/models/auto-router";
import EnvironmentDefaultUserLimitModel from "@/models/environment-default-user-limit";
import LlmOauthClientModel from "@/models/llm-oauth-client";
import LlmThroughputModel from "@/models/llm-throughput";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import RoutingDecisionModel from "@/models/routing-decision";
import RoutingPlanModel from "@/models/routing-plan";
import RoutingScorerVersionModel from "@/models/routing-scorer-version";
import { secretManager } from "@/secrets-manager";
import { handleAutoRoutingFit } from "@/task-queue/handlers/auto-routing-fit-handler";
import { accessGrants, beforeEach, describe, expect, test } from "@/test";
import {
  ensureAutoRouter,
  setAutoRoutingEnabled,
  setAutoRoutingTiers,
} from "@/test/auto-routing";
import { seedFitHistory } from "@/test/auto-routing-fit";
import { useMswServer } from "@/test/msw";
import { ApiError, type Model } from "@/types";
import {
  type RoutingDecision,
  RoutingSessionKeySchema,
} from "@/types/auto-routing";
import { STREAM_KEEPALIVE_SSE_COMMENT } from "../stream-keepalive";
import bedrockProxyRoutes from "./bedrock";
import modelRouterProxyRoutes from "./model-router";
import openAiProxyRoutes from "./openai";

const UPSTREAM = "https://openai.auto-routing.test/v1";
const JEV = config.llm.jev.baseUrl;
const PROMPT = "Refactor the billing module and fix the flaky tests";
const ENDPOINTS = [
  { ingress: "chat", path: "chat/completions" },
  { ingress: "responses", path: "responses" },
] as const;
type Ingress = (typeof ENDPOINTS)[number]["ingress"];

/** Jev answers that make the smart tier the only adequate one. */
const SMART_ANSWERS = {
  model: "jev-1.13.0",
  answers: {
    tier_needed: {
      type: "score",
      score: 2,
      confidence: 0.9,
      probabilities: { "0": 0, "1": 0, "2": 1 },
    },
    long_context: { type: "noul", noul: 0.1 },
  },
  usage: { input_tokens: 420, output_tokens: 6, cost: 0.0001 },
};

type Org = Awaited<ReturnType<typeof setupOrganization>>;

describe("Model Router auto model", () => {
  const server = useMswServer();
  let upstreamModels: string[];
  let jevCalls: number;

  beforeEach(() => {
    upstreamModels = [];
    jevCalls = 0;
    server.use(
      http.post(JEV, () => {
        jevCalls += 1;
        return HttpResponse.json(SMART_ANSWERS);
      }),
      http.post(`${UPSTREAM}/chat/completions`, async ({ request }) => {
        const body = (await request.json()) as { model: string };
        upstreamModels.push(body.model);
        return HttpResponse.json(chatCompletion(body.model));
      }),
      http.post(`${UPSTREAM}/responses`, async ({ request }) => {
        const body = (await request.json()) as { model: string };
        upstreamModels.push(body.model);
        return HttpResponse.json(responsesResponse(body.model));
      }),
    );
  });

  for (const { ingress, path } of ENDPOINTS) {
    describe(`${ingress} ingress`, () => {
      test("scores the opening request with its system instructions and tools", async ({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      }) => {
        const org = await setupOrganization({
          makeOrganization,
          makeSecret,
          makeLlmProviderApiKey,
        });
        await publishPlan(org);
        let state: Record<string, string> = {};
        server.use(
          http.post(JEV, async ({ request }) => {
            state = (
              (await request.json()) as { state: Record<string, string> }
            ).state;
            return HttpResponse.json(SMART_ANSWERS);
          }),
        );
        const tool = {
          name: "read_file",
          description: "Read a repository file.",
          parameters: { type: "object", properties: {} },
        };
        const response = await send(org, {
          ingress,
          path,
          session: "context-session",
          messages: [
            {
              role: "developer",
              content: "Review database migrations safely.",
            },
            { role: "user", content: PROMPT },
          ],
          extra:
            ingress === "chat"
              ? {
                  tools: [
                    { type: "function", function: tool },
                    {
                      type: "custom",
                      custom: {
                        name: "parse_sql",
                        description: "Parse a SQL statement.",
                        format: { type: "text" },
                      },
                    },
                  ],
                }
              : {
                  instructions: "Use evidence from the repository.",
                  input: [
                    {
                      role: "developer",
                      content: [
                        {
                          type: "input_text",
                          text: "Review database migrations safely.",
                        },
                      ],
                    },
                    { role: "user", content: PROMPT },
                  ],
                  tools: [
                    { type: "function", ...tool },
                    {
                      type: "function",
                      name: "lookup",
                      description: null,
                      parameters: null,
                      strict: null,
                    },
                  ],
                },
        });

        expect(response.statusCode, response.body).toBe(200);
        expect(upstreamModels).toEqual([org.trio[2].modelId]);
        expect(state.prompt).toBe(PROMPT);
        expect(state.system_prompt).toContain(
          "Review database migrations safely.",
        );
        if (ingress === "responses")
          expect(state.system_prompt).toContain(
            "Use evidence from the repository.",
          );
        expect(state.tools).toBe(
          ingress === "chat"
            ? "Available tools: 2\nparse_sql\nread_file"
            : "Available tools: 2\nlookup\nread_file",
        );
        expect(state.tools).not.toContain("parameters");
      });

      test("routes a planned session to the chosen tier and records its usage", async ({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      }) => {
        const org = await setupOrganization({
          makeOrganization,
          makeSecret,
          makeLlmProviderApiKey,
        });
        await publishPlan(org);

        const response = await send(org, { ingress, path, session: "s-1" });

        expect(response.statusCode, response.body).toBe(200);
        expect(upstreamModels).toEqual([org.trio[2].modelId]);
        const [decision] = await decisions(org.organizationId);
        expect(decision).toMatchObject({
          reason: "planned",
          tierIndex: 2,
          modelId: org.trio[2].id,
          propensity: 1,
          // the budget affords everyone's best tier, so the plan's λ* is 0
          lambda: 0,
        });
        expect(Number(decision.expectedCostUsd)).toBeGreaterThan(0);
        const version = (await activeSourceVersion()).id;
        expect(decision).toMatchObject({
          scorerVersionId: version,
          featuresSchemaVersion: 1,
        });
        expect(decision.features).toEqual({
          scorerUsage: { inputTokens: 420, outputTokens: 6 },
          signals: {
            "jev-session": { version, tier_needed: [0, 0, 1], p_long: 0.1 },
          },
          client: expect.any(String),
        });
        expect(await usage(decision.id)).toEqual([
          expect.objectContaining({ input: 12, output: 10 }),
        ]);
      });

      test("replays a session's tier without scoring it again", async ({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      }) => {
        const org = await setupOrganization({
          makeOrganization,
          makeSecret,
          makeLlmProviderApiKey,
        });
        await publishPlan(org);

        const first = await send(org, { ingress, path, session: "s-1" });
        const second = await send(org, {
          ingress,
          path,
          session: "s-1",
          prompt: "A later turn with different text",
        });

        expect(first.statusCode, first.body).toBe(200);
        expect(second.statusCode, second.body).toBe(200);
        expect(upstreamModels).toEqual([
          org.trio[2].modelId,
          org.trio[2].modelId,
        ]);
        expect(jevCalls).toBe(1);
        const [decision] = await decisions(org.organizationId);
        expect(await usage(decision.id)).toHaveLength(2);
      });

      test("concurrent first requests of a session share one decision", async ({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      }) => {
        const org = await setupOrganization({
          makeOrganization,
          makeSecret,
          makeLlmProviderApiKey,
        });
        await publishPlan(org);

        const responses = await Promise.all(
          [1, 2, 3].map(() => send(org, { ingress, path, session: "s-1" })),
        );

        expect(responses.map((r) => r.statusCode)).toEqual([200, 200, 200]);
        expect(jevCalls).toBe(1);
        const rows = await decisions(org.organizationId);
        expect(rows).toHaveLength(1);
        expect(new Set(upstreamModels)).toEqual(
          new Set([org.trio[rows[0].tierIndex].modelId]),
        );
        expect(await usage(rows[0].id)).toHaveLength(3);
      });

      test("routes to the normal tier while no plan exists", async ({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      }) => {
        const org = await setupOrganization({
          makeOrganization,
          makeSecret,
          makeLlmProviderApiKey,
        });

        const response = await send(org, { ingress, path, session: "s-1" });

        expect(response.statusCode, response.body).toBe(200);
        expect(upstreamModels).toEqual([org.trio[1].modelId]);
        expect(await decisions(org.organizationId)).toEqual([
          expect.objectContaining({
            reason: "cold_start",
            tierIndex: 1,
            planId: null,
            features: expect.objectContaining({ client: expect.any(String) }),
            lambda: null,
            expectedCostUsd: null,
          }),
        ]);
      });

      test("falls back to the normal tier when the scorer times out", async ({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      }) => {
        const org = await setupOrganization({
          makeOrganization,
          makeSecret,
          makeLlmProviderApiKey,
        });
        const plan = await publishPlan(org);
        config.autoRouting.scorerTimeoutMs = 50;
        server.use(
          http.post(JEV, async () => {
            await delay(1_000);
            return HttpResponse.json(SMART_ANSWERS);
          }),
        );

        const response = await send(org, { ingress, path, session: "s-1" });

        expect(response.statusCode, response.body).toBe(200);
        expect(upstreamModels).toEqual([org.trio[1].modelId]);
        expect(await decisions(org.organizationId)).toEqual([
          expect.objectContaining({
            reason: "scorer_error",
            tierIndex: 1,
            planId: plan.id,
            features: null,
          }),
        ]);
      });

      test("falls back and requests a re-plan once tier prices changed", async ({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      }) => {
        const org = await setupOrganization({
          makeOrganization,
          makeSecret,
          makeLlmProviderApiKey,
        });
        await publishPlan(org);
        const before = await AutoRouterModel.find(org.routerId);
        await ModelModel.update(org.trio[0].id, {
          customPricePerMillionInput: "2.00",
        });

        const response = await send(org, { ingress, path, session: "s-1" });

        expect(response.statusCode, response.body).toBe(200);
        expect(upstreamModels).toEqual([org.trio[1].modelId]);
        expect(await decisions(org.organizationId)).toEqual([
          expect.objectContaining({ reason: "plan_stale", planId: null }),
        ]);
        const after = await AutoRouterModel.find(org.routerId);
        expect(after?.generation).toBeGreaterThan(before?.generation ?? 0);
      });

      test("rejects a session whose routed tier became unreachable", async ({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      }) => {
        const org = await setupOrganization({
          makeOrganization,
          makeSecret,
          makeLlmProviderApiKey,
        });
        await publishPlan(org);
        const first = await send(org, { ingress, path, session: "s-1" });
        expect(first.statusCode, first.body).toBe(200);

        await unlink(org, org.trio[2]);
        const replay = await send(org, { ingress, path, session: "s-1" });

        expect(replay.statusCode).toBe(400);
        expect(replay.json().error.message).toContain("smart tier");
        expect(upstreamModels).toHaveLength(1);
      });
    });
  }

  test("a plan of another scorer version cold-starts and activates the running version once", async ({
    makeOrganization,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const org = await setupOrganization({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const previous = await RoutingScorerVersionModel.upsert({
      name: "previous",
      model: "jev-1.12.0",
      spec: { name: "previous" },
      specHash: crypto.randomUUID(),
    });
    await publishPlan(org, (plan) => plan, previous.id);
    const before = await AutoRouterModel.find(org.routerId);

    for (const session of ["s-1", "s-2"]) {
      const response = await send(org, {
        ingress: "chat",
        path: "chat/completions",
        session,
      });
      expect(response.statusCode, response.body).toBe(200);
    }

    expect(upstreamModels).toEqual([org.trio[1].modelId, org.trio[1].modelId]);
    const rows = await decisions(org.organizationId);
    expect(rows.map((row) => [row.reason, row.planId])).toEqual([
      ["cold_start", null],
      ["cold_start", null],
    ]);
    expect(await AutoRouterModel.find(org.routerId)).toMatchObject({
      scorerVersionId: (await activeSourceVersion()).id,
      generation: (before?.generation ?? 0) + 1,
    });
  });

  test("a caller over its usage limit is refused before the scorer is called", async ({
    makeOrganization,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const org = await setupOrganization({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    });
    await publishPlan(org);
    const [key] = await db
      .select({ id: schema.virtualApiKeysTable.id })
      .from(schema.virtualApiKeysTable)
      .where(eq(schema.virtualApiKeysTable.organizationId, org.organizationId));
    await LimitModel.create({
      entityType: "virtual_key",
      entityId: key.id,
      limitType: "token_cost",
      limitValue: 1,
      model: null,
      lastCleanup: new Date(),
    });
    await LimitModel.updateTokenLimitUsage(
      "virtual_key",
      key.id,
      org.trio[2].modelId,
      1_000_000,
      1_000_000,
    );

    const response = await send(org, {
      ingress: "chat",
      path: "chat/completions",
      session: "s-1",
    });

    expect(response.statusCode, response.body).toBe(402);
    expect(response.json().error).toMatchObject({
      type: "usage_limit_exceeded",
      code: "token_cost_limit_exceeded",
      usage_limit: { entity_type: "virtual_key", limit_type: "token_cost" },
    });
    expect(jevCalls).toBe(0);
    expect(await decisions(org.organizationId)).toEqual([]);
    expect(upstreamModels).toEqual([]);
  });

  for (const limitSource of ["member", "default"] as const) {
    test(`service-account auto routing retains its own budget under ${limitSource} user limits`, async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
      makeUser,
      makeMember,
      makeServiceAccount,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      await publishPlan(org);
      if (limitSource === "member") {
        const user = await makeUser();
        await makeMember(user.id, org.organizationId);
        await LimitModel.create({
          entityType: "user",
          entityId: user.id,
          limitType: "token_cost",
          limitValue: 0,
        });
      } else {
        await EnvironmentDefaultUserLimitModel.create({
          organizationId: org.organizationId,
          limitValue: 0,
        });
      }
      const account = await makeServiceAccount(org.organizationId);
      const { value, virtualKey: key } = await VirtualApiKeyModel.create({
        organizationId: org.organizationId,
        name: "Auto-routing worker",
        authorId: serviceAccountUserId(account.id),
        ...accessGrants("personal"),
        providerApiKeys: [
          { provider: "openai", providerApiKeyId: org.providerApiKeyId },
        ],
      });
      await AutoRouterModel.setRoutersForVirtualApiKey(key.id, [org.routerId]);

      for (const { ingress, path } of ENDPOINTS) {
        const denied = await send(org, {
          ingress,
          path,
          session: `unidentified-${ingress}`,
        });
        expect(denied.statusCode, denied.body).toBe(401);
        expect(denied.json().error.message).toContain("user credential");
      }
      expect(jevCalls).toBe(0);
      expect(upstreamModels).toEqual([]);

      for (const { ingress, path } of ENDPOINTS) {
        const allowed = await send(
          { ...org, credential: value },
          { ingress, path, session: `worker-${ingress}` },
        );
        expect(allowed.statusCode, allowed.body).toBe(200);
      }
      expect(jevCalls).toBe(2);
      expect(upstreamModels).toEqual([
        org.trio[2].modelId,
        org.trio[2].modelId,
      ]);
      const rows = await db
        .select()
        .from(schema.interactionsTable)
        .where(eq(schema.interactionsTable.profileId, org.agentId));
      expect(rows).toHaveLength(2);
      for (const row of rows) {
        expect(row.serviceAccountId).toBe(account.id);
        expect(row.userId).toBeNull();
        expect(row.virtualKeyId).toBe(key.id);
      }

      await LimitModel.create({
        entityType: "virtual_key",
        entityId: key.id,
        limitType: "token_cost",
        limitValue: 0,
      });
      const capped = await send(
        { ...org, credential: value },
        { ingress: "chat", path: "chat/completions", session: "capped-worker" },
      );
      expect(capped.statusCode, capped.body).toBe(402);
      expect(capped.json().error.usage_limit.entity_type).toBe("virtual_key");
      expect(jevCalls).toBe(2);
      expect(upstreamModels).toHaveLength(2);
    });
  }

  test("routes to the normal tier without a decision when there is nothing to key on", async ({
    makeOrganization,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const org = await setupOrganization({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    });
    await publishPlan(org);

    const response = await send(org, {
      ingress: "chat",
      path: "chat/completions",
      session: null,
      messages: [{ role: "system", content: "No user turn" }],
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(upstreamModels).toEqual([org.trio[1].modelId]);
    expect(await decisions(org.organizationId)).toEqual([]);
    expect(jevCalls).toBe(0);
  });

  test("a session without a client id is logged under its routing key", async ({
    makeOrganization,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const org = await setupOrganization({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    });

    const response = await send(org, {
      ingress: "chat",
      path: "chat/completions",
      session: null,
    });

    expect(response.statusCode, response.body).toBe(200);
    const [decision] = await decisions(org.organizationId);
    const rows = await db
      .select({
        sessionId: schema.interactionsTable.sessionId,
        sessionSource: schema.interactionsTable.sessionSource,
      })
      .from(schema.interactionsTable)
      .where(eq(schema.interactionsTable.profileId, org.agentId));
    expect(rows).toEqual([
      { sessionId: decision.sessionKey, sessionSource: "auto_routing" },
    ]);
  });

  test("unnamed conversations separate scoring contexts while tool ordering preserves the decision", async ({
    makeOrganization,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const org = await setupOrganization({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    });
    await publishPlan(org);
    const request = (system: string, names: string[]) =>
      send(org, {
        ingress: "chat",
        path: "chat/completions",
        session: null,
        messages: [
          { role: "system", content: system },
          { role: "user", content: PROMPT },
        ],
        extra: {
          tools: names.map((name) => ({
            type: "function",
            function: { name, parameters: { type: "object", properties: {} } },
          })),
        },
      });
    for (const response of [
      await request("Review migrations.", ["read_file", "inspect_schema"]),
      await request("Review migrations.", ["inspect_schema", "read_file"]),
      await request("Review security.", ["read_file", "inspect_schema"]),
      await request("Review migrations.", ["read_file"]),
    ])
      expect(response.statusCode, response.body).toBe(200);
    expect(jevCalls).toBe(3);
    expect(await decisions(org.organizationId)).toHaveLength(3);
  });

  for (const { ingress, path } of ENDPOINTS) {
    test(`${ingress} unnamed conversations keep their decision after later system/developer messages`, async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      await publishPlan(org);
      const opening = [
        { role: "system", content: "Review migrations." },
        { role: "user", content: PROMPT },
      ];
      const extra = {
        tools: [
          ingress === "chat"
            ? {
                type: "function",
                function: {
                  name: "read_file",
                  parameters: { type: "object", properties: {} },
                },
              }
            : {
                type: "function",
                name: "read_file",
                parameters: { type: "object", properties: {} },
              },
        ],
      };
      const first = await send(org, {
        ingress,
        path,
        session: null,
        messages: opening,
        extra,
      });
      expect(first.statusCode, first.body).toBe(200);
      const [initial] = await decisions(org.organizationId);
      const next = await send(org, {
        ingress,
        path,
        session: null,
        extra,
        messages: [
          ...opening,
          { role: "assistant", content: "Checking the migration." },
          { role: "system", content: "Compaction note." },
          { role: "developer", content: "Focus on the new diff." },
          { role: "user", content: "Continue." },
        ],
      });
      expect(next.statusCode, next.body).toBe(200);
      expect(jevCalls).toBe(1);
      expect(await decisions(org.organizationId)).toEqual([initial]);
      expect(upstreamModels).toEqual([
        org.trio[2].modelId,
        org.trio[2].modelId,
      ]);
    });
  }

  test("a Responses continuation without a session id is refused before routing", async ({
    makeOrganization,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const org = await setupOrganization({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    });
    await publishPlan(org);
    const continuation = {
      ingress: "responses",
      path: "responses",
      extra: { previous_response_id: "resp-earlier" },
    } as const;

    const unnamed = await send(org, { ...continuation, session: null });
    const named = await send(org, { ...continuation, session: "s-1" });

    expect(unnamed.statusCode, unnamed.body).toBe(400);
    expect(named.statusCode, named.body).toBe(200);
    expect(upstreamModels).toEqual([org.trio[2].modelId]);
    expect(await decisions(org.organizationId)).toHaveLength(1);
  });

  for (const scopedTier of [0, 2] as const) {
    test(`auto checks the selected tier, not the incoming alias or unrelated tier ${scopedTier}`, async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      await publishPlan(org);
      await LimitModel.create({
        entityType: "organization",
        entityId: org.organizationId,
        limitType: "token_cost",
        limitValue: 0,
        model: [org.trio[scopedTier].modelId],
        lastCleanup: new Date(),
      });

      const response = await send(org, {
        ingress: "chat",
        path: "chat/completions",
        session: "scoped-budget",
      });

      expect(response.statusCode, response.body).toBe(
        scopedTier === 2 ? 402 : 200,
      );
      expect(jevCalls).toBe(1);
      expect(upstreamModels).toEqual(
        scopedTier === 2 ? [] : [org.trio[2].modelId],
      );
      expect(await decisions(org.organizationId)).toHaveLength(1);
    });
  }

  test("auto wins over a model pool of the same name", async ({
    makeOrganization,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const org = await setupOrganization({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    });
    await publishPlan(org);
    // Pools named "auto" are refused on create; one may predate the alias.
    await ModelPoolModel.create({
      organizationId: org.organizationId,
      input: {
        name: "auto",
        members: [
          {
            providerApiKeyId: org.providerApiKeyId,
            modelId: "pool-member",
            priority: 1,
            weight: 1,
            enabled: true,
          },
        ],
      },
    });

    const response = await send(org, {
      ingress: "chat",
      path: "chat/completions",
      session: "s-1",
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(upstreamModels).toEqual([org.trio[2].modelId]);
    expect(await decisions(org.organizationId)).toHaveLength(1);
  });

  test("a plan fitted by the plan fit routes the next session as planned", async ({
    makeOrganization,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const org = await setupOrganization({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    });
    config.autoRouting.minSessions = 30;
    await AutoRouterModel.update(org.routerId, {
      budgetUsdPerDay: "10000.00",
    });
    await seedFitHistory({
      organizationId: org.organizationId,
      routerId: org.routerId,
      modelId: org.trio[2].id,
      scorerVersionId: (await activeSourceVersion()).id,
      sessions: 40,
    });

    await handleAutoRoutingFit({ routerId: org.routerId });
    const response = await send(org, {
      ingress: "chat",
      path: "chat/completions",
      session: "fresh-session",
    });

    expect(response.statusCode, response.body).toBe(200);
    const plan = await RoutingPlanModel.findActive(org.routerId);
    expect(
      await RoutingDecisionModel.find({
        routerId: org.routerId,
        sessionKey: RoutingSessionKeySchema.parse("fresh-session"),
      }),
    ).toMatchObject({ reason: "planned", planId: plan?.id });
  });

  test("a plan the router rejects falls back and requests a re-plan", async ({
    makeOrganization,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const org = await setupOrganization({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    });
    await publishPlan(org, (plan) => ({
      ...plan,
      versions: { ...plan.versions, plan_format_version: 999 },
    }));
    const before = await AutoRouterModel.find(org.routerId);

    const response = await send(org, {
      ingress: "chat",
      path: "chat/completions",
      session: "s-1",
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(upstreamModels).toEqual([org.trio[1].modelId]);
    expect(await decisions(org.organizationId)).toEqual([
      expect.objectContaining({ reason: "plan_stale", planId: null }),
    ]);
    const after = await AutoRouterModel.find(org.routerId);
    expect(after?.generation).toBeGreaterThan(before?.generation ?? 0);
  });

  describe("tier eligibility", () => {
    test("an unlinked tier is refused before scoring and hides auto", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      await unlink(org, org.trio[0]);

      await expectRefused(org, "fast");
      expect(await listsAuto(org)).toBe(false);
      expect(jevCalls).toBe(0);
    });

    test("a tier without a use grant for the credential is refused", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
      makeUser,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      const someone = await makeUser();
      await grantOnly(org, org.trio[2], [
        { subject: { type: "user", id: someone.id }, actions: ["read", "use"] },
      ]);

      await expectRefused(org, "smart");
      expect(await listsAuto(org)).toBe(false);
      expect(jevCalls).toBe(0);
    });

    test("a tier the endpoint cannot serve is refused on that endpoint only", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
        supportedEndpoints: { 1: ["/responses"] },
      });

      await expectRefused(org, "normal", "chat");
      const responses = await send(org, {
        ingress: "responses",
        path: "responses",
        session: "s-1",
      });
      expect(responses.statusCode, responses.body).toBe(200);
      expect(await listsAuto(org)).toBe(true);
    });

    test("a gpt-6 tier is served on chat completions, as a direct call is", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      const gpt6 = await createModel("openai", "gpt-6.1-sol");
      await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(
        org.providerApiKeyId,
        [gpt6.id],
      );
      await setAutoRoutingTiers(org.organizationId, { normal: gpt6 });

      const response = await send(org, {
        ingress: "chat",
        path: "chat/completions",
        session: "s-gpt6",
      });

      expect(response.statusCode, response.body).toBe(200);
      expect(upstreamModels).toEqual([gpt6.modelId]);
      expect(await listsAuto(org)).toBe(true);
    });

    test("a user grant admits that user's personal key but not a service account", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
      makeUser,
      makeServiceAccount,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      const owner = await makeUser();
      await db.insert(schema.membersTable).values({
        id: crypto.randomUUID(),
        userId: owner.id,
        organizationId: org.organizationId,
        role: MEMBER_ROLE_NAME,
        createdAt: new Date(),
      });
      for (const model of org.trio) {
        await grantOnly(org, model, [
          { subject: { type: "user", id: owner.id }, actions: ["read", "use"] },
        ]);
      }
      const personal = await virtualKey(org, { authorId: owner.id });
      const account = await makeServiceAccount(org.organizationId);
      const serviceAccount = await virtualKey(org, {
        authorId: serviceAccountUserId(account.id),
      });

      const allowed = await send(
        { ...org, credential: personal },
        { ingress: "chat", path: "chat/completions", session: "s-1" },
      );
      const refused = await send(
        { ...org, credential: serviceAccount },
        { ingress: "chat", path: "chat/completions", session: "s-2" },
      );

      expect(allowed.statusCode, allowed.body).toBe(200);
      expect(refused.statusCode).toBe(400);
      expect(refused.json().error.message).toContain("fast tier");
      expect(await listsAuto({ ...org, credential: personal })).toBe(true);
      expect(await listsAuto({ ...org, credential: serviceAccount })).toBe(
        false,
      );
    });

    test("a per-user credential behind an organization key is refused", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
      makeUser,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      const owner = await makeUser();
      const copilotModel = await createModel("github-copilot", "gpt-4o");
      const secret = await makeSecret({ secret: { apiKey: "gho_copilot" } });
      const copilotKey = await makeLlmProviderApiKey(
        org.organizationId,
        secret.id,
        { provider: "github-copilot", userId: owner.id },
      );
      await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(copilotKey.id, [
        copilotModel.id,
      ]);
      await setAutoRoutingTiers(org.organizationId, { smart: copilotModel });
      const credential = await virtualKey(org, {
        authorId: null,
        extraKeys: [
          { provider: "github-copilot", providerApiKeyId: copilotKey.id },
        ],
      });

      await expectRefused({ ...org, credential }, "smart");
      expect(await listsAuto({ ...org, credential })).toBe(false);
      expect(jevCalls).toBe(0);
    });

    test("a tier on a provider the Model Router cannot serve is refused", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      const nativeModel = await createModel("ollama-native", "llama3.2");
      const secret = await makeSecret({ secret: { apiKey: "ollama" } });
      const nativeKey = await makeLlmProviderApiKey(
        org.organizationId,
        secret.id,
        { provider: "ollama-native" },
      );
      await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(nativeKey.id, [
        nativeModel.id,
      ]);
      await setAutoRoutingTiers(org.organizationId, { normal: nativeModel });
      const credential = await virtualKey(org, {
        authorId: null,
        extraKeys: [
          { provider: "ollama-native", providerApiKeyId: nativeKey.id },
        ],
      });

      await expectRefused({ ...org, credential }, "normal");
      await expectRefused({ ...org, credential }, "normal", "responses");
      expect(await listsAuto({ ...org, credential })).toBe(false);
      expect(jevCalls).toBe(0);
      expect(await decisions(org.organizationId)).toEqual([]);
    });

    test("tiers sharing a credential read its secret once per request", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      const reads = vi.spyOn(secretManager(), "getSecret");
      const providerReads = () =>
        reads.mock.calls.filter(([id]) => id === org.providerSecretId).length;

      const response = await send(org, {
        ingress: "chat",
        path: "chat/completions",
        session: "s-1",
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(upstreamModels).toEqual([org.trio[1].modelId]);
      expect(providerReads()).toBe(1);

      await send(org, {
        ingress: "chat",
        path: "chat/completions",
        session: "s-1",
      });
      expect(providerReads()).toBe(2);
      reads.mockRestore();
    });
  });

  describe("several routers", () => {
    test("auto:<name> routes on the named router's tiers and decides on that router", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      const support = await addRouter(org, "auto:support");
      const credential = await virtualKey(org, {
        authorId: null,
        routerIds: [org.routerId, support.router.id],
      });

      const named = await send(
        { ...org, credential },
        {
          ingress: "chat",
          path: "chat/completions",
          session: "shared-session",
          model: "auto:support",
        },
      );
      const plain = await send(
        { ...org, credential },
        {
          ingress: "chat",
          path: "chat/completions",
          session: "shared-session",
        },
      );

      expect(named.statusCode, named.body).toBe(200);
      expect(plain.statusCode, plain.body).toBe(200);
      expect(upstreamModels).toEqual([
        support.trio[1].modelId,
        org.trio[1].modelId,
      ]);
      const rows = await decisions(org.organizationId);
      expect(rows.map((row) => row.routerId).sort()).toEqual(
        [org.routerId, support.router.id].sort(),
      );
    });

    test("a virtual key without the router assigned is refused for it", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      await addRouter(org, "auto:support");

      const refused = await send(org, {
        ingress: "chat",
        path: "chat/completions",
        session: "s-1",
        model: "auto:support",
      });

      expect(refused.statusCode, refused.body).toBe(403);
      expect(refused.json().error.message).toContain("auto:support");
      expect(upstreamModels).toEqual([]);
      expect(await decisions(org.organizationId)).toEqual([]);
    });

    test("a virtual key with no provider key routes on a router added to it", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      const { value, virtualKey: key } = await VirtualApiKeyModel.create({
        organizationId: org.organizationId,
        name: "router-only",
        authorId: null,
        ...accessGrants("org"),
        providerApiKeys: [],
      });
      await AutoRouterModel.setRoutersForVirtualApiKey(key.id, [org.routerId]);

      const routed = await send(
        { ...org, credential: value },
        { ingress: "chat", path: "chat/completions", session: "s-1" },
      );

      expect(routed.statusCode, routed.body).toBe(200);
      expect(upstreamModels).toEqual([org.trio[1].modelId]);
    });

    test("an OAuth client calling as the app routes only on the routers added to it", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      const support = await addRouter(org, "auto:support");
      // The client maps no provider key: the router's own keys answer.
      const { oauthClient } = await LlmOauthClientModel.create({
        organizationId: org.organizationId,
        authorId: crypto.randomUUID(),
        name: "Backend service",
        providerApiKeys: [],
        autoRouterIds: [support.router.id],
      });
      const credential = `oauth-${crypto.randomUUID()}`;
      await OAuthAccessTokenModel.createClientCredentialsToken({
        tokenHash: createHash("sha256").update(credential).digest("base64url"),
        clientId: oauthClient.clientId,
        expiresAt: new Date(Date.now() + 60_000),
        scopes: [LLM_PROXY_OAUTH_SCOPE],
        referenceId: `llm-proxy:${oauthClient.id}`,
      });
      const client = { ...org, credential };

      const routed = await send(client, {
        ingress: "chat",
        path: "chat/completions",
        session: "s-1",
        model: "auto:support",
      });
      const refused = await send(client, {
        ingress: "chat",
        path: "chat/completions",
        session: "s-2",
      });

      expect(routed.statusCode, routed.body).toBe(200);
      expect(upstreamModels).toEqual([support.trio[1].modelId]);
      expect(refused.statusCode, refused.body).toBe(403);
      expect(refused.json().error.message).toContain("OAuth client");
      expect(
        (await listedModelIds(client)).filter((id) => id.startsWith("auto")),
      ).toEqual(["auto:support"]);

      // Deleting the router takes it off the client.
      await AutoRouterModel.delete(org.organizationId, support.router.id);
      expect(
        (await LlmOauthClientModel.findByClientId(oauthClient.clientId))
          ?.autoRouterIds,
      ).toEqual([]);
    });

    test("an unknown router name is refused", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });

      const refused = await send(org, {
        ingress: "chat",
        path: "chat/completions",
        session: "s-1",
        model: "auto:nope",
      });

      expect(refused.statusCode, refused.body).toBe(400);
      expect(upstreamModels).toEqual([]);
    });

    test("the model list names only the routers assigned to the key", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      const support = await addRouter(org, "auto:support");
      const onlySupport = await virtualKey(org, {
        authorId: null,
        routerIds: [support.router.id],
      });
      const both = await virtualKey(org, {
        authorId: null,
        routerIds: [org.routerId, support.router.id],
      });
      const autoNames = async (credential: string) =>
        (await listedModelIds({ ...org, credential }))
          .filter((id) => id === "auto" || id.startsWith("auto:"))
          .sort();

      expect(await autoNames(org.credential)).toEqual(["auto"]);
      expect(await autoNames(onlySupport)).toEqual(["auto:support"]);
      expect(await autoNames(both)).toEqual(["auto", "auto:support"]);
    });
  });

  describe("listing", () => {
    test("lists auto exactly when inference accepts it", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });

      expect(await listsAuto(org)).toBe(true);
      const accepted = await send(org, {
        ingress: "chat",
        path: "chat/completions",
        session: "s-1",
      });
      expect(accepted.statusCode, accepted.body).toBe(200);

      await setAutoRoutingEnabled(org.organizationId, false);
      expect(await listsAuto(org)).toBe(false);
      const refused = await send(org, {
        ingress: "chat",
        path: "chat/completions",
        session: "s-2",
      });
      expect(refused.statusCode).toBe(400);
      expect(refused.json().error.message).toContain("not enabled");
    });
  });

  test("native provider routes refuse auto", async ({
    makeOrganization,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const org = await setupOrganization({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    });
    const app = createApp();
    await app.register(openAiProxyRoutes);

    const response = await app.inject({
      method: "POST",
      url: `/v1/openai/${org.agentId}/chat/completions`,
      headers: { authorization: "Bearer sk-native" },
      payload: { model: "auto", messages: [{ role: "user", content: PROMPT }] },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain(
      "only available through the Unified Model API",
    );
    expect(upstreamModels).toEqual([]);
  });

  describe("a platform call on the organization default, on the native route", () => {
    async function sendPlatformCall(
      org: Org,
      params: {
        /** The user the call is for; a service account's call names none. */
        userId?: string;
        /** The service account the in-process caller acts as. */
        serviceAccountId?: string;
        agentId?: string;
        model?: string;
        routable?: boolean;
        internal?: boolean;
        /** The key the call names; the organization's shared key by default. */
        callKeyId?: string;
        baseUrl?: string;
        stream?: boolean;
        extra?: Record<string, unknown>;
      },
    ) {
      const app = createApp();
      await app.register(openAiProxyRoutes);
      return app.inject({
        method: "POST",
        url: `/v1/openai/${params.agentId ?? org.agentId}/chat/completions`,
        remoteAddress: "127.0.0.1",
        headers: {
          ...(params.internal === false
            ? {}
            : internalCallHeader(params.serviceAccountId)),
          authorization: "Bearer sk-openai",
          [CHAT_API_KEY_ID_HEADER]: params.callKeyId ?? org.providerApiKeyId,
          ...(params.userId ? { [USER_ID_HEADER]: params.userId } : {}),
          [PROVIDER_BASE_URL_HEADER]: params.baseUrl ?? UPSTREAM,
          "x-archestra-session-id": "chat-1",
          ...(params.routable === false
            ? {}
            : { [AUTO_ROUTER_ID_HEADER]: org.routerId }),
        },
        payload: {
          // The organization default model, auto routing's normal tier.
          model: params.model ?? org.trio[1].modelId,
          messages: [{ role: "user", content: PROMPT }],
          ...(params.stream ? { stream: true } : {}),
          ...params.extra,
        },
      });
    }

    async function member(
      org: Org,
      makeUser: () => Promise<{ id: string }>,
      makeMember: (userId: string, organizationId: string) => Promise<unknown>,
    ) {
      const user = await makeUser();
      await makeMember(user.id, org.organizationId);
      return user.id;
    }

    test("a Responses platform call reaches its routed tier on the Responses API", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
      makeUser,
      makeMember,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      const userId = await member(org, makeUser, makeMember);
      const paths: string[] = [];
      server.use(
        http.post(`${UPSTREAM}/chat/completions`, async ({ request }) => {
          const body = (await request.json()) as { model: string };
          paths.push("/chat/completions");
          upstreamModels.push(body.model);
          return HttpResponse.json(chatCompletion(body.model));
        }),
        http.post(`${UPSTREAM}/responses`, async ({ request }) => {
          const body = (await request.json()) as { model: string };
          paths.push("/responses");
          upstreamModels.push(body.model);
          return HttpResponse.json(responsesResponse(body.model));
        }),
      );
      const app = createApp();
      await app.register(openAiProxyRoutes);

      const response = await app.inject({
        method: "POST",
        url: `/v1/openai/${org.agentId}/responses`,
        remoteAddress: "127.0.0.1",
        headers: {
          ...internalCallHeader(),
          authorization: "Bearer sk-openai",
          [CHAT_API_KEY_ID_HEADER]: org.providerApiKeyId,
          [USER_ID_HEADER]: userId,
          [PROVIDER_BASE_URL_HEADER]: UPSTREAM,
          "x-archestra-session-id": "chat-1",
          [AUTO_ROUTER_ID_HEADER]: org.routerId,
        },
        payload: { model: org.trio[1].modelId, input: PROMPT },
      });

      expect(response.statusCode, response.body).toBe(200);
      // A Responses body sent to a tier's chat completions endpoint is refused
      // there (Azure: "400 Unsupported data type").
      expect(paths).toEqual(["/responses"]);
      expect(upstreamModels).toEqual([org.trio[1].modelId]);
    });

    test("a native Converse call does not auto-route across providers", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
      makeUser,
      makeMember,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      const bedrockModel = await createModel("bedrock", "converse-native");
      await setAutoRoutingTiers(org.organizationId, { fast: bedrockModel });
      const baseUrl = "https://bedrock.auto-routing.test";
      const key = await makeLlmProviderApiKey(
        org.organizationId,
        (await makeSecret({ secret: { apiKey: "sk-bedrock" } })).id,
        { provider: "bedrock", baseUrl },
      );
      await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [
        bedrockModel.id,
      ]);
      const userId = await member(org, makeUser, makeMember);
      const previousIam = config.llm.bedrock.iamAuthEnabled;
      config.llm.bedrock.iamAuthEnabled = false;
      onTestFinished(() => {
        config.llm.bedrock.iamAuthEnabled = previousIam;
      });
      const system = [
        { text: "Be concise." },
        { cachePoint: { type: "default" } },
      ];
      const aws = vi.fn();
      server.use(
        http.post(
          `${baseUrl}/model/${bedrockModel.modelId}/converse`,
          async ({ request }) => {
            aws(await request.json());
            return HttpResponse.json({
              output: {
                message: { role: "assistant", content: [{ text: "Native" }] },
              },
              stopReason: "end_turn",
              usage: { inputTokens: 4, outputTokens: 1 },
            });
          },
        ),
      );
      const app = createApp();
      await app.register(bedrockProxyRoutes);
      const response = await app.inject({
        method: "POST",
        url: `/v1/bedrock/${org.agentId}/model/${bedrockModel.modelId}/converse`,
        remoteAddress: "127.0.0.1",
        headers: {
          ...internalCallHeader(),
          authorization: "Bearer sk-bedrock",
          [AUTO_ROUTER_ID_HEADER]: org.routerId,
          [CHAT_API_KEY_ID_HEADER]: key.id,
          [USER_ID_HEADER]: userId,
          [PROVIDER_BASE_URL_HEADER]: baseUrl,
        },
        payload: {
          system,
          messages: [{ role: "user", content: [{ text: PROMPT }] }],
        },
      });

      expect(response.statusCode, response.body).toBe(200);
      expect(aws).toHaveBeenCalledExactlyOnceWith(
        expect.objectContaining({ system }),
      );
      expect(upstreamModels).toEqual([]);
    });

    test("a call naming a Fireworks alias still routes and checks only the selected tier's budget", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
      makeUser,
      makeMember,
    }) => {
      const baseOrg = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      const fireworks = "https://api.fireworks.ai/inference/v1";
      const short = "glm-5p3-flash";
      const canonical = `accounts/fireworks/models/${short}`;
      const normal = await createModel("openai", short, {
        input: "3.00",
        output: "15.00",
      });
      const pinned = await createModel("openai", canonical, {
        input: "3.00",
        output: "15.00",
      });
      const fast = await createModel(
        "openai",
        "accounts/fireworks/models/fast-fixture",
      );
      const smart = await createModel(
        "openai",
        "accounts/fireworks/models/smart-fixture",
        { input: "15.00", output: "75.00" },
      );
      const org = { ...baseOrg, trio: [fast, normal, smart] as const };
      await setAutoRoutingTiers(org.organizationId, { fast, normal, smart });
      const key = await makeLlmProviderApiKey(
        org.organizationId,
        (await makeSecret({ secret: { apiKey: "synthetic-routed-fireworks" } }))
          .id,
        { provider: "openai", baseUrl: fireworks },
      );
      await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [
        ...org.trio.map((model) => model.id),
        pinned.id,
      ]);
      await db
        .update(schema.autoRoutingTiersTable)
        .set({ providerApiKeyId: key.id })
        .where(eq(schema.autoRoutingTiersTable.routerId, org.routerId));
      await publishPlan(org);
      const userId = await member(org, makeUser, makeMember);
      await LimitModel.create({
        entityType: "organization",
        entityId: org.organizationId,
        limitType: "token_cost",
        limitValue: 0,
        model: [short],
      });
      modelsDevClient.clearFetchCache();
      onTestFinished(() => modelsDevClient.clearFetchCache());
      const dispatched: string[] = [];
      server.use(
        http.get("https://models.dev/api.json", () => HttpResponse.json({})),
        http.post(`${fireworks}/chat/completions`, async ({ request }) => {
          const body = (await request.json()) as { model: string };
          dispatched.push(body.model);
          return HttpResponse.json(chatCompletion(body.model));
        }),
      );
      const ask = () =>
        sendPlatformCall(org, {
          userId,
          callKeyId: key.id,
          baseUrl: fireworks,
          model: short,
        });

      const response = await ask();

      expect(response.statusCode, response.body).toBe(200);
      expect(dispatched).toEqual([smart.modelId]);
      expect(upstreamModels).toEqual([]);
      expect(jevCalls).toBe(1);
      expect(await platformCalls(org.agentId)).toEqual([
        { model: smart.modelId, providerApiKeyId: key.id },
      ]);
      const [decision] = await decisions(org.organizationId);
      expect(decision).toMatchObject({
        reason: "planned",
        tierIndex: 2,
        modelId: smart.id,
      });
      expect(await usage(decision.id)).toHaveLength(1);

      await LimitModel.create({
        entityType: "organization",
        entityId: org.organizationId,
        limitType: "token_cost",
        limitValue: 0,
        model: [smart.modelId],
      });
      const refused = await ask();
      expect(refused.statusCode, refused.body).toBe(402);
      expect(refused.json().error).toMatchObject({
        type: "usage_limit_exceeded",
        code: "token_cost_limit_exceeded",
      });
      expect(dispatched).toEqual([smart.modelId]);
      expect(await usage(decision.id)).toHaveLength(1);
    });

    for (const fallback of ["routing-disabled"] as const) {
      test.for(["none", "budget", "access"] as const)(
        `an opaque Fireworks alias respects $0 controls after ${fallback} auto-routing fallback`,
        async (
          control,
          {
            makeOrganization,
            makeSecret,
            makeLlmProviderApiKey,
            makeUser,
            makeMember,
          },
        ) => {
          const org = await setupOrganization({
            makeOrganization,
            makeSecret,
            makeLlmProviderApiKey,
          });
          const userId = await member(org, makeUser, makeMember);
          const canonical = "accounts/fireworks/models/glm-5p3-flash";
          const fireworks = "https://api.fireworks.ai/inference/v1";
          const model = await createModel("openai", canonical);
          const key = await makeLlmProviderApiKey(
            org.organizationId,
            (await makeSecret({ secret: { apiKey: "synthetic-fireworks" } }))
              .id,
            { provider: "openai", baseUrl: fireworks },
          );
          await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [
            model.id,
          ]);
          if (fallback === "routing-disabled") {
            await setAutoRoutingEnabled(org.organizationId, false);
          }
          if (control === "budget") {
            await LimitModel.create({
              entityType: "organization",
              entityId: org.organizationId,
              limitType: "token_cost",
              limitValue: 1,
              model: [canonical],
            });
          }
          if (control === "access") await grantOnly(org, model, []);
          modelsDevClient.clearFetchCache();
          onTestFinished(() => modelsDevClient.clearFetchCache());
          const fireworksModels: string[] = [];
          server.use(
            http.get("https://models.dev/api.json", () =>
              HttpResponse.json({}),
            ),
            http.post(`${fireworks}/chat/completions`, async ({ request }) => {
              const body = (await request.json()) as { model: string };
              fireworksModels.push(body.model);
              return HttpResponse.json(chatCompletion(canonical));
            }),
          );

          // Valid internal proof and a member establish an auto-routing user;
          // with routing off the call runs on the alias it names.
          const response = await sendPlatformCall(org, {
            userId,
            callKeyId: key.id,
            baseUrl: fireworks,
            model: "firerouter/auto",
          });

          expect(response.statusCode, response.body).toBe(
            control === "none" ? 200 : 400,
          );
          expect(fireworksModels).toEqual(
            control === "none" ? ["firerouter/auto"] : [],
          );
          expect(upstreamModels).toEqual([]);
          expect(jevCalls).toBe(0);
          expect(await decisions(org.organizationId)).toEqual([]);
          if (control === "none") {
            expect(response.json().model).toBe(canonical);
            expect(await platformCalls(org.agentId)).toEqual([
              { model: "firerouter/auto", providerApiKeyId: key.id },
            ]);
          } else {
            expect(response.json().error.message).toContain(
              "This Fireworks alias does not identify a fixed model",
            );
            const rows = await db
              .select()
              .from(schema.interactionsTable)
              .where(eq(schema.interactionsTable.profileId, org.agentId));
            expect(rows).toHaveLength(1);
            expect(rows[0]).toMatchObject({
              inputTokens: 0,
              outputTokens: 0,
              response: {
                error: expect.stringContaining(
                  "This Fireworks alias does not identify a fixed model",
                ),
              },
            });
          }
        },
      );
    }

    for (const stream of [false, true]) {
      test(`an organization-default call reaches a Gemini tier and retains interrupted usage (stream=${stream})`, async ({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
        makeUser,
        makeMember,
      }) => {
        const base = await setupOrganization({
          makeOrganization,
          makeSecret,
          makeLlmProviderApiKey,
        });
        const gemini = await createModel("gemini", "gemini-3.1-flash-lite");
        const key = await makeLlmProviderApiKey(
          base.organizationId,
          (await makeSecret({ secret: { apiKey: "routed-gemini-key" } })).id,
          { provider: "gemini", baseUrl: "https://gemini.auto-routing.test" },
        );
        await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [
          gemini.id,
        ]);
        const org = {
          ...base,
          trio: [base.trio[0], base.trio[1], gemini] as const,
        };
        await setAutoRoutingTiers(org.organizationId, { smart: gemini });
        await publishPlan(org);
        config.llm.gemini.vertexAi.enabled = false;
        let hits = 0;
        server.use(
          http.post(
            `https://gemini.auto-routing.test/v1beta/models/gemini-3.1-flash-lite:${stream ? "streamGenerateContent" : "generateContent"}`,
            ({ request }) => {
              hits++;
              expect(request.headers.get("x-goog-api-key")).toBe(
                "routed-gemini-key",
              );
              const answer = {
                candidates: [
                  {
                    content: {
                      role: "model",
                      parts: [{ text: "routed answer" }],
                    },
                    ...(stream ? {} : { finishReason: "STOP" }),
                  },
                ],
                usageMetadata: {
                  promptTokenCount: 10,
                  candidatesTokenCount: 2,
                  totalTokenCount: 12,
                },
              };
              return stream
                ? new HttpResponse(`data: ${JSON.stringify(answer)}\n\n`, {
                    headers: { "content-type": "text/event-stream" },
                  })
                : HttpResponse.json(answer);
            },
          ),
        );
        const userId = await member(org, makeUser, makeMember);
        const response = await sendPlatformCall(org, { userId, stream });
        expect(response.statusCode, response.body).toBe(200);
        expect(response.body).toContain("routed answer");
        if (stream)
          expect(response.body).not.toContain('"finish_reason":"stop"');
        const rows = await db
          .select()
          .from(schema.interactionsTable)
          .where(eq(schema.interactionsTable.profileId, org.agentId));
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          providerApiKeyId: key.id,
          model: gemini.modelId,
          inputTokens: 10,
          outputTokens: 2,
        });
        expect(hits).toBe(1);
        expect(upstreamModels).toEqual([]);
        const [decision] = await decisions(org.organizationId);
        expect(decision).toMatchObject({ tierIndex: 2, modelId: gemini.id });
      });
    }

    test.for([false, true])(
      "uses the configured tier key with overlapping catalogs (planned=%s)",
      async (
        planned,
        {
          makeOrganization,
          makeSecret,
          makeLlmProviderApiKey,
          makeUser,
          makeMember,
        },
      ) => {
        const org = await setupOrganization({
          makeOrganization,
          makeSecret,
          makeLlmProviderApiKey,
        });
        const keys = [];
        for (const tier of ["fast", "normal", "smart"] as const) {
          const key = await makeLlmProviderApiKey(
            org.organizationId,
            (await makeSecret({ secret: { apiKey: `synthetic-${tier}` } })).id,
            { provider: "openai", baseUrl: UPSTREAM },
          );
          await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(
            key.id,
            org.trio.map((model) => model.id),
          );
          await db
            .update(schema.autoRoutingTiersTable)
            .set({ providerApiKeyId: key.id })
            .where(
              and(
                eq(schema.autoRoutingTiersTable.routerId, org.routerId),
                eq(schema.autoRoutingTiersTable.tier, tier),
              ),
            );
          keys.push(key);
        }
        if (planned) await publishPlan(org);
        const userId = await member(org, makeUser, makeMember);
        const authorizations: (string | null)[] = [];
        server.use(
          http.post(`${UPSTREAM}/chat/completions`, async ({ request }) => {
            authorizations.push(request.headers.get("authorization"));
            const body = (await request.json()) as { model: string };
            return HttpResponse.json(chatCompletion(body.model));
          }),
        );
        for (let turn = 0; turn < 2; turn++) {
          const response = await sendPlatformCall(org, {
            userId,
            callKeyId: keys[1].id,
          });
          expect(response.statusCode, response.body).toBe(200);
        }
        const tier = planned ? 2 : 1;
        expect(authorizations).toEqual(
          Array(2).fill(`Bearer synthetic-${planned ? "smart" : "normal"}`),
        );
        expect(await platformCalls(org.agentId)).toEqual(
          Array(2).fill({
            model: org.trio[tier].modelId,
            providerApiKeyId: keys[tier].id,
          }),
        );
      },
    );

    test("an agent inheriting the default runs on the session's routed tier while routing is on", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
      makeUser,
      makeMember,
      makeAgent,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      await publishPlan(org);
      const userId = await member(org, makeUser, makeMember);
      const agent = await makeAgent({
        organizationId: org.organizationId,
        agentType: "agent",
      });

      let state: Record<string, string> = {};
      server.use(
        http.post(JEV, async ({ request }) => {
          jevCalls += 1;
          state = ((await request.json()) as { state: Record<string, string> })
            .state;
          return HttpResponse.json(SMART_ANSWERS);
        }),
      );
      const first = await sendPlatformCall(org, {
        userId,
        agentId: agent.id,
        extra: {
          messages: [
            { role: "system", content: "Review migration locking." },
            { role: "user", content: PROMPT },
          ],
          tools: [
            {
              type: "function",
              function: {
                name: "inspect_schema",
                description: "Read table metadata.",
                parameters: { type: "object", properties: {} },
              },
            },
          ],
        },
      });
      const replay = await sendPlatformCall(org, { userId, agentId: agent.id });

      expect(first.statusCode, first.body).toBe(200);
      expect(replay.statusCode, replay.body).toBe(200);
      expect(upstreamModels).toEqual([
        org.trio[2].modelId,
        org.trio[2].modelId,
      ]);
      expect(jevCalls).toBe(1);
      expect(state).toMatchObject({
        prompt: PROMPT,
        system_prompt: "Review migration locking.",
        tools: "Available tools: 1\ninspect_schema",
      });
      const [decision] = await decisions(org.organizationId);
      expect(decision).toMatchObject({ tierIndex: 2, modelId: org.trio[2].id });
      expect(await usage(decision.id)).toHaveLength(2);
      const rows = await db
        .select({
          model: schema.interactionsTable.model,
          providerApiKeyId: schema.interactionsTable.providerApiKeyId,
        })
        .from(schema.interactionsTable)
        .where(eq(schema.interactionsTable.profileId, agent.id));
      expect(rows).toEqual(
        [1, 2].map(() => ({
          model: org.trio[2].modelId,
          providerApiKeyId: org.providerApiKeyId,
        })),
      );
    });

    test("a service account's agent run is routed like a user's, and logged under the account", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
      makeServiceAccount,
      makeAgent,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      await publishPlan(org);
      const account = await makeServiceAccount(org.organizationId);
      const agent = await makeAgent({
        organizationId: org.organizationId,
        agentType: "agent",
      });

      const first = await sendPlatformCall(org, {
        serviceAccountId: account.id,
        agentId: agent.id,
      });
      const replay = await sendPlatformCall(org, {
        serviceAccountId: account.id,
        agentId: agent.id,
      });

      expect(first.statusCode, first.body).toBe(200);
      expect(replay.statusCode, replay.body).toBe(200);
      // Both calls of the session run on its routed tier, not the default.
      expect(upstreamModels).toEqual([
        org.trio[2].modelId,
        org.trio[2].modelId,
      ]);
      expect(jevCalls).toBe(1);
      const [decision] = await decisions(org.organizationId);
      expect(decision).toMatchObject({ tierIndex: 2, modelId: org.trio[2].id });
      expect(await usage(decision.id)).toHaveLength(2);
      const rows = await db
        .select({
          model: schema.interactionsTable.model,
          serviceAccountId: schema.interactionsTable.serviceAccountId,
          userId: schema.interactionsTable.userId,
        })
        .from(schema.interactionsTable)
        .where(eq(schema.interactionsTable.profileId, agent.id));
      expect(rows).toEqual(
        [1, 2].map(() => ({
          model: org.trio[2].modelId,
          serviceAccountId: account.id,
          userId: null,
        })),
      );
    });

    test("a service account without a grant on a tier runs on the default model, undecided", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
      makeServiceAccount,
      makeUser,
      makeMember,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      await publishPlan(org);
      const account = await makeServiceAccount(org.organizationId);
      const userId = await member(org, makeUser, makeMember);
      // The smart tier is granted to one person; the account is not reached.
      await grantOnly(org, org.trio[2], [
        { subject: { type: "user", id: userId }, actions: ["read", "use"] },
      ]);

      const response = await sendPlatformCall(org, {
        serviceAccountId: account.id,
      });

      expect(response.statusCode, response.body).toBe(200);
      expect(upstreamModels).toEqual([org.trio[1].modelId]);
      expect(jevCalls).toBe(0);
      expect(await decisions(org.organizationId)).toEqual([]);
    });

    test("with routing off, an agent inheriting the default runs on the default model", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
      makeUser,
      makeMember,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      await publishPlan(org);
      await setAutoRoutingEnabled(org.organizationId, false);
      const userId = await member(org, makeUser, makeMember);

      const response = await sendPlatformCall(org, { userId });

      expect(response.statusCode, response.body).toBe(200);
      expect(upstreamModels).toEqual([org.trio[1].modelId]);
      expect(jevCalls).toBe(0);
      expect(await decisions(org.organizationId)).toEqual([]);
    });

    test("an Agent Runtime agent is never routed, though marked routable", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
      makeUser,
      makeMember,
      makeAgent,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      await publishPlan(org);
      const userId = await member(org, makeUser, makeMember);
      const runtimeAgent = await makeAgent({
        organizationId: org.organizationId,
        agentType: "agent",
        runtime: {
          image: "test:local",
          command: null,
          inferenceProtocol: "openai_responses",
          backend: "kubernetes",
          steerMode: "pipe",
          privileged: false,
          environment: null,
          credentials: null,
          ttlHours: 24,
          idleTimeoutMinutes: 5,
        },
      });

      const response = await sendPlatformCall(org, {
        userId,
        agentId: runtimeAgent.id,
      });

      expect(response.statusCode, response.body).toBe(200);
      expect(upstreamModels).toEqual([org.trio[1].modelId]);
      expect(jevCalls).toBe(0);
      expect(await decisions(org.organizationId)).toEqual([]);
    });

    test("a call not marked routable, or without the internal proof, runs on the model it names", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
      makeUser,
      makeMember,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      await publishPlan(org);
      const userId = await member(org, makeUser, makeMember);

      // A subagent fork that asked for a tier is not marked routable.
      const explicitTier = await sendPlatformCall(org, {
        userId,
        model: org.trio[0].modelId,
        routable: false,
      });
      // Without the internal proof the header means nothing; the call goes to
      // the provider's own endpoint, which this test does not serve.
      await sendPlatformCall(org, { userId, internal: false });

      expect(explicitTier.statusCode, explicitTier.body).toBe(200);
      expect(upstreamModels).toEqual([org.trio[0].modelId]);
      expect(jevCalls).toBe(0);
      expect(await decisions(org.organizationId)).toEqual([]);
    });

    test("a limit on the routed tier's model applies to the call, not the default's", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
      makeUser,
      makeMember,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      await publishPlan(org);
      const userId = await member(org, makeUser, makeMember);
      const smartOnly = await LimitModel.create({
        entityType: "organization",
        entityId: org.organizationId,
        limitType: "requests",
        cleanupInterval: "calendar_day",
        limitValue: 1,
        model: [org.trio[2].modelId],
      });
      const spent = await LlmThroughputModel.admit({
        entities: [
          { entityType: "organization", entityId: org.organizationId },
        ],
        model: org.trio[2].modelId,
      });
      expect("reservation" in spent && spent.reservation).toBeTruthy();

      const plain = await sendPlatformCall(org, { userId, routable: false });
      const routed = await sendPlatformCall(org, { userId });

      expect(plain.statusCode, plain.body).toBe(200);
      expect(routed.statusCode, routed.body).toBe(429);
      expect(upstreamModels).toEqual([org.trio[1].modelId]);
      expect(
        (await LlmThroughputModel.usage([smartOnly])).get(smartOnly.id)
          ?.currentUsage,
      ).toBe(1);
    });

    for (const scopedTier of [1, 2] as const) {
      test(`a budget on tier ${scopedTier}'s model applies to the calls that run on it`, async ({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
        makeUser,
        makeMember,
      }) => {
        const org = await setupOrganization({
          makeOrganization,
          makeSecret,
          makeLlmProviderApiKey,
        });
        await publishPlan(org);
        const userId = await member(org, makeUser, makeMember);
        await LimitModel.create({
          entityType: "organization",
          entityId: org.organizationId,
          limitType: "token_cost",
          limitValue: 0,
          model: [org.trio[scopedTier].modelId],
          lastCleanup: new Date(),
        });

        const plain = await sendPlatformCall(org, { userId, routable: false });
        const routed = await sendPlatformCall(org, { userId });

        expect(plain.statusCode, plain.body).toBe(scopedTier === 1 ? 402 : 200);
        expect(routed.statusCode, routed.body).toBe(
          scopedTier === 2 ? 402 : 200,
        );
        expect(upstreamModels).toEqual(
          scopedTier === 2 ? [org.trio[1].modelId] : [org.trio[2].modelId],
        );
        expect(await decisions(org.organizationId)).toHaveLength(1);
      });
    }

    test("a routed stream is kept alive while the tier is silent before its first event", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
      makeUser,
      makeMember,
    }) => {
      const interval = config.llmProxy.streamKeepAliveIntervalMs;
      onTestFinished(() => {
        config.llmProxy.streamKeepAliveIntervalMs = interval;
      });
      config.llmProxy.streamKeepAliveIntervalMs = 20;
      server.use(
        http.post(`${UPSTREAM}/chat/completions`, async ({ request }) => {
          const body = (await request.json()) as { model: string };
          upstreamModels.push(body.model);
          const chunk = {
            id: "chatcmpl-auto",
            object: "chat.completion.chunk",
            created: 1,
            model: body.model,
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: "Done" },
                finish_reason: "stop",
              },
            ],
            usage: {
              prompt_tokens: 12,
              completion_tokens: 1,
              total_tokens: 13,
            },
          };
          const encoder = new TextEncoder();
          return new HttpResponse(
            new ReadableStream({
              async start(controller) {
                await delay(200);
                controller.enqueue(
                  encoder.encode(
                    `data: ${JSON.stringify(chunk)}\n\ndata: [DONE]\n\n`,
                  ),
                );
                controller.close();
              },
            }),
            { headers: { "content-type": "text/event-stream" } },
          );
        }),
      );
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      await publishPlan(org);
      const userId = await member(org, makeUser, makeMember);

      const response = await sendPlatformCall(org, { userId, stream: true });

      expect(response.statusCode, response.body).toBe(200);
      expect(upstreamModels).toEqual([org.trio[2].modelId]);
      const keepAlive = response.body.indexOf(STREAM_KEEPALIVE_SSE_COMMENT);
      expect(keepAlive).toBeGreaterThanOrEqual(0);
      expect(keepAlive).toBeLessThan(response.body.indexOf("data:"));
    });

    test("a tier served only on the Responses API keeps the call on the default model, undecided", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
      makeUser,
      makeMember,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
        supportedEndpoints: { 2: ["/responses"] },
      });
      await publishPlan(org);
      const userId = await member(org, makeUser, makeMember);

      const response = await sendPlatformCall(org, { userId });

      expect(response.statusCode, response.body).toBe(200);
      expect(upstreamModels).toEqual([org.trio[1].modelId]);
      expect(jevCalls).toBe(0);
      expect(await decisions(org.organizationId)).toEqual([]);
    });

    test("a session routed to a model that left the trio and the user's reach runs on normal", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
      makeUser,
      makeMember,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      await publishPlan(org);
      const userId = await member(org, makeUser, makeMember);
      const first = await sendPlatformCall(org, { userId });
      expect(first.statusCode, first.body).toBe(200);

      const replacement = await createModel(
        "openai",
        `smart-${crypto.randomUUID()}`,
      );
      await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(
        org.providerApiKeyId,
        [replacement.id],
      );
      await setAutoRoutingTiers(org.organizationId, { smart: replacement });
      await unlink(org, org.trio[2]);
      const replay = await sendPlatformCall(org, { userId });

      expect(replay.statusCode, replay.body).toBe(200);
      expect(upstreamModels).toEqual([
        org.trio[2].modelId,
        org.trio[1].modelId,
      ]);
      const stored = await decisions(org.organizationId);
      expect(stored).toEqual([
        expect.objectContaining({ modelId: org.trio[2].id }),
      ]);
      expect(await usage(stored[0].id)).toHaveLength(1);
    });

    test("a tier only a lower-ranked key of the user serves is sent on that key", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
      makeUser,
      makeMember,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      await publishPlan(org);
      const userId = await member(org, makeUser, makeMember);
      // The personal key ranks above the shared one but serves no smart tier.
      const personal = await personalKey(
        org,
        userId,
        [org.trio[0], org.trio[1]],
        {
          makeSecret,
          makeLlmProviderApiKey,
        },
      );

      const response = await sendPlatformCall(org, {
        userId,
        callKeyId: personal,
      });

      expect(response.statusCode, response.body).toBe(200);
      expect(upstreamModels).toEqual([org.trio[2].modelId]);
      expect(await platformCalls(org.agentId)).toEqual([
        { model: org.trio[2].modelId, providerApiKeyId: org.providerApiKeyId },
      ]);
    });

    test("a call on the organization's key stays on it for a tier it serves, though the user's own key ranks first", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
      makeUser,
      makeMember,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      const userId = await member(org, makeUser, makeMember);
      await personalKey(org, userId, org.trio, {
        makeSecret,
        makeLlmProviderApiKey,
      });

      const response = await sendPlatformCall(org, { userId });

      expect(response.statusCode, response.body).toBe(200);
      expect(await platformCalls(org.agentId)).toEqual([
        { model: org.trio[1].modelId, providerApiKeyId: org.providerApiKeyId },
      ]);
    });

    for (const [label, tier] of [
      ["a provider the client's wire cannot reach", "gemini"],
      ["a per-user provider", "github-copilot"],
    ] as const) {
      test(`a tier on ${label} keeps the call on the default model, undecided`, async ({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
        makeUser,
        makeMember,
      }) => {
        const org = await setupOrganization({
          makeOrganization,
          makeSecret,
          makeLlmProviderApiKey,
        });
        await publishPlan(org);
        const userId = await member(org, makeUser, makeMember);
        await setAutoRoutingTiers(org.organizationId, {
          smart: await createModel(tier, `smart-${crypto.randomUUID()}`),
        });

        const response = await sendPlatformCall(org, { userId });

        expect(response.statusCode, response.body).toBe(200);
        expect(upstreamModels).toEqual([org.trio[1].modelId]);
        expect(jevCalls).toBe(0);
        expect(await decisions(org.organizationId)).toEqual([]);
      });
    }
  });

  describe("housekeeping bypass", () => {
    for (const { ingress, path } of ENDPOINTS) {
      test(`${ingress} bypasses housekeeping requests to the fast tier with 0 Jev calls and 0 routing_decisions rows`, async ({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      }) => {
        const org = await setupOrganization({
          makeOrganization,
          makeSecret,
          makeLlmProviderApiKey,
        });
        await publishPlan(org);

        const response = await send(org, {
          ingress,
          path,
          session: `hk-only-${ingress}`,
          prompt: "Please write a 5-10 word title for this conversation.",
          extra: ingress === "responses" ? { store: false } : undefined,
        });

        expect(response.statusCode, response.body).toBe(200);
        expect(upstreamModels).toEqual([org.trio[0].modelId]);
        expect(jevCalls).toBe(0);
        expect(await decisions(org.organizationId)).toEqual([]);
      });
    }

    test("housekeeping before first real turn on the same session_id does not pin the session", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      await publishPlan(org);

      const titleResponse = await send(org, {
        ingress: "chat",
        path: "chat/completions",
        session: "s-hk-before",
        headers: {
          "user-agent": "opencode/1.2.3",
          [OPENCODE_AGENT_HEADER]: "title",
        },
        prompt: "Generate a short title for this session",
      });

      expect(titleResponse.statusCode, titleResponse.body).toBe(200);
      expect(upstreamModels).toEqual([org.trio[0].modelId]);
      expect(jevCalls).toBe(0);
      expect(await decisions(org.organizationId)).toEqual([]);

      const mainTurn = await send(org, {
        ingress: "chat",
        path: "chat/completions",
        session: "s-hk-before",
        headers: { "user-agent": "opencode/1.2.3" },
        prompt: PROMPT,
      });

      expect(mainTurn.statusCode, mainTurn.body).toBe(200);
      expect(upstreamModels).toEqual([
        org.trio[0].modelId,
        org.trio[2].modelId,
      ]);
      expect(jevCalls).toBe(1);
      const rows = await decisions(org.organizationId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        tierIndex: 2,
        modelId: org.trio[2].id,
      });
    });

    test("housekeeping after session pinned to smart routes to fast without mutating the smart decision", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      await publishPlan(org);

      const firstTurn = await send(org, {
        ingress: "chat",
        path: "chat/completions",
        session: "s-hk-after",
        headers: { "user-agent": "opencode/1.2.3" },
        prompt: PROMPT,
      });
      expect(firstTurn.statusCode, firstTurn.body).toBe(200);
      const [pinnedBefore] = await decisions(org.organizationId);
      expect(pinnedBefore).toMatchObject({
        tierIndex: 2,
        modelId: org.trio[2].id,
      });

      const titleTurn = await send(org, {
        ingress: "chat",
        path: "chat/completions",
        session: "s-hk-after",
        headers: {
          "user-agent": "opencode/1.2.3",
          [OPENCODE_AGENT_HEADER]: "title",
        },
        prompt: "Write a title",
      });
      expect(titleTurn.statusCode, titleTurn.body).toBe(200);

      const followUpTurn = await send(org, {
        ingress: "chat",
        path: "chat/completions",
        session: "s-hk-after",
        headers: { "user-agent": "opencode/1.2.3" },
        prompt: "Continue refactoring the billing module",
      });
      expect(followUpTurn.statusCode, followUpTurn.body).toBe(200);

      expect(upstreamModels).toEqual([
        org.trio[2].modelId,
        org.trio[0].modelId,
        org.trio[2].modelId,
      ]);
      expect(jevCalls).toBe(1);
      expect(await decisions(org.organizationId)).toEqual([pinnedBefore]);
    });

    test("compaction request with a positive housekeeping prompt follows the pinned smart tier instead of bypassing to fast", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      await publishPlan(org);

      const firstTurn = await send(org, {
        ingress: "chat",
        path: "chat/completions",
        session: "s-compaction",
        headers: { "user-agent": "opencode/1.2.3" },
        prompt: PROMPT,
      });
      expect(firstTurn.statusCode, firstTurn.body).toBe(200);

      const compactionTurn = await send(org, {
        ingress: "chat",
        path: "chat/completions",
        session: "s-compaction",
        headers: {
          "user-agent": "opencode/1.2.3",
          [OPENCODE_AGENT_HEADER]: "compaction",
        },
        // Carries a positive housekeeping signal so removing the compaction veto fails this test.
        prompt: "Please write a 5-10 word title for this conversation.",
      });
      expect(compactionTurn.statusCode, compactionTurn.body).toBe(200);

      expect(upstreamModels).toEqual([
        org.trio[2].modelId,
        org.trio[2].modelId,
      ]);
      expect(jevCalls).toBe(1);
      const rows = await decisions(org.organizationId);
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        tierIndex: 2,
        modelId: org.trio[2].id,
      });
    });

    test("named Responses previous_response_id continuation with a positive housekeeping prompt stays on the pinned smart tier", async ({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const org = await setupOrganization({
        makeOrganization,
        makeSecret,
        makeLlmProviderApiKey,
      });
      await publishPlan(org);

      const firstTurn = await send(org, {
        ingress: "responses",
        path: "responses",
        session: "s-resp-cont",
        prompt: PROMPT,
      });
      expect(firstTurn.statusCode, firstTurn.body).toBe(200);

      const continuation = await send(org, {
        ingress: "responses",
        path: "responses",
        session: "s-resp-cont",
        prompt: "Please write a 5-10 word title for this conversation.",
        extra: { store: false, previous_response_id: "resp-auto" },
      });
      expect(continuation.statusCode, continuation.body).toBe(200);

      expect(upstreamModels).toEqual([
        org.trio[2].modelId,
        org.trio[2].modelId,
      ]);
      expect(jevCalls).toBe(1);
    });
  });

  test("live routing opens the Jev circuit breaker after 3 consecutive timeouts across distinct sessions", async ({
    makeOrganization,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const org = await setupOrganization({
      makeOrganization,
      makeSecret,
      makeLlmProviderApiKey,
    });
    await publishPlan(org);
    config.autoRouting.scorerTimeoutMs = 50;
    server.use(
      http.post(JEV, async () => {
        jevCalls += 1;
        await delay("infinite");
        return HttpResponse.json(SMART_ANSWERS);
      }),
    );

    for (const session of ["s-cb-1", "s-cb-2", "s-cb-3", "s-cb-4"]) {
      const response = await send(org, {
        ingress: "chat",
        path: "chat/completions",
        session,
      });
      expect(response.statusCode, response.body).toBe(200);
    }

    expect(jevCalls).toBe(3);
    expect(upstreamModels).toEqual([
      org.trio[1].modelId,
      org.trio[1].modelId,
      org.trio[1].modelId,
      org.trio[1].modelId,
    ]);
  });
});

// === Helpers ===

type RouterPlan = { versions: Record<string, unknown> } & Record<
  string,
  unknown
>;

type MakeSecret = (params: {
  secret: Record<string, unknown>;
}) => Promise<{ id: string }>;
type MakeLlmProviderApiKey = (
  organizationId: string,
  secretId: string,
  overrides?: {
    provider?: Model["provider"];
    baseUrl?: string | null;
    userId?: string | null;
  },
) => Promise<{ id: string }>;

async function createModel(
  provider: Model["provider"],
  modelId: string,
  prices: { input: string; output: string } = { input: "1.00", output: "5.00" },
  supportedEndpoints?: string[],
) {
  return ModelModel.create({
    externalId: `${provider}/${modelId}`,
    provider,
    modelId,
    inputModalities: ["text"],
    outputModalities: ["text"],
    customPricePerMillionInput: prices.input,
    customPricePerMillionOutput: prices.output,
    supportedEndpoints: supportedEndpoints as Model["supportedEndpoints"],
  });
}

async function setupOrganization(params: {
  makeOrganization: () => Promise<{ id: string }>;
  makeSecret: MakeSecret;
  makeLlmProviderApiKey: MakeLlmProviderApiKey;
  supportedEndpoints?: Partial<Record<0 | 1 | 2, string[]>>;
}) {
  const organizationId = (await params.makeOrganization()).id;
  const agent = await AgentModel.getOrgLlmProxy(organizationId);
  const suffix = crypto.randomUUID().slice(0, 8);
  const trio = [
    await createModel(
      "openai",
      `fast-${suffix}`,
      { input: "1.00", output: "5.00" },
      params.supportedEndpoints?.[0],
    ),
    await createModel(
      "openai",
      `normal-${suffix}`,
      { input: "3.00", output: "15.00" },
      params.supportedEndpoints?.[1],
    ),
    await createModel(
      "openai",
      `smart-${suffix}`,
      { input: "15.00", output: "75.00" },
      params.supportedEndpoints?.[2],
    ),
  ] as const satisfies Trio;

  const jevSecret = await params.makeSecret({ secret: { apiKey: "sk-jev" } });
  await params.makeLlmProviderApiKey(organizationId, jevSecret.id, {
    provider: "jev",
  });
  const secret = await params.makeSecret({ secret: { apiKey: "sk-openai" } });
  const providerApiKey = await params.makeLlmProviderApiKey(
    organizationId,
    secret.id,
    { provider: "openai", baseUrl: UPSTREAM },
  );
  await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(
    providerApiKey.id,
    trio.map((model) => model.id),
  );
  const router = await ensureAutoRouter(organizationId);
  await setAutoRoutingTiers(
    organizationId,
    { fast: trio[0], normal: trio[1], smart: trio[2] },
    router.id,
  );
  await setAutoRoutingEnabled(organizationId, true);
  const base = {
    organizationId,
    routerId: router.id,
    agentId: agent.id,
    trio,
    providerApiKeyId: providerApiKey.id,
  };
  return {
    ...base,
    providerSecretId: secret.id,
    credential: await virtualKey(base, { authorId: null }),
  };
}

/** A virtual key with the organization's router assigned, as an admin does. */
async function virtualKey(
  org: { organizationId: string; routerId: string; providerApiKeyId: string },
  params: {
    authorId: string | null;
    extraKeys?: { provider: Model["provider"]; providerApiKeyId: string }[];
    /** The routers assigned to the key; the organization's own by default. */
    routerIds?: string[];
  },
): Promise<string> {
  const { value, virtualKey } = await VirtualApiKeyModel.create({
    organizationId: org.organizationId,
    name: `auto-${crypto.randomUUID().slice(0, 8)}`,
    authorId: params.authorId,
    ...accessGrants(params.authorId ? "personal" : "org"),
    providerApiKeys: [
      { provider: "openai", providerApiKeyId: org.providerApiKeyId },
      ...(params.extraKeys ?? []),
    ],
  });
  await AutoRouterModel.setRoutersForVirtualApiKey(
    virtualKey.id,
    params.routerIds ?? [org.routerId],
  );
  return value;
}

/** Fits a real plan for the trio over synthetic history and publishes it. */
async function publishPlan(
  org: Org,
  edit: (plan: RouterPlan) => RouterPlan = (plan) => plan,
  scorerVersionId?: string,
) {
  const scorer = { id: scorerVersionId ?? (await activeSourceVersion()).id };
  await AutoRouterModel.activateScorerVersion(org.routerId, scorer.id);
  const settings = await AutoRouterModel.find(org.routerId);
  if (!settings) throw new Error("auto router does not exist");
  const fingerprint = tiersFingerprint(org.trio);
  const features = {
    tier_needed: [0.4, 0.3, 0.3],
    p_long: 0,
    source: "unknown",
  };
  const planJson = await fitPlan(
    JSON.stringify({
      history: Array.from({ length: 40 }, (_, i) => ({
        features,
        short: {
          input: 1_000 + 37 * i,
          cache_read: 20_000 + 101 * i,
          cache_write: 2_000,
          output: 500 + 11 * i,
        },
        long: { input: 0, cache_read: 0, cache_write: 0, output: 0 },
        timestamp_ms: i * 86_400_000,
        weight: 1,
      })),
      tiers: fingerprint,
      budget: 10_000,
      volume: { kind: "flat", sessions_per_day: 40, tokens_per_day: 1e6 },
      baseline_source: "unknown",
    }),
  );
  const published = await RoutingPlanModel.publish({
    organizationId: org.organizationId,
    routerId: org.routerId,
    trigger: "manual",
    generation: settings.generation,
    inputWatermark: new Date(),
    tiersFingerprint: fingerprint,
    budgetUsdPerDay: "10000",
    scorerVersionId: scorer.id,
    coreVersion: "0.1.0",
    planFormatVersion: 1,
    historyFrameId: null,
    volumeFactor: 1,
    volumeSource: "live",
    outcome: {
      status: "active",
      plan: edit(JSON.parse(planJson)),
      summary: null,
      diagnostics: null,
    },
  });
  if (published.kind !== "recorded") throw new Error("plan was not published");
  return published.plan;
}

/** A personal OpenAI key of `userId` on the test upstream, linked to `models`. */
async function personalKey(
  org: Org,
  userId: string,
  models: readonly Model[],
  fixtures: {
    makeSecret: MakeSecret;
    makeLlmProviderApiKey: MakeLlmProviderApiKey;
  },
): Promise<string> {
  const secret = await fixtures.makeSecret({
    secret: { apiKey: "sk-personal" },
  });
  const key = await fixtures.makeLlmProviderApiKey(
    org.organizationId,
    secret.id,
    { provider: "openai", baseUrl: UPSTREAM, userId },
  );
  await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(
    key.id,
    models.map((model) => model.id),
  );
  return key.id;
}

/** The model and key each platform call on `agentId` was sent with. */
function platformCalls(agentId: string) {
  return db
    .select({
      model: schema.interactionsTable.model,
      providerApiKeyId: schema.interactionsTable.providerApiKeyId,
    })
    .from(schema.interactionsTable)
    .where(eq(schema.interactionsTable.profileId, agentId));
}

async function unlink(org: Org, model: Model) {
  await db
    .delete(schema.llmProviderApiKeyModelsTable)
    .where(
      and(
        eq(schema.llmProviderApiKeyModelsTable.apiKeyId, org.providerApiKeyId),
        eq(schema.llmProviderApiKeyModelsTable.modelId, model.id),
      ),
    );
}

async function grantOnly(
  org: Org,
  model: Model,
  grants: ResourcePermissionGrant[],
) {
  const key = {
    organizationId: org.organizationId,
    resource: "llmModel" as const,
    scope: model.id,
  };
  const current = await ResourcePermissionPolicyModel.find(key);
  const saved = await ResourcePermissionPolicyModel.replace({
    ...key,
    revision: current?.revision ?? 0,
    grants,
  });
  if (!saved) throw new Error("failed to write model grants");
}

function createApp() {
  const app = Fastify().withTypeProvider<ZodTypeProvider>();
  app.setValidatorCompiler(validatorCompiler);
  app.setSerializerCompiler(serializerCompiler);
  app.setErrorHandler((error, _request, reply) => {
    if (error instanceof ApiError) {
      return reply
        .status(error.statusCode)
        .send({ error: { message: error.message, type: error.type } });
    }
    return reply.status(500).send({
      error: {
        message: error instanceof Error ? error.message : String(error),
        type: "api_internal_server_error",
      },
    });
  });
  return app;
}

async function send(
  org: Pick<Org, "agentId" | "credential">,
  params: {
    ingress: Ingress;
    path: string;
    session: string | null;
    prompt?: string;
    messages?: { role: string; content: string }[];
    extra?: Record<string, unknown>;
    headers?: Record<string, string>;
    /** The requested model; `auto` by default. */
    model?: string;
  },
) {
  const app = createApp();
  await app.register(modelRouterProxyRoutes);
  const messages = params.messages ?? [
    { role: "user", content: params.prompt ?? PROMPT },
  ];
  return app.inject({
    method: "POST",
    url: `/v1/model-router/${org.agentId}/${params.path}`,
    headers: {
      authorization: `Bearer ${org.credential}`,
      ...(params.session ? { "x-archestra-session-id": params.session } : {}),
      ...params.headers,
    },
    payload: {
      model: params.model ?? "auto",
      ...(params.ingress === "chat" ? { messages } : { input: messages }),
      ...params.extra,
    },
  });
}

async function expectRefused(
  org: Pick<Org, "agentId" | "credential">,
  tier: "fast" | "normal" | "smart",
  ingress: Ingress = "chat",
) {
  const response = await send(org, {
    ingress,
    path: ingress === "chat" ? "chat/completions" : "responses",
    session: "s-refused",
  });
  expect(response.statusCode, response.body).toBe(400);
  expect(response.json().error.message).toContain(`${tier} tier`);
}

async function listsAuto(org: Pick<Org, "agentId" | "credential">) {
  return (await listedModelIds(org)).includes("auto");
}

async function listedModelIds(org: Pick<Org, "agentId" | "credential">) {
  const app = createApp();
  await app.register(modelRouterProxyRoutes);
  const response = await app.inject({
    method: "GET",
    url: `/v1/model-router/${org.agentId}/models`,
    headers: { authorization: `Bearer ${org.credential}` },
  });
  expect(response.statusCode, response.body).toBe(200);
  return (response.json().data as { id: string }[]).map((model) => model.id);
}

/** A second router of the organization over three models of its own, on the organization's key. */
async function addRouter(org: Org, name: string) {
  const router = await ensureAutoRouter(org.organizationId, name);
  const suffix = crypto.randomUUID().slice(0, 8);
  const trio = [
    await createModel("openai", `fast-${suffix}`, {
      input: "1.00",
      output: "5.00",
    }),
    await createModel("openai", `normal-${suffix}`, {
      input: "3.00",
      output: "15.00",
    }),
    await createModel("openai", `smart-${suffix}`, {
      input: "15.00",
      output: "75.00",
    }),
  ] as const satisfies Trio;
  await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(
    org.providerApiKeyId,
    trio.map((model) => model.id),
  );
  await setAutoRoutingTiers(
    org.organizationId,
    { fast: trio[0], normal: trio[1], smart: trio[2] },
    router.id,
  );
  return { router, trio };
}

async function decisions(organizationId: string): Promise<RoutingDecision[]> {
  return (await db
    .select()
    .from(schema.routingDecisionsTable)
    .where(
      eq(schema.routingDecisionsTable.organizationId, organizationId),
    )) as RoutingDecision[];
}

function usage(decisionId: string) {
  return db
    .select()
    .from(schema.routingUsageTable)
    .where(eq(schema.routingUsageTable.decisionId, decisionId));
}

function chatCompletion(model: string) {
  return {
    id: "chatcmpl-auto",
    object: "chat.completion",
    created: Math.floor(Date.now() / 1000),
    model,
    choices: [
      {
        index: 0,
        message: { role: "assistant", content: "Done", refusal: null },
        logprobs: null,
        finish_reason: "stop",
      },
    ],
    usage: { prompt_tokens: 12, completion_tokens: 10, total_tokens: 22 },
  };
}

function responsesResponse(model: string) {
  return {
    id: "resp-auto",
    object: "response",
    created_at: Math.floor(Date.now() / 1000),
    model,
    status: "completed",
    output: [
      {
        id: "msg-auto",
        type: "message",
        role: "assistant",
        status: "completed",
        content: [{ type: "output_text", text: "Done", annotations: [] }],
      },
    ],
    usage: { input_tokens: 12, output_tokens: 10, total_tokens: 22 },
  };
}
