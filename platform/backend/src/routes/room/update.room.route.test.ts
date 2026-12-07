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

  test("any member changes the topic, intro and reminder interval, and nothing is audited", async () => {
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
      autoJoin: true,
      private: false,
      inviteCode: expect.any(String),
    });
    expect(second.json()).toEqual({ ...first.json(), remindEvery: 20 });
    expect(await rooms(ctx.alice)).toEqual([
      { ...second.json(), members: ["Alice", "Bob"] },
    ]);

    // Rooms are not audited.
    await drainBackgroundWork();
    const audit = await AuditLogModel.findPaginated({
      organizationId: ctx.organizationId,
      limit: 10,
      offset: 0,
    });
    expect(audit.data).toEqual([]);
  });

  test("any member turns auto-join off and on again, and a room cannot be made private afterwards", async () => {
    const roomId = await ctx.makeRoom({ withBob: true });

    const off = await update(ctx.bob, roomId, { autoJoin: false });
    const stillOff = await update(ctx.alice, roomId, {
      topic: "Checkout redesign",
      private: true,
    });

    expect(off.statusCode, off.body).toBe(200);
    expect(off.json()).toMatchObject({ autoJoin: false, private: false });
    expect(stillOff.json()).toMatchObject({
      topic: "Checkout redesign",
      autoJoin: false,
      private: false,
    });
    expect((await rooms(ctx.bob))[0]).toMatchObject({
      autoJoin: false,
      private: false,
    });

    const on = await update(ctx.alice, roomId, { autoJoin: true });

    expect(on.json()).toMatchObject({ autoJoin: true });
    expect(
      (await update(ctx.alice, roomId, { autoJoin: "yes" })).statusCode,
    ).toBe(400);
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
