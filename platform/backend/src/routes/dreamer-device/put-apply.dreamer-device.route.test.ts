import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { dreamerService } from "@/services/dreamer";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { useDreamerTestApp } from "@/test/dreamer-route-app";
import { recordQueries } from "@/test/query-counter";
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

  test("the page's apply button asks the computer: the apply waits on the list until the program says it is done", async () => {
    const id = await proposeTo(ctx, {
      user: ctx.alice,
      target: "~/.claude/CLAUDE.md",
    });
    const click = () =>
      ctx.app.inject({
        method: "POST",
        url: `/api/dreamer/proposals/${id}/apply`,
        headers: ctx.as(ctx.alice),
      });

    const asked = await click();
    expect(asked.statusCode, asked.body).toBe(200);
    expect(asked.json()).toMatchObject({
      sink: "archestra_cli",
      state: "running",
      url: null,
    });
    expect(await listed()).toEqual([
      { id, apply: expect.objectContaining({ state: "running" }) },
    ]);

    // A failed apply is asked again.
    await report(id, { state: "failed", error: "Gone" });
    expect((await click()).json()).toMatchObject({
      state: "running",
      error: null,
    });

    await report(id, { state: "done" });
    expect(await listed()).toEqual([]);
    // An applied one stays so.
    expect((await click()).json()).toMatchObject({ state: "done" });
  });

  test("only the person a proposal comes from asks for its apply, not a Dreamer admin", async () => {
    const id = await proposeTo(ctx, {
      user: ctx.alice,
      target: "~/.claude/CLAUDE.md",
    });
    const bobs = await ctx.app.inject({
      method: "POST",
      url: `/api/dreamer/proposals/${id}/apply`,
      headers: ctx.as(ctx.bob),
    });
    expect(bobs.statusCode).toBe(400);

    await expect(
      dreamerService.applyProposal({
        caller: {
          userId: ctx.admin.id,
          organizationId: ctx.organizationId,
          admin: true,
        },
        id,
      }),
    ).rejects.toThrow("Only the person this proposal comes from can apply it.");
    expect(await listed()).toEqual([{ id, apply: null }]);
  });
  test("a report on one proposal reads the history only to tell supersession, not to present it", async () => {
    const ids: string[] = [];
    for (let i = 0; i < 5; i += 1) {
      const id = await proposeTo(ctx, {
        user: ctx.alice,
        target: "~/.claude/CLAUDE.md",
      });
      const asked = await ctx.app.inject({
        method: "POST",
        url: `/api/dreamer/proposals/${id}/apply`,
        headers: ctx.as(ctx.alice),
      });
      expect(asked.json()).toMatchObject({ state: "running" });
      ids.push(id);
    }

    const { result, rowCounts } = await recordQueries(() =>
      dreamerService.saveDeviceApply({
        caller: { userId: ctx.alice.id, organizationId: ctx.organizationId },
        // The newest: none supersedes it.
        id: ids[ids.length - 1],
        result: { state: "done", error: null },
      }),
    );
    expect(result).toMatchObject({ sink: "archestra_cli", state: "done" });
    // One read spans the history: the one that tells what supersedes what.
    expect(rowCounts.filter((rows) => rows >= ids.length)).toHaveLength(1);
  });

  test("a superseded proposal is asked for no more, and the program's late report of it is not found", async () => {
    const older = await proposeTo(ctx, {
      user: ctx.alice,
      target: "~/.claude/CLAUDE.md",
      intentKey: "ask before pushing",
    });
    const click = (id: string) =>
      ctx.app.inject({
        method: "POST",
        url: `/api/dreamer/proposals/${id}/apply`,
        headers: ctx.as(ctx.alice),
      });
    expect((await click(older)).json()).toMatchObject({ state: "running" });
    const newer = await proposeTo(ctx, {
      user: ctx.alice,
      target: "~/.claude/CLAUDE.md",
      intentKey: "ask before pushing",
    });
    expect(await listed()).toEqual([{ id: newer, apply: null }]);

    const late = await report(older, { state: "done" });
    expect(late.statusCode).toBe(404);
    expect(late.json()).toMatchObject({
      error: { message: "No personal proposal of yours to apply has this id." },
    });
    expect((await page(older)).apply).toMatchObject({ state: "running" });

    const again = await click(older);
    expect(again.statusCode).toBe(400);
    expect(again.json()).toMatchObject({
      error: {
        message: "Only the person this proposal comes from can apply it.",
      },
    });
  });
});
