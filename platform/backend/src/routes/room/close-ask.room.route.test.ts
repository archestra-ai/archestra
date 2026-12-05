import { describe, expect, test } from "@/test";
import { useRoomTestApp } from "@/test/room-route-app";

describe("room asks", () => {
  const ctx = useRoomTestApp();

  const asks = async (roomId: string) =>
    (
      (
        await ctx.app.inject({
          method: "GET",
          url: `/api/rooms/${roomId}/messages`,
          headers: ctx.as(ctx.alice),
        })
      ).json().messages as {
        ask: { userName: string; closed: boolean } | null;
      }[]
    ).map((message) => message.ask);
  const close = (user: { id: string }, roomId: string, seq: number) =>
    ctx.app.inject({
      method: "POST",
      url: `/api/rooms/${roomId}/messages/${seq}/close`,
      headers: ctx.as(user),
      payload: {},
    });

  test("a message can wait for a member, named by email or by name", async () => {
    const roomId = await ctx.makeRoom({ withBob: true });

    const byEmail = await ctx.post(ctx.alice, roomId, {
      body: "can you review?",
      askEmail: ctx.bob.email,
    });
    const byName = await ctx.post(ctx.bob, roomId, {
      body: "which branch?",
      askEmail: "Alice",
    });
    await ctx.post(ctx.alice, roomId, { body: "no ask here" });

    expect(byEmail.statusCode, byEmail.body).toBe(200);
    expect(byEmail.json().ask).toEqual({ userName: "Bob", closed: false });
    expect(byName.json().ask).toEqual({ userName: "Alice", closed: false });
    expect(await asks(roomId)).toEqual([
      { userName: "Bob", closed: false },
      { userName: "Alice", closed: false },
      null,
    ]);
  });

  test("an ask must name a member of the room", async ({
    makeUser,
    makeMember,
  }) => {
    const roomId = await ctx.makeRoom();
    const colleague = await makeUser({ name: "Carol" });
    await makeMember(colleague.id, ctx.organizationId);

    const notInRoom = await ctx.post(ctx.alice, roomId, {
      body: "hello?",
      askEmail: colleague.email,
    });
    const nobody = await ctx.post(ctx.alice, roomId, {
      body: "hello?",
      askEmail: "nobody@example.com",
    });

    expect(notInRoom.statusCode).toBe(404);
    expect(nobody.statusCode).toBe(404);
    expect(await asks(roomId)).toEqual([]);
  });

  test("a name two members share is refused; their emails still work", async ({
    makeUser,
    makeMember,
  }) => {
    const roomId = await ctx.makeRoom({ withBob: true });
    const otherBob = await makeUser({ name: "Bob" });
    await makeMember(otherBob.id, ctx.organizationId);
    const listed = await ctx.app.inject({
      method: "GET",
      url: "/api/rooms",
      headers: ctx.as(ctx.alice),
    });
    await ctx.join(otherBob, listed.json().rooms[0].inviteCode);

    const byName = await ctx.post(ctx.alice, roomId, {
      body: "Bob?",
      askEmail: "Bob",
    });
    const byEmail = await ctx.post(ctx.alice, roomId, {
      body: "Bob?",
      askEmail: otherBob.email,
    });

    expect(byName.statusCode).toBe(409);
    expect(byEmail.statusCode, byEmail.body).toBe(200);
  });

  test("the asked member's reply in the thread closes the ask; other replies do not", async () => {
    const roomId = await ctx.makeRoom({ withBob: true });
    await ctx.post(ctx.alice, roomId, {
      body: "can you review?",
      askEmail: ctx.bob.email,
    });
    // A second ask to Bob, deeper in the same thread, and one outside it.
    await ctx.post(ctx.alice, roomId, {
      body: "and the tests?",
      replyToSeq: 1,
      askEmail: ctx.bob.email,
    });
    await ctx.post(ctx.alice, roomId, {
      body: "unrelated",
      askEmail: ctx.bob.email,
    });
    const open = { userName: "Bob", closed: false };
    const closed = { userName: "Bob", closed: true };

    await ctx.post(ctx.alice, roomId, { body: "bump", replyToSeq: 1 });
    expect(await asks(roomId)).toEqual([open, open, open, null]);

    await ctx.post(ctx.bob, roomId, { body: "done", replyToSeq: 1 });
    expect(await asks(roomId)).toEqual([closed, closed, open, null, null]);
  });

  test("only the asked member can close an ask", async () => {
    const roomId = await ctx.makeRoom({ withBob: true });
    await ctx.post(ctx.alice, roomId, {
      body: "can you review?",
      askEmail: ctx.bob.email,
    });
    await ctx.post(ctx.alice, roomId, { body: "no ask" });

    const byAsker = await close(ctx.alice, roomId, 1);
    expect(byAsker.statusCode).toBe(403);
    expect(await asks(roomId)).toEqual([
      { userName: "Bob", closed: false },
      null,
    ]);

    const byAsked = await close(ctx.bob, roomId, 1);
    expect(byAsked.statusCode, byAsked.body).toBe(200);
    expect(byAsked.json()).toMatchObject({
      seq: 1,
      ask: { userName: "Bob", closed: true },
    });
    expect(await asks(roomId)).toEqual([
      { userName: "Bob", closed: true },
      null,
    ]);

    // Closing again changes nothing; a message without an ask has none to close.
    expect((await close(ctx.bob, roomId, 1)).statusCode).toBe(200);
    expect((await close(ctx.bob, roomId, 2)).statusCode).toBe(404);
    expect((await close(ctx.bob, roomId, 9)).statusCode).toBe(404);
  });

  test("a non-member cannot close anything", async ({
    makeUser,
    makeMember,
  }) => {
    const roomId = await ctx.makeRoom({ withBob: true });
    await ctx.post(ctx.alice, roomId, {
      body: "can you review?",
      askEmail: ctx.bob.email,
    });
    const colleague = await makeUser();
    await makeMember(colleague.id, ctx.organizationId);

    const response = await close(colleague, roomId, 1);

    expect(response.statusCode).toBe(404);
    expect(response.json().error.message).toBe("Room not found");
  });
});
