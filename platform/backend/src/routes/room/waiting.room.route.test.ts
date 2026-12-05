import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import { describe, expect, test } from "@/test";
import { useRoomTestApp } from "@/test/room-route-app";

describe("GET /api/rooms/waiting", () => {
  const ctx = useRoomTestApp();

  const waiting = async (user: { id: string }) => {
    const response = await ctx.app.inject({
      method: "GET",
      url: "/api/rooms/waiting",
      headers: ctx.as(user),
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json().messages as {
      roomName: string;
      seq: number;
      body: string;
    }[];
  };

  test("lists the open asks addressed to the caller across their rooms, oldest first", async () => {
    const design = await ctx.makeRoom({ name: "design", withBob: true });
    const build = await ctx.makeRoom({ name: "build", withBob: true });
    const file = (
      await ctx.upload(ctx.alice, design, {
        name: "plan.md",
        data: Buffer.from("plan"),
      })
    ).json();
    await ctx.post(ctx.alice, design, {
      body: "review the plan?",
      senderLabel: "swift-fox",
      askEmail: ctx.bob.email,
      fileIds: [file.id],
    });
    await ctx.post(ctx.alice, build, { body: "no ask" });
    await ctx.post(ctx.alice, build, {
      body: "is CI yours?",
      askEmail: ctx.bob.email,
    });
    // Asks that are not Bob's to answer.
    await ctx.post(ctx.bob, design, {
      body: "which branch?",
      askEmail: ctx.alice.email,
    });

    const response = await ctx.app.inject({
      method: "GET",
      url: "/api/rooms/waiting",
      headers: ctx.as(ctx.bob),
    });

    expect(response.json()).toEqual({
      messages: [
        {
          roomId: design,
          roomName: "design",
          seq: 1,
          userName: "Alice",
          senderLabel: "swift-fox",
          body: "review the plan?",
          replyToSeq: null,
          files: [file],
          ask: { userName: "Bob", closed: false },
          createdAt: expect.any(String),
        },
        expect.objectContaining({
          roomId: build,
          roomName: "build",
          seq: 2,
          body: "is CI yours?",
        }),
      ],
    });
    expect(await waiting(ctx.alice)).toEqual([
      expect.objectContaining({ roomName: "design", body: "which branch?" }),
    ]);
  });

  test("an ask leaves the list when it is answered in its thread or closed", async () => {
    const roomId = await ctx.makeRoom({ withBob: true });
    for (const body of ["first?", "second?", "third?"]) {
      await ctx.post(ctx.alice, roomId, { body, askEmail: ctx.bob.email });
    }

    await ctx.post(ctx.bob, roomId, { body: "answered", replyToSeq: 1 });
    await ctx.app.inject({
      method: "POST",
      url: `/api/rooms/${roomId}/messages/2/close`,
      headers: ctx.as(ctx.bob),
      payload: {},
    });

    expect((await waiting(ctx.bob)).map((message) => message.body)).toEqual([
      "third?",
    ]);
  });

  test("shows nothing from a room the caller is no longer a member of", async () => {
    const roomId = await ctx.makeRoom({ withBob: true });
    await ctx.post(ctx.alice, roomId, {
      body: "still there?",
      askEmail: ctx.bob.email,
    });
    expect(await waiting(ctx.bob)).toHaveLength(1);

    // No route removes a member yet; the list must follow membership anyway.
    await db
      .delete(schema.roomMembersTable)
      .where(eq(schema.roomMembersTable.userId, ctx.bob.id));

    expect(await waiting(ctx.bob)).toEqual([]);
  });

  test("is empty for someone nobody waits for", async ({
    makeUser,
    makeMember,
  }) => {
    const roomId = await ctx.makeRoom({ withBob: true });
    await ctx.post(ctx.alice, roomId, {
      body: "review?",
      askEmail: ctx.bob.email,
    });
    const colleague = await makeUser();
    await makeMember(colleague.id, ctx.organizationId);

    expect(await waiting(colleague)).toEqual([]);
  });
});
