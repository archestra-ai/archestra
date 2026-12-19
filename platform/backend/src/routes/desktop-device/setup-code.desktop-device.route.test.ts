import { vi } from "vitest";
import db, { schema } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { cliSetupCodeService } from "@/services/cli-setup-code";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import type { User } from "@/types";
import { buildDesktopDeviceTestApp } from "./desktop-device.test-helpers";

// The code of a command copied from Archestra (the MCP bridge setup dialog,
// the login command): the program signs the computer in with it, through
// the sign-in of `archestra login` (client-connection routes).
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

  async function setupCode() {
    const response = await app.inject({
      method: "POST",
      url: "/api/desktop-devices/setup-codes",
    });
    expect(response.statusCode).toBe(200);
    return response.json<{ setupCode: string; expiresAt: string }>();
  }

  test("gives the signed-in user a code that signs a computer in once, for them", async () => {
    const { setupCode: code, expiresAt } = await setupCode();
    expect(code).toMatch(/^[A-Za-z0-9_-]{22}$/);
    expect(Date.parse(expiresAt)).toBeGreaterThan(Date.now());

    expect(
      await cliSetupCodeService.use({ setupCode: code, expired: "expired" }),
    ).toEqual({ userId: user.id, organizationId });
    await expect(
      cliSetupCodeService.use({ setupCode: code, expired: "expired" }),
    ).rejects.toMatchObject({ statusCode: 410 });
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
