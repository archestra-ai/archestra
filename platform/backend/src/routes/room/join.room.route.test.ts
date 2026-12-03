import AuditLogModel from "@/models/audit-log";
import { describe, expect, test } from "@/test";
import { useRoomTestApp } from "@/test/room-route-app";
import { drainBackgroundWork } from "@/utils/background-work";

describe("POST /api/rooms/join", () => {
  const ctx = useRoomTestApp();

  const createRoom = async (name = "design") =>
    (
      await ctx.app.inject({
        method: "POST",
        url: "/api/rooms",
        headers: ctx.as(ctx.alice),
        payload: { name },
      })
    ).json() as { id: string; inviteCode: string };
  const rooms = async (user: { id: string }) =>
    (
      await ctx.app.inject({
        method: "GET",
        url: "/api/rooms",
        headers: ctx.as(user),
      })
    ).json().rooms;

  test("the invite code makes its holder a member, and the join is audited", async () => {
    const room = await createRoom();
    expect((await ctx.post(ctx.bob, room.id, { body: "hi" })).statusCode).toBe(
      404,
    );

    const joined = await ctx.join(ctx.bob, room.inviteCode);

    expect(joined.statusCode, joined.body).toBe(200);
    expect(joined.json()).toEqual({
      id: room.id,
      name: "design",
      topic: "",
      intro: "",
      remindEvery: 5,
      inviteCode: room.inviteCode,
    });
    expect((await ctx.post(ctx.bob, room.id, { body: "hi" })).statusCode).toBe(
      200,
    );
    expect(await rooms(ctx.bob)).toEqual([joined.json()]);

    await drainBackgroundWork();
    const audit = await AuditLogModel.findPaginated({
      organizationId: ctx.organizationId,
      resourceId: room.id,
      limit: 10,
      offset: 0,
    });
    expect(audit.data).toContainEqual(
      expect.objectContaining({
        action: "room.updated",
        outcome: "success",
        resourceType: "room",
        actorId: ctx.bob.id,
        after: expect.objectContaining({
          members: [ctx.alice.email, ctx.bob.email].sort(),
        }),
      }),
    );
    // The log is read by people who are not members: it never holds the code.
    expect(JSON.stringify(audit.data)).not.toContain(room.inviteCode);
  });

  test("joining again changes nothing", async () => {
    const room = await createRoom();
    await ctx.join(ctx.bob, room.inviteCode);
    await ctx.post(ctx.bob, room.id, { body: "hi" });

    const again = await ctx.join(ctx.bob, room.inviteCode);
    const byCreator = await ctx.join(ctx.alice, room.inviteCode);

    expect(again.statusCode, again.body).toBe(200);
    expect(byCreator.statusCode, byCreator.body).toBe(200);
    expect(await rooms(ctx.bob)).toEqual([again.json()]);
    expect((await ctx.post(ctx.bob, room.id, { body: "hi" })).statusCode).toBe(
      200,
    );
  });

  test("every room has its own code, and a code opens only its room", async () => {
    const design = await createRoom("design");
    const build = await createRoom("build");

    await ctx.join(ctx.bob, build.inviteCode);

    expect(design.inviteCode).not.toBe(build.inviteCode);
    expect(design.inviteCode.length).toBeGreaterThanOrEqual(32);
    expect(await rooms(ctx.bob)).toEqual([
      expect.objectContaining({ id: build.id }),
    ]);
  });

  test("an unknown code and the code of another organization's room get the same 404", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const room = await createRoom();
    const outsider = await makeUser();
    await makeMember(outsider.id, (await makeOrganization()).id);

    const unknown = await ctx.join(ctx.bob, "no-such-code");
    const otherOrganization = await ctx.join(outsider, room.inviteCode);

    expect(unknown.statusCode).toBe(404);
    expect(otherOrganization.statusCode).toBe(404);
    expect(otherOrganization.json()).toEqual(unknown.json());
    expect((await ctx.post(outsider, room.id, { body: "hi" })).statusCode).toBe(
      404,
    );
  });

  test("a room id is not a way in", async () => {
    const room = await createRoom();

    const response = await ctx.join(ctx.bob, room.id);

    expect(response.statusCode).toBe(404);
    expect(await rooms(ctx.bob)).toEqual([]);
  });
});
