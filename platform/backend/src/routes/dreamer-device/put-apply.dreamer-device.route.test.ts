import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { useDreamerTestApp } from "@/test/dreamer-route-app";
import {
  bearer,
  dreamerDeviceApp,
  proposeTo,
  signedInDevice,
} from "./dreamer-device.test-helpers";

describe("PUT /api/dreamer-device/proposals/:id/apply", () => {
  const ctx = useDreamerTestApp();
  let app: FastifyInstanceWithZod;
  let aliceToken: string;

  beforeEach(async () => {
    app = await dreamerDeviceApp();
    ({ token: aliceToken } = await signedInDevice({
      organizationId: ctx.organizationId,
      userId: ctx.alice.id,
    }));
  });

  afterEach(async () => {
    await app.close();
  });

  const report = (id: string, payload: Record<string, unknown>) =>
    app.inject({
      method: "PUT",
      url: `/api/dreamer-device/proposals/${id}/apply`,
      headers: bearer(aliceToken),
      payload,
    });

  const listed = async () =>
    (
      await app.inject({
        method: "GET",
        url: "/api/dreamer-device/proposals",
        headers: bearer(aliceToken),
      })
    )
      .json()
      .map((item: { id: string; apply: unknown }) => ({
        id: item.id,
        apply: item.apply,
      }));

  const page = async (id: string) =>
    (
      await ctx.app.inject({
        method: "GET",
        url: `/api/dreamer/proposals/${id}`,
        headers: ctx.as(ctx.alice),
      })
    ).json();

  test("a done apply takes the proposal off the list, and its page shows it applied on the computer", async () => {
    const id = await proposeTo(ctx, {
      user: ctx.alice,
      target: "~/.claude/CLAUDE.md",
    });
    expect((await page(id)).sink).toBe("archestra_cli");

    const done = await report(id, { state: "done" });
    expect(done.statusCode, done.body).toBe(200);
    expect(done.json()).toMatchObject({
      sink: "archestra_cli",
      state: "done",
      url: null,
      error: null,
    });
    expect(await listed()).toEqual([]);
    expect((await page(id)).apply).toMatchObject({
      sink: "archestra_cli",
      state: "done",
    });

    // A later report does not undo it.
    const again = await report(id, { state: "failed", error: "Gone" });
    expect(again.json()).toMatchObject({ state: "done", error: null });
  });

  test("a failed apply stays on the list with why, and can be done later", async () => {
    const id = await proposeTo(ctx, {
      user: ctx.alice,
      target: "~/.claude/CLAUDE.md",
      edits: [{ old: "- Be brief.", new: "- Be brief and plain." }],
    });
    const failed = await report(id, {
      state: "failed",
      error: "~/.claude/CLAUDE.md no longer has the text to replace.",
    });
    expect(failed.json()).toMatchObject({
      state: "failed",
      error: "~/.claude/CLAUDE.md no longer has the text to replace.",
    });
    expect(await listed()).toEqual([
      {
        id,
        apply: expect.objectContaining({
          state: "failed",
          error: "~/.claude/CLAUDE.md no longer has the text to replace.",
        }),
      },
    ]);

    expect((await report(id, { state: "done" })).json()).toMatchObject({
      state: "done",
      error: null,
    });
  });

  test("another person's proposal, a shared one or one in a repo is not found", async () => {
    const bobs = await proposeTo(ctx, {
      user: ctx.bob,
      target: "~/.claude/CLAUDE.md",
    });
    const shared = await proposeTo(ctx, {
      user: ctx.alice,
      target: "~/.claude/CLAUDE.md",
      withBob: true,
    });
    const inRepo = await proposeTo(ctx, {
      user: ctx.alice,
      target: "CLAUDE.md",
    });
    for (const id of [bobs, shared, inRepo]) {
      expect((await report(id, { state: "done" })).statusCode).toBe(404);
    }
  });

  test("the page's apply button tells to apply a personal change on the computer", async () => {
    const id = await proposeTo(ctx, {
      user: ctx.alice,
      target: "~/.claude/CLAUDE.md",
    });
    const response = await ctx.app.inject({
      method: "POST",
      url: `/api/dreamer/proposals/${id}/apply`,
      headers: ctx.as(ctx.alice),
    });
    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toBe(
      `Apply it on your computer: archestra dreamer apply ${id}`,
    );
  });
});
