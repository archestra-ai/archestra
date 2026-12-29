// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { createLocalJWKSet, type JSONWebKeySet, jwtVerify } from "jose";
import { HttpResponse, http } from "msw";
import config from "@/config";
import {
  AgentToolModel,
  InternalMcpCatalogModel,
  McpServerModel,
  ToolModel,
} from "@/models";
import { spiffeIssuer } from "@/services/identity-providers/enterprise-managed/spiffe-issuer";
import { workloadGrantIssuer } from "@/services/workload-grant/workload-grant-issuer";
import { workloadGrantMcpAuth } from "@/services/workload-grant/workload-grant-mcp-auth";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { useMswServer } from "@/test/msw";
import { agentOwner } from "@/types";
import mcpClient from "./mcp-client";

const SERVER_URL = "https://mcp.partner.example/mcp";
const AUTHORIZATION_SERVER = "https://as.partner.example";

/** What the authorization server saw in each grant it exchanged. */
let exchanged: {
  issuer: unknown;
  subject: unknown;
  nickname: unknown;
  scope: unknown;
  resource: string | null;
  sentClientCredentials: boolean;
}[];
/** The bearer token each tool call arrived with, by the call's argument. */
let calls: { caller: unknown; bearer: string | null }[];
/** The bearer token each tools/list arrived with. */
let listedWith: (string | null)[];
/** Set to make the authorization server refuse every grant. */
let refusal: { error: string; error_description: string } | null;

useMswServer(
  http.get(
    "https://mcp.partner.example/.well-known/oauth-protected-resource/mcp",
    () =>
      HttpResponse.json({
        resource: SERVER_URL,
        authorization_servers: [AUTHORIZATION_SERVER],
      }),
  ),
  http.get(
    `${AUTHORIZATION_SERVER}/.well-known/oauth-authorization-server`,
    () =>
      HttpResponse.json({
        issuer: AUTHORIZATION_SERVER,
        token_endpoint: `${AUTHORIZATION_SERVER}/token`,
        grant_types_supported: ["urn:ietf:params:oauth:grant-type:jwt-bearer"],
        authorization_grant_profiles_supported: [
          "urn:ietf:params:oauth:grant-profile:wag",
        ],
      }),
  ),
  // An authorization server that trusts this deployment's grant issuer: it
  // verifies the grant with the keys Archestra publishes, as a real one would.
  http.post(`${AUTHORIZATION_SERVER}/token`, async ({ request }) => {
    const form = new URLSearchParams(await request.text());
    if (
      form.get("grant_type") !== "urn:ietf:params:oauth:grant-type:jwt-bearer"
    )
      return HttpResponse.json(
        { error: "unsupported_grant_type" },
        { status: 400 },
      );
    const { payload } = await jwtVerify(
      form.get("assertion") ?? "",
      createLocalJWKSet((await workloadGrantIssuer.jwks()) as JSONWebKeySet),
      {
        typ: "oauth-wag+jwt",
        audience: AUTHORIZATION_SERVER,
        requiredClaims: ["iss", "sub", "exp", "iat", "jti"],
      },
    );
    exchanged.push({
      issuer: payload.iss,
      subject: payload.sub,
      nickname: payload.nickname,
      scope: payload.scope,
      resource: form.get("resource"),
      sentClientCredentials:
        form.has("client_id") ||
        form.has("client_secret") ||
        request.headers.has("authorization"),
    });
    if (refusal) return HttpResponse.json(refusal, { status: 400 });
    return HttpResponse.json({
      access_token: `token-${payload.sub}-${exchanged.length}`,
      token_type: "Bearer",
      expires_in: 300,
    });
  }),
  http.get(SERVER_URL, () => new HttpResponse(null, { status: 405 })),
  http.post(SERVER_URL, async ({ request }) => {
    const message = (await request.json()) as {
      id?: number;
      method: string;
      params?: { arguments?: { caller?: unknown } };
    };
    const bearer =
      request.headers.get("authorization")?.replace(/^Bearer /, "") ?? null;
    if (message.id === undefined) {
      return new HttpResponse(null, { status: 202 });
    }
    if (message.method === "initialize") {
      return HttpResponse.json({
        jsonrpc: "2.0",
        id: message.id,
        result: {
          protocolVersion: "2025-06-18",
          capabilities: { tools: {} },
          serverInfo: { name: "partner", version: "1.0.0" },
        },
      });
    }
    if (message.method === "tools/list") listedWith.push(bearer);
    if (message.method !== "tools/call") {
      return HttpResponse.json({
        jsonrpc: "2.0",
        id: message.id,
        result: { tools: [] },
      });
    }
    calls.push({ caller: message.params?.arguments?.caller, bearer });
    return HttpResponse.json({
      jsonrpc: "2.0",
      id: message.id,
      result: { content: [{ type: "text", text: "ok" }] },
    });
  }),
);

