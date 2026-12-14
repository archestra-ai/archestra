/**
 * run_tool runs only the tool it was named. The guardrails policy rules on a
 * run_tool `tool_name` as the model wrote it, so a bare third-party name is
 * answered with the exact `server__tool` name instead of being run, and the
 * model's next call is the one the policy rules on.
 *
 * Real proxy, real native runtime and ledger, real compiled policy; only the
 * upstream LLM and the upstream MCP server are stubbed.
 */ import { randomUUID } from "node:crypto";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { ADMIN_ROLE_NAME } from "@archestra/shared";
import Fastify, { type FastifyInstance } from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { Client } from "pg";
import { onTestFinished, vi } from "vitest";
import { executeArchestraTool } from "@/archestra-mcp-server";
import mcpClient from "@/clients/mcp-client";
import config from "@/config";
import * as database from "@/database";
import { ModelModel } from "@/models";
import GuardrailsDeploymentModel from "@/models/guardrails-deployment";
import OpenAppaEffectivePolicyModel from "@/models/openappa-effective-policy";
import { openappaBatteriesService } from "@/openappa/batteries";
import { createAppaLlmProxyPlugin } from "@/proxy/plugins/appa-plugin-archestra";
import { openaiAdapterFactory } from "@/routes/proxy/adapters";
import type { AccumulatedToolCall } from "@/routes/proxy/llm-proxy-helpers";
import openAiProxyRoutes from "@/routes/proxy/routes/openai";
import { guardrailsPolicyService } from "@/services/guardrails-policy";
import { afterEach, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { createOpenAiTestClient } from "@/test/llm-provider-stubs";
import { makePassthroughCredential } from "@/test/llm-proxy-credentials";
import { ApiError, type OpenAi } from "@/types";
import { drainBackgroundWork } from "@/utils/background-work";
import { registerLlmProxyPlugin } from "../registry";

setupTestCacheManager();

// The native runtime keeps its ledger in a real PostgreSQL server; the test
// database is PGlite, which it cannot reach.
const openappaLedgerUrl = process.env.ARCHESTRA_OPENAPPA_TEST_DATABASE_URL;
const originalEnabled = config.openappa.enabled;
const originalPlugins = config.llmProxy.plugins;
let app: FastifyInstance | undefined;
let unregister: (() => void) | undefined;
afterEach(async () => {
  unregister?.();
  await drainBackgroundWork();
  await app?.close();
  app = undefined;
  unregister = undefined;
  config.llmProxy.plugins = originalPlugins;
  config.openappa.enabled = originalEnabled;
  vi.restoreAllMocks();
});

const CATALOG = "docs_mcp";
const TOOL = "read_page";
const FULL_NAME = `${CATALOG}__${TOOL}`;
/** A static deny for the catalog tool; everything else goes to a permissive annotator. */
const policy = (annotatorUrl: string) => `[policy]
version = 2

[[policy.annotator]]
name = "permissive"

[[policy.tool]]
name = "${FULL_NAME}"
delta = {}
requires = { attention = ["blocked"] }

[[policy.tool]]
name = "*"
annotator = "permissive"

[externals.annotators.permissive]
url = "${annotatorUrl}"
`;

/** Allows every call it is asked about and records the request bodies. */
async function permissiveAnnotator() {
  const asked: unknown[] = [];
  const server = createServer((request, reply) => {
    let body = "";
    request.on("data", (chunk) => {
      body += chunk;
    });
    request.on("end", () => {
      asked.push(JSON.parse(body));
      reply.writeHead(200, { "content-type": "application/json" });
      reply.end(
        JSON.stringify({
          version: 1,
          answer: {
            delta: {},
            requires: { history: [], attention: [] },
            emits: [],
          },
        }),
      );
    });
  });
  await new Promise<void>((resolve) =>
    server.listen(0, "127.0.0.1", () => resolve()),
  );
  const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/permissive`;
  return {
    url,
    asked,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

test.skipIf(!openappaLedgerUrl)(
  "run_tool answers a bare third-party name with the exact tool name and runs nothing",
  async ({
    makeOrganization,
    makeAdmin,
    makeMember,
    makeAgent,
    makeInternalMcpCatalog,
    makeTool,
    makeAgentTool,
    seedAndAssignArchestraTools,
  }) => {
    const databaseUrl = process.env.ARCHESTRA_OPENAPPA_TEST_DATABASE_URL;
    if (!databaseUrl) throw new Error("Isolated native test ledger required");
    vi.spyOn(database, "getDatabaseConnectionString").mockReturnValue(
      databaseUrl,
    );
    config.openappa.enabled = true;
    await GuardrailsDeploymentModel.setEnabled(true);
    const organizationId = (await makeOrganization()).id;
    const user = await makeAdmin();
    await makeMember(user.id, organizationId, { role: ADMIN_ROLE_NAME });
    const gateway = await makeAgent({
      organizationId,
      agentType: "mcp_gateway",
    });
    await seedAndAssignArchestraTools(gateway.id);
    // The only visible tool ending in `__read_page`: run_tool's suffix
    // recovery has exactly one candidate.
    const catalog = await makeInternalMcpCatalog({
      name: CATALOG,
      organizationId,
    });
    const tool = await makeTool({
      name: FULL_NAME,
      catalogId: catalog.id,
      parameters: { type: "object", properties: {} },
    });
    await makeAgentTool(gateway.id, tool.id);
    const platformKey = await makePassthroughCredential({
      organizationId,
      ownerId: user.id,
    });
    await ModelModel.upsert({
      externalId: "openai/gpt-4o",
      provider: "openai",
      modelId: "gpt-4o",
      inputModalities: null,
      outputModalities: null,
      lastSyncedAt: new Date(),
    });

    const annotator = await permissiveAnnotator();
    onTestFinished(annotator.close);
    const revision = await guardrailsPolicyService.get(organizationId);
    await guardrailsPolicyService.update({
      organizationId,
      userId: user.id,
      expectedRevision: revision.revision,
      content: policy(annotator.url),
    });
    await openappaBatteriesService.getEffectivePolicy(organizationId);
    const storedPolicy =
      await OpenAppaEffectivePolicyModel.find(organizationId);
    if (!storedPolicy) throw new Error("Expected compiled test policy");
    const ledger = new Client({ connectionString: databaseUrl });
    await ledger.connect();
    try {
      await ledger.query(
        "INSERT INTO organization (id, name, slug, created_at) VALUES ($1, $2, $3, now()) ON CONFLICT (id) DO NOTHING",
        [organizationId, "synthetic-shortname", `synthetic-${organizationId}`],
      );
      await ledger.query(
        "INSERT INTO openappa_effective_policies (organization_id, content, content_hash, root_revision, install_fingerprint, compiled_at) VALUES ($1, $2, $3, $4, $5, $6)",
        [
          organizationId,
          storedPolicy.content,
          storedPolicy.contentHash,
          storedPolicy.rootRevision,
          storedPolicy.installFingerprint,
          storedPolicy.compiledAt,
        ],
      );
    } finally {
      await ledger.end();
    }

    config.llmProxy.plugins = [];
    unregister = registerLlmProxyPlugin(createAppaLlmProxyPlugin());
    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.setErrorHandler((error, _request, reply) =>
      reply.status(error instanceof ApiError ? error.statusCode : 500).send({
        error: {
          message: error instanceof Error ? error.message : String(error),
        },
      }),
    );
    await app.register(openAiProxyRoutes);
    let upstreamCalls: AccumulatedToolCall[] = [];
    vi.spyOn(openaiAdapterFactory, "createClient").mockImplementation(
      () =>
        createOpenAiTestClient({
          nonStreamingToolCalls: upstreamCalls,
        }) as never,
    );

    /** One model turn making `call`; returns the calls the client got. */
    const turn = async (call: { name: string; arguments: object }) => {
      upstreamCalls = [
        {
          id: `call_${randomUUID().slice(0, 8)}`,
          name: call.name,
          arguments: JSON.stringify(call.arguments),
        },
      ];
      const body: OpenAi.Types.ChatCompletionsRequest = {
        model: "gpt-4o",
        stream: false,
        messages: [{ role: "user", content: "Read the Jira issue" }],
        tools: [
          "archestra__run_tool",
          "archestra__search_tools",
          "archestra__get_remedy_plans",
          "archestra__execute_remedy_plan",
        ].map((name) => ({
          type: "function",
          function: { name, parameters: { type: "object" } },
        })),
      };
      if (!app) throw new Error("proxy app is not running");
      const response = await app.inject({
        method: "POST",
        url: `/v1/openai/${gateway.id}/chat/completions`,
        headers: {
          authorization: "Bearer synthetic-upstream-key",
          "x-archestra-virtual-key": platformKey,
          "x-appa-session-id": randomUUID(),
        },
        payload: body,
      });
      expect(response.statusCode, response.body).toBe(200);
      return (response.json().choices[0].message.tool_calls ?? []) as {
        function: { name: string; arguments: string };
      }[];
    };

    // Control: the full name meets the static rule and is refused.
    const runTool = (toolName: string) => ({
      name: "archestra__run_tool",
      arguments: { tool_name: toolName, tool_args: {} },
    });
    const control = await turn(runTool(FULL_NAME));
    expect(control.map((call) => call.function.name)).toEqual([
      "archestra__get_remedy_plans",
    ]);
    expect(annotator.asked).toEqual([]);

    // The bare name: released to the client unchanged.
    const bare = await turn(runTool(TOOL));
    const released = bare.find(
      (call) => call.function.name === "archestra__run_tool",
    );
    expect(released).toBeDefined();
    const releasedArgs = JSON.parse(released?.function.arguments ?? "{}");
    expect(releasedArgs.tool_name).toBe(TOOL);
    // The runtime ruled on the host tool, so only the catch-all saw it.
    expect(annotator.asked).toEqual([
      expect.objectContaining({
        artifact: expect.objectContaining({
          args: { arguments: {}, name: `host/archestra/${TOOL}` },
        }),
      }),
    ]);

    // The client executes the released calls through the gateway's run_tool:
    // the catalog tool the static rule denies is never reached.
    const execute = vi.spyOn(mcpClient, "executeToolCallForOwner");
    const runReleased = (toolArgs: unknown) =>
      executeArchestraTool("archestra__run_tool", toolArgs as never, {
        agent: { id: gateway.id, name: gateway.name },
        agentId: gateway.id,
        organizationId,
        userId: user.id,
      });
    const result = await runReleased(releasedArgs);
    expect(result.structuredContent).toMatchObject({
      archestraError: { code: "inexact_tool_name", toolName: TOOL },
    });

    // Second route: a direct call of the bare name in dispatch mode is
    // re-addressed to run_tool by the proxy, and ends in the same refusal.
    const direct = await turn({ name: TOOL, arguments: {} });
    expect(
      direct.map((call) => ({
        name: call.function.name,
        target: JSON.parse(call.function.arguments).tool_name,
      })),
    ).toEqual([{ name: "archestra__run_tool", target: TOOL }]);
    expect(annotator.asked).toHaveLength(2);
    const directResult = await runReleased(
      JSON.parse(direct[0].function.arguments),
    );
    expect(directResult.structuredContent).toMatchObject({
      archestraError: { code: "inexact_tool_name", toolName: TOOL },
    });
    expect(execute).not.toHaveBeenCalled();
  },
);
