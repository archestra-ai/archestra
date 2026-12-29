import { CONNECTION_SETUP_REVISION } from "@archestra/shared/connect";
import { eq } from "drizzle-orm";
import { vi } from "vitest";
import { userHasPermission } from "@/auth";
import db, { schema, withDbTransaction } from "@/database";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import ConnectionSetupModel from "@/models/connection-setup";
import PluginModel from "@/models/plugin";
import SkillMarketplaceCredentialModel from "@/models/skill-marketplace-credential";
import SkillShareLinkModel from "@/models/skill-share-link";
import {
  CONNECT_PLAN_BUILDERS,
  type ConnectPlanBuilder,
} from "@/services/agent-connection-setup/plans";
import { issueArchestraCliGrantForSetups } from "@/services/archestra-cli-grant";
import { mintRevokeToken } from "@/services/connect-tickets";
import { marketplaceMaterializer } from "@/skills/marketplace";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import {
  type PluginPlatform,
  readConnectionSetupResult,
  type User,
} from "@/types";
import routes from "./client-connection.routes";

vi.mock("@/auth");
// The real cache: the rate limit and the connect runs live in it.
setupTestCacheManager();

/**
 * The program's side, mocked: it kept a setup's token when it took the setup
 * off the computer, and asks for the setup's fresh plan with it.
 */
