import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { useNocturneTestApp } from "@/test/nocturne-route-app";
import {
  bearer,
  nocturneDeviceApp,
  proposeTo,
  signedInDevice,
} from "./nocturne-device.test-helpers";

describe("GET /api/nocturne-device/proposals/waiting", () => {
  const ctx = useNocturneTestApp();
  let app: FastifyInstanceWithZod;
  let aliceToken: string;

  beforeEach(async () => {
    app = await nocturneDeviceApp();
    ({ token: aliceToken } = await signedInDevice({
      organizationId: ctx.organizationId,
      userId: ctx.alice.id,
    }));
  });

  afterEach(async () => {
    await app.close();
  });

  const waiting = (timeoutMs: number) =>
    app.inject({
      method: "GET",
      url: `/api/nocturne-device/proposals/waiting?timeout_ms=${timeoutMs}`,
      headers: bearer(aliceToken),
    });

  const click = (id: string) =>
    ctx.app.inject({
      method: "POST",
      url: `/api/nocturne/proposals/${id}/apply`,
      headers: ctx.as(ctx.alice),
    });

  test("answers none when no proposal waits, and only the clicked one when one does", async () => {
    const clicked = await proposeTo(ctx, {
      user: ctx.alice,
      target: "~/.claude/CLAUDE.md",
    });
    await proposeTo(ctx, {
      user: ctx.alice,
      target: "~/.claude/skills/deploy/SKILL.md",
      changeKind: "skill_edit",
      edits: [{ old: "Run deploy.sh.", new: "Run make deploy." }],
    });

    const none = await waiting(0);
    expect(none.statusCode, none.body).toBe(200);
    expect(none.json()).toEqual([]);

    await click(clicked);
    expect((await waiting(0)).json()).toEqual([
      expect.objectContaining({
        id: clicked,
        apply: expect.objectContaining({ state: "running" }),
      }),
    ]);
  });

  test("a click on Apply answers a poll that waits, before its wait ends", async () => {
    const id = await proposeTo(ctx, {
      user: ctx.alice,
      target: "~/.claude/CLAUDE.md",
    });
    const started = Date.now();
    const poll = waiting(30_000);
    await new Promise((resolve) => setTimeout(resolve, 200));
    await click(id);

    const answered = await poll;
    expect(answered.statusCode, answered.body).toBe(200);
    expect(answered.json().map((item: { id: string }) => item.id)).toEqual([
      id,
    ]);
    // The server holds a poll up to the MCP bridge's wait (8 s).
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  test("an unknown key is refused", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/nocturne-device/proposals/waiting?timeout_ms=0",
      headers: bearer("not-a-key"),
    });
    expect(response.statusCode).toBe(401);
  });
});
