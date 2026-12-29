import { createHash } from "node:crypto";
import { CONNECTION_SETUP_REVISION } from "@archestra/shared/connect";
import { INSTALLER_CLIENT_IDS } from "@archestra/shared/connection-setup";
import { and, eq } from "drizzle-orm";
import { vi } from "vitest";
import { userHasPermission } from "@/auth";
import { CacheKey, cacheManager } from "@/cache-manager";
import db, { schema, withDbTransaction } from "@/database";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import AgentModel from "@/models/agent";
import ArchestraCliGrantModel from "@/models/archestra-cli-grant";
import ConnectionSetupModel from "@/models/connection-setup";
import OAuthClientModel from "@/models/oauth-client";
import OrganizationModel from "@/models/organization";
import SkillShareLinkModel from "@/models/skill-share-link";
import {
  CONNECT_PLAN_BUILDERS,
  type ConnectPlanBuilder,
} from "@/services/agent-connection-setup/plans";
import {
  authenticateArchestraCliConnectToken,
  issueArchestraCliGrantForSetups,
} from "@/services/archestra-cli-grant";
import { cliSetupCodeService } from "@/services/cli-setup-code";
import { connectTicket } from "@/services/connect-tickets";
import { revokeConnectionSetupById } from "@/services/connection-setup-revocation";
import { deleteLlmProviderApiKey } from "@/services/llm-provider-api-key";
import { marketplaceMaterializer } from "@/skills/marketplace";
import {
  afterEach,
  beforeEach,
  describe,
  expect,
  type TestFixtures,
  test,
} from "@/test";
import { type LoopbackProgram, loopbackProgram } from "@/test/loopback-program";
import {
  type ConnectionSetupClientId,
  readConnectionSetupResult,
  type User,
} from "@/types";
import { SETUP_EXPIRED_OR_USED } from "../connection-setup/redemption";
import routes from "./client-connection.routes";

vi.mock("@/cache-manager");
vi.mock("@/auth");

