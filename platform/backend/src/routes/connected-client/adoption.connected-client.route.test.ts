import { ADMIN_ROLE_NAME, EDITOR_ROLE_NAME } from "@archestra/shared";
import { eq, isNull } from "drizzle-orm";
import db, { schema } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { ConnectionSetupModel } from "@/models";
import { llmUsageRollup } from "@/services/llm-usage-rollup";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import {
  authenticatedRouteApp,
  USER_HEADER,
} from "@/test/authenticated-route-app";
import type { Agent, ConnectionSetupClientId, User } from "@/types";

const DAY_MS = 24 * 60 * 60 * 1000;

describe("GET /api/connected-clients/adoption", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let admin: User;
  let gateway: Agent;

  beforeEach(async ({ makeOrganization, makeUser, makeMember, makeAgent }) => {
    organizationId = (await makeOrganization()).id;
    admin = await makeUser({ name: "Admin" });
    await makeMember(admin.id, organizationId, { role: ADMIN_ROLE_NAME });
    gateway = await makeAgent({
      organizationId,
      name: "Engineering tools",
      agentType: "mcp_gateway",
    });

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      (
        request as typeof request & { organizationId: string; user: User }
      ).organizationId = organizationId;
      (request as typeof request & { user: User }).user = admin;
    });
    const { default: routes } = await import("./connected-client.routes");
    await app.register(routes);
  });

  afterEach(async () => {
    await app.close();
  });

  const getAdoption = async (search = "") => {
    const response = await app.inject({
      method: "GET",
      url: `/api/connected-clients/adoption${search}`,
    });
    expect(response.statusCode).toBe(200);
    return response.json() as {
      since: string;
      until: string;
      memberCount: number;
      members: Member[];
    };
  };

  type Member = {
    userId: string;
    status: string;
    gatewayUses: {
      agent: { clientId: string | null; name: string };
      calls: number;
    }[];
    llmUses: {
      agent: { clientId: string | null; name: string };
      calls: number;
    }[];
    gatewayLastSeenAt: string | null;
    llmLastSeenAt: string | null;
    agents: {
      clientId: string | null;
      name: string;
      status: string;
      setupAt: string | null;
      signedIn: boolean;
      viaToken: boolean;
    }[];
  };

  /** The members list: every member, `search` its query string. */
  const listMembers = async (search = "") => {
    const response = await app.inject({
      method: "GET",
      url: `/api/connected-clients/adoption/members${search}`,
    });
    expect(response.statusCode).toBe(200);
    return response.json() as {
      data: Member[];
      pagination: { total: number; hasNext: boolean };
    };
  };

  /** A member as the members list shows them, over `window` (a query). */
  const memberById = async (userId: string, window = "") =>
    (
      await listMembers(`?limit=1000${window ? `&${window.slice(1)}` : ""}`)
    ).data.find((m) => m.userId === userId);

  test.for([
    [ADMIN_ROLE_NAME, 200],
    // clientConnection:read shows an editor their own events, not everyone's.
    [EDITOR_ROLE_NAME, 403],
  ] as const)(
    "needs clientConnection:admin: %s gets %i",
    async ([role, statusCode], { makeUser, makeMember }) => {
      const caller = await makeUser();
      await makeMember(caller.id, organizationId, { role });
      const { default: routes } = await import("./connected-client.routes");
      const gated = await authenticatedRouteApp({
        organizationId,
        routes: [routes],
      });
      try {
        for (const url of [
          "/api/connected-clients/adoption",
          "/api/connected-clients/adoption/usage",
          "/api/connected-clients/adoption/members",
        ]) {
          const response = await gated.inject({
            method: "GET",
            url,
            headers: { [USER_HEADER]: caller.id },
          });
          expect(response.statusCode).toBe(statusCode);
        }
      } finally {
        await gated.close();
      }
    },
  );

  test("a member with no setup and no traffic is not connected", async ({
    makeUser,
    makeMember,
  }) => {
    const ada = await makeUser({ name: "Ada" });
    await makeMember(ada.id, organizationId);

    const body = await getAdoption();

    // The last 30 days by default.
    const since = new Date(body.since).getTime();
    const until = new Date(body.until).getTime();
    expect(Math.round((until - since) / DAY_MS)).toBe(30);
    // The summary counts her but leaves her out: she has nothing to show.
    expect(body.memberCount).toBe(2);
    expect(body.members.find((m) => m.userId === ada.id)).toBeUndefined();
    expect(await memberById(ada.id)).toMatchObject({
      status: "notConnected",
      gatewayLastSeenAt: null,
      llmLastSeenAt: null,
      agents: [],
    });
  });

  test("lists each agent a member set up and has not disconnected", async ({
    makeUser,
    makeMember,
  }) => {
    const ada = await makeUser({ name: "Ada" });
    await makeMember(ada.id, organizationId);
    await redeem(ada.id, "codex");
    const cursor = await redeem(ada.id, "cursor");
    await db
      .update(schema.connectionSetupsTable)
      .set({ revokedAt: new Date() })
      .where(eq(schema.connectionSetupsTable.id, cursor.id));
    const bob = await makeUser({ name: "Bob" });
    await makeMember(bob.id, organizationId);

    // A setup that never reached the gateway or proxy is not connected.
    expect((await memberById(ada.id))?.agents).toEqual([
      expect.objectContaining({
        clientId: "codex",
        name: "Codex",
        status: "notConnected",
        setupAt: expect.any(String),
        signedIn: false,
        viaToken: false,
      }),
    ]);
    expect((await memberById(bob.id))?.agents).toEqual([]);
  });

  test("states ignore the picked window; per-gateway calls follow it", async ({
    makeUser,
    makeMember,
  }) => {
    const ada = await makeUser({ name: "Ada" });
    await makeMember(ada.id, organizationId);
    await gatewayCall(ada.id, { authMethod: "oauth", daysAgo: 10 });

    const iso = (daysAgo: number) =>
      new Date(Date.now() - daysAgo * DAY_MS).toISOString();
    const member = async (search: string) => memberById(ada.id, search);

    for (const search of [
      "",
      `?startDate=${iso(5)}`,
      `?startDate=${iso(12)}&endDate=${iso(8)}`,
    ]) {
      expect(await member(search)).toMatchObject({ status: "active" });
    }
    expect((await member(`?startDate=${iso(5)}`))?.gatewayUses).toEqual([]);
    expect(
      (await member(`?startDate=${iso(12)}&endDate=${iso(8)}`))?.gatewayUses,
    ).toHaveLength(1);
  });

  test("a redeemed setup with no traffic is still inactive", async ({
    makeUser,
    makeMember,
  }) => {
    const ada = await makeUser({ name: "Ada" });
    await makeMember(ada.id, organizationId);
    await redeem(ada.id, "codex");

    expect(await memberById(ada.id)).toMatchObject({
      status: "notConnected",
      llmLastSeenAt: null,
    });
  });

  test("recent gateway calls from a signed-in agent make a member active", async ({
    makeUser,
    makeMember,
  }) => {
    const ada = await makeUser({ name: "Ada" });
    await makeMember(ada.id, organizationId);
    await redeem(ada.id, "claude-code");
    await gatewayCall(ada.id, { authMethod: "oauth", daysAgo: 1 });

    expect(await memberById(ada.id)).toMatchObject({
      status: "active",
      gatewayLastSeenAt: expect.any(String),
    });
  });

  test("only OAuth gateway calls count, not the built-in chat's", async ({
    makeUser,
    makeMember,
  }) => {
    const ada = await makeUser({ name: "Ada" });
    await makeMember(ada.id, organizationId);
    await gatewayCall(ada.id, { authMethod: "user_token", daysAgo: 1 });

    expect(await memberById(ada.id)).toMatchObject({
      status: "notConnected",
      gatewayLastSeenAt: null,
    });
  });

  test("traffic in the last 30 days is active, older traffic is ignored", async ({
    makeUser,
    makeMember,
    makeInteraction,
  }) => {
    const ada = await makeUser({ name: "Ada" });
    const bob = await makeUser({ name: "Bob" });
    await makeMember(ada.id, organizationId);
    await makeMember(bob.id, organizationId);
    await makeInteraction(gateway.id, {
      userId: ada.id,
      source: "api",
      externalAgentId: "openai_codex",
      createdAt: new Date(Date.now() - 10 * DAY_MS),
    });
    await gatewayCall(bob.id, { authMethod: "oauth", daysAgo: 40 });

    expect(await memberById(ada.id)).toMatchObject({
      status: "active",
      llmUses: [
        expect.objectContaining({
          agent: { clientId: "codex", name: "Codex" },
        }),
      ],
    });
    // Older traffic: inactive, with its last call still shown.
    expect(await memberById(bob.id)).toMatchObject({
      status: "inactive",
      gatewayLastSeenAt: expect.any(String),
      gatewayUses: [],
    });
  });

  test("starting an agent is inactive; a tool call within 30 days is active", async ({
    makeUser,
    makeMember,
  }) => {
    const ada = await makeUser({ name: "Ada" });
    const bob = await makeUser({ name: "Bob" });
    await makeMember(ada.id, organizationId);
    await makeMember(bob.id, organizationId);
    await gatewayCall(ada.id, {
      authMethod: "oauth",
      daysAgo: 0,
      method: "initialize",
    });
    await gatewayCall(ada.id, {
      authMethod: "oauth",
      daysAgo: 0,
      method: "tools/list",
    });
    await gatewayCall(bob.id, { authMethod: "oauth", daysAgo: 29 });

    // Starting up reached the gateway, but it isn't shown as a tool call.
    expect(await memberById(ada.id)).toMatchObject({
      status: "inactive",
      gatewayLastSeenAt: null,
    });
    expect(await memberById(bob.id)).toMatchObject({ status: "active" });
  });

  test("a pasted-token agent with recent calls is active, under Unknown agent", async ({
    makeUser,
    makeMember,
  }) => {
    const ada = await makeUser({ name: "Ada" });
    await makeMember(ada.id, organizationId);
    await gatewayCall(ada.id, {
      authMethod: "user_token",
      daysAgo: 1,
      source: "api",
    });

    expect(await memberById(ada.id)).toMatchObject({
      status: "active",
      agents: [
        expect.objectContaining({
          name: "Unknown agent",
          status: "active",
          viaToken: true,
          setupAt: null,
        }),
      ],
    });
  });

  test("a user whose only agent was disconnected is not connected", async ({
    makeUser,
    makeMember,
    makeOAuthClient,
  }) => {
    const ada = await makeUser({ name: "Ada" });
    await makeMember(ada.id, organizationId);
    // Amp's sign-in was deleted on disconnect; its calls remain.
    const amp = await makeOAuthClient({
      name: "Amp MCP Client (archestra)",
      redirectUris: ["http://localhost:41592/oauth/callback"],
    });
    await gatewayCall(ada.id, {
      authMethod: "oauth",
      daysAgo: 1,
      oauthClientId: amp.clientId,
      source: "api",
    });

    // Its last call is still shown.
    expect(await memberById(ada.id)).toMatchObject({
      status: "notConnected",
      gatewayLastSeenAt: expect.any(String),
      agents: [],
    });
  });

  test("a call older than 180 days is not read", async ({
    makeUser,
    makeMember,
  }) => {
    const ada = await makeUser({ name: "Ada" });
    await makeMember(ada.id, organizationId);
    await gatewayCall(ada.id, { authMethod: "oauth", daysAgo: 200 });

    expect(await memberById(ada.id)).toMatchObject({
      status: "notConnected",
      gatewayLastSeenAt: null,
      agents: [],
    });
  });

  test("LLM proxy calls are credited to the passthrough key's owner", async ({
    makeUser,
    makeMember,
    makeInteraction,
    makeVirtualApiKey,
  }) => {
    const ada = await makeUser({ name: "Ada" });
    const bob = await makeUser({ name: "Bob" });
    await makeMember(ada.id, organizationId);
    await makeMember(bob.id, organizationId);
    const adaKey = await makeVirtualApiKey(organizationId, {
      authorId: ada.id,
    });
    // The user header names Bob, but Ada's key authenticated the call.
    await makeInteraction(gateway.id, {
      userId: bob.id,
      passthroughVirtualKeyId: adaKey.id,
      source: "api",
      externalAgentId: "anthropic_claude_code",
    });

    expect(await memberById(ada.id)).toMatchObject({ status: "active" });
    expect(await memberById(bob.id)).toMatchObject({
      status: "notConnected",
    });
  });

  test("aggregates proxy traffic by its attributed owner before resolving proxy names", async ({
    makeUser,
    makeMember,
    makeInteraction,
    makeVirtualApiKey,
  }) => {
    const owner = await makeUser({ name: "Key owner" });
    const caller = await makeUser({ name: "Caller" });
    await makeMember(owner.id, organizationId);
    await makeMember(caller.id, organizationId);
    const keys = await Promise.all([
      makeVirtualApiKey(organizationId, { authorId: owner.id }),
      makeVirtualApiKey(organizationId, { authorId: owner.id }),
    ]);
    const recent = new Date(Date.now() - DAY_MS);
    const older = new Date(Date.now() - 40 * DAY_MS);
    for (const [index, key] of keys.entries()) {
      await makeInteraction(gateway.id, {
        userId: index === 0 ? caller.id : null,
        passthroughVirtualKeyId: key.id,
        externalAgentId: "openai_codex",
        source: "api",
        createdAt: recent,
      });
    }
    await makeInteraction(gateway.id, {
      userId: owner.id,
      externalAgentId: "openai_codex",
      source: null,
      createdAt: older,
    });

    const members = (await getAdoption()).members;
    expect(members.find((m) => m.userId === owner.id)).toMatchObject({
      status: "active",
      llmLastSeenAt: recent.toISOString(),
      llmUses: [
        {
          via: { id: gateway.id, name: gateway.name },
          agent: { clientId: "codex", name: "Codex" },
          calls: 2,
          lastSeenAt: recent.toISOString(),
        },
      ],
    });
    expect(members.find((m) => m.userId === caller.id)).toBeUndefined();
    expect(await memberById(caller.id)).toMatchObject({
      status: "notConnected",
      llmUses: [],
      llmLastSeenAt: null,
    });

    for (const userId of [undefined, owner.id, caller.id]) {
      const response = await app.inject({
        method: "GET",
        url: `/api/connected-clients/adoption/usage${userId ? `?userId=${userId}` : ""}`,
      });
      expect(response.statusCode).toBe(200);
      const days = response.json().days as { llmCalls: number }[];
      expect(days.reduce((sum, day) => sum + day.llmCalls, 0)).toBe(
        userId === caller.id ? 0 : 2,
      );
    }
  });

  test("keeps unscoped proxy traffic and excludes foreign proxies and internal callers after grouping", async ({
    makeUser,
    makeMember,
    makeOrganization,
    makeAgent,
    makeInteraction,
  }) => {
    const user = await makeUser();
    await makeMember(user.id, organizationId);
    const otherOrg = await makeOrganization();
    const foreignProxy = await makeAgent({ organizationId: otherOrg.id });
    const unscoped = await makeInteraction(gateway.id, {
      userId: user.id,
      source: "api",
      externalAgentId: "openai_codex",
    });
    await db
      .update(schema.interactionsTable)
      .set({ profileId: null })
      .where(eq(schema.interactionsTable.id, unscoped.id));
    await makeInteraction(foreignProxy.id, {
      userId: user.id,
      source: "api",
      externalAgentId: "openai_codex",
    });
    for (const externalAgentId of [gateway.id, `${gateway.id}:${gateway.id}`]) {
      await makeInteraction(gateway.id, {
        userId: user.id,
        source: "api",
        externalAgentId,
      });
    }

    expect(await memberById(user.id)).toMatchObject({
      status: "active",
      llmUses: [
        {
          via: { id: null, name: "LLM proxy" },
          agent: { clientId: "codex", name: "Codex" },
          calls: 1,
        },
      ],
    });
    const response = await app.inject({
      method: "GET",
      url: "/api/connected-clients/adoption/usage",
    });
    expect(response.statusCode).toBe(200);
    const days = response.json().days as { llmCalls: number }[];
    expect(days.reduce((sum, day) => sum + day.llmCalls, 0)).toBe(1);
  });

  test("built-in chat LLM calls do not count as agent traffic", async ({
    makeUser,
    makeMember,
    makeInteraction,
  }) => {
    const ada = await makeUser({ name: "Ada" });
    await makeMember(ada.id, organizationId);
    await makeInteraction(gateway.id, { userId: ada.id, source: "chat" });

    expect(await memberById(ada.id)).toMatchObject({
      status: "notConnected",
    });
  });

  test("traffic from another organization's agents is not counted", async ({
    makeUser,
    makeMember,
    makeOrganization,
    makeAgent,
  }) => {
    const ada = await makeUser({ name: "Ada" });
    await makeMember(ada.id, organizationId);
    const otherOrg = await makeOrganization();
    const otherGateway = await makeAgent({
      organizationId: otherOrg.id,
      agentType: "mcp_gateway",
    });
    await gatewayCall(ada.id, {
      authMethod: "oauth",
      daysAgo: 1,
      agentId: otherGateway.id,
    });

    expect(await memberById(ada.id)).toMatchObject({
      status: "notConnected",
    });
  });

  test("built-in agent runs and agent-to-agent calls do not count", async ({
    makeUser,
    makeMember,
    makeInteraction,
  }) => {
    const ada = await makeUser({ name: "Ada" });
    await makeMember(ada.id, organizationId);
    // An agent run on Claude Code: API traffic, but stamped with a run id.
    const run = await makeInteraction(gateway.id, {
      userId: ada.id,
      source: "api",
      externalAgentId: "anthropic_claude_code",
    });
    await db
      .update(schema.interactionsTable)
      .set({ runId: "task-1" })
      .where(eq(schema.interactionsTable.id, run.id));
    // One Archestra agent calling another names them as the external agent.
    await makeInteraction(gateway.id, {
      userId: ada.id,
      source: "api",
      externalAgentId: `${gateway.id}:${gateway.id}`,
    });
    await db.insert(schema.mcpToolCallsTable).values({
      agentId: gateway.id,
      mcpServerName: "mcp-gateway",
      method: "tools/list",
      userId: ada.id,
      authMethod: "oauth",
      runId: "task-1",
    });

    expect(await memberById(ada.id)).toMatchObject({
      status: "notConnected",
      gatewayLastSeenAt: null,
      llmLastSeenAt: null,
    });
  });

  test("agents are named by their OAuth client and the agent header", async ({
    makeUser,
    makeMember,
    makeInteraction,
  }) => {
    const ada = await makeUser({ name: "Ada" });
    await makeMember(ada.id, organizationId);
    await db.insert(schema.oauthClientsTable).values({
      id: "droid-row",
      clientId: "droid-client",
      name: "Droid",
      redirectUris: ["http://localhost:1/callback"],
    });
    await gatewayCall(ada.id, {
      authMethod: "oauth",
      daysAgo: 1,
      oauthClientId: "droid-client",
    });
    // The generic instructions send the picked agent's id as the agent header.
    await makeInteraction(gateway.id, {
      userId: ada.id,
      source: "api",
      externalAgentId: "amp",
    });

    const member = await memberById(ada.id);
    expect(member?.status).toBe("active");
    expect(member?.gatewayUses.map((u) => u.agent)).toEqual([
      { clientId: null, name: "Droid" },
    ]);
    expect(member?.llmUses.map((u) => u.agent)).toEqual([
      { clientId: "amp", name: "amp" },
    ]);
  });

  test("an OAuth sign-in without calls is still inactive", async ({
    makeUser,
    makeMember,
  }) => {
    const ada = await makeUser({ name: "Ada" });
    await makeMember(ada.id, organizationId);
    await db.insert(schema.oauthClientsTable).values({
      id: "kiro-row",
      clientId: "kiro-client",
      name: "Kiro",
      redirectUris: ["http://localhost:2/callback"],
    });
    await db.insert(schema.oauthConsentsTable).values({
      id: "kiro-consent",
      clientId: "kiro-client",
      userId: ada.id,
      scopes: ["mcp"],
    });

    expect(await memberById(ada.id)).toMatchObject({
      status: "notConnected",
      gatewayLastSeenAt: null,
    });
  });

  test("an outside agent on a personal token counts; the built-in chat does not", async ({
    makeUser,
    makeMember,
  }) => {
    const ada = await makeUser({ name: "Ada" });
    const bob = await makeUser({ name: "Bob" });
    await makeMember(ada.id, organizationId);
    await makeMember(bob.id, organizationId);
    await gatewayCall(ada.id, {
      authMethod: "user_token",
      daysAgo: 1,
      source: "api",
    });
    await gatewayCall(bob.id, {
      authMethod: "user_token",
      daysAgo: 1,
      source: "chat",
    });

    expect(await memberById(ada.id)).toMatchObject({
      status: "active",
      gatewayUses: [
        expect.objectContaining({
          agent: { clientId: "generic", name: "Generic client" },
        }),
      ],
    });
    expect(await memberById(bob.id)).toMatchObject({
      status: "notConnected",
      gatewayLastSeenAt: null,
    });
  });

  test("reports calls per gateway or proxy and agent", async ({
    makeUser,
    makeMember,
    makeInteraction,
  }) => {
    const ada = await makeUser({ name: "Ada" });
    await makeMember(ada.id, organizationId);
    await db.insert(schema.oauthClientsTable).values({
      id: "droid-row",
      clientId: "droid-client",
      name: "Droid",
      redirectUris: ["http://localhost:1/callback"],
    });
    await gatewayCall(ada.id, {
      authMethod: "oauth",
      daysAgo: 1,
      oauthClientId: "droid-client",
    });
    await gatewayCall(ada.id, {
      authMethod: "oauth",
      daysAgo: 2,
      oauthClientId: "droid-client",
    });
    await gatewayCall(ada.id, {
      authMethod: "user_token",
      daysAgo: 1,
      source: "api",
    });
    await makeInteraction(gateway.id, {
      userId: ada.id,
      source: "api",
      externalAgentId: "openai_codex",
    });

    const member = (await getAdoption()).members.find(
      (m) => m.userId === ada.id,
    ) as unknown as {
      gatewayUses: unknown[];
      llmUses: unknown[];
    };
    expect(member.gatewayUses).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          via: { id: gateway.id, name: "Engineering tools" },
          agent: { clientId: null, name: "Droid" },
          calls: 2,
        }),
        expect.objectContaining({
          via: { id: gateway.id, name: "Engineering tools" },
          agent: { clientId: "generic", name: "Generic client" },
          calls: 1,
        }),
      ]),
    );
    expect(member.llmUses).toEqual([
      expect.objectContaining({
        via: { id: gateway.id, name: "Engineering tools" },
        agent: { clientId: "codex", name: "Codex" },
        calls: 1,
      }),
    ]);
  });

  test("usage counts calls per day, for one member or everyone", async ({
    makeUser,
    makeMember,
    makeInteraction,
  }) => {
    const ada = await makeUser({ name: "Ada" });
    const bob = await makeUser({ name: "Bob" });
    await makeMember(ada.id, organizationId);
    await makeMember(bob.id, organizationId);
    await gatewayCall(ada.id, { authMethod: "oauth", daysAgo: 0 });
    await gatewayCall(ada.id, { authMethod: "oauth", daysAgo: 0 });
    await gatewayCall(ada.id, { authMethod: "user_token", daysAgo: 0 });
    await gatewayCall(bob.id, { authMethod: "oauth", daysAgo: 2 });
    // Starting an agent isn't counted as a call.
    await gatewayCall(bob.id, {
      authMethod: "oauth",
      daysAgo: 0,
      method: "tools/list",
    });
    await makeInteraction(gateway.id, { userId: bob.id, source: "api" });
    await makeInteraction(gateway.id, { userId: bob.id, source: "chat" });

    const usage = async (userId?: string) => {
      const response = await app.inject({
        method: "GET",
        url: `/api/connected-clients/adoption/usage${userId ? `?userId=${userId}` : ""}`,
      });
      expect(response.statusCode).toBe(200);
      return response.json() as {
        days: { date: string; gatewayCalls: number; llmCalls: number }[];
      };
    };
    const total = (body: Awaited<ReturnType<typeof usage>>) =>
      body.days.reduce(
        (sum, d) => ({
          gateway: sum.gateway + d.gatewayCalls,
          llm: sum.llm + d.llmCalls,
        }),
        { gateway: 0, llm: 0 },
      );

    const everyone = await usage();
    // Every UTC day the last 30 days touch, today last.
    expect(everyone.days).toHaveLength(31);
    expect(everyone.days.at(-1)).toMatchObject({
      date: new Date().toISOString().slice(0, 10),
      gatewayCalls: 2,
      llmCalls: 1,
    });
    expect(total(everyone)).toEqual({ gateway: 3, llm: 1 });
    expect(total(await usage(ada.id))).toEqual({ gateway: 2, llm: 0 });
    expect(total(await usage(bob.id))).toEqual({ gateway: 1, llm: 1 });

    // The adoption summary counts the same traffic, so the page's totals
    // agree: Bob's tools/list is no more a call there than here.
    const summary = await app.inject({
      method: "GET",
      url: "/api/connected-clients/adoption",
    });
    const { members } = summary.json() as {
      members: {
        gatewayUses: { calls: number }[];
        llmUses: { calls: number }[];
      }[];
    };
    const sum = (uses: { calls: number }[]) =>
      uses.reduce((count, use) => count + use.calls, 0);
    expect({
      gateway: sum(members.flatMap((member) => member.gatewayUses)),
      llm: sum(members.flatMap((member) => member.llmUses)),
    }).toEqual(total(everyone));
  });

  test("the members list filters, searches, sorts and pages every member", async ({
    makeUser,
    makeMember,
  }) => {
    const ada = await makeUser({ name: "Ada", email: "ada@example.com" });
    const bob = await makeUser({ name: "Bob", email: "bob@example.com" });
    const cy = await makeUser({ name: "Cy", email: "cy@example.com" });
    for (const user of [ada, bob, cy]) {
      await makeMember(user.id, organizationId);
    }
    await redeem(ada.id, "codex");
    await gatewayCall(ada.id, { authMethod: "oauth", daysAgo: 1 });
    await redeem(cy.id, "cursor");
    const ids = (page: { data: Member[] }) => page.data.map((m) => m.userId);

    // Members without an agent first, then by name.
    expect(ids(await listMembers())).toEqual([admin.id, bob.id, cy.id, ada.id]);
    expect(ids(await listMembers("?state=notConnected"))).toEqual([
      admin.id,
      bob.id,
      cy.id,
    ]);
    expect(ids(await listMembers("?state=active"))).toEqual([ada.id]);
    // Names, emails and agent names.
    expect(ids(await listMembers("?search=BOB@"))).toEqual([bob.id]);
    expect(ids(await listMembers("?search=cursor"))).toEqual([cy.id]);
    expect(ids(await listMembers("?search=%25"))).toEqual([]);
    // Newest last call first; members with none after.
    expect(
      ids(await listMembers("?sortBy=gateway&sortDirection=desc")),
    ).toEqual([ada.id, admin.id, bob.id, cy.id]);
    expect(ids(await listMembers("?sortBy=user&sortDirection=desc"))).toEqual([
      cy.id,
      bob.id,
      admin.id,
      ada.id,
    ]);

    const page = await listMembers("?limit=2&offset=2");
    expect(ids(page)).toEqual([cy.id, ada.id]);
    expect(page.pagination).toMatchObject({ total: 4, hasNext: false });
    const tooMany = await app.inject({
      method: "GET",
      url: "/api/connected-clients/adoption/members?limit=1001",
    });
    expect(tooMany.statusCode).toBe(400);
  });

  test("LLM proxy traffic reads the usage rollup, agent runs left out", async ({
    makeUser,
    makeMember,
    makeInteraction,
  }) => {
    const ada = await makeUser({ name: "Ada" });
    await makeMember(ada.id, organizationId);
    const at = new Date(Date.now() - 6 * 60 * 60 * 1000);
    for (const runId of [null, null, "task-1"]) {
      const interaction = await makeInteraction(gateway.id, {
        userId: ada.id,
        source: "api",
        externalAgentId: "openai_codex",
        createdAt: at,
      });
      if (runId) {
        await db
          .update(schema.interactionsTable)
          .set({ runId })
          .where(eq(schema.interactionsTable.id, interaction.id));
      }
    }
    await drainRollup();
    const hourly = schema.llmUsageHourlyTable;
    expect(
      (await db.select({ run: hourly.run }).from(hourly)).map((r) => r.run),
    ).toEqual(expect.arrayContaining([false, true]));

    // Each read names its own window, so none reuses a cached report.
    const read = async (window: string) => {
      const member = await memberById(ada.id, window);
      const usage = await app.inject({
        method: "GET",
        url: `/api/connected-clients/adoption/usage${window}`,
      });
      const days = usage.json().days as { llmCalls: number }[];
      return {
        calls: member?.llmUses.map((use) => use.calls),
        status: member?.status,
        llmCalls: days.reduce((sum, day) => sum + day.llmCalls, 0),
      };
    };
    const iso = (daysAgo: number) =>
      new Date(Date.now() - daysAgo * DAY_MS).toISOString();
    const expected = { calls: [2], status: "active", llmCalls: 2 };
    expect(await read(`?startDate=${iso(20)}`)).toEqual(expected);

    // Hours rolled before the rollup kept `run` are read from raw rows...
    await db.update(hourly).set({ run: null });
    expect(await read(`?startDate=${iso(21)}`)).toEqual(expected);
    // ...until the rollup refreshes them.
    const { refreshed } = await llmUsageRollup.run({
      timeBudgetMs: 30_000,
      throttleRatio: 0,
    });
    expect(refreshed).toBeGreaterThan(0);
    expect(
      await db
        .select({ run: hourly.run })
        .from(hourly)
        .where(isNull(hourly.run)),
    ).toEqual([]);
    expect(await read(`?startDate=${iso(22)}`)).toEqual(expected);
  });

  /** Run the rollup until nothing is left to roll, recompute or settle. */
  async function drainRollup() {
    for (let run = 0; run < 20; run++) {
      const result = await llmUsageRollup.run({
        timeBudgetMs: 30_000,
        throttleRatio: 0,
      });
      if (result.recomputed + result.rolled + result.refreshed === 0) return;
    }
    throw new Error("rollup did not drain");
  }

  async function redeem(userId: string, clientId: ConnectionSetupClientId) {
    const { setup, rawToken } = await ConnectionSetupModel.create({
      organizationId,
      userId,
      clientId,
      platform: "macos",
      baseUrl: "http://localhost:9000/v1",
      expiresAt: new Date(Date.now() + 60_000),
    });
    await ConnectionSetupModel.claimByToken({ rawToken });
    return setup;
  }

  async function gatewayCall(
    userId: string,
    options: {
      authMethod: "oauth" | "user_token";
      daysAgo: number;
      agentId?: string;
      oauthClientId?: string;
      source?: "api" | "chat";
      /** A tool call by default: doing something, not just starting up. */
      method?: string;
    },
  ) {
    await db.insert(schema.mcpToolCallsTable).values({
      agentId: options.agentId ?? gateway.id,
      mcpServerName: "mcp-gateway",
      method: options.method ?? "tools/call",
      userId,
      authMethod: options.authMethod,
      oauthClientId: options.oauthClientId ?? null,
      source: options.source ?? null,
      createdAt: new Date(Date.now() - options.daysAgo * DAY_MS),
    });
  }
});
