import AuditLogModel from "@/models/audit-log";
import { describe, expect, test } from "@/test";
import { useRoomTestApp } from "@/test/room-route-app";
import { drainBackgroundWork } from "@/utils/background-work";

describe("POST /api/rooms", () => {
  const ctx = useRoomTestApp();

  const create = (user: { id: string }, name: string) =>
    ctx.app.inject({
      method: "POST",
      url: "/api/rooms",
      headers: ctx.as(user),
      payload: { name },
    });

  test("creates a room whose creator is a member, and nothing is audited", async () => {
    const response = await create(ctx.alice, "design");

    expect(response.statusCode, response.body).toBe(200);
    const room = response.json();
    expect(room).toEqual({
      id: expect.any(String),
      name: "design",
      topic: "",
      intro: "",
      remindEvery: 5,
      autoJoin: true,
      private: false,
      inviteCode: expect.any(String),
    });

    // The creator can use it straight away; nobody else can.
    expect(
      (await ctx.post(ctx.alice, room.id, { body: "hello" })).statusCode,
    ).toBe(200);
    expect(
      (await ctx.post(ctx.bob, room.id, { body: "hello" })).statusCode,
    ).toBe(404);

    // Rooms are not audited.
    await drainBackgroundWork();
    const audit = await AuditLogModel.findPaginated({
      organizationId: ctx.organizationId,
      limit: 10,
      offset: 0,
    });
    expect(audit.data).toEqual([]);
  });

  test("takes a topic, an intro and a reminder interval, within bounds", async () => {
    const settings = {
      topic: "The checkout redesign",
      intro: "Read docs/checkout.md before you post.",
      remindEvery: 12,
    };
    const createWith = (name: string, extra: object) =>
      ctx.app.inject({
        method: "POST",
        url: "/api/rooms",
        headers: ctx.as(ctx.alice),
        payload: { name, ...extra },
      });

    const created = await createWith("checkout", settings);
    const listed = await ctx.app.inject({
      method: "GET",
      url: "/api/rooms",
      headers: ctx.as(ctx.alice),
    });

    expect(created.statusCode, created.body).toBe(200);
    expect(created.json()).toEqual({
      id: expect.any(String),
      name: "checkout",
      ...settings,
      autoJoin: true,
      private: false,
      inviteCode: expect.any(String),
    });
    expect(listed.json().rooms).toEqual([
      { ...created.json(), members: ["Alice"] },
    ]);
    expect((await createWith("a", { remindEvery: 0 })).statusCode).toBe(400);
    expect((await createWith("b", { remindEvery: 1001 })).statusCode).toBe(400);
    expect((await createWith("c", { remindEvery: 1.5 })).statusCode).toBe(400);
  });

  test("takes auto-join turned off and a private room, and gives both back", async () => {
    const created = await ctx.app.inject({
      method: "POST",
      url: "/api/rooms",
      headers: ctx.as(ctx.alice),
      payload: { name: "notes", autoJoin: false, private: true },
    });
    const listed = await ctx.app.inject({
      method: "GET",
      url: "/api/rooms",
      headers: ctx.as(ctx.alice),
    });

    expect(created.statusCode, created.body).toBe(200);
    expect(created.json()).toMatchObject({ autoJoin: false, private: true });
    expect(listed.json().rooms).toEqual([
      { ...created.json(), members: ["Alice"] },
    ]);
  });

  test("refuses a name the organization already has, whoever asks", async () => {
    expect((await create(ctx.alice, "design")).statusCode).toBe(200);

    const again = await create(ctx.bob, "design");

    expect(again.statusCode).toBe(409);
    expect(again.json().error.message).toContain("design");
  });

  test("lets another organization use the same name", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const outsider = await makeUser();
    await makeMember(outsider.id, (await makeOrganization()).id);
    expect((await create(ctx.alice, "design")).statusCode).toBe(200);

    expect((await create(outsider, "design")).statusCode).toBe(200);
  });

  test("refuses a service account: rooms have people as members", async ({
    makeServiceAccountToken,
  }) => {
    const account = await makeServiceAccountToken({
      organizationId: ctx.organizationId,
    });

    const response = await ctx.app.inject({
      method: "POST",
      url: "/api/rooms",
      headers: { authorization: account.value },
      payload: { name: "design" },
    });

    expect(response.statusCode, response.body).toBe(403);
    expect(response.json().error.message).toBe("Rooms are for user accounts");
  });
});
