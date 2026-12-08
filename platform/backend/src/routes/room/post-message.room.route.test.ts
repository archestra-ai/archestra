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
    const roomId = await ctx.makeRoom();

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

    // Rooms are not audited.
    await drainBackgroundWork();
    const audit = await AuditLogModel.findPaginated({
      organizationId: ctx.organizationId,
      limit: 10,
      offset: 0,
    });
    expect(audit.data).toEqual([]);
  });

  test("a private room someone else made, a missing room and another organization's room get the same 404", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const roomId = await ctx.makeRoom();
    const privateRoomId = await ctx.makeRoom({ name: "notes", private: true });
    const outsider = await makeUser();
    await makeMember(outsider.id, (await makeOrganization()).id);

    const notTheirs = await ctx.post(ctx.bob, privateRoomId, { body: "hi" });
    const missingRoom = await ctx.post(ctx.bob, randomUUID(), { body: "hi" });
    const otherOrganization = await ctx.post(outsider, roomId, { body: "hi" });

    expect(notTheirs.statusCode).toBe(404);
    expect(missingRoom.statusCode).toBe(404);
    expect(otherOrganization.statusCode).toBe(404);
    expect(notTheirs.json()).toEqual(missingRoom.json());
    expect(otherOrganization.json()).toEqual(missingRoom.json());
    expect(await read(roomId)).toEqual([]);
    expect(await read(privateRoomId)).toEqual([]);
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
    const roomId = await ctx.makeRoom();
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
    const roomId = await ctx.makeRoom();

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

  test("a message waits for the first person it mentions, or else for who wrote the message it replies to", async ({
    makeUser,
    makeMember,
  }) => {
    const roomId = await ctx.makeRoom();
    const ask = async (
      user: { id: string },
      message: Parameters<typeof ctx.post>[2],
      // Posted by the person, with no session label, unless it gives one.
    ) =>
      (await ctx.post(user, roomId, { senderLabel: "", ...message })).json()
        .ask;
    const waitsFor = (userName: string) => ({ userName, closed: false });

    // A mention is the name without white space, compared without case; the
    // `@` of an address is none.
    expect(await ask(ctx.alice, { body: "@bob, take a look" })).toEqual(
      waitsFor("Bob"),
    );
    expect(await ask(ctx.alice, { body: "mail alice@bob.example" })).toBe(null);
    // A person does not ask themselves; a session of theirs may.
    expect(await ask(ctx.alice, { body: "@Alice note to self" })).toBe(null);
    expect(
      await ask(ctx.alice, {
        body: "@Alice which branch?",
        senderLabel: "claude-8e82",
      }),
    ).toEqual(waitsFor("Alice"));
    // A reply waits for the person who wrote the message, not for a session
    // and not for the poster.
    expect(await ask(ctx.bob, { body: "done", replyToSeq: 1 })).toEqual(
      waitsFor("Alice"),
    );
    expect(await ask(ctx.bob, { body: "main", replyToSeq: 4 })).toBe(null);
    expect(await ask(ctx.alice, { body: "more", replyToSeq: 1 })).toBe(null);
    // A mention wins over the reply.
    expect(
      await ask(ctx.alice, { body: "@Bob see this", replyToSeq: 1 }),
    ).toEqual(waitsFor("Bob"));

    // A name two people have is passed over.
    const otherBob = await makeUser({ name: "Bob" });
    await makeMember(otherBob.id, ctx.organizationId);
    expect(await ask(ctx.alice, { body: "@Bob which one?" })).toBe(null);
  });
});
