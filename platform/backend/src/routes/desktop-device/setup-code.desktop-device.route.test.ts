import { vi } from "vitest";
import { cacheManager } from "@/cache-manager";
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

  test("a new code of a command ends the one before, and leaves the other command's", async () => {
    const code = async (purpose?: "login" | "bridge") => {
      const response = await app.inject({
        method: "POST",
        url: "/api/desktop-devices/setup-codes",
        ...(purpose ? { payload: { purpose } } : {}),
      });
      expect(response.statusCode).toBe(200);
      const answer = response.json<{ setupCode: string; expiresAt: string }>();
      // A code signs a computer in with no approval: it lives briefly.
      expect(Date.parse(answer.expiresAt) - Date.now()).toBeLessThanOrEqual(
        10 * 60_000,
      );
      return answer.setupCode;
    };
    const login = await code();
    const bridge = await code("bridge");
    const newer = await code("login");
    await expect(
      cliSetupCodeService.use({ setupCode: login, expired: "expired" }),
    ).rejects.toMatchObject({ statusCode: 410 });
    expect(
      await cliSetupCodeService.use({ setupCode: bridge, expired: "expired" }),
    ).toEqual({ userId: user.id, organizationId });
    expect(
      await cliSetupCodeService.use({ setupCode: newer, expired: "expired" }),
    ).toEqual({ userId: user.id, organizationId });
  });

  test("codes asked for at once leave one live code of the command", async () => {
    const codes = await Promise.all(
      Array.from({ length: 5 }, () =>
        cliSetupCodeService.create({
          userId: user.id,
          organizationId,
          purpose: "login",
        }),
      ),
    );
    const results = await Promise.allSettled(
      codes.map(({ setupCode: code }) =>
        cliSetupCodeService.use({ setupCode: code, expired: "expired" }),
      ),
    );
    expect(results.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  });

  test("a new code that cannot end the one before is not given, and the one before stays", async () => {
    const { setupCode: earlier } = await cliSetupCodeService.create({
      userId: user.id,
      organizationId,
      purpose: "bridge",
    });
    const withLock = cacheManager.withLock.bind(cacheManager);
    vi.spyOn(cacheManager, "withLock").mockImplementationOnce(
      (scope, callback) =>
        withLock(scope, (cache, tx) =>
          callback(
            {
              ...cache,
              delete: async () => {
                throw new Error("cache down");
              },
            },
            tx,
          ),
        ),
    );

    await expect(
      cliSetupCodeService.create({
        userId: user.id,
        organizationId,
        purpose: "bridge",
      }),
    ).rejects.toMatchObject({ statusCode: 503 });
    expect(
      await cliSetupCodeService.use({ setupCode: earlier, expired: "expired" }),
    ).toEqual({ userId: user.id, organizationId });
  });

  test("the MCP bridge's own sign-in of an older program says it needs an update", async () => {
    for (const url of [
      "/api/desktop-devices/sign-in",
      "/api/desktop-devices/sign-in/poll",
    ]) {
      const response = await app.inject({ method: "POST", url, payload: {} });
      expect(response.statusCode).toBe(410);
      expect(response.json().error.message).toBe(
        "Update archestra to sign in.",
      );
    }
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
