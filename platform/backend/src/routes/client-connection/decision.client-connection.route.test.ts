import { createHash } from "node:crypto";
import { and, eq } from "drizzle-orm";
import { vi } from "vitest";
import { Authnz } from "@/auth/fastify-plugin/middleware";
import { CacheKey, cacheManager } from "@/cache-manager";
import db, { schema } from "@/database";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import ConnectionSetupModel from "@/models/connection-setup";
import PluginModel from "@/models/plugin";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { type LoopbackProgram, loopbackProgram } from "@/test/loopback-program";
import type { User } from "@/types";
import routes from "./client-connection.routes";

vi.mock("@/cache-manager");
vi.mock("@/auth");

describe("browser-approved client connection", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;
  beforeEach(async ({ makeUser, makeOrganization, makeMember }) => {
    user = await makeUser();
    organizationId = (await makeOrganization()).id;
    await makeMember(user.id, organizationId);
    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      request.user = user;
      request.organizationId = organizationId;
    });
    registerAuditLogHook(app);
    await app.register(routes);
  });
  afterEach(async () => {
    await app.close();
  });

  async function start(exclude?: string[], deviceName?: string) {
    const program = loopbackProgram();
    const response = await app.inject({
      method: "POST",
      url: "/api/client-connections",
      payload: {
        clientId: "claude-code",
        platform: "linux",
        exclude,
        deviceName,
        ...program.startFields,
      },
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    return {
      ...response.json<{
        id: string;
        exchangeKey: string;
        verificationPath: string;
      }>(),
      program,
    };
  }
  /** The browser's redirect to the program, and the program's exchange. */
  async function exchange(
    pending: { exchangeKey: string; program: LoopbackProgram },
    decision: { json(): { redirectTo: string } },
  ) {
    return app.inject({
      method: "POST",
      url: "/api/client-connections/token",
      payload: pending.program.tokenBody(
        decision.json().redirectTo,
        pending.exchangeKey,
      ),
    });
  }
  /** Approves with `setupId`, and answers the request's secret. */
  async function approve(
    pending: { id: string; exchangeKey: string; program: LoopbackProgram },
    setupId: string,
  ): Promise<string> {
    const decision = await decide(pending.id, setupId);
    expect(decision.statusCode).toBe(200);
    const exchanged = await exchange(pending, decision);
    expect(exchanged.statusCode).toBe(200);
    expect(exchanged.json()).toMatchObject({ status: "approved" });
    return exchanged.json<{ deviceCode: string }>().deviceCode;
  }
  async function setup(
    overrides: {
      userId?: string;
      clientId?: "cursor";
      platform?: "windows";
      includeSkills?: boolean;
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
  async function decide(id: string, setupId?: string) {
    return app.inject({
      method: "POST",
      url: `/api/client-connections/${id}/decision`,
      payload: setupId
        ? { decision: "approve", setupId }
        : { decision: "deny" },
    });
  }

  test("only approval binds an owned render ticket; it is single-use and audited without secrets", async () => {
    const pending = await start();
    const original = await setup();
    const details = await app.inject({
      url: `/api/client-connections/${pending.id}`,
    });
    expect(details.json()).toMatchObject({
      clientId: "claude-code",
      platform: "linux",
    });
    expect(details.json()).not.toHaveProperty("userCode");
    expect(details.body).not.toContain(pending.exchangeKey);
    expect(pending.verificationPath).not.toContain(pending.exchangeKey);
    const approved = await decide(pending.id, original.setup.id);
    expect(approved.statusCode).toBe(200);
    const { code } = pending.program.callback(approved.json().redirectTo);
    expect(code).toMatch(/^[A-Za-z0-9_-]{43}$/);
    const exchanged = await exchange(pending, approved);
    expect(exchanged.statusCode).toBe(200);
    const { deviceCode } = exchanged.json<{ deviceCode: string }>();
    const installerToken = `archestra_con_${deviceCode}`;
    expect(
      await ConnectionSetupModel.findByToken(original.rawToken),
    ).toBeNull();
    expect(
      (await ConnectionSetupModel.claimByToken({ rawToken: installerToken }))
        ?.id,
    ).toBe(original.setup.id);
    expect(
      await ConnectionSetupModel.claimByToken({ rawToken: installerToken }),
    ).toBeNull();
    expect((await decide(pending.id, original.setup.id)).statusCode).toBe(410);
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
        before: { status: "pending" },
        after: {
          status: "approved",
          clientId: "claude-code",
          platform: "linux",
        },
      });
      for (const secret of [deviceCode, pending.exchangeKey, code ?? ""]) {
        expect(JSON.stringify(rows)).not.toContain(secret);
      }
      expect(JSON.stringify(rows)).not.toContain("redirectTo");
    });
  });

  test("the installer's machine name is shown for approval and kept on the bound setup", async () => {
    const pending = await start(undefined, "  work-laptop ");
    const details = await app.inject({
      url: `/api/client-connections/${pending.id}`,
    });
    expect(details.json()).toMatchObject({ deviceName: "work-laptop" });
    const ticket = await setup();
    const deviceCode = await approve(pending, ticket.setup.id);
    const claimed = await ConnectionSetupModel.claimByToken({
      rawToken: `archestra_con_${deviceCode}`,
    });
    expect(claimed?.deviceName).toBe("work-laptop");

    const legacy = await start();
    const legacyDetails = await app.inject({
      url: `/api/client-connections/${legacy.id}`,
    });
    expect(legacyDetails.json()).toMatchObject({ deviceName: null });
  });

  test("carries the gateway and plugins picked on the Connect page to the approval", async () => {
    const started = await app.inject({
      method: "POST",
      url: "/api/client-connections",
      payload: {
        clientId: "claude-code",
        platform: "linux",
        gateway: "coding-gateway",
        plugins: ["openappa-1a2b3c4d"],
        ...loopbackProgram().startFields,
      },
    });
    expect(started.statusCode).toBe(200);
    const details = await app.inject({
      url: `/api/client-connections/${started.json<{ id: string }>().id}`,
    });
    expect(details.json()).toMatchObject({
      gateway: "coding-gateway",
      plugins: ["openappa-1a2b3c4d"],
    });

    const legacy = await start();
    const legacyDetails = await app.inject({
      url: `/api/client-connections/${legacy.id}`,
    });
    expect(legacyDetails.json()).toMatchObject({
      gateway: null,
      plugins: null,
    });
  });

  test("approval can include parts omitted from the initial request", async ({
    makeAgent,
  }) => {
    const pending = await start(["tools", "skills", "proxy", "plugins"]);
    const gateway = await makeAgent({
      organizationId,
      agentType: "mcp_gateway",
    });
    const proxy = await makeAgent({ organizationId, agentType: "llm_proxy" });
    const plugin = await PluginModel.create({
      organizationId,
      userId: user.id,
      input: {
        displayName: "Setup plugin",
        description: "Connection setup test",
        clientType: "claude-code",
        supportedPlatforms: ["posix"],
        files: [
          {
            path: "hooks/hooks.json",
            content: "{}",
            encoding: "utf8",
            mode: "100644",
          },
        ],
      },
    });
    if (!plugin) throw new Error("Failed to create test plugin");
    const ticket = await ConnectionSetupModel.create({
      organizationId,
      userId: user.id,
      clientId: "claude-code",
      platform: "linux",
      baseUrl: "http://localhost:3000/v1",
      expiresAt: new Date(Date.now() + 900_000),
      mcpGatewayId: gateway.id,
      llmProxyId: proxy.id,
      includeSkills: true,
      pluginIds: [plugin.id],
    });
    const deviceCode = await approve(pending, ticket.setup.id);
    expect(
      await ConnectionSetupModel.findByToken(`archestra_con_${deviceCode}`),
    ).toMatchObject({
      mcpGatewayId: gateway.id,
      llmProxyId: proxy.id,
      includeSkills: true,
    });
  });

  test("denial takes no code to the program and prevents binding and subsequent approval", async () => {
    const pending = await start();
    const denied = await decide(pending.id);
    expect(denied.statusCode).toBe(200);
    expect(denied.json().status).toBe("denied");
    expect(pending.program.callback(denied.json().redirectTo)).toEqual({
      code: undefined,
      error: "access_denied",
    });
    const ticket = await setup();
    expect((await decide(pending.id, ticket.setup.id)).statusCode).toBe(410);
    expect(
      await ConnectionSetupModel.findByToken(ticket.rawToken),
    ).not.toBeNull();
  });

  test("a different user's setup cannot be approved", async ({ makeUser }) => {
    const pending = await start();
    const other = await setup({ userId: (await makeUser()).id });
    const refused = await decide(pending.id, other.setup.id);
    expect(refused.statusCode).toBe(400);
    expect(refused.body).not.toContain("redirectTo");
    expect((await decide(pending.id)).statusCode).toBe(410);
    expect(
      await ConnectionSetupModel.findByToken(other.rawToken),
    ).not.toBeNull();
  });

  test.each([
    { clientId: "cursor" as const },
    { platform: "windows" as const },
  ])("rejects a mismatched setup %j", async (overrides) => {
    const pending = await start();
    const ticket = await setup(overrides);
    expect((await decide(pending.id, ticket.setup.id)).statusCode).toBe(400);
    expect(
      await ConnectionSetupModel.findByToken(ticket.rawToken),
    ).not.toBeNull();
  });

  test("a consumed setup cannot be transferred to an installer", async () => {
    const pending = await start();
    const ticket = await setup();
    await ConnectionSetupModel.claimByToken({ rawToken: ticket.rawToken });
    expect((await decide(pending.id, ticket.setup.id)).statusCode).toBe(400);
    expect((await decide(pending.id)).statusCode).toBe(410);
  });

  test("an owned setup in another organization cannot be approved", async ({
    makeOrganization,
  }) => {
    const pending = await start();
    const other = await makeOrganization();
    const ticket = await ConnectionSetupModel.create({
      organizationId: other.id,
      userId: user.id,
      clientId: "claude-code",
      platform: "linux",
      baseUrl: "http://localhost:3000/v1",
      expiresAt: new Date(Date.now() + 900_000),
    });
    expect((await decide(pending.id, ticket.setup.id)).statusCode).toBe(400);
    expect(
      await ConnectionSetupModel.findByToken(ticket.rawToken),
    ).not.toBeNull();
  });

  test("absolute expiry works even when cache cleanup has not run", async () => {
    const pending = await start();
    const now = Date.now();
    const spy = vi.spyOn(Date, "now").mockReturnValue(now + 600_001);
    try {
      expect((await decide(pending.id)).statusCode).toBe(410);
    } finally {
      spy.mockRestore();
    }
  });

  test("an authorization code expires before its request is gone", async () => {
    const pending = await start();
    const approved = await decide(pending.id, (await setup()).setup.id);
    expect(approved.statusCode).toBe(200);
    const now = Date.now();
    const spy = vi.spyOn(Date, "now").mockReturnValue(now + 300_001);
    try {
      expect((await exchange(pending, approved)).statusCode).toBe(400);
    } finally {
      spy.mockRestore();
    }
  });

  test("competing decisions have exactly one winner", async () => {
    const pending = await start();
    const ticket = await setup();
    const responses = await Promise.all([
      decide(pending.id, ticket.setup.id),
      decide(pending.id),
    ]);
    expect(responses.map((r) => r.statusCode).sort()).toEqual([200, 410]);
  });

  test("creation is rate limited", async () => {
    for (let i = 0; i < 10; i++) await start();
    const response = await app.inject({
      method: "POST",
      url: "/api/client-connections",
      payload: {
        clientId: "cursor",
        platform: "macos",
        ...loopbackProgram().startFields,
      },
    });
    expect(response.statusCode).toBe(429);
  });

  test("approval survives a poll publication fault and is claimed once", async () => {
    const pending = await start();
    const ticket = await setup();
    const other = await setup();
    const originalSet = cacheManager.set.bind(cacheManager);
    const publication = vi
      .spyOn(cacheManager, "set")
      .mockImplementation(async (key, value, ttl) => {
        if (
          value &&
          typeof value === "object" &&
          "status" in value &&
          value.status === "approved"
        ) {
          throw new Error(
            "cache write failed for keyv:client-connection-poll-secret",
          );
        }
        return originalSet(key, value, ttl);
      });
    let approved: Awaited<ReturnType<typeof decide>>;
    try {
      approved = await decide(pending.id, ticket.setup.id);
    } catch (error) {
      publication.mockRestore();
      throw error;
    }
    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toMatchObject({
      status: "approved",
      clientId: "claude-code",
      platform: "linux",
    });
    expect(approved.body).not.toContain(pending.exchangeKey);
    expect(approved.body).not.toContain("client-connection");
    expect(approved.body).not.toContain(pending.id);
    publication.mockRestore();
    // The exchange finds the approval through the bound setup.
    const exchanged = await exchange(pending, approved);
    expect(exchanged.statusCode).toBe(200);
    const { deviceCode } = exchanged.json<{ deviceCode: string }>();
    const installerToken = `archestra_con_${deviceCode}`;
    const pollKey =
      `${CacheKey.ClientConnection}-poll-${createHash("sha256").update(deviceCode).digest("hex")}` as const;
    expect((await decide(pending.id, other.setup.id)).statusCode).toBe(410);
    expect((await ConnectionSetupModel.findByToken(other.rawToken))?.id).toBe(
      other.setup.id,
    );
    expect(
      (await ConnectionSetupModel.claimByToken({ rawToken: installerToken }))
        ?.id,
    ).toBe(ticket.setup.id);
    expect(
      await ConnectionSetupModel.claimByToken({ rawToken: installerToken }),
    ).toBeNull();
    expect((await cacheManager.get<{ status: string }>(pollKey))?.status).toBe(
      "approved",
    );
  });

  test("a denied publication fault does not invent approval", async () => {
    const pending = await start();
    const originalSet = cacheManager.set.bind(cacheManager);
    const publication = vi
      .spyOn(cacheManager, "set")
      .mockImplementation(async (key, value, ttl) => {
        if (
          value &&
          typeof value === "object" &&
          "status" in value &&
          value.status === "denied"
        ) {
          throw new Error("cache write failed for poll-status");
        }
        return originalSet(key, value, ttl);
      });
    const denied = await decide(pending.id);
    publication.mockRestore();
    expect(denied.statusCode).toBe(503);
    expect(denied.body).not.toContain(pending.exchangeKey);
    expect(denied.body).not.toContain(pending.id);
    expect(denied.json().error.message).not.toMatch(/expired|approved/i);
    const again = await decide(pending.id);
    expect(again.statusCode).toBe(200);
    expect(pending.program.callback(again.json().redirectTo).error).toBe(
      "access_denied",
    );
  });

  test("a decision cache fault is unavailable and does not consume the request", async () => {
    const pending = await start();
    const ticket = await setup();
    const fault = vi
      .spyOn(cacheManager, "getAndDelete")
      .mockRejectedValueOnce(
        new Error(
          `cache read failed for keyv:client-connection-pending-${pending.id}`,
        ),
      );
    const response = await decide(pending.id, ticket.setup.id);
    expect(response.statusCode).toBe(503);
    expect(response.body).not.toContain(pending.id);
    expect(response.body).not.toContain("client-connection");
    expect(response.body).not.toContain(pending.exchangeKey);
    expect(response.json().error.message).not.toMatch(
      /expired|Start the installer again/i,
    );
    fault.mockRestore();
    const deviceCode = await approve(pending, ticket.setup.id);
    expect(
      (
        await ConnectionSetupModel.claimByToken({
          rawToken: `archestra_con_${deviceCode}`,
        })
      )?.id,
    ).toBe(ticket.setup.id);
    expect(
      await ConnectionSetupModel.claimByToken({
        rawToken: `archestra_con_${deviceCode}`,
      }),
    ).toBeNull();
  });

  test("an approval whose code cannot be kept binds nothing, and the person can approve again", async () => {
    const pending = await start();
    const ticket = await setup();
    const before = await ConnectionSetupModel.findById(ticket.setup.id);
    const set = cacheManager.set.bind(cacheManager);
    const fault = vi
      .spyOn(cacheManager, "set")
      .mockImplementation((key, value, ttl) =>
        String(key).includes("-code-")
          ? Promise.reject(new Error("cache write failed"))
          : set(key, value, ttl),
      );
    const response = await decide(pending.id, ticket.setup.id);
    expect(response.statusCode).toBe(503);
    fault.mockRestore();
    // Nothing was bound, and the request is still there to approve.
    expect(
      (await ConnectionSetupModel.findById(ticket.setup.id))?.tokenHash,
    ).toBe(before?.tokenHash);
    const deviceCode = await approve(pending, ticket.setup.id);
    expect(
      (
        await ConnectionSetupModel.claimByToken({
          rawToken: `archestra_con_${deviceCode}`,
        })
      )?.id,
    ).toBe(ticket.setup.id);
  });

  test("the review says when the program started the request from another address", async () => {
    const program = loopbackProgram();
    const started = await app.inject({
      method: "POST",
      url: "/api/client-connections",
      remoteAddress: "203.0.113.7",
      payload: {
        clientId: "claude-code",
        platform: "linux",
        ...program.startFields,
      },
    });
    expect(started.statusCode).toBe(200);
    const { id } = started.json<{ id: string }>();
    const review = (remoteAddress: string) =>
      app.inject({ url: `/api/client-connections/${id}`, remoteAddress });
    expect((await review("203.0.113.7")).json().startedElsewhere).toBe(false);
    expect((await review("198.51.100.9")).json().startedElsewhere).toBe(true);
  });

  test("losing pending cache state fails closed", async () => {
    const pending = await start();
    await cacheManager.delete(
      `${CacheKey.ClientConnection}-pending-${pending.id}`,
    );
    expect((await decide(pending.id)).statusCode).toBe(410);
  });

  test("a lost request does not promise that the same approval can be retried", async () => {
    const pending = await start();
    const fault = vi
      .spyOn(cacheManager, "set")
      .mockRejectedValue(new Error("cache write unavailable"));
    const response = await decide(pending.id);
    fault.mockRestore();
    expect(response.statusCode).toBe(503);
    expect(response.json().error.message).toBe(
      "Connection request could not be restored. Stop the installer and start again.",
    );
    expect(response.body).not.toContain(pending.exchangeKey);
    expect(response.body).not.toContain(pending.id);
    expect((await decide(pending.id)).statusCode).toBe(410);
  });
});

describe("client connection authentication boundary", () => {
  test("public bootstrap works without a session while review and decision require authentication", async () => {
    const app = createFastifyInstance();
    app.addHook("preHandler", new Authnz().handle);
    await app.register(routes);
    try {
      const program = loopbackProgram();
      const response = await app.inject({
        method: "POST",
        url: "/api/client-connections",
        payload: {
          clientId: "cursor",
          platform: "macos",
          ...program.startFields,
        },
      });
      expect(response.statusCode).toBe(200);
      const { id, exchangeKey } = response.json();
      // The exchange is public: an unknown code is refused, not unauthenticated.
      expect(
        (
          await app.inject({
            method: "POST",
            url: "/api/client-connections/token",
            payload: {
              code: "A".repeat(43),
              codeVerifier: program.codeVerifier,
              exchangeKey,
            },
          })
        ).statusCode,
      ).toBe(400);
      expect(
        (await app.inject({ url: `/api/client-connections/${id}` })).statusCode,
      ).toBe(401);
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/api/client-connections/${id}/decision`,
            payload: { decision: "deny" },
          })
        ).statusCode,
      ).toBe(401);
    } finally {
      await app.close();
    }
  });
});