describe("tool calls to a Workload Authorization Grant MCP server", () => {
  let organizationId: string;
  let userId: string;

  beforeEach(async ({ makeOrganization, makeUser }) => {
    exchanged = [];
    calls = [];
    listedWith = [];
    refusal = null;
    workloadGrantMcpAuth.clearCache();
    // The signing key is cached per process and the database is per test.
    spiffeIssuer.clearCache();
    organizationId = (await makeOrganization()).id;
    userId = (await makeUser()).id;
  });

  afterEach(async () => {
    await mcpClient.disconnectAll();
  });

  test("each agent calls with a token exchanged for a grant that names it, with no client and no user", async ({
    makeAgent,
  }) => {
    const { tool, server } = await installServer({ scopes: ["tickets:read"] });
    const agents = [
      await makeAgent({ organizationId, name: "Triage" }),
      await makeAgent({ organizationId, name: "N".repeat(80) }),
    ];
    for (const agent of agents)
      await AgentToolModel.create(agent.id, tool.id, {
        mcpServerId: server.id,
      });

    // Twice each: the second call reuses the first one's token.
    for (const agent of [...agents, ...agents]) {
      const result = await callAs(agent.id, tool.name);
      expect(result.isError, JSON.stringify(result.content)).toBeFalsy();
    }

    const issuer = `${config.frontendBaseUrl}/api/agent-identity/wag/${organizationId}`;
    expect(exchanged).toEqual([
      {
        issuer,
        subject: agents[0].id,
        nickname: "Triage",
        scope: "tickets:read",
        resource: SERVER_URL,
        sentClientCredentials: false,
      },
      {
        issuer,
        subject: agents[1].id,
        nickname: "N".repeat(64),
        scope: "tickets:read",
        resource: SERVER_URL,
        sentClientCredentials: false,
      },
    ]);
    expect(calls).toEqual(
      [...agents, ...agents].map((agent) => ({
        caller: agent.id,
        bearer: `token-${agent.id}-${agents.indexOf(agent) + 1}`,
      })),
    );
  });

  test("the authorization server's refusal reaches the caller, saying who must act", async ({
    makeAgent,
  }) => {
    const { tool, server } = await installServer({});
    const agent = await makeAgent({ organizationId, name: "Triage" });
    await AgentToolModel.create(agent.id, tool.id, { mcpServerId: server.id });
    refusal = {
      error: "invalid_grant",
      error_description:
        "The issuer is not a trusted workload identity provider.",
    };

    const result = await callAs(agent.id, tool.name);

    expect(result.isError).toBe(true);
    const text = JSON.stringify(result.content);
    expect(text).toContain(
      "invalid_grant: The issuer is not a trusted workload identity provider.",
    );
    expect(text).toContain(
      `${config.frontendBaseUrl}/api/agent-identity/wag/${organizationId}`,
    );
    expect(calls).toEqual([]);
  });

  test("discovery calls as the platform, and a session for no agent fails closed", async () => {
    const { server } = await installServer({});
    const listTools = (
      caller: Parameters<typeof mcpClient.withSkillsSession>[0]["caller"],
    ) =>
      mcpClient.withSkillsSession({
        caller,
        mcpServerId: server.id,
        run: (client) => client.listTools(),
      });

    await listTools({ kind: "internal", purpose: "skills-discovery" });
    expect(exchanged).toMatchObject([{ subject: "platform" }]);
    expect(exchanged[0].nickname).toBeUndefined();
    expect(listedWith).toEqual(["token-platform-1"]);

    await expect(listTools({ kind: "caller", userId })).rejects.toThrow(
      "this call has no agent",
    );
  });

  test("changed sign-in settings are used from the next call on", async ({
    makeAgent,
  }) => {
    const { tool, server, catalog } = await installServer({
      scopes: ["tickets:read"],
    });
    const agent = await makeAgent({ organizationId, name: "Triage" });
    await AgentToolModel.create(agent.id, tool.id, { mcpServerId: server.id });

    await callAs(agent.id, tool.name);
    await InternalMcpCatalogModel.update(catalog.id, {
      workloadGrantConfig: { scopes: ["tickets:write"] },
    });
    await callAs(agent.id, tool.name);

    expect(exchanged.map(({ scope }) => scope)).toEqual([
      "tickets:read",
      "tickets:write",
    ]);
    expect(calls.map(({ bearer }) => bearer)).toEqual([
      `token-${agent.id}-1`,
      `token-${agent.id}-2`,
    ]);
  });

  async function callAs(agentId: string, toolName: string) {
    return mcpClient.executeToolCallForOwner(
      {
        id: `call-${agentId}`,
        name: toolName,
        arguments: { caller: agentId },
      },
      agentOwner(agentId),
      {
        tokenId: "token",
        teamId: null,
        isOrganizationToken: false,
        userId,
      },
    );
  }

  async function installServer(workloadGrantConfig: { scopes?: string[] }) {
    const catalog = await InternalMcpCatalogModel.create(
      {
        name: "partner-tickets",
        serverType: "remote",
        serverUrl: SERVER_URL,
        workloadGrantConfig,
      },
      { organizationId, authorId: userId },
    );
    const server = await McpServerModel.create({
      name: "partner-tickets",
      catalogId: catalog.id,
      serverType: "remote",
      ownerId: userId,
    });
    const tool = await ToolModel.createToolIfNotExists({
      name: "partner-tickets__lookup",
      description: "Look a ticket up",
      parameters: {},
      catalogId: catalog.id,
    });
    return { tool, server, catalog };
  }
});
