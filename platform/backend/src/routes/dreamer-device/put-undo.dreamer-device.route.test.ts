import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { useDreamerTestApp } from "@/test/dreamer-route-app";
import {
  bearer,
  dreamerDeviceApp,
  proposeTo,
  signedInDevice,
} from "./dreamer-device.test-helpers";

describe("undo of a personal change: POST /api/dreamer/proposals/:id/undo and PUT /api/dreamer-device/proposals/:id/undo", () => {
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

  const device = (
    method: "GET" | "PUT",
    url: string,
    payload?: Record<string, unknown>,
  ) => app.inject({ method, url, headers: bearer(aliceToken), payload });

  const click = (id: string, action: "apply" | "undo", user = ctx.alice) =>
    ctx.app.inject({
      method: "POST",
      url: `/api/dreamer/proposals/${id}/${action}`,
      headers: ctx.as(user),
    });

  const page = async (id: string) =>
    (
      await ctx.app.inject({
        method: "GET",
        url: `/api/dreamer/proposals/${id}`,
        headers: ctx.as(ctx.alice),
      })
    ).json();

  const applied = async () => {
    const id = await proposeTo(ctx, {
      user: ctx.alice,
      target: "~/.claude/CLAUDE.md",
    });
    await click(id, "apply");
    await device("PUT", `/api/dreamer-device/proposals/${id}/apply`, {
      state: "done",
    });
    return id;
  };

  test("an undo waits for the computer; once undone the proposal can be applied again", async () => {
    const id = await applied();

    const asked = await click(id, "undo");
    expect(asked.statusCode, asked.body).toBe(200);
    expect(asked.json()).toMatchObject({ state: "undoing", error: null });
    // The tray icon's long poll gets it; the program's list does not.
    expect(
      (
        await device(
          "GET",
          "/api/dreamer-device/proposals/waiting?timeout_ms=0",
        )
      )
        .json()
        .map((item: { id: string }) => item.id),
    ).toEqual([id]);
    expect(
      (await device("GET", "/api/dreamer-device/proposals")).json(),
    ).toEqual([]);

    const undone = await device(
      "PUT",
      `/api/dreamer-device/proposals/${id}/undo`,
      { state: "done" },
    );
    expect(undone.statusCode, undone.body).toBe(200);
    expect(undone.json()).toBeNull();
    expect((await page(id)).apply).toBeNull();
    expect(
      (await device("GET", "/api/dreamer-device/proposals"))
        .json()
        .map((item: { id: string }) => item.id),
    ).toEqual([id]);
    // A report that comes again changes nothing.
    expect(
      (
        await device("PUT", `/api/dreamer-device/proposals/${id}/undo`, {
          state: "done",
        })
      ).json(),
    ).toBeNull();
    expect((await click(id, "apply")).json()).toMatchObject({
      state: "running",
    });
  });

  test("a failed undo leaves the change applied, with why, and can be asked again", async () => {
    const id = await applied();
    await click(id, "undo");

    const failed = await device(
      "PUT",
      `/api/dreamer-device/proposals/${id}/undo`,
      { state: "failed", error: "You changed ~/.claude/CLAUDE.md since." },
    );
    expect(failed.json()).toMatchObject({
      state: "done",
      error: "You changed ~/.claude/CLAUDE.md since.",
    });
    expect((await page(id)).apply).toMatchObject({ state: "done" });
    expect((await click(id, "undo")).json()).toMatchObject({
      state: "undoing",
      error: null,
    });
  });

  test("only a change done on the computer is undone, and only by its person", async () => {
    const id = await proposeTo(ctx, {
      user: ctx.alice,
      target: "~/.claude/CLAUDE.md",
    });
    const notApplied = await click(id, "undo");
    expect(notApplied.statusCode).toBe(400);

    await click(id, "apply");
    expect((await click(id, "undo")).statusCode).toBe(400);
    await device("PUT", `/api/dreamer-device/proposals/${id}/apply`, {
      state: "done",
    });
    expect((await click(id, "undo", ctx.bob)).statusCode).toBe(400);
    expect((await page(id)).apply).toMatchObject({ state: "done" });
  });
  test("the program's late report of an undo of a proposal superseded meanwhile is not found, and the undo waits as it was", async () => {
    const id = await proposeTo(ctx, {
      user: ctx.alice,
      target: "~/.claude/CLAUDE.md",
      intentKey: "ask before pushing",
    });
    await click(id, "apply");
    await device("PUT", `/api/dreamer-device/proposals/${id}/apply`, {
      state: "done",
    });
    expect((await click(id, "undo")).json()).toMatchObject({
      state: "undoing",
    });
    await proposeTo(ctx, {
      user: ctx.alice,
      target: "~/.claude/CLAUDE.md",
      intentKey: "ask before pushing",
    });

    const late = await device(
      "PUT",
      `/api/dreamer-device/proposals/${id}/undo`,
      {
        state: "done",
      },
    );
    expect(late.statusCode).toBe(404);
    expect(late.json()).toMatchObject({
      error: { message: "No personal proposal of yours has this id." },
    });
    expect((await page(id)).apply).toMatchObject({ state: "undoing" });
  });
});
