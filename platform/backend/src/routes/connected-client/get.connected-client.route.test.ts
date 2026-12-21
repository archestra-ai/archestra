import { ARCHESTRA_CLI_OAUTH_CLIENT_ID } from "@archestra/shared";
import { PGlite } from "@electric-sql/pglite";
import { eq } from "drizzle-orm";
import { vi } from "vitest";
import db, { schema } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { ConnectionSetupModel, OAuthRefreshTokenModel } from "@/models";
import { issueArchestraCliGrant } from "@/services/archestra-cli-grant";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { User } from "@/types";
import { signInTestApp } from "../connected-device/connected-device.test-helpers";

const DAY_MS = 24 * 60 * 60 * 1000;

describe("GET /api/connected-clients", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let user: User;

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    organizationId = (await makeOrganization()).id;
    user = await makeUser();
    await makeMember(user.id, organizationId);

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      (
        request as typeof request & { organizationId: string; user: User }
      ).organizationId = organizationId;
      (request as typeof request & { user: User }).user = user;
    });
    const { default: routes } = await import("./connected-client.routes");
    await app.register(routes);
  });

  afterEach(async () => {
    await app.close();
  });

  test("lists only the caller's redeemed clients", async ({
    makeUser,
    makeMember,
  }) => {
    await redeem(user.id, "claude-code");
    const other = await makeUser();
    await makeMember(other.id, organizationId);
    await redeem(other.id, "codex");

    const response = await app.inject({
      method: "GET",
      url: "/api/connected-clients",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().clients).toEqual([
      expect.objectContaining({ clientId: "claude-code" }),
    ]);
  });

  test("says whether the app holds a sign-in of the caller, and keeps the app out of the clients", async ({
    makeOAuthClient,
    makeUser,
    makeMember,
    makeOrganization,
  }) => {
    await redeem(user.id, "claude-code");
    await makeOAuthClient({
      clientId: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      name: "Archestra CLI",
    });
    const read = async () =>
      (
        await app.inject({ method: "GET", url: "/api/connected-clients" })
      ).json();

    // Another member's app says nothing about the caller.
    const other = await makeUser();
    await makeMember(other.id, organizationId);
    await signInTestApp({ organizationId, userId: other.id, deviceName: "x" });
    expect(await read()).toEqual({
      appSignedIn: false,
      clients: [expect.objectContaining({ clientId: "claude-code" })],
    });

    // Nor does the caller's app signed in to another organization.
    const elsewhere = await makeOrganization();
    await signInTestApp({
      organizationId: elsewhere.id,
      userId: user.id,
      deviceName: "laptop",
    });
    expect((await read()).appSignedIn).toBe(false);

    // A sign-in here is; once it expires, the app no longer holds it.
    const { grantId } = await signInTestApp({
      organizationId,
      userId: user.id,
      deviceName: "laptop",
    });
    expect((await read()).appSignedIn).toBe(true);
    await db
      .update(schema.oauthRefreshTokensTable)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(eq(schema.oauthRefreshTokensTable.authorizationCodeId, grantId));
    expect((await read()).appSignedIn).toBe(false);
  });

  test("says the app is signed in on a computer with no app to connect", async ({
    makeOAuthClient,
  }) => {
    await makeOAuthClient({
      clientId: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      name: "Archestra CLI",
    });
    await issueArchestraCliGrant({
      userId: user.id,
      organizationId,
      deviceName: "build-box",
      platform: "linux",
      setups: [],
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/connected-clients",
    });

    expect(response.json()).toEqual({ appSignedIn: true, clients: [] });
  });

  // The devices table lists a computer only while the app's sign-in on it is
  // live, so its agents are connected only then, on the computers listed.
  test("an agent the app connected counts only on computers whose sign-in is live", async ({
    makeOAuthClient,
  }) => {
    await makeOAuthClient({
      clientId: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      name: "Archestra CLI",
    });
    await signInTestApp({
      organizationId,
      userId: user.id,
      deviceName: "laptop",
      agents: ["claude-code"],
    });
    const expired = await signInTestApp({
      organizationId,
      userId: user.id,
      deviceName: "desktop-pc",
      platform: "windows",
      agents: ["claude-code", "codex"],
    });
    const signedOut = await signInTestApp({
      organizationId,
      userId: user.id,
      deviceName: "old-mac",
      agents: ["codex"],
    });
    const read = async () =>
      (
        (
          await app.inject({ method: "GET", url: "/api/connected-clients" })
        ).json().clients as { clientId: string; deviceNames: string[] }[]
      ).map(({ clientId, deviceNames }) => ({
        clientId,
        deviceNames: [...deviceNames].sort(),
      }));
    expect(await read()).toEqual(
      expect.arrayContaining([
        { clientId: "claude-code", deviceNames: ["desktop-pc", "laptop"] },
        { clientId: "codex", deviceNames: ["desktop-pc", "old-mac"] },
      ]),
    );

    await db
      .update(schema.oauthRefreshTokensTable)
      .set({ expiresAt: new Date(Date.now() - 60_000) })
      .where(
        eq(schema.oauthRefreshTokensTable.authorizationCodeId, expired.grantId),
      );
    await db
      .update(schema.oauthRefreshTokensTable)
      .set({ revoked: new Date() })
      .where(
        eq(
          schema.oauthRefreshTokensTable.authorizationCodeId,
          signedOut.grantId,
        ),
      );
    expect(await read()).toEqual([
      { clientId: "claude-code", deviceNames: ["laptop"] },
    ]);
  });

  test("merges a client's setup and its gateway sign-in into one entry", async ({
    makeOAuthClient,
  }) => {
    await redeem(user.id, "claude-code");
    const clientId = "https://claude.ai/oauth/claude-code-client-metadata";
    await makeOAuthClient({ clientId });
    // Signed in to the gateway after the setup was redeemed.
    const signedIn = await OAuthRefreshTokenModel.create({
      tokenHash: crypto.randomUUID(),
      clientId,
      userId: user.id,
      scopes: ["mcp"],
      expiresAt: new Date(Date.now() + 60_000),
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/connected-clients",
    });

    expect(response.statusCode).toBe(200);
    const body = response.json().clients;
    expect(body).toHaveLength(1);
    expect(body[0]).toEqual({
      clientId: "claude-code",
      name: "Claude Code",
      lastConnectedAt: expect.any(String),
      deviceNames: [],
      lastSeenAt: null,
    });
    expect(new Date(body[0].lastConnectedAt).getTime()).toBeGreaterThanOrEqual(
      signedIn.createdAt.getTime(),
    );
  });

  test("merges Codex's setup and its per-login CIMD sign-in into one entry", async ({
    makeOAuthClient,
  }) => {
    await redeem(user.id, "codex");
    const clientId = "https://chatgpt.com/oauth/codex/a1b2c3/client.json";
    await makeOAuthClient({ clientId, name: "Codex" });
    await OAuthRefreshTokenModel.create({
      tokenHash: crypto.randomUUID(),
      clientId,
      userId: user.id,
      scopes: ["mcp"],
      expiresAt: new Date(Date.now() + 60_000),
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/connected-clients",
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().clients).toEqual([
      expect.objectContaining({ clientId: "codex", name: "Codex" }),
    ]);
  });

  test("a sign-in counts as a connect when consented, not on each refresh", async ({
    makeOAuthClient,
  }) => {
    const clientId = "https://claude.ai/oauth/claude-code-client-metadata";
    await makeOAuthClient({ clientId });
    const consentedAt = new Date(Date.now() - 3 * DAY_MS);
    await db.insert(schema.oauthConsentsTable).values({
      id: crypto.randomUUID(),
      clientId,
      userId: user.id,
      scopes: ["mcp"],
      createdAt: consentedAt,
    });
    // Refreshed just now, as every launch does.
    await OAuthRefreshTokenModel.create({
      tokenHash: crypto.randomUUID(),
      clientId,
      userId: user.id,
      scopes: ["mcp"],
      expiresAt: new Date(Date.now() + 60_000),
    });

    const body = await listClients();

    expect(body).toEqual([
      expect.objectContaining({ clientId: "claude-code" }),
    ]);
    expect(new Date(body[0].lastConnectedAt).getTime()).toBe(
      consentedAt.getTime(),
    );
  });

  test("each client carries when its traffic was last seen", async ({
    makeAgent,
    makeInteraction,
  }) => {
    await redeem(user.id, "claude-code");
    await redeem(user.id, "codex");
    const gateway = await makeAgent({ organizationId });
    await makeInteraction(gateway.id, {
      userId: user.id,
      source: "api",
      externalAgentId: "openai_codex",
      createdAt: new Date(Date.now() - DAY_MS),
    });

    const body = await listClients();

    expect(body.find((c) => c.clientId === "codex")?.lastSeenAt).toEqual(
      expect.any(String),
    );
    expect(body.find((c) => c.clientId === "claude-code")?.lastSeenAt).toBe(
      null,
    );
  });

  test("a call sent with a passthrough key is seen as its author's", async ({
    makeUser,
    makeMember,
    makeAgent,
    makeInteraction,
    makeVirtualApiKey,
  }) => {
    await redeem(user.id, "claude-code");
    await redeem(user.id, "codex");
    const bob = await makeUser();
    await makeMember(bob.id, organizationId);
    const gateway = await makeAgent({ organizationId });
    const userKey = await makeVirtualApiKey(organizationId, {
      authorId: user.id,
    });
    const bobKey = await makeVirtualApiKey(organizationId, {
      authorId: bob.id,
    });
    const authorless = await makeVirtualApiKey(organizationId);
    const codexSeen = new Date(Date.now() - 2 * DAY_MS);
    const claudeSeen = new Date(Date.now() - 3 * DAY_MS);
    // Bob's user header, the user's key: the user's call.
    await makeInteraction(gateway.id, {
      userId: bob.id,
      passthroughVirtualKeyId: userKey.id,
      source: "api",
      externalAgentId: "openai_codex",
      createdAt: codexSeen,
    });
    // The user's header, Bob's key: Bob's call, however recent.
    await makeInteraction(gateway.id, {
      userId: user.id,
      passthroughVirtualKeyId: bobKey.id,
      source: "api",
      externalAgentId: "openai_codex",
      createdAt: new Date(Date.now() - DAY_MS),
    });
    // A key nobody authors leaves the call with its user header.
    await makeInteraction(gateway.id, {
      userId: user.id,
      passthroughVirtualKeyId: authorless.id,
      source: "api",
      externalAgentId: "anthropic_claude_code",
      createdAt: claudeSeen,
    });

    const body = await listClients();

    expect(body.find((c) => c.clientId === "codex")?.lastSeenAt).toBe(
      codexSeen.toISOString(),
    );
    expect(body.find((c) => c.clientId === "claude-code")?.lastSeenAt).toBe(
      claudeSeen.toISOString(),
    );
  });

  test("a signed-in agent is last seen at its newest gateway call", async ({
    makeAgent,
    makeOAuthClient,
  }) => {
    const clientId = "https://claude.ai/oauth/claude-code-client-metadata";
    await makeOAuthClient({ clientId });
    await OAuthRefreshTokenModel.create({
      tokenHash: crypto.randomUUID(),
      clientId,
      userId: user.id,
      scopes: ["mcp"],
      expiresAt: new Date(Date.now() + DAY_MS),
    });
    const gateway = await makeAgent({ organizationId });
    const seen = new Date(Date.now() - DAY_MS);
    await db.insert(schema.mcpToolCallsTable).values(
      [new Date(Date.now() - 5 * DAY_MS), seen].map((createdAt) => ({
        agentId: gateway.id,
        mcpServerName: "mcp-gateway",
        method: "tools/call",
        userId: user.id,
        authMethod: "oauth" as const,
        source: "api" as const,
        oauthClientId: clientId,
        createdAt,
      })),
    );

    const body = await listClients();

    expect(body).toEqual([
      expect.objectContaining({
        clientId: "claude-code",
        lastSeenAt: seen.toISOString(),
      }),
    ]);
  });

  test("each client shows what the program reported of its newest setup, and leaves out what this version does not know", async () => {
    // A setup the program reported nothing about shows as before.
    await redeem(user.id, "codex");
    const older = await redeem(user.id, "claude-code");
    await db
      .update(schema.connectionSetupsTable)
      .set({ consumedAt: new Date(Date.now() - DAY_MS) })
      .where(eq(schema.connectionSetupsTable.id, older));
    await ConnectionSetupModel.mergeConnectResult({
      id: older,
      report: {
        parts: [{ part: "tools", label: "Tools", state: "needs_step" }],
        reportedAt: new Date(Date.now() - DAY_MS).toISOString(),
      },
    });
    const newest = await redeem(user.id, "claude-code");
    // As a later version may store it: a part, a state and a field this one
    // does not know.
    await db
      .update(schema.connectionSetupsTable)
      .set({
        connectResult: {
          signInHowTo: 'Start claude, run /mcp, pick "archestra" and sign in.',
          parts: [
            { part: "tools", label: "Tools", state: "done" },
            { part: "voice", label: "Voice", state: "done" },
            { part: "plugins", label: "Plugins", state: "skipped" },
            {
              part: "skills",
              label: "Skills",
              state: "needs_step",
              detail: "Restart Claude Code.",
              hint: "later field",
            },
          ],
          signIn: { state: "needed" },
          reportedAt: new Date(Date.now() - 60_000).toISOString(),
          checkedBy: "a later version",
        },
      })
      .where(eq(schema.connectionSetupsTable.id, newest));

    const clients = await listClients();
    const codex = clients.find((c) => c.clientId === "codex");
    expect(codex).not.toHaveProperty("parts");
    expect(codex).not.toHaveProperty("signIn");
    expect(clients.find((c) => c.clientId === "claude-code")).toEqual(
      expect.objectContaining({
        parts: [
          { part: "tools", label: "Tools", state: "done" },
          {
            part: "skills",
            label: "Skills",
            state: "needs_step",
            detail: "Restart Claude Code.",
          },
        ],
        signIn: {
          state: "needed",
          howTo: 'Start claude, run /mcp, pick "archestra" and sign in.',
        },
      }),
    );
  });

  test("a client the program took off its machine is listed as disconnected, also while it is signed in to the gateway", async ({
    makeOAuthClient,
  }) => {
    const setupId = await redeem(user.id, "claude-code");
    await db
      .update(schema.connectionSetupsTable)
      .set({ deviceName: "work-laptop" })
      .where(eq(schema.connectionSetupsTable.id, setupId));
    await ConnectionSetupModel.mergeConnectResult({
      id: setupId,
      report: { disconnectedAt: "2026-12-14T10:00:00.000Z" },
    });
    // The sign-in stays with the app for the next connect.
    const clientId = "https://claude.ai/oauth/claude-code-client-metadata";
    await makeOAuthClient({ clientId });
    await OAuthRefreshTokenModel.create({
      tokenHash: crypto.randomUUID(),
      clientId,
      userId: user.id,
      scopes: ["mcp"],
      expiresAt: new Date(Date.now() + 60_000),
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/connected-clients",
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().clients).toEqual([
      {
        clientId: "claude-code",
        name: "Claude Code",
        lastConnectedAt: expect.any(String),
        deviceNames: ["work-laptop"],
        lastSeenAt: null,
        disconnectedAt: "2026-12-14T10:00:00.000Z",
      },
    ]);
  });

  test("a sign-in the program reported as needed is done once the gateway issued the agent a token since", async ({
    makeOAuthClient,
  }) => {
    const setupId = await redeem(user.id, "claude-code");
    await ConnectionSetupModel.mergeConnectResult({
      id: setupId,
      report: {
        signInHowTo: "Sign in to the gateway.",
        signIn: { state: "needed" },
        reportedAt: new Date(Date.now() - 60_000).toISOString(),
      },
    });
    expect((await listClients())[0]).toEqual(
      expect.objectContaining({
        signIn: { state: "needed", howTo: "Sign in to the gateway." },
      }),
    );

    const clientId = "https://claude.ai/oauth/claude-code-client-metadata";
    await makeOAuthClient({ clientId });
    const token = await OAuthRefreshTokenModel.create({
      tokenHash: crypto.randomUUID(),
      clientId,
      userId: user.id,
      scopes: ["mcp"],
      expiresAt: new Date(Date.now() + 60_000),
    });
    expect((await listClients())[0]).toEqual(
      expect.objectContaining({
        signIn: { state: "done", at: token.createdAt.toISOString() },
      }),
    );
  });

  // The page used to build the whole adoption report for one member: seven
  // statements, the heaviest scanning months of interactions.
  test("reads the page in three statements", async ({
    makeAgent,
    makeInteraction,
  }) => {
    await redeem(user.id, "codex");
    const gateway = await makeAgent({ organizationId });
    await makeInteraction(gateway.id, {
      userId: user.id,
      source: "api",
      externalAgentId: "openai_codex",
    });

    const query = vi.spyOn(PGlite.prototype, "query");
    try {
      await listClients();
      expect(query).toHaveBeenCalledTimes(3);
    } finally {
      query.mockRestore();
    }
  });

  async function listClients() {
    const response = await app.inject({
      method: "GET",
      url: "/api/connected-clients",
    });
    expect(response.statusCode).toBe(200);
    return response.json().clients as {
      clientId: string;
      lastConnectedAt: string;
      lastSeenAt: string | null;
      parts?: unknown[];
      signIn?: unknown;
    }[];
  }

  async function redeem(userId: string, clientId: "claude-code" | "codex") {
    const { setup, rawToken } = await ConnectionSetupModel.create({
      organizationId,
      userId,
      clientId,
      platform: "macos",
      baseUrl: "http://localhost:9000/v1",
      expiresAt: new Date(Date.now() + 60_000),
    });
    await ConnectionSetupModel.claimByToken({ rawToken });
    return setup.id;
  }
});
