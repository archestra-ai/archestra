import { vi } from "vitest";
import db, { schema } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import DesktopDeviceModel from "@/models/desktop-device";
import { desktopTunnelService } from "@/services/desktop-mcp/desktop-tunnel";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { loopbackProgram } from "@/test/loopback-program";
import type { User } from "@/types";
import { buildDesktopDeviceTestApp } from "./desktop-device.test-helpers";

describe("setup codes: a command copied from Archestra signs its device in", () => {
  setupTestCacheManager();
  let app: FastifyInstanceWithZod;
  let otherApp: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;

  beforeEach(async ({ makeUser, makeOrganization, makeMember }) => {
    user = await makeUser();
    organizationId = (await makeOrganization()).id;
    await makeMember(user.id, organizationId);
    app = await buildDesktopDeviceTestApp({ user, organizationId });
    const other = await makeUser();
    await makeMember(other.id, organizationId);
    otherApp = await buildDesktopDeviceTestApp({ user: other, organizationId });
  });
  afterEach(async () => {
    await app.close();
    await otherApp.close();
  });

  async function setupCode(on = app) {
    const response = await on.inject({
      method: "POST",
      url: "/api/desktop-devices/setup-codes",
    });
    expect(response.statusCode).toBe(200);
    return response.json<{ setupCode: string; expiresAt: string }>().setupCode;
  }

  function start(params: { setupCode?: string; deviceName?: string }) {
    return app.inject({
      method: "POST",
      url: "/api/desktop-devices/sign-in",
      payload: {
        deviceName: params.deviceName ?? "MBP-0142",
        platform: "macos",
        ...loopbackProgram().startFields,
        ...(params.setupCode ? { setupCode: params.setupCode } : {}),
      },
    });
  }

  async function linked(code: string, on = app) {
    const response = await on.inject({
      url: `/api/desktop-devices/setup-codes/${code}/sign-in`,
    });
    expect(response.statusCode).toBe(200);
    return response.json<{ deviceName: string; platform: string } | null>();
  }

  test("the command's setup code signs the device in at once, and the dialog shows it linked", async () => {
    const code = await setupCode();
    expect(code).toMatch(/^[A-Za-z0-9_-]{22}$/);
    // Before the command runs, no device is linked.
    expect(await linked(code)).toBeNull();

    const signIn = await start({ setupCode: code });
    expect(signIn.statusCode).toBe(200);
    expect(signIn.headers["cache-control"]).toBe("no-store");
    const { approved } = signIn.json<{
      approved: { deviceKey: string; tunnelId: string };
    }>();
    const device = await DesktopDeviceModel.findByUserId(user.id);
    expect(device).toMatchObject({ name: "MBP-0142", organizationId });
    expect(approved.tunnelId).toBe(
      desktopTunnelService.tunnelIdForDevice(device?.id ?? ""),
    );
    await expect(
      desktopTunnelService.authenticate(approved),
    ).resolves.toMatchObject({ id: device?.id });

    expect(await linked(code)).toEqual({
      deviceName: "MBP-0142",
      platform: "macos",
    });
  });

  test("a setup code works once", async () => {
    const code = await setupCode();
    expect(
      (await start({ setupCode: code, deviceName: "first" })).statusCode,
    ).toBe(200);
    const again = await start({ setupCode: code, deviceName: "second" });
    expect(again.statusCode).toBe(410);
    expect(again.json().error.message).toBe(
      "This setup command expired. Copy a new one from Archestra.",
    );
    expect((await DesktopDeviceModel.findByUserId(user.id))?.name).toBe(
      "first",
    );
    expect(await linked(code)).toMatchObject({ deviceName: "first" });
  });

  test("only the user who got the code sees the linked device", async () => {
    const code = await setupCode();
    await start({ setupCode: code });

    expect(await linked(code, otherApp)).toBeNull();
    expect(await linked(code)).not.toBeNull();
  });

  test("an unknown or expired code is refused, with no browser fallback", async () => {
    expect((await start({ setupCode: "A".repeat(22) })).statusCode).toBe(410);
    const code = await setupCode();
    const now = Date.now();
    const spy = vi.spyOn(Date, "now").mockReturnValue(now + 30 * 60_000 + 1);
    try {
      expect((await start({ setupCode: code })).statusCode).toBe(410);
    } finally {
      spy.mockRestore();
    }
    expect(await DesktopDeviceModel.findByUserId(user.id)).toBeNull();
    // Without a code, the start asks for the approval page.
    const page = await start({});
    expect(page.statusCode).toBe(200);
    expect(page.json()).toMatchObject({
      verificationPath: expect.stringContaining("/devices/approve?request="),
    });
  });

  test("a code that is not 22 base64url characters is refused", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/desktop-devices/sign-in",
      payload: {
        deviceName: "MBP-0142",
        platform: "macos",
        ...loopbackProgram().startFields,
        setupCode: "not a code",
      },
    });
    expect(response.statusCode).toBe(400);
  });

  test("getting a setup code writes no audit record", async () => {
    await setupCode();
    // The audit hook writes in the background after the response.
    await new Promise((resolve) => setTimeout(resolve, 50));
    await vi.waitFor(async () => {
      const rows = await db.select().from(schema.auditLogsTable);
      expect(
        rows.filter((row) => row.httpPath?.includes("setup-codes")),
      ).toHaveLength(0);
    });
  });
});
