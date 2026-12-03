import { randomUUID } from "node:crypto";
import AuditLogModel from "@/models/audit-log";
import { describe, expect, test } from "@/test";
import { useRoomTestApp } from "@/test/room-route-app";
import { drainBackgroundWork } from "@/utils/background-work";

describe("PATCH /api/rooms/:roomId", () => {
  const ctx = useRoomTestApp();

  const update = (user: { id: string }, roomId: string, changes: object) =>
    ctx.app.inject({
      method: "PATCH",
      url: `/api/rooms/${roomId}`,
      headers: ctx.as(user),
      payload: changes,
    });
  const rooms = async (user: { id: string }) =>
    (
      await ctx.app.inject({
        method: "GET",
        url: "/api/rooms",
        headers: ctx.as(user),
      })
    ).json().rooms;

  test("any member changes the topic, intro and reminder interval, and it is audited", async () => {
    const roomId = await ctx.makeRoom({ withBob: true });

    const first = await update(ctx.bob, roomId, {
      topic: "Checkout redesign",
      intro: "Read docs/checkout.md first.",
    });
    // Fields left out keep their value.
    const second = await update(ctx.alice, roomId, { remindEvery: 20 });

    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toEqual({
      id: roomId,
      name: "design",
      topic: "Checkout redesign",
      intro: "Read docs/checkout.md first.",
      remindEvery: 5,
      inviteCode: expect.any(String),
    });
    expect(second.json()).toEqual({ ...first.json(), remindEvery: 20 });
    expect(await rooms(ctx.alice)).toEqual([second.json()]);

    await drainBackgroundWork();
    const audit = await AuditLogModel.findPaginated({
      organizationId: ctx.organizationId,
      resourceId: roomId,
      actorId: ctx.bob.id,
      limit: 10,
      offset: 0,
    });
    // Bob's join is in the log too; this is about his change.
    expect(audit.data.filter((row) => row.httpMethod === "PATCH")).toEqual([
      expect.objectContaining({
        action: "room.updated",
        outcome: "success",
        resourceType: "room",
        before: expect.objectContaining({ topic: "", intro: "" }),
        after: expect.objectContaining({
          topic: "Checkout redesign",
          intro: "Read docs/checkout.md first.",
        }),
      }),
    ]);
  });

  test("refuses values out of bounds and changes nothing", async () => {
    const roomId = await ctx.makeRoom();
    const before = await rooms(ctx.alice);

    expect(
      (await update(ctx.alice, roomId, { remindEvery: 0 })).statusCode,
    ).toBe(400);
    expect(
      (await update(ctx.alice, roomId, { remindEvery: 1001 })).statusCode,
    ).toBe(400);
    expect(
      (await update(ctx.alice, roomId, { topic: "x".repeat(501) })).statusCode,
    ).toBe(400);
    // Nothing to change is not an error.
    expect((await update(ctx.alice, roomId, {})).statusCode).toBe(200);

    expect(await rooms(ctx.alice)).toEqual(before);
  });

  test("a non-member and a missing room get the same 404, and nothing changes", async () => {
    const roomId = await ctx.makeRoom();

    const nonMember = await update(ctx.bob, roomId, { topic: "mine now" });
    const missingRoom = await update(ctx.bob, randomUUID(), {
      topic: "mine now",
    });

    expect(nonMember.statusCode).toBe(404);
    expect(nonMember.json()).toEqual(missingRoom.json());
    expect((await rooms(ctx.alice))[0].topic).toBe("");
  });
});