describe("POST /api/client-connections/refresh", () => {
  let app: FastifyInstanceWithZod;
  const claudeCodeBuilder = CONNECT_PLAN_BUILDERS["claude-code"];
  let user: User;
  let organizationId: string;
  const setupIdByToken = new Map<string, string>();
  beforeEach(async ({ makeUser, makeOrganization, makeMember }) => {
    user = await makeUser();
    organizationId = (await makeOrganization()).id;
    setupIdByToken.clear();
    await makeMember(user.id, organizationId);
    vi.mocked(userHasPermission).mockResolvedValue(true);
    CONNECT_PLAN_BUILDERS["claude-code"] = testBuilder;
    app = createFastifyInstance();
    registerAuditLogHook(app);
    await app.register(routes);
  });
  afterEach(async () => {
    CONNECT_PLAN_BUILDERS["claude-code"] = claudeCodeBuilder;
    await app.close();
  });

  test("gives the setup's plan again with the same grant token", async () => {
    const setup = await redeemed();
    const response = await refresh(setup.token);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    const { plan } = response.json<{
      plan: { revokeToken: string; [key: string]: unknown };
    }>();
    expect(plan).toMatchObject({
      format: 1,
      clientId: "claude-code",
      setupId: setup.id,
      revision: CONNECTION_SETUP_REVISION["claude-code"],
      steps: [{ id: "note", type: "note", level: "ok", text: "Connected." }],
    });
    expect(plan.baseUrl).toMatch(/^http:\/\/localhost(:80)?$/);
    expect(plan.revokeToken).toBe(setup.token);
    expect(plan.revokeToken).toMatch(/^cli_at_[A-Za-z0-9_-]{43}$/);

    const row = await ConnectionSetupModel.findById(setup.id);
    expect(row?.revokeTokenHash).toBeNull();
    expect(row?.oauthGrantId).toBe(setup.grantId);
    expect(row?.revokedAt).toBeNull();
    expect(row?.consumedAt).toEqual(setup.consumedAt);

    const again = await refresh(plan.revokeToken);
    expect(again.statusCode, again.body).toBe(200);
    expect(again.json().plan.setupId).toBe(setup.id);

    // A public route with a token and no user: no audit row, as the plan
    // route. Its log line is its record.
    const rows = await db
      .select()
      .from(schema.auditLogsTable)
      .where(eq(schema.auditLogsTable.organizationId, organizationId));
    expect(rows).toEqual([]);
  });

  test("a program from before the grant keeps its cst refresh, result and revoke", async () => {
    const setup = await legacyRedeemed();
    const response = await refresh(setup.token);
    expect(response.statusCode, response.body).toBe(200);
    const { plan } = response.json<{
      plan: { revokeToken: string; setupId: string };
    }>();
    expect(plan.setupId).toBe(setup.id);
    expect(plan.revokeToken).toMatch(/^archestra_cst_/);
    expect(plan.revokeToken).not.toBe(setup.token);
    // The token sent stops working; the new one works.
    expect((await refresh(setup.token)).statusCode).toBe(404);
    expect((await refresh(plan.revokeToken)).statusCode).toBe(200);

    const latest = await legacyRedeemed();
    const result = await app.inject({
      method: "POST",
      url: "/api/client-connections/result",
      payload: { token: latest.token, outcome: "applied" },
    });
    expect(result.statusCode, result.body).toBe(204);
    const revoked = await app.inject({
      method: "POST",
      url: "/api/client-connections/revoke",
      payload: { token: latest.token },
    });
    expect(revoked.statusCode, revoked.body).toBe(204);
    expect(
      (await ConnectionSetupModel.findById(latest.id))?.revokedAt,
    ).not.toBeNull();
  });

  test("a cst token never opens a setup of a CLI grant", async () => {
    const setup = await redeemed();
    const { token, hash } = mintRevokeToken();
    await withDbTransaction((tx) =>
      ConnectionSetupModel.setRevokeTokenHash({
        id: setup.id,
        revokeTokenHash: hash,
        tx,
      }),
    );
    expect((await refresh(token)).statusCode).toBe(404);
  });

  test("revokes one setup of a grant with setupId and the whole grant without it", async () => {
    const first = await redeemed();
    const second = await redeemedInGrant(first.token);

    const one = await app.inject({
      method: "POST",
      url: "/api/client-connections/revoke",
      payload: { token: first.token, setupId: second.id },
    });
    expect(one.statusCode, one.body).toBe(204);
    expect(
      (await ConnectionSetupModel.findById(second.id))?.revokedAt,
    ).not.toBeNull();
    expect(
      (await ConnectionSetupModel.findById(first.id))?.revokedAt,
    ).toBeNull();
    // The grant stays: the first setup still refreshes with the same token.
    expect((await refresh(first.token)).statusCode).toBe(200);

    const unknown = await app.inject({
      method: "POST",
      url: "/api/client-connections/revoke",
      payload: { token: first.token, setupId: crypto.randomUUID() },
    });
    expect(unknown.statusCode).toBe(404);

    const all = await app.inject({
      method: "POST",
      url: "/api/client-connections/revoke",
      payload: { token: first.token },
    });
    expect(all.statusCode, all.body).toBe(204);
    expect(
      (await ConnectionSetupModel.findById(first.id))?.revokedAt,
    ).not.toBeNull();
    // The grant's tokens are gone: the same call again answers as a revoke
    // that worked, and a refresh is refused.
    const again = await app.inject({
      method: "POST",
      url: "/api/client-connections/revoke",
      payload: { token: first.token },
    });
    expect(again.statusCode).toBe(204);
    expect((await refresh(first.token)).statusCode).toBe(401);
  });

  test("whoami names the person and organization of the grant", async () => {
    const setup = await redeemed();
    const response = await app.inject({
      method: "POST",
      url: "/api/client-connections/whoami",
      payload: { token: setup.token },
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toEqual({
      account: {
        email: user.email,
        name: user.name,
        organizationName: expect.any(String),
      },
    });
    const refused = await app.inject({
      method: "POST",
      url: "/api/client-connections/whoami",
      payload: { token: "cli_at_not-a-real-token-at-all" },
    });
    expect(refused.statusCode).toBe(401);
  });

  test("Claude Code's own builder makes the fresh plan", async () => {
    CONNECT_PLAN_BUILDERS["claude-code"] = claudeCodeBuilder;
    const setup = await redeemed();
    const response = await refresh(setup.token);
    expect(response.statusCode, response.body).toBe(200);
    const { plan } = response.json();
    expect(plan).toMatchObject({ clientId: "claude-code", setupId: setup.id });
    expect(JSON.stringify(plan.steps)).not.toContain(setup.token);
    expect(
      (await ConnectionSetupModel.findById(setup.id))?.revokeTokenHash,
    ).toBeNull();
  });

  test("refuses a revoked setup, an unknown token and an app without a plan, and changes nothing", async () => {
    const byProgram = await redeemed();
    const revoked = await app.inject({
      method: "POST",
      url: "/api/client-connections/revoke",
      payload: { token: byProgram.token },
    });
    expect(revoked.statusCode).toBe(204);
    const refused = await refresh(byProgram.token);
    expect(refused.statusCode).toBe(401);
    expect(refused.json().error.message).toBe(
      "Your sign-in is not valid. Run archestra login again.",
    );

    // As the Connect page's own disconnect, or an admin's, leaves the setup.
    const onThePage = await redeemed();
    await db
      .update(schema.connectionSetupsTable)
      .set({ revokedAt: new Date(), revokedByUserId: user.id })
      .where(eq(schema.connectionSetupsTable.id, onThePage.id));
    expect((await refresh(onThePage.token)).statusCode).toBe(410);
    expect(
      (await ConnectionSetupModel.findById(onThePage.id))?.revokeTokenHash,
    ).toBeNull();

    expect((await refresh(`archestra_cst_${"C".repeat(43)}`)).statusCode).toBe(
      404,
    );

    const cursor = await redeemed({ clientId: "cursor" });
    const noPlan = await refresh(cursor.token);
    expect(noPlan.statusCode).toBe(409);
    expect(noPlan.json().error.message).toBe(
      "archestra cannot set up Cursor from the terminal yet.",
    );
    expect(
      (await ConnectionSetupModel.findById(cursor.id))?.revokeTokenHash,
    ).toBeNull();
  });

  test("a person who left the organization gets no plan, and the token stays", async () => {
    const setup = await redeemed();
    await db
      .delete(schema.membersTable)
      .where(eq(schema.membersTable.userId, user.id));
    expect((await refresh(setup.token)).statusCode).toBe(410);
    expect(
      (await ConnectionSetupModel.findById(setup.id))?.revokeTokenHash,
    ).toBeNull();
  });

  test("a plan that cannot be built leaves the token and the skills credential as they were", async ({
    makeSkill,
  }) => {
    const skill = await makeSkill(organizationId, { authorId: user.id });
    const setup = await redeemed({
      includeSkills: true,
      skillIds: [skill.id],
    });
    const [before] = await credentialsOf(setup.id);
    CONNECT_PLAN_BUILDERS["claude-code"] = () => {
      throw new Error("builder failed");
    };
    expect((await refresh(setup.token)).statusCode).toBe(500);
    expect(
      (await ConnectionSetupModel.findById(setup.id))?.revokeTokenHash,
    ).toBeNull();
    expect(await credentialsOf(setup.id)).toEqual([before]);

    CONNECT_PLAN_BUILDERS["claude-code"] = testBuilder;
    expect((await refresh(setup.token)).statusCode).toBe(200);
  });

  test("the fresh plan replaces the setup's skills credential and its skills link", async ({
    makeSkill,
  }) => {
    const skill = await makeSkill(organizationId, { authorId: user.id });
    const setup = await redeemed({
      includeSkills: true,
      skillIds: [skill.id],
    });
    const [before] = await credentialsOf(setup.id);
    const { link } = await SkillShareLinkModel.create({
      organizationId,
      createdByUserId: user.id,
      skillIds: [skill.id],
      marketplaceName: "connect-test-skills",
    });
    await withDbTransaction((tx) =>
      ConnectionSetupModel.attachSkillShareLink({
        connectionSetupId: setup.id,
        skillShareLinkId: link.id,
        tx,
      }),
    );
    const drop = vi
      .spyOn(marketplaceMaterializer.get(), "revoke")
      .mockResolvedValue(undefined);
    try {
      expect((await refresh(setup.token)).statusCode).toBe(200);
      const after = await credentialsOf(setup.id);
      expect(after).toHaveLength(1);
      expect(after[0].id).not.toBe(before.id);
      expect(
        (await SkillShareLinkModel.findById(link.id))?.revokedAt,
      ).not.toBeNull();
      expect(drop).toHaveBeenCalledWith({ kind: "link", id: link.id });
    } finally {
      drop.mockRestore();
    }
  });

  test("Antigravity gets the plugins there are now, unless the person chose them", async ({
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const gateway = await makeAgent({
      organizationId,
      agentType: "mcp_gateway",
    });
    const other = await makeUser();
    await makeMember(other.id, organizationId);
    const [kept, deleted] = [await plugin("Kept"), await plugin("Deleted")];
    const connect = (pluginsDefault: boolean) =>
      redeemed({
        clientId: "antigravity",
        mcpGatewayId: gateway.id,
        pluginIds: [kept.id, deleted.id],
        pluginsDefault,
      });
    const every = await connect(true);
    const chosen = await connect(false);
    await PluginModel.delete({ id: deleted.id, organizationId });
    const added = await plugin("Added");
    await plugin("Someone's draft", other.id);

    const response = await refresh(every.token, { programVersion: "0.5.15" });
    expect(response.statusCode, response.body).toBe(200);
    const steps = response.json<{
      plan: { steps: Array<{ type: string; whole?: boolean; name: string }> };
    }>().plan.steps;
    expect(
      steps
        .filter((step) => step.type === "antigravityPlugin" && step.whole)
        .map((step) => step.name)
        .sort(),
    ).toEqual([added.pluginSlug, kept.pluginSlug].sort());
    expect(
      (await refresh(chosen.token, { programVersion: "0.5.15" })).statusCode,
    ).toBe(410);
  });

  test.each([
    ["macos", "For macOS and Linux"],
    ["linux", "For macOS and Linux"],
    ["windows", "For Windows"],
  ] as const)(
    "Antigravity on %s gets the plugins made for it",
    async (platform, own) => {
      const names = new Map<string, string>();
      for (const [name, platforms] of [
        ["For macOS and Linux", ["posix"]],
        ["For Windows", ["windows"]],
        ["For all", ["posix", "windows"]],
      ] as const) {
        const { pluginSlug } = await plugin(name, user.id, [...platforms]);
        names.set(pluginSlug, name);
      }
      const setup = await redeemed({
        clientId: "antigravity",
        platform,
        pluginsDefault: true,
      });
      const response = await refresh(setup.token, { programVersion: "0.5.15" });
      expect(response.statusCode, response.body).toBe(200);
      const { steps } = response.json<{
        plan: {
          steps: Array<{ type: string; name: string; cloneUrl?: string }>;
        };
      }>().plan;
      expect(
        steps
          .filter((step) => step.type === "antigravityPlugin")
          .map((step) => names.get(step.name))
          .sort(),
      ).toEqual(["For all", own].sort());

      // The program fetches from it each day: it ends with the setup, and
      // its token is not in the path, which git shows to every process.
      const address = new URL(
        steps.find((step) => step.type === "antigravityPlugin")?.cloneUrl ?? "",
      );
      expect(address.pathname).toBe("/skills/m/setup/repo.git");
      const link = await SkillShareLinkModel.validate({
        rawToken: address.password,
      });
      expect(link?.link.expiresAt).toBeNull();
    },
  );

  test("leaves the person's gateway sign-in, virtual key and other setups as they are", async ({
    makeVirtualApiKey,
    makeOAuthClient,
    makeOAuthAccessToken,
  }) => {
    const key = await makeVirtualApiKey(organizationId);
    const oauthClient = await makeOAuthClient({ userId: user.id });
    const grant = await makeOAuthAccessToken(oauthClient.clientId, user.id);
    const other = await redeemed();
    const setup = await redeemed({ virtualApiKeyId: key.id });

    expect((await refresh(setup.token)).statusCode).toBe(200);

    expect(await accessTokens(grant.id)).toHaveLength(1);
    const [keyRow] = await db
      .select()
      .from(schema.virtualApiKeysTable)
      .where(eq(schema.virtualApiKeysTable.id, key.id));
    expect(keyRow).toBeDefined();
    const untouched = await ConnectionSetupModel.findById(other.id);
    expect(untouched?.revokedAt).toBeNull();
    expect(untouched?.revokeTokenHash).toBeNull();
  });

  test("a setup the program had disconnected is connected again by its fresh plan", async () => {
    const setup = await redeemed();
    await ConnectionSetupModel.mergeConnectResult({
      id: setup.id,
      report: {
        parts: [{ part: "tools", label: "Tools", state: "done" }],
        disconnectedAt: new Date().toISOString(),
      },
    });
    expect((await refresh(setup.token)).statusCode).toBe(200);
    const row = await ConnectionSetupModel.findById(setup.id);
    expect(readConnectionSetupResult(row?.connectResult)).toEqual({
      parts: [{ part: "tools", label: "Tools", state: "done" }],
    });
  });

  test("two calls at once with one grant token both get the plan", async () => {
    const setup = await redeemed();
    const answers = await Promise.all([
      refresh(setup.token),
      refresh(setup.token),
    ]);
    expect(answers.map((answer) => answer.statusCode)).toEqual([200, 200]);
  });

  test("a computer gets 30 fresh plans a minute at most", async () => {
    const unknown = `archestra_cst_${"C".repeat(43)}`;
    for (let i = 0; i < 30; i++) {
      expect((await refresh(unknown)).statusCode).toBe(404);
    }
    const limited = await refresh(unknown);
    expect(limited.statusCode).toBe(429);
    expect(limited.json().error.message).toBe(
      "Too many connection requests. Try again in one minute.",
    );
  });

  test("the call is public: the token in its body is the proof", async () => {
    const { Authnz } = await import("@/auth/fastify-plugin/middleware");
    const open = createFastifyInstance();
    open.addHook("preHandler", new Authnz().handle);
    await open.register(routes);
    try {
      const setup = await redeemed();
      const response = await open.inject({
        method: "POST",
        url: "/api/client-connections/refresh",
        payload: { token: setup.token, setupId: setup.id },
      });
      expect(response.statusCode, response.body).toBe(200);
      const short = await open.inject({
        method: "POST",
        url: "/api/client-connections/refresh",
        payload: { token: "short" },
      });
      expect(short.statusCode).toBe(400);
    } finally {
      await open.close();
    }
  });

  function refresh(token: string, more: Record<string, unknown> = {}) {
    return app.inject({
      method: "POST",
      url: "/api/client-connections/refresh",
      payload: {
        token,
        setupId: setupIdByToken.get(token),
        programVersion: "0.2.0",
        ...more,
      },
    });
  }
  /** An approved Antigravity plugin of the person, or of `authorId`. */
  async function plugin(
    displayName: string,
    authorId = user.id,
    supportedPlatforms: PluginPlatform[] = ["posix"],
  ) {
    const created = await PluginModel.create({
      organizationId,
      userId: authorId,
      input: {
        displayName,
        description: "Connection test",
        clientType: "antigravity",
        supportedPlatforms,
        files: [
          {
            path: "plugin.json",
            content: "{}\n",
            encoding: "utf8",
            mode: "100644",
          },
        ],
      },
    });
    if (!created) throw new Error("failed to seed plugin");
    return created;
  }
  /** A setup as a connect left it: redeemed, with the token its plan carried. */
  async function redeemed(
    overrides: Partial<Parameters<typeof ConnectionSetupModel.create>[0]> = {},
  ) {
    const { setup, rawToken } = await ConnectionSetupModel.create({
      organizationId,
      userId: user.id,
      clientId: "claude-code",
      platform: "linux",
      deviceName: "work-laptop",
      baseUrl: "http://localhost:3000/v1",
      expiresAt: new Date(Date.now() + 900_000),
      ...overrides,
    });
    const grant = await issueArchestraCliGrantForSetups([setup]);
    const claimed = await ConnectionSetupModel.claimByToken({ rawToken });
    if (!claimed) throw new Error("setup was not claimed");
    await withDbTransaction(async (tx) => {
      // As a redemption mints it for a setup with skills.
      if (setup.includeSkills) {
        await SkillMarketplaceCredentialModel.create({
          organizationId,
          userId: setup.userId,
          connectionSetupId: setup.id,
          tx,
        });
      }
    });
    const token = grant.access_token;
    setupIdByToken.set(token, setup.id);
    const row = await ConnectionSetupModel.findById(setup.id);
    return {
      id: setup.id,
      token,
      grantId: row?.oauthGrantId,
      consumedAt: claimed.consumedAt,
    };
  }
  /** A later approval's setup that joined the grant of `token`. */
  async function redeemedInGrant(token: string) {
    const { setup, rawToken } = await ConnectionSetupModel.create({
      organizationId,
      userId: user.id,
      clientId: "claude-code",
      platform: "linux",
      baseUrl: "http://localhost:3000/v1",
      expiresAt: new Date(Date.now() + 900_000),
    });
    await issueArchestraCliGrantForSetups([setup], token);
    await ConnectionSetupModel.claimByToken({ rawToken });
    return { id: setup.id };
  }
  async function legacyRedeemed() {
    const { setup, rawToken } = await ConnectionSetupModel.create({
      organizationId,
      userId: user.id,
      clientId: "claude-code",
      platform: "linux",
      baseUrl: "http://localhost:3000/v1",
      expiresAt: new Date(Date.now() + 900_000),
    });
    await ConnectionSetupModel.claimByToken({ rawToken });
    const { token, hash } = mintRevokeToken();
    await withDbTransaction((tx) =>
      ConnectionSetupModel.setRevokeTokenHash({
        id: setup.id,
        revokeTokenHash: hash,
        tx,
      }),
    );
    return { id: setup.id, token };
  }

  function credentialsOf(connectionSetupId: string) {
    return db
      .select()
      .from(schema.skillMarketplaceCredentialsTable)
      .where(
        eq(
          schema.skillMarketplaceCredentialsTable.connectionSetupId,
          connectionSetupId,
        ),
      );
  }
  function accessTokens(id: string) {
    return db
      .select()
      .from(schema.oauthAccessTokensTable)
      .where(eq(schema.oauthAccessTokensTable.id, id));
  }
});

const testBuilder: ConnectPlanBuilder = ({ plan }) => ({
  ...plan,
  needsGit: false,
  steps: [{ id: "note", type: "note", level: "ok", text: "Connected." }],
  ending: { parts: [], signIn: null, launch: null, notes: [] },
});
