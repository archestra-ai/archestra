import { describe, expect, test } from "@/test";
import { useRoomTestApp } from "@/test/room-route-app";

describe("GET /api/rooms/all", () => {
  const ctx = useRoomTestApp();

  test("lists every room of the organization, also those the caller is not a member of, with who made each", async () => {
    const shared = await ctx.makeRoom({ name: "shared", withBob: true });
    const aliceOnly = await ctx.makeRoom({ name: "alice-only" });

    const response = await ctx.app.inject({
      method: "GET",
      url: "/api/rooms/all",
      headers: ctx.as(ctx.bob),
    });

    expect(response.statusCode, response.body).toBe(200);
    const room = {
      topic: "",
      intro: "",
      remindEvery: 5,
      inviteCode: expect.any(String),
      createdByName: "Alice",
    };
    expect(response.json()).toEqual({
      rooms: [
        { ...room, id: aliceOnly, name: "alice-only" },
        { ...room, id: shared, name: "shared" },
      ],
    });
  });

  test("the invite code it gives lets the caller join a room they were not in", async () => {
    await ctx.makeRoom({ name: "alice-only" });
    const listed = await ctx.app.inject({
      method: "GET",
      url: "/api/rooms/all",
      headers: ctx.as(ctx.bob),
    });

    const joined = await ctx.join(ctx.bob, listed.json().rooms[0].inviteCode);

    expect(joined.statusCode, joined.body).toBe(200);
  });

  test("lists no room of another organization", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    await ctx.makeRoom({ name: "alice-only" });
    const outsider = await makeUser();
    await makeMember(outsider.id, (await makeOrganization()).id);

    const response = await ctx.app.inject({
      method: "GET",
      url: "/api/rooms/all",
      headers: ctx.as(outsider),
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual({ rooms: [] });
  });
});
