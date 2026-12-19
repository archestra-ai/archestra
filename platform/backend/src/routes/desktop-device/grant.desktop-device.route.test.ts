import {
  ARCHESTRA_CLI_OAUTH_CLIENT_ID,
  DESKTOP_DEVICE_OAUTH_SCOPE,
  OAUTH_TOKEN_TYPE,
} from "@archestra/shared";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import {
  authenticateArchestraCliConnectToken,
  exchangeArchestraCliToken,
  issueArchestraCliGrant,
  revokeArchestraCliGrant,
} from "@/services/archestra-cli-grant";
import { desktopTunnelService } from "@/services/desktop-mcp/desktop-tunnel";
import { sessionUploadService } from "@/services/session-upload";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { deviceTokenOf } from "@/test/desktop-mcp";
import type { User } from "@/types";
import { buildDesktopDeviceTestApp } from "./desktop-device.test-helpers";

// The device of a computer comes from the sign-in of its `archestra` program
// (its CLI grant): registering needs no approval, and the device is then
// known by short-lived `device` tokens of the grant.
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

  /** A connect token of a new CLI grant of the user, with nothing set up. */
  async function connectToken() {
    return (
      await issueArchestraCliGrant({
        userId: user.id,
        organizationId,
        deviceName: "MBP-0142",
        platform: "macos",
        setups: [],
      })
    ).access_token;
  }

  function register(token: string, deviceName = "MBP-0142") {
    return app.inject({
      method: "POST",
      url: "/api/desktop-devices/grant",
      payload: { token, deviceName, platform: "macos" },
    });
  }

  function exchange(subjectToken: string, scope = DESKTOP_DEVICE_OAUTH_SCOPE) {
    return exchangeArchestraCliToken({
      clientId: ARCHESTRA_CLI_OAUTH_CLIENT_ID,
      subjectToken,
      subjectTokenType: OAUTH_TOKEN_TYPE.AccessToken,
      scope,
      tokenEndpointOrigin: "http://localhost:3000",
    });
  }

  test("the grant registers the device with no approval; its device tokens open the tunnel and the uploads", async () => {
    const token = await connectToken();
    const response = await register(token);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    expect(response.json()).toEqual({ tunnelId: expect.any(String) });
    const { tunnelId } = response.json<{ tunnelId: string }>();

    const exchanged = await exchange(token);
    expect(exchanged).toMatchObject({
      ok: true,
      body: { scope: "device", token_type: "Bearer", expires_in: 900 },
    });
    const deviceToken = exchanged.ok ? exchanged.body.access_token : "";
    const device = await desktopTunnelService.authenticate({
      tunnelId,
      token: deviceToken,
    });
    expect(device).toMatchObject({
      userId: user.id,
      organizationId,
      name: "MBP-0142",
      platform: "macos",
    });
    const caller = await sessionUploadService.caller(`Bearer ${deviceToken}`);
    expect(caller.owner).toEqual({ organizationId, userId: user.id });
    expect(caller.desktopDeviceId).toBe(device.id);
    // No other token of the grant opens them.
    await expect(
      desktopTunnelService.authenticate({ tunnelId, token }),
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  test("a grant with no device gets no device token", async () => {
    expect(await exchange(await connectToken())).toMatchObject({
      ok: false,
      statusCode: 400,
      body: { error: "invalid_target" },
    });
  });

  test("a second registration replaces the device: the first one's tokens stop", async () => {
    const first = await connectToken();
    const { tunnelId } = (await register(first)).json<{ tunnelId: string }>();
    const firstDeviceToken = await deviceTokenOf(first);

    const second = await connectToken();
    expect((await register(second, "MBP-0143")).statusCode).toBe(200);

    await expect(
      desktopTunnelService.authenticate({ tunnelId, token: firstDeviceToken }),
    ).rejects.toMatchObject({ statusCode: 401 });
    // The first grant has no device now.
    expect(await exchange(first)).toMatchObject({ ok: false });
  });

  test("revoking the grant ends its device and its device tokens", async () => {
    const token = await connectToken();
    const { tunnelId } = (await register(token)).json<{ tunnelId: string }>();
    const deviceToken = await deviceTokenOf(token);
    const { grantId } = await authenticateArchestraCliConnectToken(token);

    await revokeArchestraCliGrant(grantId);

    await expect(
      desktopTunnelService.authenticate({ tunnelId, token: deviceToken }),
    ).rejects.toMatchObject({ statusCode: 401 });
    await expect(
      sessionUploadService.caller(`Bearer ${deviceToken}`),
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  test("a token that is no connect token of a grant registers nothing", async () => {
    for (const token of ["cli_at_not-a-token", "archestra_dev_abc"]) {
      const response = await register(token);
      expect(response.statusCode).toBe(401);
    }
  });
});
