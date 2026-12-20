import type { FastifyInstanceWithZod } from "@/fastify-instance";
import ConnectionSetupModel from "@/models/connection-setup";
import {
  authenticateArchestraCliConnectToken,
  issueArchestraCliGrantForSetups,
  revokeArchestraCliGrant,
} from "@/services/archestra-cli-grant";
import { desktopTunnelService } from "@/services/desktop-mcp/desktop-tunnel";
import { sessionUploadService } from "@/services/session-upload";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import type { User } from "@/types";
import { buildDesktopDeviceTestApp } from "./desktop-device.test-helpers";

describe("POST /api/desktop-devices/grant", () => {
  setupTestCacheManager();
  let app: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;

  beforeEach(async ({ makeUser, makeOrganization, makeMember }) => {
    user = await makeUser();
    organizationId = (await makeOrganization()).id;
    await makeMember(user.id, organizationId);
    app = await buildDesktopDeviceTestApp({ user, organizationId });
  });
  afterEach(async () => {
    await app.close();
  });

  /** A connect token of a CLI grant of the user. */
  async function connectToken() {
    const { setup } = await ConnectionSetupModel.create({
      organizationId,
      userId: user.id,
      clientId: "claude-code",
      platform: "macos",
      baseUrl: "http://localhost:3000/v1",
      expiresAt: new Date(Date.now() + 600_000),
    });
    return (await issueArchestraCliGrantForSetups([setup])).access_token;
  }

  function register(token: string, deviceName = "MBP-0142") {
    return app.inject({
      method: "POST",
      url: "/api/desktop-devices/grant",
      payload: { token, deviceName, platform: "macos" },
    });
  }

  test("the grant registers the device with no approval, for the bridge and the uploads", async () => {
    const response = await register(await connectToken());
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    const { deviceKey, tunnelId } = response.json<{
      deviceKey: string;
      tunnelId: string;
    }>();
    // The key works where an approved sign-in's does: the tunnel and the
    // session uploads, for this user and organization.
    const device = await desktopTunnelService.authenticate({
      tunnelId,
      deviceKey,
    });
    expect(device).toMatchObject({
      userId: user.id,
      organizationId,
      name: "MBP-0142",
      platform: "macos",
    });
    const caller = await sessionUploadService.caller(`Bearer ${deviceKey}`);
    expect(caller.owner).toEqual({ organizationId, userId: user.id });
    expect(caller.desktopDeviceId).toBe(device.id);

    // A second registration replaces the device: the first key stops.
    const again = await register(await connectToken(), "MBP-0143");
    expect(again.statusCode).toBe(200);
    await expect(
      desktopTunnelService.authenticate({ tunnelId, deviceKey }),
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  test("without a key, the connect tokens of the grant authenticate the device: one credential", async () => {
    const token = await connectToken();
    const response = await app.inject({
      method: "POST",
      url: "/api/desktop-devices/grant",
      payload: {
        token,
        deviceName: "MBP-0142",
        platform: "macos",
        withoutKey: true,
      },
    });
    expect(response.statusCode, response.body).toBe(200);
    const body = response.json<{ deviceKey?: string; tunnelId: string }>();
    expect(body.deviceKey).toBeUndefined();
    // The tunnel and the session uploads take the grant's connect token.
    const device = await desktopTunnelService.authenticate({
      tunnelId: body.tunnelId,
      deviceKey: token,
    });
    expect(device).toMatchObject({ userId: user.id, organizationId });
    const caller = await sessionUploadService.caller(`Bearer ${token}`);
    expect(caller.desktopDeviceId).toBe(device.id);
    // Another person's tunnel is not this token's.
    await expect(
      desktopTunnelService.authenticate({
        tunnelId: desktopTunnelService.tunnelIdForDevice(crypto.randomUUID()),
        deviceKey: token,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });
    // A token of another grant of the same person (another computer) is
    // not the device's: the device is bound to the grant that registered it.
    const other = await connectToken();
    await expect(
      sessionUploadService.caller(`Bearer ${other}`),
    ).rejects.toMatchObject({ statusCode: 401 });
    // The grant revoked (the Connect page's Revoke): the device stops too.
    const subject = await authenticateArchestraCliConnectToken(token);
    await revokeArchestraCliGrant(subject.grantId);
    await expect(
      desktopTunnelService.authenticate({
        tunnelId: body.tunnelId,
        deviceKey: token,
      }),
    ).rejects.toMatchObject({ statusCode: 401 });
    await expect(
      sessionUploadService.caller(`Bearer ${token}`),
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  test("a grant token does not authenticate a device that has a key", async () => {
    const token = await connectToken();
    const response = await register(token);
    expect(response.statusCode).toBe(200);
    const { tunnelId } = response.json<{ tunnelId: string }>();
    await expect(
      desktopTunnelService.authenticate({ tunnelId, deviceKey: token }),
    ).rejects.toMatchObject({ statusCode: 401 });
    await expect(
      sessionUploadService.caller(`Bearer ${token}`),
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  test("a token that is no connect token of a grant registers nothing", async () => {
    for (const token of ["cli_at_not-a-token", "archestra_dev_abc"]) {
      const response = await register(token);
      expect(response.statusCode).toBe(401);
    }
  });
});
