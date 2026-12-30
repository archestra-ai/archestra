// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { OAUTH_CLIENT_REFERENCE_PREFIX } from "@archestra/shared";
import { HttpResponse, http, passthrough } from "msw";
import mcpClient from "@/clients/mcp-client";
import config from "@/config";
import db, { schema } from "@/database";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import ManagedOauthClientModel from "@/models/managed-oauth-client";
import ModelModel from "@/models/model";
import OAuthAccessTokenModel from "@/models/oauth-access-token";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import {
  ensureAutoRouter,
  publishFittedPlan,
  setAutoRoutingEnabled,
  setAutoRoutingTiers,
} from "@/test/auto-routing";
import { setupTestCacheManager } from "@/test/cache-manager";
import { useMswServer } from "@/test/msw";
import openAiRoutes from "../proxy/routes/openai";
import a2aV1Routes from "./v1";
import a2aV2Routes from "./v2";

/** Scorer answers that make the smart tier the only adequate one. */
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

describe("service-account A2A runs on an auto router over HTTP", () => {
  setupTestCacheManager();
  const network = useMswServer();
  let app: FastifyInstanceWithZod;
  let upstream: Server;
  let baseUrl: string;
  let appUrl: string;
  let upstreamModels: string[];

  beforeEach(async () => {
    upstreamModels = [];
    upstream = createServer(async (request, response) => {
      let body = "";
      for await (const part of request) body += part;
      const { model } = JSON.parse(body) as { model: string };
      upstreamModels.push(model);
      const common = {
        id: "synthetic",
        created: 1,
        model,
        object: "chat.completion.chunk",
      };
      response.writeHead(200, { "content-type": "text/event-stream" });
      response.end(
        `data: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: { role: "assistant", content: "Routed tier answered." }, finish_reason: null }] })}\n\ndata: ${JSON.stringify({ ...common, choices: [{ index: 0, delta: {}, finish_reason: "stop" }], usage: { prompt_tokens: 1, completion_tokens: 1, total_tokens: 2 } })}\n\ndata: [DONE]\n\n`,
      );
    });
    await new Promise<void>((resolve) =>
      upstream.listen(0, "127.0.0.1", resolve),
    );
    baseUrl = `http://127.0.0.1:${(upstream.address() as AddressInfo).port}/v1`;
    app = createFastifyInstance();
    await app.register(openAiRoutes);
    await app.register(a2aV1Routes);
    await app.register(a2aV2Routes);
    await app.listen({ port: 0, host: "127.0.0.1" });
    config.api.port = (app.server.address() as AddressInfo).port;
    appUrl = `http://127.0.0.1:${config.api.port}`;
  });

  afterEach(async () => {
    await mcpClient.disconnectAll();
    await app?.close();
    await new Promise<void>((resolve) => upstream?.close(() => resolve()));
  });

  for (const version of ["v1", "v2"] as const) {
    test(`${version}: an OAuth application bound to a service account reaches the session's routed tier`, async ({
      makeOrganization,
      makeUser,
      makeMember,
      makeServiceAccount,
      makeInternalAgent,
      makeSecret,
      makeLlmProviderApiKey,
    }) => {
      const org = await makeOrganization();
      const owner = await makeUser();
      await makeMember(owner.id, org.id, { role: "admin" });
      const serviceAccount = await makeServiceAccount(org.id);

      // The organization's keys: the scorer's, and the one every tier is on.
      await makeLlmProviderApiKey(
        org.id,
        (await makeSecret({ secret: { apiKey: "sk-synthetic-scorer" } })).id,
        { provider: "jev" },
      );
      await makeLlmProviderApiKey(
        org.id,
        (await makeSecret({ secret: { apiKey: "sk-synthetic-tiers" } })).id,
        { provider: "openai", baseUrl },
      );
      const suffix = crypto.randomUUID().slice(0, 8);
      const tier = (name: string, input: string, output: string) =>
        ModelModel.create({
          externalId: `openai/${name}-${suffix}`,
          provider: "openai",
          modelId: `${name}-${suffix}`,
          inputModalities: ["text"],
          outputModalities: ["text"],
          customPricePerMillionInput: input,
          customPricePerMillionOutput: output,
        });
      const trio = [
        await tier("fast", "1.00", "5.00"),
        await tier("normal", "3.00", "15.00"),
        await tier("smart", "15.00", "75.00"),
      ] as const;
      const router = await ensureAutoRouter(org.id);
      await setAutoRoutingTiers(
        org.id,
        { fast: trio[0], normal: trio[1], smart: trio[2] },
        router.id,
      );
      await setAutoRoutingEnabled(org.id, true);
      await publishFittedPlan({
        organizationId: org.id,
        routerId: router.id,
        trio,
      });

      const agent = await makeInternalAgent({
        organizationId: org.id,
        autoRouterId: router.id,
      });
      const agentPolicy = {
        organizationId: org.id,
        resource: "agent" as const,
        scope: agent.id,
      };
      const existingAgentPolicy =
        await ResourcePermissionPolicyModel.find(agentPolicy);
      await ResourcePermissionPolicyModel.replace({
        ...agentPolicy,
        revision: existingAgentPolicy?.revision ?? 0,
        grants: [
          {
            subject: { type: "serviceAccount", id: serviceAccount.id },
            actions: ["read", "use"],
          },
        ],
      });
      const { oauthClient } = await ManagedOauthClientModel.create({
        organizationId: org.id,
        authorId: owner.id,
        name: "Synthetic bound application",
        grantType: "client_credentials",
        scopes: ["a2a"],
        serviceAccountId: serviceAccount.id,
        allowedGatewayIds: [agent.id],
      });
      const bearer = crypto.randomUUID();
      await OAuthAccessTokenModel.createClientCredentialsToken({
        tokenHash: OAuthAccessTokenModel.hashTokenForLookup(bearer),
        clientId: oauthClient.clientId,
        expiresAt: new Date(Date.now() + 60_000),
        scopes: ["a2a"],
        referenceId: `${OAUTH_CLIENT_REFERENCE_PREFIX}${oauthClient.id}`,
      });

      let scorerCalls = 0;
      network.use(
        http.post(`${appUrl}/${version}/a2a/${agent.id}`, () => passthrough()),
        http.post(`${appUrl}/v1/openai/${agent.id}/chat/completions`, () =>
          passthrough(),
        ),
        http.post(`${baseUrl}/chat/completions`, () => passthrough()),
        http.post(config.llm.jev.baseUrl, () => {
          scorerCalls += 1;
          return HttpResponse.json(SMART_ANSWERS);
        }),
      );

      const response = await fetch(`${appUrl}/${version}/a2a/${agent.id}`, {
        method: "POST",
        headers: {
          authorization: `Bearer ${bearer}`,
          "content-type": "application/json",
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: version === "v1" ? "message/send" : "SendMessage",
          params: {
            message: {
              messageId: crypto.randomUUID(),
              role: version === "v1" ? "user" : "ROLE_USER",
              parts: [
                {
                  kind: "text",
                  text: "Investigate why the cluster autoscaler is stuck.",
                },
              ],
            },
          },
        }),
      });

      expect(response.status).toBe(200);
      expect(JSON.stringify(await response.json())).toContain(
        "Routed tier answered.",
      );
      // The run names the normal tier; the router moved it to the smart one.
      expect(upstreamModels).toEqual([trio[2].modelId]);
      expect(scorerCalls).toBe(1);
      const decisions = await db.select().from(schema.routingDecisionsTable);
      expect(decisions).toHaveLength(1);
      expect(decisions[0]).toMatchObject({
        routerId: router.id,
        tierIndex: 2,
        modelId: trio[2].id,
      });
      const interactions = (
        await db.select().from(schema.interactionsTable)
      ).filter((row) => row.outputTokens !== null);
      expect(interactions).toHaveLength(1);
      expect(interactions[0]).toMatchObject({
        model: trio[2].modelId,
        serviceAccountId: serviceAccount.id,
        userId: null,
        authenticatedAppId: oauthClient.id,
      });
    });
  }
});
