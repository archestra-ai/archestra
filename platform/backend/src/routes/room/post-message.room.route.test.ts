import { randomUUID } from "node:crypto";
import AuditLogModel from "@/models/audit-log";
import { describe, expect, test } from "@/test";
import { useRoomTestApp } from "@/test/room-route-app";
import { drainBackgroundWork } from "@/utils/background-work";

describe("POST /api/rooms/:roomId/messages", () => {
  const ctx = useRoomTestApp();

  const read = async (roomId: string) =>
    (
      await ctx.app.inject({
        method: "GET",
        url: `/api/rooms/${roomId}/messages`,
        headers: ctx.as(ctx.alice),
      })
    ).json().messages as { seq: number; body: string }[];

  test("posts a message with the sender's name and the next seq, without an audit row", async () => {
    const roomId = await ctx.makeRoom({ withBob: true });

    const first = await ctx.post(ctx.alice, roomId, {
      body: "the build is red",
      senderLabel: "swift-fox",
    });
    const second = await ctx.post(ctx.bob, roomId, { body: "looking" });

    expect(first.statusCode, first.body).toBe(200);
    expect(first.json()).toEqual({
      seq: 1,
      userName: "Alice",
      senderLabel: "swift-fox",
      body: "the build is red",
      replyToSeq: null,
      files: [],
      ask: null,
      createdAt: expect.any(String),
    });
    expect(second.json()).toMatchObject({ seq: 2, userName: "Bob" });

    // Messages are feed content, not configuration: the audit log holds the
    // room's creation and its new member, and nothing for the two posts.
    await drainBackgroundWork();
    const audit = await AuditLogModel.findPaginated({
      organizationId: ctx.organizationId,
      limit: 10,
      offset: 0,
    });
    expect(audit.data.map((row) => row.action).sort()).toEqual([
      "room.created",
      "room.updated",
    ]);
  });

  test("a non-member, a missing room and another organization's user get the same 404", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const roomId = await ctx.makeRoom();
    const outsider = await makeUser();
    await makeMember(outsider.id, (await makeOrganization()).id);

    const nonMember = await ctx.post(ctx.bob, roomId, { body: "hi" });
    const missingRoom = await ctx.post(ctx.bob, randomUUID(), { body: "hi" });
    const otherOrganization = await ctx.post(outsider, roomId, { body: "hi" });

    expect(nonMember.statusCode).toBe(404);
    expect(missingRoom.statusCode).toBe(404);
    expect(otherOrganization.statusCode).toBe(404);
    expect(nonMember.json()).toEqual(missingRoom.json());
    expect(otherOrganization.json()).toEqual(missingRoom.json());
    expect(await read(roomId)).toEqual([]);
  });

  test("a retry with the same request id and content returns the first message", async () => {
    const roomId = await ctx.makeRoom();
    const message = { clientRequestId: "r1", body: "once" };

    const first = await ctx.post(ctx.alice, roomId, message);
    const retry = await ctx.post(ctx.alice, roomId, message);
    const next = await ctx.post(ctx.alice, roomId, { body: "twice" });

    expect(retry.statusCode, retry.body).toBe(200);
    expect(retry.json()).toEqual(first.json());
    // The retry wrote nothing and used no seq.
    expect(next.json().seq).toBe(2);
    expect((await read(roomId)).map((row) => row.body)).toEqual([
      "once",
      "twice",
    ]);
  });

  test("the same request id with other content is a conflict", async () => {
    const roomId = await ctx.makeRoom({ withBob: true });
    await ctx.post(ctx.alice, roomId, { clientRequestId: "r1", body: "once" });

    const otherBody = await ctx.post(ctx.alice, roomId, {
      clientRequestId: "r1",
      body: "something else",
    });
    const otherThread = await ctx.post(ctx.alice, roomId, {
      clientRequestId: "r1",
      body: "once",
      replyToSeq: 1,
    });
    // Request ids are each poster's own.
    const otherPoster = await ctx.post(ctx.bob, roomId, {
      clientRequestId: "r1",
      body: "mine",
    });

    expect(otherBody.statusCode).toBe(409);
    expect(otherThread.statusCode).toBe(409);
    expect(otherPoster.statusCode, otherPoster.body).toBe(200);
    expect((await read(roomId)).map((row) => row.body)).toEqual([
      "once",
      "mine",
    ]);
  });

  test("two concurrent retries of one request post it once", async () => {
    const roomId = await ctx.makeRoom();
    const message = { clientRequestId: "r1", body: "once" };

    const [left, right] = await Promise.all([
      ctx.post(ctx.alice, roomId, message),
      ctx.post(ctx.alice, roomId, message),
    ]);

    expect(left.statusCode, left.body).toBe(200);
    expect(right.json()).toEqual(left.json());
    expect(await read(roomId)).toHaveLength(1);
  });

  test("concurrent posts get distinct consecutive seqs", async () => {
    const roomId = await ctx.makeRoom({ withBob: true });

    const responses = await Promise.all(
      Array.from({ length: 6 }, (_, index) =>
        ctx.post(index % 2 ? ctx.alice : ctx.bob, roomId, {
          body: `message ${index}`,
        }),
      ),
    );

    expect(responses.map((response) => response.json().seq).sort()).toEqual([
      1, 2, 3, 4, 5, 6,
    ]);
    expect((await read(roomId)).map((row) => row.seq)).toEqual([
      1, 2, 3, 4, 5, 6,
    ]);
  });

  test("a reply names the message it answers, which must exist", async () => {
    const roomId = await ctx.makeRoom();
    await ctx.post(ctx.alice, roomId, { body: "question" });

    const reply = await ctx.post(ctx.alice, roomId, {
      body: "answer",
      replyToSeq: 1,
    });
    const dangling = await ctx.post(ctx.alice, roomId, {
      body: "answer",
      replyToSeq: 7,
    });

    expect(reply.json()).toMatchObject({ seq: 2, replyToSeq: 1 });
    expect(dangling.statusCode).toBe(400);
    // The refused post used no seq.
    expect(
      (await ctx.post(ctx.alice, roomId, { body: "next" })).json().seq,
    ).toBe(3);
  });
});
