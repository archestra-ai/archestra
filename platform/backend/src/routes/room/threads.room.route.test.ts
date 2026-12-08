import { randomUUID } from "node:crypto";
import { describe, expect, test } from "@/test";
import { useRoomTestApp } from "@/test/room-route-app";

describe("room threads", () => {
  const ctx = useRoomTestApp();

  const get = (user: { id: string }, roomId: string, path: string) =>
    ctx.app.inject({
      method: "GET",
      url: `/api/rooms/${roomId}/${path}`,
      headers: ctx.as(user),
    });

  test("a reply to a reply goes into the thread of the first message", async () => {
    const roomId = await ctx.makeRoom();
    await ctx.post(ctx.alice, roomId, { body: "is main frozen?" });
    await ctx.post(ctx.bob, roomId, { body: "yes", replyToSeq: 1 });

    const nested = await ctx.post(ctx.alice, roomId, {
      body: "until when?",
      replyToSeq: 2,
    });

    expect(nested.statusCode, nested.body).toBe(200);
    expect(nested.json()).toMatchObject({ seq: 3, replyToSeq: 1 });
  });

  test("reads one thread, and lists the threads with the newest message first", async () => {
    const roomId = await ctx.makeRoom();
    await ctx.post(ctx.alice, roomId, { body: "is main frozen?" });
    await ctx.post(ctx.alice, roomId, { body: "tests are green" });
    await ctx.post(ctx.bob, roomId, { body: "yes", replyToSeq: 1 });
    await ctx.post(ctx.bob, roomId, { body: "lunch?" });
    await ctx.post(ctx.alice, roomId, { body: "until Friday", replyToSeq: 3 });

    const thread = await get(ctx.bob, roomId, "messages?thread=1");
    const newInThread = await get(ctx.bob, roomId, "messages?thread=1&after=3");
    const threads = await get(ctx.bob, roomId, "threads");
    const older = await get(ctx.bob, roomId, "threads?before=4&limit=1");

    expect(thread.statusCode, thread.body).toBe(200);
    expect(
      thread.json().messages.map((message: { seq: number }) => message.seq),
    ).toEqual([1, 3, 5]);
    expect(
      newInThread
        .json()
        .messages.map((message: { seq: number }) => message.seq),
    ).toEqual([5]);
    expect(threads.statusCode, threads.body).toBe(200);
    expect(
      threads
        .json()
        .threads.map(
          (item: {
            message: { seq: number; body: string };
            replies: number;
            lastSeq: number;
          }) => [
            item.message.seq,
            item.message.body,
            item.replies,
            item.lastSeq,
          ],
        ),
    ).toEqual([
      [1, "is main frozen?", 2, 5],
      [4, "lunch?", 0, 4],
      [2, "tests are green", 0, 2],
    ]);
    expect(
      older
        .json()
        .threads.map((item: { message: { seq: number } }) => item.message.seq),
    ).toEqual([2]);
  });

  test("a private room someone else made and a missing room get the same 404", async () => {
    const roomId = await ctx.makeRoom({ private: true });
    await ctx.post(ctx.alice, roomId, { body: "private" });

    const notTheirs = await get(ctx.bob, roomId, "threads");
    const missingRoom = await get(ctx.bob, randomUUID(), "threads");

    expect(notTheirs.statusCode).toBe(404);
    expect(notTheirs.json()).toEqual(missingRoom.json());
  });
});
