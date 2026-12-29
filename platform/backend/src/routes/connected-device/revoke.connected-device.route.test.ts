import { and, eq } from "drizzle-orm";
import { vi } from "vitest";
import db, { schema } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import ArchestraCliGrantModel from "@/models/archestra-cli-grant";
import ConnectionSetupModel from "@/models/connection-setup";
import DesktopDeviceModel from "@/models/desktop-device";
import {
  authenticateArchestraCliConnectToken,
  revokeArchestraCliGrant,
} from "@/services/archestra-cli-grant";
import { desktopTunnelService } from "@/services/desktop-mcp/desktop-tunnel";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { connectTestDevice } from "@/test/desktop-mcp";
import type { User } from "@/types";
import {
  buildConnectedDeviceTestApp,
  signInTestApp,
  signInWithNoApp,
} from "./connected-device.test-helpers";

describe("DELETE /api/connected-devices/:id", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;

  beforeEach(async ({ makeUser, makeOrganization, makeMember }) => {
    user = await makeUser();
    organizationId = (await makeOrganization()).id;
    await makeMember(user.id, organizationId);
    app = await buildConnectedDeviceTestApp({ user, organizationId });
  });
  afterEach(async () => {
    await app.close();
  });

  const revoke = (id: string) =>
    app.inject({ method: "DELETE", url: `/api/connected-devices/${id}` });
  const list = async () =>
    (await app.inject({ method: "GET", url: "/api/connected-devices" })).json();

  test("ends everything the computer does: the app's sign-in, its agents and its device", async () => {
    const { grantId, connectToken } = await signInTestApp({
      organizationId,
      userId: user.id,
      deviceName: "work-laptop",
      agents: ["claude-code", "codex"],
    });
    const { device, deviceKey, tunnelId } = await connectTestDevice({
      organizationId,
      userId: user.id,
      name: "work-laptop",
    });

    const response = await revoke(grantId);

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ success: true });
    // The app's sign-in is refused from now on.
    await expect(
      authenticateArchestraCliConnectToken(connectToken),
    ).rejects.toMatchObject({ statusCode: 401 });
    // So is each agent's setup.
    const setups = await ConnectionSetupModel.findByGrantId(grantId);
    expect(setups).toHaveLength(2);
    expect(setups.every((setup) => setup.revokedAt !== null)).toBe(true);
    // And the key of its MCP servers and session uploads.
    expect(await DesktopDeviceModel.findById(device.id)).toBeNull();
    await expect(
      desktopTunnelService.authenticate({ tunnelId, deviceKey }),
    ).rejects.toMatchObject({ statusCode: 401 });
    expect(await list()).toEqual([]);

    await vi.waitFor(async () => {
      const rows = await db
        .select()
        .from(schema.auditLogsTable)
        .where(
          and(
            eq(schema.auditLogsTable.resourceId, grantId),
            eq(schema.auditLogsTable.outcome, "success"),
          ),
        );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        action: "desktopDevice.deleted",
        resourceType: "desktopDevice",
        before: {
          id: grantId,
          name: "work-laptop",
          platform: "macos",
          userId: user.id,
          agents: ["claude-code", "codex"],
        },
        after: null,
      });
      expect(JSON.stringify(rows)).not.toContain(deviceKey);
      expect(JSON.stringify(rows)).not.toContain(connectToken);
    });
  });

  test("a revoke that fails half way changes nothing, and the computer can be revoked again", async () => {
    const { grantId, connectToken } = await signInTestApp({
      organizationId,
      userId: user.id,
      deviceName: "work-laptop",
    });
    const { device } = await connectTestDevice({
      organizationId,
      userId: user.id,
      name: "work-laptop",
    });
    const failing = vi
      .spyOn(DesktopDeviceModel, "deleteForUser")
      .mockRejectedValueOnce(new Error("connection lost"));

    expect((await revoke(grantId)).statusCode).toBe(500);
    failing.mockRestore();
    // The sign-in and the device are both still there.
    await expect(
      authenticateArchestraCliConnectToken(connectToken),
    ).resolves.toBeTruthy();
    expect(await DesktopDeviceModel.findById(device.id)).not.toBeNull();
    expect(await list()).toMatchObject([{ id: grantId }]);

    expect((await revoke(grantId)).statusCode).toBe(200);
    expect(await DesktopDeviceModel.findById(device.id)).toBeNull();
    expect(await list()).toEqual([]);
  });

  test("leaves the user's other computers signed in", async () => {
    const laptop = await signInTestApp({
      organizationId,
      userId: user.id,
      deviceName: "work-laptop",
    });
    const desktop = await signInTestApp({
      organizationId,
      userId: user.id,
      deviceName: "home-desktop",
      platform: "linux",
    });
    // The other computer's device: not the revoked computer's to take down.
    const { device } = await connectTestDevice({
      organizationId,
      userId: user.id,
      name: "home-desktop",
    });
    await db
      .update(schema.desktopDevicesTable)
      .set({ platform: "linux" })
      .where(eq(schema.desktopDevicesTable.id, device.id));

    expect((await revoke(laptop.grantId)).statusCode).toBe(200);

    await expect(
      authenticateArchestraCliConnectToken(desktop.connectToken),
    ).resolves.toMatchObject({ grantId: desktop.grantId });
    expect(await DesktopDeviceModel.findById(device.id)).not.toBeNull();
    expect(await list()).toEqual([
      expect.objectContaining({ id: desktop.grantId, name: "home-desktop" }),
    ]);
  });

  test("revokes a computer with nothing set up: its sign-in and its device", async () => {
    const { grantId, connectToken } = await signInWithNoApp({
      organizationId,
      userId: user.id,
      deviceName: "old-mini",
    });

    expect((await revoke(grantId)).statusCode).toBe(200);

    expect(await DesktopDeviceModel.findByUserId(user.id)).toBeNull();
    expect(await ArchestraCliGrantModel.findByGrantId(grantId)).toBeNull();
    await expect(
      authenticateArchestraCliConnectToken(connectToken),
    ).rejects.toMatchObject({ statusCode: 401 });
    expect(await list()).toEqual([]);
    // The audit row says which computer it was, with no setup to name it.
    await vi.waitFor(async () => {
      const rows = await db
        .select()
        .from(schema.auditLogsTable)
        .where(
          and(
            eq(schema.auditLogsTable.resourceId, grantId),
            eq(schema.auditLogsTable.outcome, "success"),
          ),
        );
      expect(rows).toHaveLength(1);
      expect(rows[0]?.before).toMatchObject({
        id: grantId,
        name: "old-mini",
        userId: user.id,
        agents: [],
      });
    });
  });

  test("ends the gateway sign-ins of the computer's agents that no other computer has", async ({
    makeOAuthClient,
    makeOAuthAccessToken,
  }) => {
    const codexSignIn = async (login: string) => {
      const { clientId } = await makeOAuthClient({
        clientId: `https://chatgpt.com/oauth/codex/${login}/client.json`,
        name: "Codex",
      });
      await makeOAuthAccessToken(clientId, user.id);
      return clientId;
    };
    const tokensOf = async (clientId: string) =>
      db
        .select()
        .from(schema.oauthAccessTokensTable)
        .where(
          and(
            eq(schema.oauthAccessTokensTable.clientId, clientId),
            eq(schema.oauthAccessTokensTable.userId, user.id),
          ),
        );
    const laptop = await signInTestApp({
      organizationId,
      userId: user.id,
      deviceName: "work-laptop",
      agents: ["codex"],
    });
    const desktop = await signInTestApp({
      organizationId,
      userId: user.id,
      deviceName: "home-desktop",
      agents: ["codex"],
    });
    const first = await codexSignIn("a1b2c3");

    // Codex is still on home-desktop: its sign-in stays.
    expect((await revoke(laptop.grantId)).statusCode).toBe(200);
    expect(await tokensOf(first)).toHaveLength(1);

    // The last computer with Codex: its sign-in ends with it.
    const second = await codexSignIn("d4e5f6");
    expect((await revoke(desktop.grantId)).statusCode).toBe(200);
    expect(await tokensOf(first)).toEqual([]);
    expect(await tokensOf(second)).toEqual([]);
  });

  test("keeps an agent's gateway sign-in for a computer of another organization, and claude.ai's hosted connector", async ({
    makeOAuthClient,
    makeOAuthAccessToken,
    makeOrganization,
    makeMember,
  }) => {
    const signIn = async (clientId: string, name: string) => {
      await makeOAuthClient({ clientId, name });
      await makeOAuthAccessToken(clientId, user.id);
      return clientId;
    };
    const tokenCount = async (clientId: string) =>
      (
        await db
          .select()
          .from(schema.oauthAccessTokensTable)
          .where(eq(schema.oauthAccessTokensTable.clientId, clientId))
      ).length;
    const laptop = await signInTestApp({
      organizationId,
      userId: user.id,
      deviceName: "work-laptop",
      agents: ["codex"],
    });
    // Codex on a computer of the user's other organization.
    const other = await makeOrganization();
    await makeMember(user.id, other.id);
    await signInTestApp({
      organizationId: other.id,
      userId: user.id,
      deviceName: "home-desktop",
      agents: ["codex"],
    });
    const codex = await signIn(
      "https://chatgpt.com/oauth/codex/a1b2c3/client.json",
      "Codex",
    );
    // A Claude Desktop setup on the laptop, and claude.ai's web connector.
    await db
      .update(schema.connectionSetupsTable)
      .set({ clientId: "claude-desktop" })
      .where(eq(schema.connectionSetupsTable.oauthGrantId, laptop.grantId));
    const hosted = await signIn(
      "https://claude.ai/oauth/mcp-oauth-client-metadata",
      "Claude",
    );

    expect((await revoke(laptop.grantId)).statusCode).toBe(200);
    expect(await tokenCount(codex)).toBe(1);
    expect(await tokenCount(hosted)).toBe(1);
  });

  // `archestra logout` and a replayed refresh token end the sign-in the
  // same way, not through the page.
  test("the app signing out ends its agents' gateway sign-ins too, ChatGPT's as Codex's", async ({
    makeOAuthClient,
    makeOAuthAccessToken,
  }) => {
    const laptop = await signInTestApp({
      organizationId,
      userId: user.id,
      deviceName: "work-laptop",
      agents: ["codex"],
    });
    // The app connected ChatGPT there: it signs in as Codex.
    await db
      .update(schema.connectionSetupsTable)
      .set({ clientId: "chatgpt" })
      .where(eq(schema.connectionSetupsTable.oauthGrantId, laptop.grantId));
    const { clientId } = await makeOAuthClient({
      clientId: "https://chatgpt.com/oauth/codex/a1b2c3/client.json",
      name: "Codex",
    });
    await makeOAuthAccessToken(clientId, user.id);

    await revokeArchestraCliGrant(laptop.grantId);

    expect(
      await db
        .select()
        .from(schema.oauthAccessTokensTable)
        .where(eq(schema.oauthAccessTokensTable.clientId, clientId)),
    ).toEqual([]);
  });

  test("unlinks a device that has no sign-in of the app", async () => {
    const { device, deviceKey, tunnelId } = await connectTestDevice({
      organizationId,
      userId: user.id,
      name: "old-mini",
    });

    expect((await revoke(device.id)).statusCode).toBe(200);

    expect(await DesktopDeviceModel.findById(device.id)).toBeNull();
    await expect(
      desktopTunnelService.authenticate({ tunnelId, deviceKey }),
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  test("does not revoke another user's computer", async ({
    makeUser,
    makeMember,
  }) => {
    const other = await makeUser();
    await makeMember(other.id, organizationId);
    const theirs = await signInTestApp({
      organizationId,
      userId: other.id,
      deviceName: "their-laptop",
    });
    const theirDevice = await connectTestDevice({
      organizationId,
      userId: other.id,
      name: "their-laptop",
    });

    expect((await revoke(theirs.grantId)).statusCode).toBe(404);
    expect((await revoke(theirDevice.device.id)).statusCode).toBe(404);

    await expect(
      authenticateArchestraCliConnectToken(theirs.connectToken),
    ).resolves.toMatchObject({ grantId: theirs.grantId });
    expect(
      await DesktopDeviceModel.findById(theirDevice.device.id),
    ).not.toBeNull();
  });
});
