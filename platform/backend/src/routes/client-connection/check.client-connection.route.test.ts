import {
  ARCHESTRA_CLI_OAUTH_CLIENT_ID,
  OAUTH_TOKEN_TYPE,
} from "@archestra/shared";
import { eq } from "drizzle-orm";
import { vi } from "vitest";
import { userHasPermission } from "@/auth";
import db, { schema, withDbTransaction } from "@/database";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import AgentModel from "@/models/agent";
import ConnectionSetupModel from "@/models/connection-setup";
import OrganizationModel from "@/models/organization";
import PluginModel from "@/models/plugin";
import SkillModel from "@/models/skill";
import SkillMarketplaceCredentialModel from "@/models/skill-marketplace-credential";
import SkillShareLinkModel from "@/models/skill-share-link";
import UserModel from "@/models/user";
import VirtualApiKeyModel from "@/models/virtual-api-key";
import { secretManager } from "@/secrets-manager";
import {
  exchangeArchestraCliToken,
  issueArchestraCliGrantForSetups,
} from "@/services/archestra-cli-grant";
import { deleteLlmProviderApiKey } from "@/services/llm-provider-api-key";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import type { User } from "@/types";
import routes from "./client-connection.routes";

vi.mock("@/auth");
// The real cache: the rate limit lives in it.
setupTestCacheManager();

/** What a change in Archestra takes away from a setup. */
type Seeded = { skillId: string; pluginId: string };

