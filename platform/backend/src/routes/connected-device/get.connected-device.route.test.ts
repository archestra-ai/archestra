import { vi } from "vitest";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import ArchestraCliGrantModel from "@/models/archestra-cli-grant";
import DesktopDeviceModel from "@/models/desktop-device";
import {
  archestraCliAccount,
  archestraCliGrantOrganizationId,
  revokeArchestraCliGrant,
} from "@/services/archestra-cli-grant";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { connectTestDevice } from "@/test/desktop-mcp";
import type { User } from "@/types";
import {
  buildConnectedDeviceTestApp,
  signInTestApp,
  signInWithNoApp,
} from "./connected-device.test-helpers";

describe("GET /api/connected-devices", () => {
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

  const read = async () =>
    (await app.inject({ method: "GET", url: "/api/connected-devices" })).json();

  test("has no device before the app signs in", async () => {
    expect(await read()).toEqual([]);
  });

  test("lists each computer the app is signed in on, with its agents", async () => {
    const laptop = await signInTestApp({
      organizationId,
      userId: user.id,
      deviceName: "work-laptop",
      agents: ["claude-code", "codex"],
    });
    const desktop = await signInTestApp({
      organizationId,
      userId: user.id,
      deviceName: "home-desktop",
      platform: "linux",
      agents: ["codex"],
    });

    const devices = await read();

    expect(devices).toHaveLength(2);
    expect(devices).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          id: laptop.grantId,
          name: "work-laptop",
          platform: "macos",
          // Just signed in: it holds a live token of its sign-in, with no
          // MCP bridge.
          online: true,
          agents: [
            { clientId: "claude-code", name: "Claude Code" },
            { clientId: "codex", name: "Codex" },
          ],
          servers: [],
          programVersion: null,
        }),
        expect.objectContaining({
          id: desktop.grantId,
          name: "home-desktop",
          platform: "linux",
          agents: [{ clientId: "codex", name: "Codex" }],
        }),
      ]),
    );
    for (const device of devices) {
      expect(device.signedInAt).toEqual(expect.any(String));
      expect(device.lastActiveAt).toEqual(expect.any(String));
      // What a revocation ends is not the reader's to see.
      expect(device).not.toHaveProperty("grantId");
      expect(device).not.toHaveProperty("desktopDeviceId");
    }
  });

  test("shows a computer online while it holds a live token of its sign-in, with no MCP bridge", async () => {
    await signInTestApp({
      organizationId,
      userId: user.id,
      deviceName: "work-laptop",
    });
    expect((await read())[0]).toMatchObject({ online: true });

    // Its newest token has expired: nothing on it used the sign-in since.
    vi.useFakeTimers({ now: Date.now() + 16 * 60_000, toFake: ["Date"] });
    try {
      const [device] = await read();
      expect(device).toMatchObject({ online: false });
      expect(device.lastActiveAt).toEqual(expect.any(String));
    } finally {
      vi.useRealTimers();
    }
  });

  test("lists a live sign-in that has no row of its own, and gives it one from its setups", async () => {
    // Issued by a backend copy from before the table, during a rolling deploy.
    const { grantId } = await signInTestApp({
      organizationId,
      userId: user.id,
      deviceName: "work-laptop",
    });
    await ArchestraCliGrantModel.delete(grantId);

    const [device] = await read();

    expect(device).toMatchObject({ id: grantId, name: "work-laptop" });
    expect(await ArchestraCliGrantModel.findByGrantId(grantId)).toMatchObject({
      userId: user.id,
      organizationId,
      deviceName: "work-laptop",
    });
  });

  test("a sign-in with no row still names its account", async () => {
    const { grantId } = await signInTestApp({
      organizationId,
      userId: user.id,
      deviceName: "work-laptop",
    });
    await ArchestraCliGrantModel.delete(grantId);

    expect(await archestraCliAccount(grantId)).toMatchObject({
      email: user.email,
    });
    expect(await archestraCliGrantOrganizationId(grantId)).toBe(organizationId);
  });

  test("makes one device of a computer's sign-in and what its app reports", async () => {
    const { grantId } = await signInTestApp({
      organizationId,
      userId: user.id,
      deviceName: "work-laptop",
    });
    const { device } = await connectTestDevice({
      organizationId,
      userId: user.id,
      name: "work-laptop",
      programVersion: "0.4.0",
    });
    await DesktopDeviceModel.recordPoll(device.id);

    const devices = await read();

    expect(devices).toEqual([
      expect.objectContaining({
        id: grantId,
        name: "work-laptop",
        online: true,
        programVersion: "0.4.0",
        agents: [{ clientId: "claude-code", name: "Claude Code" }],
      }),
    ]);
  });

  test("keeps a device with no sign-in of the app as a computer of its own", async () => {
    const { grantId } = await signInTestApp({
      organizationId,
      userId: user.id,
      deviceName: "work-laptop",
    });
    const { device } = await connectTestDevice({
      organizationId,
      userId: user.id,
      name: "old-mini",
    });

    const devices = await read();

    expect(devices.map((entry: { id: string }) => entry.id).sort()).toEqual(
      [grantId, device.id].sort(),
    );
    expect(
      devices.find((entry: { id: string }) => entry.id === device.id),
    ).toMatchObject({ name: "old-mini", agents: [] });
  });

  // The computer's one login: it signs in also with no app to connect, and
  // its program registers the device with that sign-in.
  test("lists a computer with nothing set up, with the device its sign-in registered", async () => {
    const { grantId } = await signInWithNoApp({
      organizationId,
      userId: user.id,
      deviceName: "old-mini",
    });

    const devices = await read();

    expect(devices).toEqual([
      expect.objectContaining({
        id: grantId,
        name: "old-mini",
        platform: "linux",
        agents: [],
      }),
    ]);
  });

  test("lists no device of the caller's from another organization", async ({
    makeOrganization,
  }) => {
    const elsewhere = await makeOrganization();
    await connectTestDevice({
      organizationId: elsewhere.id,
      userId: user.id,
      name: "old-mini",
    });

    expect(await read()).toEqual([]);
  });

  test("lists only the caller's computers, and none whose sign-in ended", async ({
    makeUser,
    makeMember,
  }) => {
    const other = await makeUser();
    await makeMember(other.id, organizationId);
    await signInTestApp({
      organizationId,
      userId: other.id,
      deviceName: "their-laptop",
    });
    const ended = await signInTestApp({
      organizationId,
      userId: user.id,
      deviceName: "work-laptop",
    });
    await revokeArchestraCliGrant(ended.grantId);

    expect(await read()).toEqual([]);
  });
});
