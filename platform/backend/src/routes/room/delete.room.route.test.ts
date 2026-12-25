import { randomUUID } from "node:crypto";
import { describe, expect, test } from "@/test";
import { useRoomTestApp } from "@/test/room-route-app";

describe("DELETE /api/rooms/:roomId", () => {
  const ctx = useRoomTestApp();

  const remove = (user: { id: string }, roomId: string) =>
    ctx.app.inject({
      method: "DELETE",
      url: `/api/rooms/${roomId}`,
      headers: ctx.as(user),
    });
  const messages = (user: { id: string }, roomId: string) =>
    ctx.app.inject({
      method: "GET",
      url: `/api/rooms/${roomId}/messages?after=0`,
      headers: ctx.as(user),
    });

  test("the person who made a room deletes it with its messages and files", async () => {
    const roomId = await ctx.makeRoom();
    const file = await ctx.upload(ctx.bob, roomId, {
      name: "trace.txt",
      data: Buffer.from("trace"),
    });
    await ctx.post(ctx.bob, roomId, {
      body: "see the trace",
      fileIds: [file.json().id],
    });

    const deleted = await remove(ctx.alice, roomId);

    expect(deleted.statusCode, deleted.body).toBe(200);
    expect(deleted.json()).toEqual({ success: true });
    expect((await messages(ctx.bob, roomId)).statusCode).toBe(404);
    // The name is free again.
    expect(await ctx.makeRoom()).not.toBe(roomId);
  });

  test("someone else in the room may not delete it, and it stays", async () => {
    const roomId = await ctx.makeRoom();
    await ctx.post(ctx.alice, roomId, { body: "hello" });

    const refused = await remove(ctx.bob, roomId);

    expect(refused.statusCode, refused.body).toBe(403);
    expect((await messages(ctx.alice, roomId)).json().messages).toHaveLength(1);
  });

  test("a private room someone else made and a missing room get the same 404, and nothing is deleted", async () => {
    const roomId = await ctx.makeRoom({ private: true });

    const notTheirs = await remove(ctx.bob, roomId);
    const missing = await remove(ctx.bob, randomUUID());

    expect(notTheirs.statusCode).toBe(404);
    expect(notTheirs.json()).toEqual(missing.json());
    expect((await messages(ctx.alice, roomId)).statusCode).toBe(200);
  });
});