/** The program's side, mocked: it holds the grant's token and its receipts. */
describe("POST /api/client-connections/setups/check", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;
  beforeEach(async ({ makeUser, makeOrganization, makeMember }) => {
    user = await makeUser();
    organizationId = (await makeOrganization()).id;
    await makeMember(user.id, organizationId);
    vi.mocked(userHasPermission).mockResolvedValue(true);
    app = createFastifyInstance();
    await app.register(routes);
  });
  afterEach(async () => {
    await app.close();
  });

  test("a setup ends when an admin deletes the provider key it used, as its refresh says", async ({
    makeAdmin,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const providerKey = await makeLlmProviderApiKey(
      organizationId,
      (await makeSecret({ secret: { apiKey: "test-key" } })).id,
      { name: "Shared", provider: "bedrock" },
    );
    const { virtualKey } = await VirtualApiKeyModel.create({
      organizationId,
      name: "Claude Code",
      scope: "personal",
      authorId: user.id,
      providerApiKeys: [
        { provider: "bedrock", providerApiKeyId: providerKey.id },
      ],
    });
    const proxy = await AgentModel.getOrgLlmProxy(organizationId);
    const setup = await redeemed({
      llmProxyId: proxy?.id,
      provider: "bedrock",
      proxyAuth: "virtual-key",
      virtualApiKeyId: virtualKey.id,
    });
    const works = await check(setup.token, [setup.id]);
    expect(works.statusCode, works.body).toBe(200);
    expect(works.headers["cache-control"]).toBe("no-store");
    expect(works.json()).toEqual({
      setups: [{ setupId: setup.id, ended: null }],
    });

    const admin = await makeAdmin();
    await makeMember(admin.id, organizationId, { role: "admin" });
    await deleteLlmProviderApiKey({
      id: providerKey.id,
      organizationId,
      userId: admin.id,
    });

    expect((await check(setup.token, [setup.id])).json()).toEqual({
      setups: [
        {
          setupId: setup.id,
          ended: {
            reason: "The key it used for the LLM proxy was deleted.",
            remedy: "connect",
          },
        },
      ],
    });
    expect((await refresh(setup)).statusCode).toBe(410);
  });

  test("says who can help when a setup was revoked", async ({ makeUser }) => {
    const admin = await makeUser();
    const own = await redeemed();
    const byAdmin = await redeemed({}, own.token);
    await revoke(own.id, user.id);
    await revoke(byAdmin.id, admin.id);

    const answer = await check(own.token, [own.id, byAdmin.id]);
    expect(endsOf(answer)).toEqual({
      [own.id]: { reason: "It was disconnected.", remedy: "connect" },
      [byAdmin.id]: { reason: "An admin disconnected it.", remedy: "admin" },
    });
  });

  test("a person who left the organization needs an admin", async () => {
    const setup = await redeemed();
    await db
      .delete(schema.membersTable)
      .where(eq(schema.membersTable.userId, user.id));
    expect(endsOf(await check(setup.token, [setup.id]))).toEqual({
      [setup.id]: {
        reason: "You are no longer a member of the organization.",
        remedy: "admin",
      },
    });
  });

  test("a person who lost the MCP gateway is refused there", async ({
    makeAgent,
  }) => {
    const gateway = await makeAgent({
      organizationId,
      agentType: "mcp_gateway",
    });
    const setup = await redeemed({ mcpGatewayId: gateway.id });
    expect(endsOf(await check(setup.token, [setup.id]))).toEqual({
      [setup.id]: null,
    });
    await AgentModel.delete(gateway.id);
    expect(endsOf(await check(setup.token, [setup.id]))).toEqual({
      [setup.id]: {
        reason: "You no longer have access to its MCP gateway.",
        remedy: "connect",
      },
    });
  });

  // The app goes on with its gateway, its key and what it installed. Only a
  // new plan is refused.
  test.for<{ change: string; make: (ids: Seeded) => Promise<unknown> }>([
    {
      change: "one of its skills is deleted",
      make: ({ skillId }) => SkillModel.delete(skillId),
    },
    {
      change: "one of its plugins is deleted",
      make: ({ pluginId }) =>
        PluginModel.delete({ id: pluginId, organizationId }),
    },
    {
      change: "the Connect page offers no skills",
      make: () =>
        OrganizationModel.patch(organizationId, {
          connectionSkillsEnabled: false,
        }),
    },
    {
      change: "the Connect page offers no plugins",
      make: () =>
        OrganizationModel.patch(organizationId, {
          connectionPluginsEnabled: false,
        }),
    },
    {
      change: "the Connect page offers no LLM proxy",
      make: () =>
        OrganizationModel.patch(organizationId, {
          connectionLlmProxyEnabled: false,
        }),
    },
    {
      change: "the person may not read the LLM proxy",
      make: async () =>
        vi
          .mocked(userHasPermission)
          .mockImplementation(
            async (_user, _org, resource) => resource !== "llmProxy",
          ),
    },
  ])(
    "a connected app still works when $change",
    async (
      { make },
      { makeAgent, makeSkill, makeSecret, makeLlmProviderApiKey },
    ) => {
      const gateway = await makeAgent({
        organizationId,
        agentType: "mcp_gateway",
      });
      const skills = [
        await makeSkill(organizationId, { authorId: user.id }),
        await makeSkill(organizationId, { authorId: user.id }),
      ];
      const plugin = await PluginModel.create({
        organizationId,
        userId: user.id,
        input: {
          displayName: "Connect test",
          description: "Connection test",
          clientType: "claude-code",
          supportedPlatforms: ["posix"],
          files: [
            {
              path: ".claude-plugin/plugin.json",
              content: "{}\n",
              encoding: "utf8",
              mode: "100644",
            },
          ],
        },
      });
      if (!plugin) throw new Error("failed to seed plugin");
      const providerKey = await makeLlmProviderApiKey(
        organizationId,
        (await makeSecret({ secret: { apiKey: "test-key" } })).id,
        { name: "Shared", provider: "anthropic" },
      );
      const { virtualKey } = await VirtualApiKeyModel.create({
        organizationId,
        name: "Claude Code",
        scope: "personal",
        authorId: user.id,
        providerApiKeys: [
          { provider: "anthropic", providerApiKeyId: providerKey.id },
        ],
      });
      const proxy = await AgentModel.getOrgLlmProxy(organizationId);
      const setup = await redeemed({
        mcpGatewayId: gateway.id,
        llmProxyId: proxy?.id,
        provider: "anthropic",
        proxyAuth: "virtual-key",
        virtualApiKeyId: virtualKey.id,
        includeSkills: true,
        skillIds: skills.map((skill) => skill.id),
        pluginIds: [plugin.id],
      });

      const before = await refresh(setup);
      expect(before.statusCode, before.body).toBe(200);
      await make({ skillId: skills[0].id, pluginId: plugin.id });
      expect((await refresh(setup)).statusCode).toBe(410);
      expect(endsOf(await check(setup.token, [setup.id]))).toEqual({
        [setup.id]: null,
      });
    },
  );

  test("a part that is off on the computer does not end the app", async ({
    makeAgent,
  }) => {
    const gateway = await makeAgent({
      organizationId,
      agentType: "mcp_gateway",
    });
    const proxy = await AgentModel.getOrgLlmProxy(organizationId);
    const setup = await redeemed({
      mcpGatewayId: gateway.id,
      llmProxyId: proxy?.id,
      provider: "anthropic",
      proxyAuth: "virtual-key",
    });
    const gone = {
      reason: "The key it used for the LLM proxy was deleted.",
      remedy: "connect",
    };
    const ended = async (exclude?: string[]) =>
      endsOf(await check(setup.token, [setup.id], exclude))[setup.id];
    expect(await ended()).toEqual(gone);
    expect(await ended(["proxy"])).toBeNull();
    await AgentModel.delete(gateway.id);
    expect(await ended(["tools"])).toEqual(gone);
    expect(await ended(["tools", "proxy"])).toBeNull();
  });

  // Claude Code with the person's own subscription, and the tools of three
  // apps, get each token through the program's sign-in.
  test.for([
    { lost: "llmProxy", scope: "llm:proxy", part: "LLM proxy" },
    { lost: "mcpGateway", scope: "mcp", part: "MCP gateway" },
  ])(
    "ends with the sign-in's own access: $lost",
    async ({ lost, scope, part }, { makeAgent }) => {
      const gateway = await makeAgent({
        organizationId,
        agentType: "mcp_gateway",
      });
      const proxy = await AgentModel.getOrgLlmProxy(organizationId);
      const setup = await redeemed({
        mcpGatewayId: gateway.id,
        llmProxyId: proxy?.id,
        provider: "anthropic",
        proxyAuth: "provider-key",
      });
      const exchange = () =>
        exchangeArchestraCliToken({
          clientId: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
          subjectToken: setup.token,
          subjectTokenType: OAUTH_TOKEN_TYPE.AccessToken,
          scope,
          resource:
            scope === "mcp"
              ? `http://localhost:3000/v1/mcp/${gateway.id}`
              : undefined,
          tokenEndpointOrigin: "http://localhost:3000",
        });
      expect(await exchange()).toMatchObject({ ok: true });
      expect(endsOf(await check(setup.token, [setup.id]))).toEqual({
        [setup.id]: null,
      });

      vi.mocked(userHasPermission).mockImplementation(
        async (_user, _org, resource) => resource !== lost,
      );
      expect(await exchange()).toMatchObject({ ok: false });
      expect(endsOf(await check(setup.token, [setup.id]))).toEqual({
        [setup.id]: expect.objectContaining({
          reason: expect.stringContaining(part),
        }),
      });
    },
  );

  test("Codex with its own OpenAI key ends when its Archestra key is deleted", async () => {
    const { virtualKey } = await VirtualApiKeyModel.create({
      organizationId,
      name: "Codex",
      keyType: "passthrough",
      scope: "personal",
      authorId: user.id,
    });
    const proxy = await AgentModel.getOrgLlmProxy(organizationId);
    const setup = await redeemed({
      clientId: "codex",
      llmProxyId: proxy?.id,
      provider: "openai",
      proxyAuth: "provider-key",
      virtualApiKeyId: virtualKey.id,
    });
    const ended = async () =>
      endsOf(await check(setup.token, [setup.id]))[setup.id];
    expect(await ended()).toBeNull();
    await VirtualApiKeyModel.delete(virtualKey.id);
    expect(await ended()).toEqual({
      reason: "The key it used for the LLM proxy was deleted.",
      remedy: "connect",
    });
    // The proxy lets the provider key in on its own.
    await OrganizationModel.patch(organizationId, {
      allowUnauthenticatedLlmProxyRequests: true,
    });
    expect(await ended()).toBeNull();
  });

  test("Antigravity's tools come through the sign-in too", async ({
    makeAgent,
  }) => {
    const gateway = await makeAgent({
      organizationId,
      agentType: "mcp_gateway",
    });
    const setup = await redeemed({
      clientId: "antigravity",
      mcpGatewayId: gateway.id,
    });
    const ended = async () =>
      endsOf(await check(setup.token, [setup.id]))[setup.id];
    expect(await ended()).toBeNull();
    vi.mocked(userHasPermission).mockImplementation(
      async (_user, _org, resource) => resource !== "mcpGateway",
    );
    expect(await ended()).toEqual({
      reason: "You no longer have access to its MCP gateway.",
      remedy: "connect",
    });
  });

  test("a person whom the identity provider deactivated needs an admin", async () => {
    const setup = await redeemed();
    await UserModel.setSoftDeleted({
      userId: user.id,
      softDeleted: new Date(),
    });
    expect(endsOf(await check(setup.token, [setup.id]))).toEqual({
      [setup.id]: { reason: "Your account was deactivated.", remedy: "admin" },
    });
  });

  test("changes nothing: the skills credential and the share link of a working setup stay", async ({
    makeSkill,
  }) => {
    await OrganizationModel.patch(organizationId, {
      connectionSkillsEnabled: true,
    });
    const skill = await makeSkill(organizationId, { authorId: user.id });
    const setup = await redeemed({ includeSkills: true, skillIds: [skill.id] });
    const { link } = await SkillShareLinkModel.create({
      organizationId,
      createdByUserId: user.id,
      skillIds: [skill.id],
      marketplaceName: "connect-test-skills",
    });
    await withDbTransaction(async (tx) => {
      await SkillMarketplaceCredentialModel.create({
        organizationId,
        userId: user.id,
        connectionSetupId: setup.id,
        tx,
      });
      await ConnectionSetupModel.attachSkillShareLink({
        connectionSetupId: setup.id,
        skillShareLinkId: link.id,
        tx,
      });
    });
    const state = async () => ({
      setup: await ConnectionSetupModel.findById(setup.id),
      link: await SkillShareLinkModel.findById(link.id),
      credentials: await db
        .select()
        .from(schema.skillMarketplaceCredentialsTable)
        .where(
          eq(
            schema.skillMarketplaceCredentialsTable.connectionSetupId,
            setup.id,
          ),
        ),
    });
    const before = await state();
    expect(before.credentials).toHaveLength(1);

    expect(endsOf(await check(setup.token, [setup.id]))).toEqual({
      [setup.id]: null,
    });
    expect(await state()).toEqual(before);
  });

  test("creates no passthrough key for OpenCode, which its refresh may do", async ({
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const providerKey = await makeLlmProviderApiKey(
      organizationId,
      (await makeSecret({ secret: { apiKey: "test-key" } })).id,
      { name: "Primary", provider: "anthropic", isPrimary: true },
    );
    const { virtualKey } = await VirtualApiKeyModel.create({
      organizationId,
      name: "OpenCode",
      scope: "personal",
      authorId: user.id,
      providerApiKeys: [
        { provider: "anthropic", providerApiKeyId: providerKey.id },
      ],
    });
    const proxy = await AgentModel.getOrgLlmProxy(organizationId);
    const setup = await redeemed({
      clientId: "opencode",
      llmProxyId: proxy?.id,
      provider: "anthropic",
      proxyAuth: "primary-providers",
      virtualApiKeyId: virtualKey.id,
    });
    const keys = () => db.select().from(schema.virtualApiKeysTable);
    const before = await keys();
    expect((await check(setup.token, [setup.id])).statusCode).toBe(200);
    expect(await keys()).toEqual(before);
  });

  test("leaves out what it does not know: another grant's setup, and one it could not check", async () => {
    const setup = await redeemed();
    const others = await redeemed();
    expect(
      endsOf(
        await check(setup.token, [setup.id, others.id, crypto.randomUUID()]),
      ),
    ).toEqual({ [setup.id]: null });

    const { virtualKey } = await VirtualApiKeyModel.create({
      organizationId,
      name: "Claude Code",
      keyType: "passthrough",
      scope: "personal",
      authorId: user.id,
    });
    const proxy = await AgentModel.getOrgLlmProxy(organizationId);
    const withKey = await redeemed(
      {
        llmProxyId: proxy?.id,
        provider: "anthropic",
        proxyAuth: "virtual-key",
        virtualApiKeyId: virtualKey.id,
      },
      setup.token,
    );
    const secrets = vi
      .spyOn(secretManager(), "getSecret")
      .mockRejectedValue(new Error("the secrets store does not answer"));
    try {
      const answer = await check(setup.token, [setup.id, withKey.id]);
      expect(answer.statusCode, answer.body).toBe(200);
      expect(endsOf(answer)).toEqual({ [setup.id]: null });
    } finally {
      secrets.mockRestore();
    }
  });

  test("the call is public and needs the grant's connect token", async () => {
    const { Authnz } = await import("@/auth/fastify-plugin/middleware");
    const open = createFastifyInstance();
    open.addHook("preHandler", new Authnz().handle);
    await open.register(routes);
    try {
      const setup = await redeemed();
      const ask = (token: string) =>
        open.inject({
          method: "POST",
          url: "/api/client-connections/setups/check",
          payload: { token, setups: [{ setupId: setup.id }] },
        });
      expect((await ask(setup.token)).statusCode).toBe(200);
      const refused = await ask("cli_at_not-a-real-token-at-all");
      expect(refused.statusCode).toBe(401);
      expect(refused.body).not.toContain(setup.id);
    } finally {
      await open.close();
    }
  });

  test("a computer gets 120 answers a minute at most", async () => {
    const id = crypto.randomUUID();
    for (let i = 0; i < 120; i++) {
      expect(
        (await check("cli_at_not-a-real-token-at-all", [id])).statusCode,
      ).toBe(401);
    }
    expect(
      (await check("cli_at_not-a-real-token-at-all", [id])).statusCode,
    ).toBe(429);
  });

  function check(token: string, setupIds: string[], exclude?: string[]) {
    return app.inject({
      method: "POST",
      url: "/api/client-connections/setups/check",
      payload: {
        token,
        setups: setupIds.map((setupId) => ({ setupId, exclude })),
      },
    });
  }
  function refresh(setup: { id: string; token: string }) {
    return app.inject({
      method: "POST",
      url: "/api/client-connections/refresh",
      payload: { token: setup.token, setupId: setup.id },
    });
  }
  /** Each setup of the answer with its end. */
  function endsOf(answer: Awaited<ReturnType<typeof check>>) {
    const { setups } = answer.json<{
      setups: Array<{ setupId: string; ended: unknown }>;
    }>();
    return Object.fromEntries(
      setups.map(({ setupId, ended }) => [setupId, ended]),
    );
  }
  function revoke(id: string, revokedByUserId: string) {
    return db
      .update(schema.connectionSetupsTable)
      .set({ revokedAt: new Date(), revokedByUserId })
      .where(eq(schema.connectionSetupsTable.id, id));
  }
  /** A redeemed setup in a grant of its own, or in the grant of `token`. */
  async function redeemed(
    overrides: Partial<Parameters<typeof ConnectionSetupModel.create>[0]> = {},
    token?: string,
  ) {
    const { setup, rawToken } = await ConnectionSetupModel.create({
      organizationId,
      userId: user.id,
      clientId: "claude-code",
      platform: "linux",
      baseUrl: "http://localhost:3000/v1",
      expiresAt: new Date(Date.now() + 900_000),
      ...overrides,
    });
    const grant = await issueArchestraCliGrantForSetups([setup], token);
    await ConnectionSetupModel.claimByToken({ rawToken });
    return { id: setup.id, token: token ?? grant.access_token };
  }
});