describe("archestra connect: one approval for several apps", () => {
  let app: FastifyInstanceWithZod;
  // The tests stand in their own builder; the real one comes back after each.
  const claudeCodeBuilder = CONNECT_PLAN_BUILDERS["claude-code"];
  const codexBuilder = CONNECT_PLAN_BUILDERS.codex;
  let user: User;
  let viewer: User;
  let organizationId: string;
  let connectToken: string;
  const setupIdByToken = new Map<string, string>();
  beforeEach(async ({ makeUser, makeOrganization, makeMember }) => {
    user = await makeUser();
    viewer = user;
    organizationId = (await makeOrganization()).id;
    connectToken = "";
    setupIdByToken.clear();
    await makeMember(user.id, organizationId);
    vi.mocked(userHasPermission).mockResolvedValue(true);
    CONNECT_PLAN_BUILDERS["claude-code"] = testBuilder;
    CONNECT_PLAN_BUILDERS.codex = testBuilder;
    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      request.user = viewer;
      request.organizationId = organizationId;
    });
    registerAuditLogHook(app);
    await app.register(routes);
  });
  afterEach(async () => {
    CONNECT_PLAN_BUILDERS["claude-code"] = claudeCodeBuilder;
    CONNECT_PLAN_BUILDERS.codex = codexBuilder;
    await app.close();
  });

  function startBatch(
    payload: Record<string, unknown> = {},
    program: LoopbackProgram = loopbackProgram(),
  ) {
    return app.inject({
      method: "POST",
      url: "/api/client-connections",
      payload: {
        clients: [
          { clientId: "claude-code", mode: "new" },
          { clientId: "codex", mode: "new" },
        ],
        platform: "linux",
        deviceName: "work-laptop",
        ...program.startFields,
        ...payload,
      },
    });
  }
  /**
   * A started request, as the program holds it: `deviceCode` and `answer`
   * are what it learns once the browser brings it the decision.
   */
  interface Started {
    id: string;
    exchangeKey: string;
    verificationPath: string;
    program: LoopbackProgram;
    deviceCode: string;
    answer: {
      status: "pending" | "approved" | "denied";
      clients?: Array<{ clientId: string; expiresAt: string }>;
    };
  }
  const startedById = new Map<string, Started>();
  async function started(payload: Record<string, unknown> = {}) {
    const program = loopbackProgram();
    const response = await startBatch(payload, program);
    expect(response.statusCode, response.body).toBe(200);
    const pending: Started = {
      ...response.json<{
        id: string;
        exchangeKey: string;
        verificationPath: string;
      }>(),
      program,
      deviceCode: "",
      answer: { status: "pending" },
    };
    startedById.set(pending.id, pending);
    return pending;
  }
  /**
   * A decision in the browser. When it is answered, the browser takes the
   * answer to the program, which exchanges an approval's code.
   */
  async function decide(
    id: string,
    payload: Record<string, unknown>,
    headers: Record<string, string> = {},
  ) {
    const response = await app.inject({
      method: "POST",
      url: `/api/client-connections/${id}/decision`,
      headers,
      payload,
    });
    const pending = startedById.get(id);
    if (response.statusCode !== 200 || !pending) return response;
    const redirectTo = response.json<{ redirectTo: string }>().redirectTo;
    if (pending.program.callback(redirectTo).error === "access_denied") {
      pending.answer = { status: "denied" };
      return response;
    }
    const exchanged = await app.inject({
      method: "POST",
      url: "/api/client-connections/token",
      payload: pending.program.tokenBody(redirectTo, pending.exchangeKey),
    });
    expect(exchanged.statusCode, exchanged.body).toBe(200);
    const answer = exchanged.json<{
      status: "approved";
      deviceCode: string;
      clients?: Array<{ clientId: string; expiresAt: string }>;
    }>();
    pending.deviceCode = answer.deviceCode;
    pending.answer = { status: answer.status, clients: answer.clients };
    return response;
  }
  async function setup(
    overrides: {
      userId?: string;
      clientId?: ConnectionSetupClientId;
      skillIds?: string[];
      skillsDefault?: boolean;
      includeSkills?: boolean;
      mcpGatewayId?: string;
    } = {},
  ) {
    return ConnectionSetupModel.create({
      organizationId,
      userId: user.id,
      clientId: "claude-code",
      platform: "linux",
      baseUrl: "http://localhost:3000/v1",
      expiresAt: new Date(Date.now() + 900_000),
      ...overrides,
    });
  }
  function approve(
    id: string,
    setups: Array<{ clientId: ConnectionSetupClientId; setupId: string }>,
  ) {
    return decide(id, { decision: "approve", setups });
  }
  function plan(ticket: string, token = connectToken) {
    return app.inject({
      method: "POST",
      url: "/api/client-connections/plan",
      payload: { ticket, token, programVersion: "0.2.0" },
    });
  }
  async function redeemGrant(deviceCode: string) {
    const response = await app.inject({
      method: "POST",
      url: "/api/client-connections/grant",
      payload: { deviceCode },
    });
    expect(response.statusCode, response.body).toBe(200);
    connectToken = response.json<{ access_token: string }>().access_token;
    expect(connectToken).toMatch(/^cli_at_/);
    return response.json();
  }
  function review(id: string) {
    return app.inject({ url: `/api/client-connections/${id}` });
  }
  /** A setup as an earlier connect left it: redeemed on this computer. */
  async function redeemed(
    overrides: Parameters<typeof setup>[0] & { deviceName?: string } = {},
  ) {
    const { deviceName = "work-laptop", ...rest } = overrides;
    const { setup: row } = await setup(rest);
    await db
      .update(schema.connectionSetupsTable)
      .set({ consumedAt: new Date(), deviceName })
      .where(eq(schema.connectionSetupsTable.id, row.id));
    return row;
  }

  describe("start", () => {
    test("refuses duplicates, unknown apps, and apps without a plan", async () => {
      const duplicate = await startBatch({
        clients: [
          { clientId: "codex", mode: "new" },
          { clientId: "codex", mode: "update" },
        ],
      });
      expect(duplicate.statusCode).toBe(400);
      const unknown = await startBatch({
        clients: [{ clientId: "notepad", mode: "new" }],
      });
      expect(unknown.statusCode).toBe(400);
      const withoutPlan = await startBatch({
        clients: [
          { clientId: "claude-code", mode: "new" },
          { clientId: "cursor", mode: "new" },
        ],
      });
      expect(withoutPlan.statusCode).toBe(400);
      expect(withoutPlan.json().error.message).toBe(
        "archestra cannot set up Cursor from the terminal yet. Use the Connect page for it.",
      );
      const mixed = await startBatch({ clientId: "codex" });
      expect(mixed.statusCode).toBe(400);
    });

    test("accepts an app the admin does not show on the Connect page", async () => {
      await OrganizationModel.patch(organizationId, {
        connectionShownClientIds: ["cursor"],
      });
      const response = await started();
      expect(response.verificationPath).toBe(
        `/connection?platform=linux&connectRequest=${response.id}`,
      );
    });
  });

  describe("review", () => {
    test("starts each row from the receipt's setup, else the latest on this computer", async ({
      makeUser,
      makeMember,
      makeSkill,
    }) => {
      const skill = await makeSkill(organizationId, { authorId: user.id });
      const receipt = await redeemed({
        clientId: "claude-code",
        includeSkills: true,
        skillIds: [skill.id],
        skillsDefault: true,
      });
      const latest = await redeemed({ clientId: "codex" });
      await redeemed({ clientId: "codex", deviceName: "other-laptop" });
      const pending = await started({
        clients: [
          {
            clientId: "claude-code",
            mode: "update",
            previousSetupId: receipt.id,
          },
          { clientId: "codex", mode: "update" },
        ],
      });
      const shown = (await review(pending.id)).json();
      expect(shown).toMatchObject({ kind: "batch", deviceName: "work-laptop" });
      expect(shown.clients).toEqual([
        {
          clientId: "claude-code",
          mode: "update",
          revokedInArchestra: false,
          previous: expect.objectContaining({
            setupId: receipt.id,
            source: "receipt",
            includeSkills: true,
            // Left on the default: rebuilt from what is offered now.
            skillIds: null,
            pluginIds: [],
          }),
        },
        {
          clientId: "codex",
          mode: "update",
          revokedInArchestra: false,
          previous: expect.objectContaining({
            setupId: latest.id,
            source: "latest",
          }),
        },
      ]);

      const other = await makeUser();
      await makeMember(other.id, organizationId);
      const foreign = await redeemed({ userId: other.id, clientId: "codex" });
      const ignored = await started({
        clients: [
          { clientId: "codex", mode: "update", previousSetupId: foreign.id },
          {
            clientId: "claude-code",
            mode: "update",
            previousSetupId: foreign.id,
          },
        ],
        deviceName: "spare-laptop",
      });
      const ignoredShown = await review(ignored.id);
      expect(ignoredShown.body).not.toContain(foreign.id);
      expect(ignoredShown.json().clients).toEqual([
        expect.objectContaining({ clientId: "codex", previous: null }),
        expect.objectContaining({ clientId: "claude-code", previous: null }),
      ]);
    });

    test("a current app the user revoked in Archestra shows as disconnected", async () => {
      const revoked = await redeemed({ clientId: "claude-code" });
      await db
        .update(schema.connectionSetupsTable)
        .set({ revokedAt: new Date(), revokedByUserId: user.id })
        .where(eq(schema.connectionSetupsTable.id, revoked.id));
      const current = await redeemed({ clientId: "codex" });
      const pending = await started({
        clients: [
          {
            clientId: "claude-code",
            mode: "current",
            previousSetupId: revoked.id,
          },
          { clientId: "codex", mode: "current", previousSetupId: current.id },
        ],
      });
      expect((await review(pending.id)).json().clients).toEqual([
        expect.objectContaining({
          clientId: "claude-code",
          revokedInArchestra: true,
        }),
        expect.objectContaining({
          clientId: "codex",
          revokedInArchestra: false,
        }),
      ]);
    });

    test("a single-app request reviews as one new app", async () => {
      const single = await app.inject({
        method: "POST",
        url: "/api/client-connections",
        payload: {
          clientId: "codex",
          platform: "linux",
          ...loopbackProgram().startFields,
        },
      });
      expect((await review(single.json().id)).json()).toMatchObject({
        kind: "single",
        clients: [
          {
            clientId: "codex",
            mode: "new",
            previous: null,
            revokedInArchestra: false,
          },
        ],
      });
    });
  });

  describe("decision and exchange", () => {
    test("binds every app's setup at once, audited without secrets", async () => {
      const pending = await started();
      const claude = await setup();
      const codex = await setup({ clientId: "codex" });
      expect(pending.answer.status).toBe("pending");
      const response = await approve(pending.id, [
        { clientId: "claude-code", setupId: claude.setup.id },
        { clientId: "codex", setupId: codex.setup.id },
      ]);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({
        status: "approved",
        clientIds: ["claude-code", "codex"],
      });
      const answer = pending.answer;
      expect(answer.status).toBe("approved");
      expect(answer.clients?.map((client) => client.clientId)).toEqual([
        "claude-code",
        "codex",
      ]);
      for (const client of answer.clients ?? []) {
        expect(Date.parse(client.expiresAt)).toBeGreaterThan(Date.now());
      }
      for (const [clientId, id] of [
        ["claude-code", claude.setup.id],
        ["codex", codex.setup.id],
      ] as const) {
        const bound = await ConnectionSetupModel.findByToken(
          connectTicket({ deviceCode: pending.deviceCode, clientId }),
        );
        expect(bound).toMatchObject({ id, deviceName: "work-laptop" });
      }
      expect(
        await ConnectionSetupModel.findByToken(
          `archestra_con_${pending.deviceCode}`,
        ),
      ).toBeNull();
      await vi.waitFor(async () => {
        const rows = await db
          .select()
          .from(schema.auditLogsTable)
          .where(
            and(
              eq(schema.auditLogsTable.resourceId, pending.id),
              eq(schema.auditLogsTable.outcome, "success"),
            ),
          );
        expect(rows).toHaveLength(1);
        expect(rows[0]).toMatchObject({
          action: "clientConnection.updated",
          after: {
            status: "approved",
            clientIds: ["claude-code", "codex"],
            platform: "linux",
          },
        });
        expect(JSON.stringify(rows)).not.toContain(pending.deviceCode);
      });
    });

    test("one approval binds every app the deployment could set up, and each app redeems its own plan", async () => {
      // Every app with a plan builder, as a later deployment may have them.
      const before = { ...CONNECT_PLAN_BUILDERS };
      for (const clientId of INSTALLER_CLIENT_IDS) {
        CONNECT_PLAN_BUILDERS[clientId] = testBuilder;
      }
      try {
        const pending = await started({
          clients: INSTALLER_CLIENT_IDS.map((clientId) => ({
            clientId,
            mode: "new",
          })),
        });
        const reviewed = (await review(pending.id)).json();
        expect(reviewed).not.toHaveProperty("userCode");
        expect(
          reviewed.clients.map(
            (client: { clientId: string }) => client.clientId,
          ),
        ).toEqual([...INSTALLER_CLIENT_IDS]);

        const setups = [];
        for (const clientId of INSTALLER_CLIENT_IDS) {
          setups.push({
            clientId,
            setupId: (await setup({ clientId })).setup.id,
          });
        }
        const approved = await approve(pending.id, setups);
        expect(approved.statusCode, approved.body).toBe(200);
        expect(approved.json().clientIds).toEqual([...INSTALLER_CLIENT_IDS]);
        const answer = pending.answer;
        expect(answer.clients?.map((client) => client.clientId)).toEqual([
          ...INSTALLER_CLIENT_IDS,
        ]);
        await redeemGrant(pending.deviceCode);

        const tokens = new Set<string>();
        for (const { clientId, setupId } of setups) {
          const redeemedPlan = await plan(
            connectTicket({ deviceCode: pending.deviceCode, clientId }),
          );
          expect(
            redeemedPlan.statusCode,
            `${clientId}: ${redeemedPlan.body}`,
          ).toBe(200);
          expect(redeemedPlan.json().plan).toMatchObject({ clientId, setupId });
          tokens.add(redeemedPlan.json().plan.revokeToken);
        }
        expect(tokens.size).toBe(1);
      } finally {
        for (const clientId of INSTALLER_CLIENT_IDS) {
          if (before[clientId])
            CONNECT_PLAN_BUILDERS[clientId] = before[clientId];
          else delete CONNECT_PLAN_BUILDERS[clientId];
        }
      }
    });

    test("one setup that does not match binds nothing, and a second approval then works", async ({
      makeUser,
    }) => {
      const pending = await started();
      const claude = await setup();
      const foreign = await setup({
        clientId: "codex",
        userId: (await makeUser()).id,
      });
      const refused = await approve(pending.id, [
        { clientId: "claude-code", setupId: claude.setup.id },
        { clientId: "codex", setupId: foreign.setup.id },
      ]);
      expect(refused.statusCode).toBe(400);
      // The request stays open, so the text asks for another approval.
      expect(refused.json().error.message).toBe(
        "Each setup must be unused, belong to you, and match its app and operating system. Check the apps, then approve again.",
      );
      expect(
        await ConnectionSetupModel.findByToken(
          connectTicket({
            deviceCode: pending.deviceCode,
            clientId: "claude-code",
          }),
        ),
      ).toBeNull();
      expect(
        await ConnectionSetupModel.findByToken(claude.rawToken),
      ).not.toBeNull();
      // Nothing is published: the terminal keeps waiting.
      expect(pending.answer.status).toBe("pending");

      const used = await setup({ clientId: "codex" });
      await ConnectionSetupModel.claimByToken({ rawToken: used.rawToken });
      expect(
        (
          await approve(pending.id, [
            { clientId: "claude-code", setupId: claude.setup.id },
            { clientId: "codex", setupId: used.setup.id },
          ])
        ).statusCode,
      ).toBe(400);

      const codex = await setup({ clientId: "codex" });
      const approved = await approve(pending.id, [
        { clientId: "claude-code", setupId: claude.setup.id },
        { clientId: "codex", setupId: codex.setup.id },
      ]);
      expect(approved.statusCode, approved.body).toBe(200);
      expect(pending.answer.clients).toHaveLength(2);
    });

    test("binds a subset of the apps, and only apps the request named, each once", async () => {
      const pending = await started();
      const claude = await setup();
      const cursor = await setup({ clientId: "cursor" });
      expect(
        (
          await approve(pending.id, [
            { clientId: "cursor", setupId: cursor.setup.id },
          ])
        ).statusCode,
      ).toBe(400);
      expect(
        (
          await approve(pending.id, [
            { clientId: "claude-code", setupId: claude.setup.id },
            { clientId: "claude-code", setupId: claude.setup.id },
          ])
        ).statusCode,
      ).toBe(400);
      const single = await decide(pending.id, {
        decision: "approve",
        setupId: claude.setup.id,
      });
      expect(single.statusCode).toBe(400);

      const approved = await approve(pending.id, [
        { clientId: "claude-code", setupId: claude.setup.id },
      ]);
      expect(approved.statusCode, approved.body).toBe(200);
      expect(approved.json().clientIds).toEqual(["claude-code"]);
      const answer = pending.answer;
      expect(answer.clients?.map((client) => client.clientId)).toEqual([
        "claude-code",
      ]);
    });

    test("the bound apps survive a lost publication of the approval", async () => {
      const pending = await started();
      const claude = await setup();
      const pollPrefix = `${CacheKey.ClientConnection}-poll-`;
      const originalSet = cacheManager.set.bind(cacheManager);
      const publication = vi
        .spyOn(cacheManager, "set")
        .mockImplementation(async (cacheKey, value, ttl) => {
          if (
            cacheKey.startsWith(pollPrefix) &&
            (value as { status?: string }).status === "approved"
          ) {
            throw new Error("cache write failed");
          }
          return originalSet(cacheKey, value, ttl);
        });
      let response: Awaited<ReturnType<typeof approve>>;
      try {
        response = await approve(pending.id, [
          { clientId: "claude-code", setupId: claude.setup.id },
        ]);
      } finally {
        publication.mockRestore();
      }
      expect(response.statusCode, response.body).toBe(200);
      // The exchange, while the publication failed, found the bound apps
      // through their setups.
      expect(pending.answer).toMatchObject({
        status: "approved",
        clients: [{ clientId: "claude-code" }],
      });
      const key =
        `${CacheKey.ClientConnection}-poll-${createHash("sha256").update(pending.deviceCode).digest("hex")}` as const;
      expect((await cacheManager.get<{ status: string }>(key))?.status).toBe(
        "pending",
      );
    });

    test("a single-app approval shape cannot approve a batch, nor a batch shape a single request", async () => {
      const single = await app.inject({
        method: "POST",
        url: "/api/client-connections",
        payload: {
          clientId: "claude-code",
          platform: "linux",
          ...loopbackProgram().startFields,
        },
      });
      const claude = await setup();
      expect(
        (
          await approve(single.json().id, [
            { clientId: "claude-code", setupId: claude.setup.id },
          ])
        ).statusCode,
      ).toBe(400);
      // The request is still there for its own shape.
      const approved = await decide(single.json().id, {
        decision: "approve",
        setupId: claude.setup.id,
      });
      expect(approved.statusCode).toBe(200);
    });
  });

  describe("sign-in", () => {
    function approveSignIn(id: string) {
      return decide(
        id,
        { decision: "approve", signIn: true },
        { origin: "http://localhost:3000" },
      );
    }

    test("approves the sign-in alone and builds each app's setup from the Connect page defaults", async ({
      makeSkill,
    }) => {
      vi.stubEnv("ARCHESTRA_API_BASE_URL", "");
      const skill = await makeSkill(organizationId, { authorId: user.id });
      const pending = await started({ signIn: true });
      expect((await review(pending.id)).json()).toMatchObject({
        kind: "batch",
        signIn: true,
      });

      const approved = await approveSignIn(pending.id);
      expect(approved.statusCode, approved.body).toBe(200);
      expect(approved.json()).toMatchObject({
        status: "approved",
        clientIds: ["claude-code", "codex"],
      });
      const polled = pending.answer;
      expect(polled.status).toBe("approved");
      expect(polled.clients?.map((client) => client.clientId)).toEqual([
        "claude-code",
        "codex",
      ]);

      await redeemGrant(pending.deviceCode);
      const ticket = connectTicket({
        deviceCode: pending.deviceCode,
        clientId: "claude-code",
      });
      const redeemedPlan = await plan(ticket);
      expect(redeemedPlan.statusCode, redeemedPlan.body).toBe(200);
      const setupId = redeemedPlan.json<{ plan: { setupId: string } }>().plan
        .setupId;
      const row = await ConnectionSetupModel.findById(setupId);
      expect(row).toMatchObject({
        userId: user.id,
        organizationId,
        clientId: "claude-code",
        platform: "linux",
        deviceName: "work-laptop",
        baseUrl: "http://localhost:3000/v1",
        provider: "anthropic",
        proxyAuth: "provider-key",
        includeSkills: true,
        skillsDefault: true,
      });
      expect(row?.mcpGatewayId).not.toBeNull();
      expect(row?.llmProxyId).not.toBeNull();
      expect(
        await ConnectionSetupModel.getSkillIds({ connectionSetupId: setupId }),
      ).toEqual([skill.id]);
      vi.unstubAllEnvs();
    });

    test("starts an app from its earlier setup on that computer", async ({
      makeAgent,
    }) => {
      const gateway = await makeAgent({
        organizationId,
        agentType: "mcp_gateway",
      });
      const earlier = await redeemed({
        clientId: "claude-code",
        includeSkills: false,
        mcpGatewayId: gateway.id,
      });
      const pending = await started({
        signIn: true,
        clients: [
          {
            clientId: "claude-code",
            mode: "update",
            previousSetupId: earlier.id,
          },
        ],
      });
      const approved = await approveSignIn(pending.id);
      expect(approved.statusCode, approved.body).toBe(200);
      await redeemGrant(pending.deviceCode);
      const redeemedPlan = await plan(
        connectTicket({
          deviceCode: pending.deviceCode,
          clientId: "claude-code",
        }),
      );
      expect(redeemedPlan.statusCode, redeemedPlan.body).toBe(200);
      const row = await ConnectionSetupModel.findById(
        redeemedPlan.json<{ plan: { setupId: string } }>().plan.setupId,
      );
      expect(row).toMatchObject({
        baseUrl: earlier.baseUrl,
        mcpGatewayId: gateway.id,
        provider: null,
        includeSkills: false,
      });
    });

    test("a sign-in takes only a sign-in approval, an app request only its setups, and a refusal keeps the request", async () => {
      const signIn = await started({ signIn: true });
      const withSetups = await approve(signIn.id, [
        { clientId: "claude-code", setupId: (await setup()).setup.id },
      ]);
      expect(withSetups.statusCode).toBe(400);
      expect(withSetups.json().error.message).toBe(
        "This request is a sign-in. Approve the sign-in.",
      );
      expect((await approveSignIn(signIn.id)).statusCode).toBe(200);

      const apps = await started();
      const refused = await approveSignIn(apps.id);
      expect(refused.statusCode).toBe(400);
      expect(refused.json().error.message).toBe(
        "This request is for apps. Approve the setup of each app.",
      );
      expect((await review(apps.id)).json()).toMatchObject({ signIn: false });

      const denied = await started({ signIn: true });
      const answer = await decide(denied.id, { decision: "deny" });
      expect(answer.json()).toMatchObject({ status: "denied" });
      expect(denied.answer.status).toBe("denied");
    });

    // The computer's one login: it signs in also when it has nothing to
    // set up, for the MCP bridge and the uploads.
    test("with nothing offered, the sign-in still signs the computer in, once, with no setup", async () => {
      await OrganizationModel.patch(organizationId, {
        connectionSkillsEnabled: false,
        connectionLlmProxyEnabled: false,
        connectionPluginsEnabled: false,
      });
      vi.mocked(userHasPermission).mockImplementation(
        async (_user, _org, resource) => resource !== "mcpGateway",
      );
      const pending = await started({ signIn: true });
      const approved = await approveSignIn(pending.id);
      expect(approved.statusCode, approved.body).toBe(200);
      expect(pending.answer).toEqual({ status: "approved", clients: [] });

      await redeemGrant(pending.deviceCode);
      const subject = await authenticateArchestraCliConnectToken(connectToken);
      expect(
        await ArchestraCliGrantModel.findByGrantId(subject.grantId),
      ).toMatchObject({
        userId: user.id,
        organizationId,
        deviceName: "work-laptop",
        platform: "linux",
      });
      expect(await ConnectionSetupModel.findByGrantId(subject.grantId)).toEqual(
        [],
      );
      // One approval, one grant.
      const again = await app.inject({
        method: "POST",
        url: "/api/client-connections/grant",
        payload: { deviceCode: pending.deviceCode },
      });
      expect(again.statusCode).toBe(410);
    });

    test("a computer with no app to connect signs in with a sign-in that names none", async () => {
      const pending = await started({ signIn: true, clients: [] });
      expect((await review(pending.id)).json()).toMatchObject({
        clientId: null,
        clients: [],
        signIn: true,
      });
      expect((await approveSignIn(pending.id)).statusCode).toBe(200);
      expect(pending.answer).toEqual({ status: "approved", clients: [] });
      await redeemGrant(pending.deviceCode);
      await expect(
        authenticateArchestraCliConnectToken(connectToken),
      ).resolves.toMatchObject({ userId: user.id });
    });

    test("a request of no app that is not a sign-in is refused", async () => {
      const response = await startBatch({ clients: [] });
      expect(response.statusCode).toBe(400);
    });
  });

  describe("sign-in with the setup code of a login command", () => {
    test("is approved at its start, for the person of the code, with no browser", async () => {
      const { setupCode } = await cliSetupCodeService.create({
        userId: user.id,
        organizationId,
        purpose: "login",
      });
      const response = await startBatch({ signIn: true, setupCode });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      const answer = response.json<{
        status: string;
        deviceCode: string;
        clients: Array<{ clientId: string }>;
      }>();
      expect(answer).toMatchObject({
        status: "approved",
        clients: [{ clientId: "claude-code" }, { clientId: "codex" }],
      });
      expect(answer).not.toHaveProperty("verificationPath");
      expect(answer).not.toHaveProperty("exchangeKey");

      await redeemGrant(answer.deviceCode);
      const redeemedPlan = await plan(
        connectTicket({ deviceCode: answer.deviceCode, clientId: "codex" }),
      );
      expect(redeemedPlan.statusCode, redeemedPlan.body).toBe(200);
      const row = await ConnectionSetupModel.findById(
        redeemedPlan.json<{ plan: { setupId: string } }>().plan.setupId,
      );
      expect(row).toMatchObject({
        userId: user.id,
        organizationId,
        clientId: "codex",
        deviceName: "work-laptop",
      });
    });

    test("works once, for whichever start comes first", async () => {
      const { setupCode } = await cliSetupCodeService.create({
        userId: user.id,
        organizationId,
        purpose: "login",
      });
      expect((await startBatch({ signIn: true, setupCode })).statusCode).toBe(
        200,
      );
      const again = await startBatch({ signIn: true, setupCode });
      expect(again.statusCode).toBe(410);
      expect(again.json().error.message).toBe(
        "This login command expired. Copy a new one from Archestra.",
      );
      // Nor does any other start get a second use of it.
      await expect(
        cliSetupCodeService.use({ setupCode, expired: "expired" }),
      ).rejects.toMatchObject({ statusCode: 410 });
    });

    test("is recorded in the audit log, with no approval to carry it", async () => {
      const { setupCode } = await cliSetupCodeService.create({
        userId: user.id,
        organizationId,
        purpose: "login",
      });
      expect((await startBatch({ signIn: true, setupCode })).statusCode).toBe(
        200,
      );
      const [row] = await db
        .select()
        .from(schema.auditLogsTable)
        .where(eq(schema.auditLogsTable.action, "clientConnection.updated"));
      expect(row).toMatchObject({
        organizationId,
        actorId: user.id,
        resourceType: "clientConnection",
        outcome: "success",
        after: expect.objectContaining({
          status: "approved",
          via: "setupCode",
          clientIds: ["claude-code", "codex"],
        }),
      });
      // The code itself is never in the record.
      expect(JSON.stringify(row)).not.toContain(setupCode);
    });

    test("a new code of a command ends the one before, and leaves the other command's", async () => {
      const first = await cliSetupCodeService.create({
        userId: user.id,
        organizationId,
        purpose: "login",
      });
      const bridge = await cliSetupCodeService.create({
        userId: user.id,
        organizationId,
        purpose: "bridge",
      });
      const second = await cliSetupCodeService.create({
        userId: user.id,
        organizationId,
        purpose: "login",
      });
      expect(
        (await startBatch({ signIn: true, setupCode: first.setupCode }))
          .statusCode,
      ).toBe(410);
      expect(
        (await startBatch({ signIn: true, setupCode: bridge.setupCode }))
          .statusCode,
      ).toBe(200);
      expect(
        (await startBatch({ signIn: true, setupCode: second.setupCode }))
          .statusCode,
      ).toBe(200);
    });

    test("is only for a sign-in, and an unknown code is refused", async () => {
      const { setupCode } = await cliSetupCodeService.create({
        userId: user.id,
        organizationId,
        purpose: "login",
      });
      expect((await startBatch({ setupCode })).statusCode).toBe(400);
      expect(
        (await startBatch({ signIn: true, setupCode: "A".repeat(22) }))
          .statusCode,
      ).toBe(410);
      // The refused app request did not use the code up.
      expect((await startBatch({ signIn: true, setupCode })).statusCode).toBe(
        200,
      );
    });
  });

  describe("signed in: no approval", () => {
    /** A sign-in of one app, as `archestra login` makes it. */
    async function signedIn() {
      const pending = await started({
        signIn: true,
        clients: [{ clientId: "claude-code", mode: "new" }],
      });
      const approved = await decide(
        pending.id,
        { decision: "approve", signIn: true },
        { origin: "http://localhost:3000" },
      );
      expect(approved.statusCode, approved.body).toBe(200);
      await redeemGrant(pending.deviceCode);
    }
    function prepare(payload: Record<string, unknown>) {
      return app.inject({
        method: "POST",
        url: "/api/client-connections/setups",
        payload: {
          token: connectToken,
          platform: "linux",
          deviceName: "work-laptop",
          ...payload,
        },
      });
    }
    function refresh(setupId: string, run?: string) {
      return app.inject({
        method: "POST",
        url: "/api/client-connections/refresh",
        payload: { token: connectToken, setupId, ...(run ? { run } : {}) },
      });
    }

    test("builds an app's setup for the sign-in, kept as redeemed on that computer, and its plan follows", async () => {
      await signedIn();
      const response = await prepare({
        clients: [{ clientId: "codex", mode: "new" }],
      });
      expect(response.statusCode, response.body).toBe(200);
      const { setups, refused } = response.json<{
        setups: Array<{ clientId: string; setupId: string }>;
        refused: unknown[];
      }>();
      expect(refused).toEqual([]);
      expect(setups).toEqual([
        { clientId: "codex", setupId: expect.any(String) },
      ]);
      const row = await ConnectionSetupModel.findById(setups[0].setupId);
      expect(row).toMatchObject({
        clientId: "codex",
        deviceName: "work-laptop",
        provider: "openai",
      });
      expect(row?.consumedAt).not.toBeNull();
      expect(row?.oauthGrantId).not.toBeNull();
      expect(row?.mcpGatewayId).not.toBeNull();

      const fresh = await refresh(setups[0].setupId);
      expect(fresh.statusCode, fresh.body).toBe(200);
      expect(fresh.json().plan).toMatchObject({
        clientId: "codex",
        setupId: setups[0].setupId,
      });
    });

    test("the plan of Codex signs it in to the MCP gateway with the sign-in of the program: no sign-in of its own is ever left to the person", async () => {
      // The builder of Codex itself: the stand-in has no steps of an app.
      CONNECT_PLAN_BUILDERS.codex = codexBuilder;
      await signedIn();
      const response = await prepare({
        clients: [{ clientId: "codex", mode: "new" }],
      });
      expect(response.statusCode, response.body).toBe(200);
      const { setups } = response.json<{
        setups: Array<{ clientId: string; setupId: string }>;
      }>();
      type Plan = {
        steps: Array<{ id: string; value?: Record<string, unknown> }>;
        ending: { signIn: unknown };
      };
      const planOf = async (appVersion?: string): Promise<Plan> => {
        const fresh = await app.inject({
          method: "POST",
          url: "/api/client-connections/refresh",
          payload: {
            token: connectToken,
            setupId: setups[0].setupId,
            ...(appVersion ? { appVersion } : {}),
          },
        });
        expect(fresh.statusCode, fresh.body).toBe(200);
        return fresh.json<{ plan: Plan }>().plan;
      };
      const server = (plan: Plan) =>
        plan.steps.find((step) => step.id === "codex.mcp")?.value;

      // A Codex that runs the program for its headers: the program's
      // sign-in is its sign-in, and the plan ends with none.
      const current = await planOf("0.177.1");
      expect(server(current)?.http_headers_helper).toEqual(
        expect.stringContaining(" token --url "),
      );
      expect(server(current)?.http_headers_helper).toEqual(
        expect.stringContaining("--for mcp"),
      );
      expect(current.ending.signIn).toBeNull();

      // A Codex from before that gets no tools: never a sign-in of its own,
      // only a note to update Codex.
      const tooOld = await planOf("0.151.0");
      expect(server(tooOld)).toBeUndefined();
      expect(tooOld.ending.signIn).toBeNull();
      expect(tooOld.steps.map((step) => step.id)).toContain(
        "codex.mcp.too-old",
      );
      // One of no known version gets the helper.
      const unknown = await planOf();
      expect(server(unknown)).toBeDefined();
      expect(unknown.ending.signIn).toBeNull();
    });

    test("a part the program asks for comes from the page's defaults when the earlier setup lacks it", async () => {
      await signedIn();
      const first = await prepare({
        clients: [
          {
            clientId: "codex",
            mode: "new",
            exclude: ["proxy", "skills", "plugins"],
          },
        ],
      });
      expect(first.statusCode, first.body).toBe(200);
      const [without] = first.json<{
        setups: Array<{ setupId: string }>;
      }>().setups;
      const before = await ConnectionSetupModel.findById(without.setupId);
      expect(before?.provider).toBeNull();
      expect(before?.mcpGatewayId).not.toBeNull();

      // `archestra parts on proxy`: the earlier setup has no proxy, and the
      // program asks for one.
      const again = await prepare({
        clients: [
          {
            clientId: "codex",
            mode: "current",
            previousSetupId: without.setupId,
            exclude: ["skills", "plugins"],
          },
        ],
      });
      expect(again.statusCode, again.body).toBe(200);
      const [withProxy] = again.json<{
        setups: Array<{ setupId: string }>;
      }>().setups;
      const after = await ConnectionSetupModel.findById(withProxy.setupId);
      expect(after?.provider).toBe("openai");
      // The rest follows the earlier setup.
      expect(after?.mcpGatewayId).toBe(before?.mcpGatewayId);
    });

    describe("an app whose setup ended", () => {
      /**
       * Claude Code connected through an admin's provider key, which the
       * admin then deletes: the virtual key of its setup goes with it.
       */
      async function endedWithItsKey({
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
      }: Pick<
        TestFixtures,
        "makeAdmin" | "makeMember" | "makeSecret" | "makeLlmProviderApiKey"
      >) {
        const addKey = async (name: string) =>
          makeLlmProviderApiKey(
            organizationId,
            (await makeSecret({ secret: { apiKey: name } })).id,
            { name, provider: "bedrock" },
          );
        const key = await addKey("first");
        await OrganizationModel.patch(organizationId, {
          connectionClientProviderKeys: {
            "claude-code": [{ provider: "bedrock", providerApiKeyId: key.id }],
          },
        });
        await signedIn();
        const connected = await prepare({
          clients: [{ clientId: "claude-code", mode: "new" }],
        });
        const { setupId } = connected.json<{
          setups: Array<{ setupId: string }>;
        }>().setups[0];
        const before = await ConnectionSetupModel.findById(setupId);
        expect(before).toMatchObject({
          provider: "bedrock",
          proxyAuth: "virtual-key",
          virtualApiKeyId: expect.any(String),
        });
        expect((await refresh(setupId)).statusCode).toBe(200);

        const admin = await makeAdmin();
        await makeMember(admin.id, organizationId, { role: "admin" });
        await deleteLlmProviderApiKey({
          id: key.id,
          organizationId,
          userId: admin.id,
        });
        expect((await refresh(setupId)).statusCode).toBe(410);
        return { setupId, before, addKey };
      }
      /** An earlier setup of Claude Code with the person's own gateway. */
      async function withGateway() {
        const gateway = await AgentModel.ensurePersonalMcpGateway({
          userId: user.id,
          organizationId,
          includeTools: false,
        });
        return redeemed({ mcpGatewayId: gateway.id });
      }
      /** What the program asks for once the refresh is refused. */
      function connectAgain(setupId: string) {
        return prepare({
          clients: [
            {
              clientId: "claude-code",
              mode: "current",
              previousSetupId: setupId,
            },
          ],
        });
      }

      test("is set up again from its choices when an admin deleted its provider key and another one is there", async ({
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
      }) => {
        const ended = await endedWithItsKey({
          makeAdmin,
          makeMember,
          makeSecret,
          makeLlmProviderApiKey,
        });
        await ended.addKey("second");

        const response = await connectAgain(ended.setupId);
        expect(response.statusCode, response.body).toBe(200);
        const { setups, refused } = response.json();
        expect(refused).toEqual([]);
        expect(setups).toEqual([
          { clientId: "claude-code", setupId: expect.any(String) },
        ]);
        expect(setups[0].setupId).not.toBe(ended.setupId);
        expect(
          await ConnectionSetupModel.findById(setups[0].setupId),
        ).toMatchObject({
          provider: "bedrock",
          proxyAuth: "virtual-key",
          virtualApiKeyId: expect.any(String),
          mcpGatewayId: ended.before?.mcpGatewayId,
        });
        expect((await refresh(setups[0].setupId)).statusCode).toBe(200);
      });

      test("is refused with the reason when no provider key is left", async ({
        makeAdmin,
        makeMember,
        makeSecret,
        makeLlmProviderApiKey,
      }) => {
        const ended = await endedWithItsKey({
          makeAdmin,
          makeMember,
          makeSecret,
          makeLlmProviderApiKey,
        });
        const response = await connectAgain(ended.setupId);
        expect(response.statusCode, response.body).toBe(200);
        expect(response.json()).toEqual({
          setups: [],
          refused: [
            {
              clientId: "claude-code",
              reason: expect.stringContaining(
                "No bedrock API key is configured",
              ),
            },
          ],
        });
      });

      test("gets the person's own gateway when they can no longer use the earlier one", async ({
        makeUser,
        makeMember,
      }) => {
        await signedIn();
        const other = await makeUser();
        await makeMember(other.id, organizationId, { role: "member" });
        const outOfReach = await AgentModel.ensurePersonalMcpGateway({
          userId: other.id,
          organizationId,
          includeTools: false,
        });
        const own = await AgentModel.ensurePersonalMcpGateway({
          userId: user.id,
          organizationId,
          includeTools: false,
        });
        const ended = await redeemed({ mcpGatewayId: outOfReach.id });

        const { setups, refused } = (await connectAgain(ended.id)).json();
        expect(refused).toEqual([]);
        expect(
          await ConnectionSetupModel.findById(setups[0].setupId),
        ).toMatchObject({ mcpGatewayId: own.id });
      });

      test("stays without a gateway when the earlier setup had none", async () => {
        await signedIn();
        const ended = await redeemed();
        await db
          .update(schema.connectionSetupsTable)
          .set({ provider: "anthropic", proxyAuth: "provider-key" })
          .where(eq(schema.connectionSetupsTable.id, ended.id));

        const { setups, refused } = (await connectAgain(ended.id)).json();
        expect(refused).toEqual([]);
        expect(
          await ConnectionSetupModel.findById(setups[0].setupId),
        ).toMatchObject({ mcpGatewayId: null, provider: "anthropic" });
      });

      test("is not set up again without an approval when someone else revoked it, and is when the person did", async ({
        makeUser,
      }) => {
        await signedIn();
        const admin = await makeUser();
        const revoked = async (revokedByUserId?: string, gone = false) => {
          const setup = await withGateway();
          await withDbTransaction((tx) =>
            revokeConnectionSetupById({
              setupId: setup.id,
              revokedByUserId,
              tx,
            }),
          );
          // As the database leaves it once that account is deleted.
          if (gone) {
            await db
              .update(schema.connectionSetupsTable)
              .set({ revokedByUserId: null })
              .where(eq(schema.connectionSetupsTable.id, setup.id));
          }
          return (await connectAgain(setup.id)).json();
        };
        for (const gone of [false, true]) {
          expect(await revoked(admin.id, gone)).toEqual({
            setups: [],
            refused: [
              {
                clientId: "claude-code",
                reason: expect.stringContaining("An admin revoked"),
              },
            ],
          });
        }
        expect(await revoked()).toEqual({
          setups: [{ clientId: "claude-code", setupId: expect.any(String) }],
          refused: [],
        });
      });

      test("is set up again by a new sign-in, whoever revoked it: that is approved", async ({
        makeUser,
      }) => {
        const admin = await makeUser();
        for (const revokedByUserId of [undefined, admin.id]) {
          const setup = await withGateway();
          if (revokedByUserId) {
            await withDbTransaction((tx) =>
              revokeConnectionSetupById({
                setupId: setup.id,
                revokedByUserId,
                tx,
              }),
            );
          }
          const pending = await started({
            signIn: true,
            clients: [
              {
                clientId: "claude-code",
                mode: "current",
                previousSetupId: setup.id,
              },
            ],
          });
          const approved = await decide(
            pending.id,
            { decision: "approve", signIn: true },
            { origin: "http://localhost:3000" },
          );
          expect(approved.statusCode, approved.body).toBe(200);
          expect(pending.answer.clients).toEqual([
            expect.objectContaining({ clientId: "claude-code" }),
          ]);
        }
      });
    });

    test("refuses a token that is not a sign-in's", async () => {
      connectToken = `cli_at_${"A".repeat(43)}`;
      const response = await prepare({
        clients: [{ clientId: "codex", mode: "new" }],
      });
      expect(response.statusCode).toBe(401);
    });
  });

  describe("grant", () => {
    test("redeems one approval for one shared CLI grant, exactly once", async () => {
      const pending = await started();
      const claude = await setup();
      const codex = await setup({ clientId: "codex" });
      await approve(pending.id, [
        { clientId: "claude-code", setupId: claude.setup.id },
        { clientId: "codex", setupId: codex.setup.id },
      ]);

      const grant = await redeemGrant(pending.deviceCode);
      expect(grant).toMatchObject({
        token_type: "Bearer",
        expires_in: 900,
        scope: "connect mcp llm:proxy offline_access",
      });
      expect(grant.refresh_token).toMatch(/^cli_rt_/);
      expect(grant.account).toEqual({
        email: user.email,
        name: user.name,
        organizationName: expect.any(String),
      });
      const client = await OAuthClientModel.findByClientId("archestra-cli");
      expect(client).toMatchObject({
        public: true,
        clientSecret: null,
        disabled: false,
      });
      const first = await ConnectionSetupModel.findById(claude.setup.id);
      const second = await ConnectionSetupModel.findById(codex.setup.id);
      expect(first?.oauthGrantId).not.toBeNull();
      expect(second?.oauthGrantId).toBe(first?.oauthGrantId);

      const again = await app.inject({
        method: "POST",
        url: "/api/client-connections/grant",
        payload: { deviceCode: pending.deviceCode },
      });
      expect(again.statusCode).toBe(410);
    });

    test("a later approval joins the grant the program holds", async () => {
      const first = await started();
      const claude = await setup();
      await approve(first.id, [
        { clientId: "claude-code", setupId: claude.setup.id },
      ]);
      await redeemGrant(first.deviceCode);
      const held = connectToken;

      const later = await started({
        clients: [{ clientId: "codex", mode: "new" }],
      });
      const codex = await setup({ clientId: "codex" });
      await approve(later.id, [{ clientId: "codex", setupId: codex.setup.id }]);
      const joined = await app.inject({
        method: "POST",
        url: "/api/client-connections/grant",
        payload: { deviceCode: later.deviceCode, token: held },
      });
      expect(joined.statusCode, joined.body).toBe(200);
      expect(joined.json().refresh_token).toBeUndefined();
      expect(
        (await ConnectionSetupModel.findById(codex.setup.id))?.oauthGrantId,
      ).toBe(
        (await ConnectionSetupModel.findById(claude.setup.id))?.oauthGrantId,
      );
    });

    test("the start's exchange key alone redeems no grant, before or after approval", async () => {
      const pending = await started();
      const grant = () =>
        app.inject({
          method: "POST",
          url: "/api/client-connections/grant",
          payload: { deviceCode: pending.exchangeKey },
        });
      expect((await grant()).statusCode).toBe(410);
      const claude = await setup();
      const codex = await setup({ clientId: "codex" });
      const approved = await approve(pending.id, [
        { clientId: "claude-code", setupId: claude.setup.id },
        { clientId: "codex", setupId: codex.setup.id },
      ]);
      expect(approved.statusCode, approved.body).toBe(200);
      expect((await grant()).statusCode).toBe(410);
      await redeemGrant(pending.deviceCode);
    });
  });

  describe("plan", () => {
    test("redeems one app's ticket once, for the plan of its builder", async () => {
      const ticket = await boundTicket();
      const response = await plan(ticket.value);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.headers["cache-control"]).toBe("no-store");
      const body = response.json<{
        plan: { revokeToken: string; [key: string]: unknown };
      }>();
      expect(body.plan).toMatchObject({
        format: 1,
        clientId: "claude-code",
        setupId: ticket.setupId,
        revision: CONNECTION_SETUP_REVISION["claude-code"],
        needsGit: false,
        steps: [{ id: "note", type: "note", level: "ok", text: "Connected." }],
      });
      // The origin the program redeemed on, without /v1.
      expect(body.plan.baseUrl).toMatch(/^http:\/\/localhost(:80)?$/);
      expect(body.plan.revokeToken).toMatch(/^cli_at_[A-Za-z0-9_-]{43}$/);
      const row = await ConnectionSetupModel.findById(ticket.setupId);
      expect(row?.revokeTokenHash).toBeNull();
      expect(row?.oauthGrantId).not.toBeNull();
      expect(row?.consumedAt).not.toBeNull();
      expect((await plan(ticket.value)).statusCode).toBe(410);
    });

    test("a program from before the grant redeems without a token and gets a cst token", async () => {
      const pending = await started({
        clients: [{ clientId: "claude-code", mode: "new" }],
      });
      const { setup: row } = await setup();
      const approved = await approve(pending.id, [
        { clientId: "claude-code", setupId: row.id },
      ]);
      expect(approved.statusCode, approved.body).toBe(200);
      const ticket = connectTicket({
        deviceCode: pending.deviceCode,
        clientId: "claude-code",
      });
      const response = await app.inject({
        method: "POST",
        url: "/api/client-connections/plan",
        payload: { ticket, programVersion: "0.2.1" },
      });
      expect(response.statusCode, response.body).toBe(200);
      const token = response.json().plan.revokeToken;
      expect(token).toMatch(/^archestra_cst_/);
      const stored = await ConnectionSetupModel.findById(row.id);
      expect(stored?.revokeTokenHash).not.toBeNull();
      expect(stored?.oauthGrantId).toBeNull();
    });

    test("a setup of a CLI grant needs that grant's token", async () => {
      const ticket = await boundTicket();
      const withoutToken = await app.inject({
        method: "POST",
        url: "/api/client-connections/plan",
        payload: { ticket: ticket.value },
      });
      expect(withoutToken.statusCode).toBe(404);
      expect((await plan(ticket.value)).statusCode).toBe(200);
    });

    test("a builder failure leaves the ticket unused", async () => {
      const ticket = await boundTicket();
      CONNECT_PLAN_BUILDERS["claude-code"] = () => {
        throw new Error("builder failed");
      };
      expect((await plan(ticket.value)).statusCode).toBe(500);
      const row = await ConnectionSetupModel.findById(ticket.setupId);
      expect(row?.consumedAt).toBeNull();
      expect(row?.revokeTokenHash).toBeNull();
      CONNECT_PLAN_BUILDERS["claude-code"] = testBuilder;
      expect((await plan(ticket.value)).statusCode).toBe(200);
    });

    test("an app without a builder is refused before the claim; an unknown ticket is not found", async () => {
      const cursor = await setup({ clientId: "cursor" });
      connectToken = (await issueArchestraCliGrantForSetups([cursor.setup]))
        .access_token;
      const refused = await plan(cursor.rawToken);
      expect(refused.statusCode).toBe(409);
      expect(refused.json().error.message).toBe(
        "archestra cannot set up Cursor from the terminal yet.",
      );
      expect(
        (await ConnectionSetupModel.findById(cursor.setup.id))?.consumedAt,
      ).toBeNull();
      expect((await plan(`archestra_con_${"B".repeat(43)}`)).statusCode).toBe(
        404,
      );

      // A used or expired ticket is gone for every app, with or without a builder.
      await db
        .update(schema.connectionSetupsTable)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(schema.connectionSetupsTable.id, cursor.setup.id));
      const expired = await plan(cursor.rawToken);
      expect(expired.statusCode).toBe(410);
      expect(expired.json().error.message).toBe(SETUP_EXPIRED_OR_USED);
    });
  });

  describe("reissue", () => {
    test("extends an unredeemed ticket, not a redeemed one or one older than an hour", async () => {
      const ticket = await boundTicket();
      await db
        .update(schema.connectionSetupsTable)
        .set({ expiresAt: new Date(Date.now() - 1000) })
        .where(eq(schema.connectionSetupsTable.id, ticket.setupId));
      const extended = await reissue(ticket.deviceCode);
      expect(extended.statusCode, extended.body).toBe(200);
      const expiresAt = Date.parse(extended.json().expiresAt);
      expect(expiresAt).toBeGreaterThan(Date.now() + 9 * 60_000);
      expect(expiresAt).toBeLessThanOrEqual(Date.now() + 10 * 60_000 + 5000);
      expect((await plan(ticket.value)).statusCode).toBe(200);
      expect((await reissue(ticket.deviceCode)).statusCode).toBe(410);

      const old = await boundTicket();
      await db
        .update(schema.connectionSetupsTable)
        .set({ createdAt: new Date(Date.now() - 61 * 60_000) })
        .where(eq(schema.connectionSetupsTable.id, old.setupId));
      expect((await reissue(old.deviceCode)).statusCode).toBe(410);
    });

    test("never extends past an hour after the setup was prepared", async () => {
      const ticket = await boundTicket();
      const createdAt = new Date(Date.now() - 55 * 60_000);
      await db
        .update(schema.connectionSetupsTable)
        .set({ createdAt })
        .where(eq(schema.connectionSetupsTable.id, ticket.setupId));
      const extended = await reissue(ticket.deviceCode);
      expect(Date.parse(extended.json().expiresAt)).toBe(
        createdAt.getTime() + 60 * 60_000,
      );
    });
  });

  describe("result and revoke", () => {
    test("a failed result revokes; an applied one changes nothing; an unknown token is not found", async () => {
      const applied = await redeemedPlan();
      expect((await result(applied.revokeToken, "applied")).statusCode).toBe(
        204,
      );
      expect(
        (await ConnectionSetupModel.findById(applied.setupId))?.revokedAt,
      ).toBeNull();
      const failed = await redeemedPlan();
      expect((await result(failed.revokeToken, "failed")).statusCode).toBe(204);
      expect(
        (await ConnectionSetupModel.findById(failed.setupId))?.revokedAt,
      ).not.toBeNull();
      expect(
        (await result(`archestra_cst_${"C".repeat(43)}`, "applied")).statusCode,
      ).toBe(404);
      expect((await revoke(`archestra_cst_${"C".repeat(43)}`)).statusCode).toBe(
        404,
      );
    });

    test("an applied result keeps the parts and the sign-in with the setup, refuses ones it does not know, and leaves no audit row", async () => {
      const applied = await redeemedPlan();
      const details = {
        parts: [
          {
            part: "tools",
            label: "Tools",
            state: "done",
            detail: 'Added as "archestra"',
          },
          {
            part: "plugins",
            label: "Plugins",
            state: "needs_step",
            detail: "Run 'claude plugin install x'.",
          },
        ],
        signIn: { state: "needed" },
      };
      const reported = await app.inject({
        method: "POST",
        url: "/api/client-connections/result",
        payload: {
          token: applied.revokeToken,
          setupId: applied.setupId,
          outcome: "applied",
          ...details,
        },
      });
      expect(reported.statusCode, reported.body).toBe(204);
      expect(await storedResult(applied.setupId)).toEqual({
        ...details,
        reportedAt: expect.any(String),
      });
      // The second report, after the sign-in, carries only the sign-in.
      const signedIn = await app.inject({
        method: "POST",
        url: "/api/client-connections/result",
        payload: {
          token: applied.revokeToken,
          setupId: applied.setupId,
          outcome: "applied",
          signIn: { state: "done", at: "2026-12-12T10:00:00Z" },
        },
      });
      expect(signedIn.statusCode, signedIn.body).toBe(204);
      const merged = await storedResult(applied.setupId);
      expect(merged).toEqual({
        parts: details.parts,
        signIn: { state: "done", at: "2026-12-12T10:00:00Z" },
        reportedAt: expect.any(String),
      });
      // A program of before sends neither: the result stays as it is.
      expect((await result(applied.revokeToken, "applied")).statusCode).toBe(
        204,
      );
      expect(await storedResult(applied.setupId)).toEqual(merged);
      expect(
        (await ConnectionSetupModel.findById(applied.setupId))?.revokedAt,
      ).toBeNull();

      for (const wrong of [
        { parts: [{ part: "everything", label: "X", state: "done" }] },
        { parts: [{ part: "tools", label: "Tools", state: "half" }] },
        { signIn: { state: "maybe" } },
      ]) {
        const refused = await app.inject({
          method: "POST",
          url: "/api/client-connections/result",
          payload: { token: applied.revokeToken, outcome: "applied", ...wrong },
        });
        expect(refused.statusCode, JSON.stringify(wrong)).toBe(400);
      }

      // A public route with a token and no user: no audit row, as before.
      const rows = await db
        .select()
        .from(schema.auditLogsTable)
        .where(eq(schema.auditLogsTable.resourceId, applied.setupId));
      expect(rows).toEqual([]);
    });

    test("revokes the setup and its skills credentials, nothing else, and again without error", async ({
      makeSkill,
      makeVirtualApiKey,
      makeOAuthClient,
      makeOAuthAccessToken,
    }) => {
      const skill = await makeSkill(organizationId, { authorId: user.id });
      const key = await makeVirtualApiKey(organizationId);
      const grant = await makeOAuthAccessToken(
        (await makeOAuthClient({ userId: user.id })).clientId,
        user.id,
      );
      const other = await redeemed({ clientId: "claude-code" });
      const redeemedSetup = await redeemedPlan({
        includeSkills: true,
        skillIds: [skill.id],
        virtualApiKeyId: key.id,
      });
      expect(await credentialsOf(redeemedSetup.setupId)).toHaveLength(1);

      expect((await revoke(redeemedSetup.revokeToken)).statusCode).toBe(204);
      const row = await ConnectionSetupModel.findById(redeemedSetup.setupId);
      expect(row?.revokedAt).not.toBeNull();
      expect(row?.revokedByUserId).toBe(user.id);
      expect(await credentialsOf(redeemedSetup.setupId)).toHaveLength(0);
      expect(row?.virtualApiKeyId).toBe(key.id);
      const [keyRow] = await db
        .select()
        .from(schema.virtualApiKeysTable)
        .where(eq(schema.virtualApiKeysTable.id, key.id));
      expect(keyRow).toBeDefined();
      const [grantRow] = await db
        .select()
        .from(schema.oauthAccessTokensTable)
        .where(eq(schema.oauthAccessTokensTable.id, grant.id));
      expect(grantRow).toBeDefined();
      expect(
        (await ConnectionSetupModel.findById(other.id))?.revokedAt,
      ).toBeNull();

      expect((await revoke(redeemedSetup.revokeToken)).statusCode).toBe(204);
      expect(
        (await ConnectionSetupModel.findById(redeemedSetup.setupId))?.revokedAt,
      ).toEqual(row?.revokedAt);
    });
  });

  test("revoking a setup revokes its skills share link and drops its repo", async ({
    makeSkill,
  }) => {
    const skill = await makeSkill(organizationId, { authorId: user.id });
    const redeemedSetup = await redeemedPlan();
    const { link } = await SkillShareLinkModel.create({
      organizationId,
      createdByUserId: user.id,
      skillIds: [skill.id],
      marketplaceName: "connect-test-skills",
    });
    await withDbTransaction((tx) =>
      ConnectionSetupModel.attachSkillShareLink({
        connectionSetupId: redeemedSetup.setupId,
        skillShareLinkId: link.id,
        tx,
      }),
    );
    const drop = vi
      .spyOn(marketplaceMaterializer.get(), "revoke")
      .mockResolvedValue(undefined);
    try {
      expect((await revoke(redeemedSetup.revokeToken)).statusCode).toBe(204);
      expect(
        (await SkillShareLinkModel.findById(link.id))?.revokedAt,
      ).not.toBeNull();
      expect(drop).toHaveBeenCalledWith({ kind: "link", id: link.id });
    } finally {
      drop.mockRestore();
    }
  });

  describe("authentication boundary", () => {
    test("the program's calls are public; the review needs a session", async () => {
      const { Authnz } = await import("@/auth/fastify-plugin/middleware");
      const open = createFastifyInstance();
      open.addHook("preHandler", new Authnz().handle);
      await open.register(routes);
      try {
        for (const [url, payload] of [
          ["/api/client-connections/plan", { ticket: "x".repeat(40) }],
          [
            "/api/client-connections/reissue",
            { deviceCode: "A".repeat(43), clientId: "claude-code" },
          ],
          [
            "/api/client-connections/result",
            { token: "x".repeat(40), outcome: "applied" },
          ],
          ["/api/client-connections/revoke", { token: "x".repeat(40) }],
          ["/api/client-connections/whoami", { token: "x".repeat(40) }],
        ] as const) {
          const response = await open.inject({ method: "POST", url, payload });
          // Revoke answers 204 for an unknown token, as RFC 7009 asks.
          expect([204, 400, 401, 404, 410]).toContain(response.statusCode);
        }
        expect(
          (
            await open.inject({
              url: `/api/client-connections/${"a".repeat(48)}`,
            })
          ).statusCode,
        ).toBe(401);
      } finally {
        await open.close();
      }
    });
  });

  function reissue(deviceCode: string) {
    return app.inject({
      method: "POST",
      url: "/api/client-connections/reissue",
      payload: { deviceCode, clientId: "claude-code" },
    });
  }
  function result(token: string, outcome: "applied" | "failed") {
    return app.inject({
      method: "POST",
      url: "/api/client-connections/result",
      payload: {
        token,
        outcome,
        ...(token.startsWith("archestra_cst_")
          ? {}
          : { setupId: setupIdByToken.get(token) }),
      },
    });
  }
  function revoke(token: string) {
    return app.inject({
      method: "POST",
      url: "/api/client-connections/revoke",
      payload: { token },
    });
  }
  /** A Claude Code ticket of an approved batch request. */
  async function boundTicket(
    overrides: Partial<Parameters<typeof ConnectionSetupModel.create>[0]> = {},
  ) {
    const clientId = overrides.clientId ?? "claude-code";
    const pending = await started({
      clients: [{ clientId, mode: "new" }],
    });
    const { setup: row } = await ConnectionSetupModel.create({
      organizationId,
      userId: user.id,
      clientId: "claude-code",
      platform: "linux",
      baseUrl: "http://localhost:3000/v1",
      expiresAt: new Date(Date.now() + 900_000),
      ...overrides,
    });
    const approved = await approve(pending.id, [{ clientId, setupId: row.id }]);
    expect(approved.statusCode, approved.body).toBe(200);
    await redeemGrant(pending.deviceCode);
    return {
      value: connectTicket({
        deviceCode: pending.deviceCode,
        clientId,
      }),
      deviceCode: pending.deviceCode,
      setupId: row.id,
    };
  }
  async function redeemedPlan(
    overrides: Parameters<typeof boundTicket>[0] = {},
  ) {
    const ticket = await boundTicket(overrides);
    const response = await plan(ticket.value);
    expect(response.statusCode, response.body).toBe(200);
    const revokeToken = response.json<{ plan: { revokeToken: string } }>().plan
      .revokeToken;
    setupIdByToken.set(revokeToken, ticket.setupId);
    return {
      setupId: ticket.setupId,
      revokeToken,
    };
  }
  async function storedResult(setupId: string) {
    const setup = await ConnectionSetupModel.findById(setupId);
    return readConnectionSetupResult(setup?.connectResult);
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
});

const testBuilder: ConnectPlanBuilder = ({ plan }) => ({
  ...plan,
  needsGit: false,
  steps: [{ id: "note", type: "note", level: "ok", text: "Connected." }],
  ending: { parts: [], signIn: null, launch: null, notes: [] },
});
