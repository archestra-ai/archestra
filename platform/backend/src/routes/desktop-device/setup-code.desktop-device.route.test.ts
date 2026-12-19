import { vi } from "vitest";
import db, { schema } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { cliSetupCodeService } from "@/services/cli-setup-code";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import type { User } from "@/types";
import { buildDesktopDeviceTestApp } from "./desktop-device.test-helpers";

// A setup code goes into a command the person copies from Archestra; the
// program's sign-in uses it once (see the batch client-connection tests).
describe("POST /api/desktop-devices/setup-codes", () => {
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

  async function create() {
    const response = await app.inject({
      method: "POST",
      url: "/api/desktop-devices/setup-codes",
    });
    expect(response.statusCode).toBe(200);
    expect(response.headers["cache-control"]).toBe("no-store");
    return response.json<{ setupCode: string; expiresAt: string }>();
  }

  test("gives the signed-in person a new code each time, for them, once", async () => {
    const first = await create();
    const second = await create();
    expect(first.setupCode).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(second.setupCode).not.toBe(first.setupCode);
    expect(Date.parse(first.expiresAt)).toBeGreaterThan(Date.now());

    await expect(
      cliSetupCodeService.use({ setupCode: first.setupCode, expired: "gone" }),
    ).resolves.toEqual({ userId: user.id, organizationId });
    await expect(
      cliSetupCodeService.use({ setupCode: first.setupCode, expired: "gone" }),
    ).rejects.toMatchObject({ statusCode: 410, message: "gone" });
  });

  test("getting a setup code writes no audit record", async () => {
    await create();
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
