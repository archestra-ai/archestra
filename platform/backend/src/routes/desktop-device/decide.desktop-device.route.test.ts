import { and, eq } from "drizzle-orm";
import { vi } from "vitest";
import db, { schema } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import DesktopDeviceModel from "@/models/desktop-device";
import {
  DESKTOP_DEVICE_KEY_PREFIX,
  desktopTunnelService,
} from "@/services/desktop-mcp/desktop-tunnel";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { loopbackProgram } from "@/test/loopback-program";
import type { User } from "@/types";
import { buildDesktopDeviceTestApp } from "./desktop-device.test-helpers";

describe("POST /api/desktop-devices/sign-in/:id/decision", () => {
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

  async function start(
    deviceName = "MBP-0142",
    platform: "macos" | "windows" | "linux" = "macos",
  ) {
    const program = loopbackProgram();
    const response = await app.inject({
      method: "POST",
      url: "/api/desktop-devices/sign-in",
      payload: { deviceName, platform, ...program.startFields },
    });
    expect(response.statusCode).toBe(200);
    return {
      ...response.json<{
        id: string;
        exchangeKey: string;
        verificationPath: string;
      }>(),
      program,
    };
  }

  function decide(id: string, decision: "approve" | "deny") {
    return app.inject({
      method: "POST",
      url: `/api/desktop-devices/sign-in/${id}/decision`,
      payload: { decision },
    });
  }

  /** The tunnel client's exchange of the code the browser brought it. */
  function exchange(
    signIn: Awaited<ReturnType<typeof start>>,
    decision: { json(): { redirectTo: string } },
  ) {
    return app.inject({
      method: "POST",
      url: "/api/desktop-devices/sign-in/token",
      payload: signIn.program.tokenBody(
        decision.json().redirectTo,
        signIn.exchangeKey,
      ),
    });
  }

  test("a Windows or Linux computer signs in with the platform that the tunnel client sends", async () => {
    // The tunnel client sends Rust's std::env::consts::OS.
    for (const [deviceName, platform] of [
      ["LAB-PC-07", "windows"],
      ["build-box", "linux"],
    ] as const) {
      const signIn = await start(deviceName, platform);
      const details = await app.inject({
        url: `/api/desktop-devices/sign-in/${signIn.id}`,
      });
      expect(details.json()).toMatchObject({ deviceName, platform });

      expect((await decide(signIn.id, "approve")).statusCode).toBe(200);
      expect(await DesktopDeviceModel.findByUserId(user.id)).toMatchObject({
        name: deviceName,
        platform,
      });
    }
  });

  test("an approved sign-in registers the device and gives the tunnel client a working key", async () => {
    const signIn = await start();
    expect(signIn.verificationPath).toBe(
      `/devices/approve?request=${signIn.id}`,
    );

    // The approval page shows the computer, with no code and no secret.
    const details = await app.inject({
      url: `/api/desktop-devices/sign-in/${signIn.id}`,
    });
    expect(details.json()).toEqual({
      deviceName: "MBP-0142",
      platform: "macos",
      expiresAt: expect.any(String),
    });
    expect(details.body).not.toContain(signIn.exchangeKey);

    const approved = await decide(signIn.id, "approve");

    expect(approved.statusCode).toBe(200);
    expect(approved.json()).toEqual({
      status: "approved",
      redirectTo: expect.stringMatching(
        /^http:\/\/127\.0\.0\.1:43123\/callback\?code=/,
      ),
    });
    const device = await DesktopDeviceModel.findByUserId(user.id);
    expect(device).toMatchObject({ name: "MBP-0142", organizationId });
    const tunnelId = desktopTunnelService.tunnelIdForDevice(device?.id ?? "");
    const exchanged = await exchange(signIn, approved);
    expect(exchanged.statusCode).toBe(200);
    const { deviceKey } = exchanged.json<{ deviceKey: string }>();
    expect(exchanged.json()).toEqual({ deviceKey, tunnelId });
    expect(deviceKey.startsWith(DESKTOP_DEVICE_KEY_PREFIX)).toBe(true);
    await expect(
      desktopTunnelService.authenticate({ tunnelId, deviceKey }),
    ).resolves.toMatchObject({ id: device?.id });
    // The code works once.
    expect((await exchange(signIn, approved)).statusCode).toBe(400);
    // The exchange key alone is no device key.
    await expect(
      desktopTunnelService.authenticate({
        tunnelId,
        deviceKey: `${DESKTOP_DEVICE_KEY_PREFIX}${signIn.exchangeKey}`,
      }),
    ).rejects.toMatchObject({ statusCode: 401 });
    // An answered request cannot be answered again.
    expect((await decide(signIn.id, "approve")).statusCode).toBe(410);

    const code = signIn.program.callback(approved.json().redirectTo).code;
    await vi.waitFor(async () => {
      const rows = await db
        .select()
        .from(schema.auditLogsTable)
        .where(
          and(
            eq(schema.auditLogsTable.resourceId, signIn.id),
            eq(schema.auditLogsTable.outcome, "success"),
          ),
        );
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({
        action: "desktopDeviceSignIn.updated",
        before: { status: "pending" },
        after: { status: "approved", deviceName: "MBP-0142" },
      });
      for (const secret of [deviceKey, signIn.exchangeKey, code ?? ""]) {
        expect(JSON.stringify(rows)).not.toContain(secret);
      }
    });
  });

  test("a wrong verifier gets no device key", async () => {
    const signIn = await start();
    const approved = await decide(signIn.id, "approve");
    const body = signIn.program.tokenBody(
      approved.json().redirectTo,
      signIn.exchangeKey,
    );
    const wrong = await app.inject({
      method: "POST",
      url: "/api/desktop-devices/sign-in/token",
      payload: { ...body, codeVerifier: loopbackProgram().codeVerifier },
    });
    expect(wrong.statusCode).toBe(400);
    expect((await exchange(signIn, approved)).statusCode).toBe(400);
  });

  test("a denied sign-in registers nothing and takes no code to the tunnel client", async () => {
    const signIn = await start();

    const denied = await decide(signIn.id, "deny");

    expect(denied.json().status).toBe("denied");
    expect(signIn.program.callback(denied.json().redirectTo)).toEqual({
      code: undefined,
      error: "access_denied",
    });
    expect(await DesktopDeviceModel.findByUserId(user.id)).toBeNull();
  });

  test("a second approved sign-in replaces the user's first device", async () => {
    const first = await start("Old laptop");
    const firstKey = (
      await exchange(first, await decide(first.id, "approve"))
    ).json<{ deviceKey: string }>().deviceKey;
    const firstDevice = await DesktopDeviceModel.findByUserId(user.id);
    const second = await start("New laptop");

    await decide(second.id, "approve");

    const device = await DesktopDeviceModel.findByUserId(user.id);
    expect(device?.name).toBe("New laptop");
    await expect(
      desktopTunnelService.authenticate({
        tunnelId: desktopTunnelService.tunnelIdForDevice(firstDevice?.id ?? ""),
        deviceKey: firstKey,
      }),
    ).rejects.toMatchObject({ statusCode: 401 });
  });

  test("a start needs a loopback redirect", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/desktop-devices/sign-in",
      payload: {
        deviceName: "MBP-0142",
        platform: "macos",
        ...loopbackProgram().startFields,
        redirectUri: "https://attacker.example/callback",
      },
    });
    expect(response.statusCode).toBe(400);
  });

  test("an unknown code is refused, and an unknown request is gone", async () => {
    const unknownRequest = "a".repeat(48);
    const program = loopbackProgram();
    expect(
      (
        await app.inject({
          method: "POST",
          url: "/api/desktop-devices/sign-in/token",
          payload: {
            code: "A".repeat(43),
            codeVerifier: program.codeVerifier,
            exchangeKey: "B".repeat(43),
          },
        })
      ).statusCode,
    ).toBe(400);
    expect((await decide(unknownRequest, "approve")).statusCode).toBe(410);
    expect(
      (
        await app.inject({
          url: `/api/desktop-devices/sign-in/${unknownRequest}`,
        })
      ).statusCode,
    ).toBe(410);
  });
});
