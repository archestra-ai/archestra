import { eq } from "drizzle-orm";
import { vi } from "vitest";
import db, { schema, withDbTransaction } from "@/database";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import { OAuthRefreshTokenModel } from "@/models";
import ConnectionSetupModel from "@/models/connection-setup";
import SkillMarketplaceCredentialModel from "@/models/skill-marketplace-credential";
import SkillShareLinkModel from "@/models/skill-share-link";
import { mintRevokeToken, sha256Hex } from "@/services/connect-tickets";
import { listConnectedClients } from "@/services/connected-client";
import { marketplaceMaterializer } from "@/skills/marketplace";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { readConnectionSetupResult, type User } from "@/types";
import routes from "./client-connection.routes";

setupTestCacheManager();

/**
 * The program's report that it took a setup off its computer and kept it to
 * connect again. The reports of a connect are in the batch tests.
 */
describe("POST /api/client-connections/result: disconnected on this computer", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;
  beforeEach(async ({ makeUser, makeOrganization, makeMember }) => {
    user = await makeUser();
    organizationId = (await makeOrganization()).id;
    await makeMember(user.id, organizationId);
    // The program's calls have no session.
    app = createFastifyInstance();
    registerAuditLogHook(app);
    await app.register(routes);
  });
  afterEach(async () => {
    await app.close();
  });

  test("keeps the setup, its token, its skills and the gateway sign-in, and the list shows it as not connected", async ({
    makeSkill,
    makeOAuthClient,
    makeOAuthAccessToken,
  }) => {
    const skill = await makeSkill(organizationId, { authorId: user.id });
    const setup = await redeemed({ includeSkills: true, skillIds: [skill.id] });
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
    // Claude Code's sign-in to the MCP gateway, as the gateway issued it.
    const oauthClientId = "https://claude.ai/oauth/claude-code-client-metadata";
    await makeOAuthClient({ clientId: oauthClientId });
    const access = await makeOAuthAccessToken(oauthClientId, user.id);
    const refreshToken = await OAuthRefreshTokenModel.create({
      tokenHash: crypto.randomUUID(),
      clientId: oauthClientId,
      userId: user.id,
      scopes: ["mcp"],
      expiresAt: new Date(Date.now() + 60_000),
    });
    const parts = [{ part: "tools", label: "Tools", state: "done" }];
    expect((await report(setup.token, "applied", { parts })).statusCode).toBe(
      204,
    );
    const drop = vi.spyOn(marketplaceMaterializer.get(), "revoke");

    const response = await report(setup.token, "disconnected");
    expect(response.statusCode, response.body).toBe(204);

    const row = await ConnectionSetupModel.findById(setup.id);
    expect(row?.revokedAt).toBeNull();
    expect(row?.revokeTokenHash).toBe(sha256Hex(setup.token));
    expect(row?.skillShareLinkId).toBe(link.id);
    expect(readConnectionSetupResult(row?.connectResult)).toEqual({
      parts,
      reportedAt: expect.any(String),
      disconnectedAt: expect.any(String),
    });
    expect(await credentialsOf(setup.id)).toHaveLength(1);
    expect((await SkillShareLinkModel.findById(link.id))?.revokedAt).toBeNull();
    expect(drop).not.toHaveBeenCalled();
    drop.mockRestore();
    // Nothing ends the sign-in: the app uses it again when it comes back.
    expect(
      await db
        .select()
        .from(schema.oauthAccessTokensTable)
        .where(eq(schema.oauthAccessTokensTable.id, access.id)),
    ).toHaveLength(1);
    expect(
      await db
        .select()
        .from(schema.oauthRefreshTokensTable)
        .where(eq(schema.oauthRefreshTokensTable.id, refreshToken.id)),
    ).toHaveLength(1);

    // Signed in to the gateway or not, the client is not connected.
    const {
      clients: [client],
    } = await listConnectedClients({
      organizationId,
      userId: user.id,
    });
    expect(client).toMatchObject({
      clientId: "claude-code",
      deviceNames: ["work-laptop"],
      disconnectedAt: expect.any(String),
    });

    // No user, so no audit row, as for every result.
    expect(
      await db
        .select()
        .from(schema.auditLogsTable)
        .where(eq(schema.auditLogsTable.organizationId, organizationId)),
    ).toEqual([]);
  });

  test("an applied result connects it again, with details or without", async () => {
    const setup = await redeemed();
    expect((await report(setup.token, "disconnected")).statusCode).toBe(204);
    // A program of before reports no parts: the setup is connected all the same.
    expect((await report(setup.token, "applied")).statusCode).toBe(204);
    expect(await storedResult(setup.id)).toBeNull();

    expect((await report(setup.token, "disconnected")).statusCode).toBe(204);
    const signIn = { state: "needed" };
    expect((await report(setup.token, "applied", { signIn })).statusCode).toBe(
      204,
    );
    expect(await storedResult(setup.id)).toEqual({
      signIn,
      reportedAt: expect.any(String),
    });
    const {
      clients: [client],
    } = await listConnectedClients({
      organizationId,
      userId: user.id,
    });
    expect(client).not.toHaveProperty("disconnectedAt");
  });

  test("a second report keeps the setup disconnected; a failed one still revokes", async () => {
    const setup = await redeemed();
    expect((await report(setup.token, "disconnected")).statusCode).toBe(204);
    expect((await report(setup.token, "disconnected")).statusCode).toBe(204);
    expect(await storedResult(setup.id)).toEqual({
      disconnectedAt: expect.any(String),
    });
    expect((await report(setup.token, "failed")).statusCode).toBe(204);
    expect(
      (await ConnectionSetupModel.findById(setup.id))?.revokedAt,
    ).not.toBeNull();
  });

  test("an unknown token is not found, and an outcome it does not know is refused", async () => {
    expect(
      (await report(`archestra_cst_${"C".repeat(43)}`, "disconnected"))
        .statusCode,
    ).toBe(404);
    const setup = await redeemed();
    expect((await report(setup.token, "paused")).statusCode).toBe(400);
    expect(await storedResult(setup.id)).toBeNull();
  });

  function report(
    token: string,
    outcome: string,
    details: Record<string, unknown> = {},
  ) {
    return app.inject({
      method: "POST",
      url: "/api/client-connections/result",
      payload: { token, outcome, ...details },
    });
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
    await ConnectionSetupModel.claimByToken({ rawToken });
    const { token, hash } = mintRevokeToken();
    await withDbTransaction(async (tx) => {
      await ConnectionSetupModel.setRevokeTokenHash({
        id: setup.id,
        revokeTokenHash: hash,
        tx,
      });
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
    return { id: setup.id, token };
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
