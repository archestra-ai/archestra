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

  test("anyone in the room changes the topic, and nothing is audited", async () => {
    const roomId = await ctx.makeRoom();

    const first = await update(ctx.bob, roomId, {
      topic: "Checkout redesign",
    });
    // A request that changes nothing keeps it.
    const second = await update(ctx.alice, roomId, {});

    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toEqual({
      id: roomId,
      name: "design",
      topic: "Checkout redesign",
      private: false,
    });
    expect(second.json()).toEqual(first.json());
    expect(await rooms(ctx.alice)).toEqual([
      { ...second.json(), autoJoin: false },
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

  test("a room cannot be made private afterwards", async () => {
    const roomId = await ctx.makeRoom();

    const changed = await update(ctx.bob, roomId, {
      topic: "Checkout redesign",
      private: true,
    });

    expect(changed.statusCode, changed.body).toBe(400);
    expect((await rooms(ctx.alice))[0]).toMatchObject({
      topic: "",
      private: false,
    });
  });

  test("the person who made a private room opens it to everyone", async () => {
    const roomId = await ctx.makeRoom({ private: true });
    expect(await rooms(ctx.bob)).toEqual([]);

    const opened = await update(ctx.alice, roomId, { private: false });

    expect(opened.statusCode, opened.body).toBe(200);
    expect(opened.json()).toMatchObject({ private: false });
    expect(await rooms(ctx.bob)).toHaveLength(1);
  });

  test("refuses values out of bounds and changes nothing", async () => {
    const roomId = await ctx.makeRoom();
    const before = await rooms(ctx.alice);

    expect(
      (await update(ctx.alice, roomId, { topic: "x".repeat(2001) })).statusCode,
    ).toBe(400);
    // Nothing to change is not an error.
    expect((await update(ctx.alice, roomId, {})).statusCode).toBe(200);

    expect(await rooms(ctx.alice)).toEqual(before);
  });

  test("a private room someone else made and a missing room get the same 404, and nothing changes", async () => {
    const roomId = await ctx.makeRoom({ private: true });

    const notTheirs = await update(ctx.bob, roomId, { topic: "mine now" });
    const missingRoom = await update(ctx.bob, randomUUID(), {
      topic: "mine now",
    });

    expect(notTheirs.statusCode).toBe(404);
    expect(notTheirs.json()).toEqual(missingRoom.json());
    expect((await rooms(ctx.alice))[0].topic).toBe("");
  });
});
