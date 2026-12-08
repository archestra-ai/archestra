import { randomUUID } from "node:crypto";
import { setImmediate } from "node:timers/promises";
import { describe, expect, test } from "@/test";
import { useRoomTestApp } from "@/test/room-route-app";

describe("GET /api/rooms/:roomId/messages", () => {
  const ctx = useRoomTestApp();

  const read = (user: { id: string }, roomId: string, query = "") =>
    ctx.app.inject({
      method: "GET",
      url: `/api/rooms/${roomId}/messages${query}`,
      headers: ctx.as(user),
    });
  const seqs = (response: { json(): { messages: { seq: number }[] } }) =>
    response.json().messages.map((message) => message.seq);

  test("returns the messages after the cursor, oldest first, up to the limit", async () => {
    const roomId = await ctx.makeRoom();
    for (const body of ["one", "two", "three", "four", "five"]) {
      await ctx.post(ctx.alice, roomId, { body });
    }

    const page = await read(ctx.bob, roomId, "?after=1&limit=3");
    const rest = await read(ctx.bob, roomId, "?after=4");
    const caughtUp = await read(ctx.bob, roomId, "?after=5");

    expect(page.statusCode, page.body).toBe(200);
    expect(seqs(page)).toEqual([2, 3, 4]);
    expect(page.json().messages.map((m: { body: string }) => m.body)).toEqual([
      "two",
      "three",
      "four",
    ]);
    expect(seqs(rest)).toEqual([5]);
    expect(seqs(caughtUp)).toEqual([]);
    // Every answer says where the room ends, whatever part of it was read.
    expect(page.json().head).toBe(5);
    expect(caughtUp.json().head).toBe(5);
  });

  test("a reader paging by cursor while others post never skips a message", async () => {
    const roomId = await ctx.makeRoom();
    const seen: number[] = [];
    const poll = async () => {
      const page = await read(
        ctx.bob,
        roomId,
        `?after=${seen.at(-1) ?? 0}&limit=2`,
      );
      seen.push(...seqs(page));
    };

    // The posts are in flight while the reader polls; each read continues
    // from the last seq it saw.
    let posting = true;
    const posted = Promise.all(
      Array.from({ length: 8 }, (_, index) =>
        ctx.post(index % 2 ? ctx.alice : ctx.bob, roomId, {
          body: `message ${index}`,
        }),
      ),
    ).finally(() => {
      posting = false;
    });
    while (posting) {
      await poll();
      // In-process requests never reach the event loop's I/O phase on their
      // own; without this the reads would starve the posts' request bodies.
      await setImmediate();
    }
    expect((await posted).map((response) => response.statusCode)).toEqual(
      Array(8).fill(200),
    );
    // Whatever was left once the last post landed.
    for (let page = 0; page < 4; page++) await poll();

    expect(seen).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
  });

  test("keeps the limit within 1..200", async () => {
    const roomId = await ctx.makeRoom();

    expect((await read(ctx.alice, roomId, "?limit=0")).statusCode).toBe(400);
    expect((await read(ctx.alice, roomId, "?limit=201")).statusCode).toBe(400);
    const empty = await read(ctx.alice, roomId, "?limit=200");
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({
      messages: [],
      head: 0,
    });
  });

  test("a private room someone else made and a missing room get the same 404", async () => {
    const roomId = await ctx.makeRoom({ private: true });
    await ctx.post(ctx.alice, roomId, { body: "private" });

    const notTheirs = await read(ctx.bob, roomId);
    const missingRoom = await read(ctx.bob, randomUUID());

    expect(notTheirs.statusCode).toBe(404);
    expect(notTheirs.json()).toEqual(missingRoom.json());
    expect(seqs(await read(ctx.alice, roomId))).toEqual([1]);
  });
});
