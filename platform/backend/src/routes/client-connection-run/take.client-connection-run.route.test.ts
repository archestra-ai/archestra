import { eq } from "drizzle-orm";
import { vi } from "vitest";
import db, { schema } from "@/database";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import type { User } from "@/types";
import routes from "./client-connection-run.routes";

// The real cache: runs are shared by every replica through it.
setupTestCacheManager();

describe("connect runs: made by the page, taken once by the program", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let viewer: User;
  let organizationId: string;
  beforeEach(async ({ makeUser, makeOrganization, makeMember }) => {
    user = await makeUser();
    viewer = user;
    organizationId = (await makeOrganization()).id;
    await makeMember(user.id, organizationId);
    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      request.user = viewer;
      request.organizationId = organizationId;
    });
    registerAuditLogHook(app);
    await app.register(routes);
  });
  afterEach(async () => {
    vi.useRealTimers();
    await app.close();
  });

  function make(payload: Record<string, unknown> = {}) {
    return app.inject({
      method: "POST",
      url: "/api/client-connections/runs",
      payload: { clientId: "claude-code", platform: "windows", ...payload },
    });
  }
  async function made(payload: Record<string, unknown> = {}) {
    const response = await make(payload);
    expect(response.statusCode, response.body).toBe(200);
    return response.json<{ id: string; expiresAt: string }>();
  }
  function read(id: string) {
    return app.inject({ url: `/api/client-connections/runs/${id}` });
  }
  function take(run: string) {
    return app.inject({
      method: "POST",
      url: "/api/client-connections/runs/take",
      payload: { run },
    });
  }

  test("a run is 128 random bits, waits 15 minutes, and is taken once", async () => {
    const run = await made({
      gateway: "default",
      plugins: ["review"],
      exclude: ["skills"],
    });
    expect(run.id).toMatch(/^[a-f0-9]{32}$/);
    expect(Date.parse(run.expiresAt) - Date.now()).toBeGreaterThan(14 * 60_000);
    expect(Date.parse(run.expiresAt) - Date.now()).toBeLessThanOrEqual(
      15 * 60_000,
    );
    expect((await made()).id).not.toBe(run.id);

    const waiting = await read(run.id);
    expect(waiting.statusCode, waiting.body).toBe(200);
    expect(waiting.headers["cache-control"]).toBe("no-store");
    expect(waiting.json()).toEqual({
      state: "waiting",
      clientId: "claude-code",
      expiresAt: run.expiresAt,
    });

    const taken = await take(run.id);
    expect(taken.statusCode, taken.body).toBe(200);
    expect(taken.json()).toEqual({ clientId: "claude-code" });
    expect((await read(run.id)).json().state).toBe("taken");

    const again = await take(run.id);
    expect(again.statusCode).toBe(409);
  });

  test("two programs that take the same run at once: one gets it", async () => {
    const run = await made();
    const answers = await Promise.all([take(run.id), take(run.id)]);
    expect(answers.map((answer) => answer.statusCode).sort()).toEqual([
      200, 409,
    ]);
  });

  test("a run nothing took expires: taking it is gone, reading it says so", async () => {
    const run = await made();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 15 * 60_000 + 1000);
    expect((await read(run.id)).json().state).toBe("expired");
    expect((await take(run.id)).statusCode).toBe(410);
  });

  test("a taken run that starts no approval expires", async () => {
    const run = await made();
    expect((await take(run.id)).statusCode).toBe(200);
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.now() + 10 * 60_000 + 1000);
    expect((await read(run.id)).json().state).toBe("expired");
  });

  test("another user's run is unknown to them; an unknown run is not found", async ({
    makeUser,
    makeMember,
  }) => {
    const run = await made();
    viewer = await makeUser();
    await makeMember(viewer.id, organizationId);
    expect((await read(run.id)).statusCode).toBe(404);
    viewer = user;
    expect((await read(run.id)).statusCode).toBe(200);

    const unknown = "0".repeat(32);
    expect((await read(unknown)).statusCode).toBe(404);
    expect((await take(unknown)).statusCode).toBe(404);
  });

  test("refuses ids that are not run ids, apps the program cannot set up, and unknown fields", async () => {
    expect((await read("not-a-run")).statusCode).toBe(400);
    expect((await take("A".repeat(32))).statusCode).toBe(400);
    const withoutPlan = await make({ clientId: "cursor" });
    expect(withoutPlan.statusCode).toBe(400);
    expect(withoutPlan.json().error.message).toBe(
      "Cursor cannot be connected from a link yet.",
    );
    expect((await make({ clientId: "notepad" })).statusCode).toBe(400);
    expect((await make({ url: "https://example.test" })).statusCode).toBe(400);
  });

  test("making a run leaves no audit row; the approval is what is audited", async () => {
    await made();
    const rows = await db
      .select()
      .from(schema.auditLogsTable)
      .where(eq(schema.auditLogsTable.organizationId, organizationId));
    expect(rows).toEqual([]);
  });

  test("a person makes 20 runs a minute at most", async () => {
    for (let i = 0; i < 20; i++) {
      expect((await make()).statusCode).toBe(200);
    }
    const limited = await make();
    expect(limited.statusCode).toBe(429);
  });
});
