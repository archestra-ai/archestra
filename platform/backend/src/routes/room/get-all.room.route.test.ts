import { describe, expect, test } from "@/test";
import { useRoomTestApp } from "@/test/room-route-app";

describe("GET /api/rooms/all", () => {
  const ctx = useRoomTestApp();

  test("lists every room of the organization that is not private, with who made each", async () => {
    const shared = await ctx.makeRoom({ name: "shared" });
    const other = await ctx.makeRoom({ name: "other" });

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
      autoJoin: true,
      private: false,
      createdByName: "Alice",
    };
    expect(response.json()).toEqual({
      rooms: [
        { ...room, id: other, name: "other" },
        { ...room, id: shared, name: "shared" },
      ],
    });
  });

  test("leaves out the private rooms other people made, and lists the caller's own", async () => {
    await ctx.makeRoom({ name: "open" });
    await ctx.makeRoom({ name: "alice-notes", private: true });
    const all = async (user: { id: string }) =>
      (
        await ctx.app.inject({
          method: "GET",
          url: "/api/rooms/all",
          headers: ctx.as(user),
        })
      )
        .json()
        .rooms.map((room: { name: string }) => room.name);

    expect(await all(ctx.bob)).toEqual(["open"]);
    expect(await all(ctx.alice)).toEqual(["alice-notes", "open"]);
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
