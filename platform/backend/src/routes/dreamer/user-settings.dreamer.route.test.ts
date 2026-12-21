import { MEMBER_ROLE_NAME } from "@archestra/shared";
import {
  DREAMER_INSTRUCTIONS_MAX,
  type DreamerUserSettings,
} from "@archestra/shared/dreamer";
import DreamerSettingsModel from "@/models/dreamer-settings";
import DreamerUserSettingsModel from "@/models/dreamer-user-settings";
import dreamerRoutes from "@/routes/dreamer/dreamer.routes";
import { describe, expect, test } from "@/test";
import { authenticatedRouteApp } from "@/test/authenticated-route-app";
import { useDreamerTestApp } from "@/test/dreamer-route-app";

describe("/api/dreamer/user-settings", () => {
  const ctx = useDreamerTestApp();

  const put = (user: { id: string }, payload: Record<string, unknown>) =>
    ctx.app.inject({
      method: "PUT",
      url: "/api/dreamer/user-settings",
      headers: ctx.as(user),
      payload,
    });

  const read = async (user: { id: string }) => {
    const response = await ctx.app.inject({
      method: "GET",
      url: "/api/dreamer/user-settings",
      headers: ctx.as(user),
    });
    expect(response.statusCode, response.body).toBe(200);
    return (response.json() as DreamerUserSettings).instructions;
  };

  test("each person reads and writes only their own steering", async () => {
    expect(await read(ctx.alice)).toBeNull();

    const response = await put(ctx.alice, {
      instructions: "  Prefer small skills.  ",
    });
    expect(response.statusCode, response.body).toBe(200);
    expect((response.json() as DreamerUserSettings).instructions).toBe(
      "Prefer small skills.",
    );
    expect(
      (await put(ctx.member, { instructions: "Keep rules terse." })).statusCode,
    ).toBe(200);

    expect(await read(ctx.alice)).toBe("Prefer small skills.");
    expect(await read(ctx.member)).toBe("Keep rules terse.");
    expect(await read(ctx.bob)).toBeNull();
  });

  test("a user or organization in the body is ignored", async ({
    makeOrganization,
  }) => {
    const other = await makeOrganization();
    expect(
      (await put(ctx.bob, { instructions: "Bob's own." })).statusCode,
    ).toBe(200);

    const response = await put(ctx.alice, {
      instructions: "Alice's own.",
      userId: ctx.bob.id,
      organizationId: other.id,
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(await read(ctx.bob)).toBe("Bob's own.");
    expect(await read(ctx.alice)).toBe("Alice's own.");
    expect(
      await DreamerUserSettingsModel.find({
        organizationId: other.id,
        userId: ctx.alice.id,
      }),
    ).toBeNull();
  });

  test("a person's steering in one organization is apart from another's", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    // Alice's own steering kept in another organization she belongs to.
    const other = await makeOrganization();
    await makeMember(ctx.alice.id, other.id, { role: MEMBER_ROLE_NAME });
    await DreamerUserSettingsModel.put({
      organizationId: other.id,
      userId: ctx.alice.id,
      instructions: "In the other.",
    });
    expect(await read(ctx.alice)).toBeNull();

    expect(
      (await put(ctx.alice, { instructions: "In this one." })).statusCode,
    ).toBe(200);
    expect(
      await DreamerUserSettingsModel.find({
        organizationId: other.id,
        userId: ctx.alice.id,
      }),
    ).toMatchObject({ instructions: "In the other." });

    // A person of the other organization writes there, not here.
    const stranger = await makeUser({ name: "Sam" });
    await makeMember(stranger.id, other.id, { role: MEMBER_ROLE_NAME });
    const otherApp = await authenticatedRouteApp({
      organizationId: other.id,
      routes: [dreamerRoutes],
    });
    try {
      const written = await otherApp.inject({
        method: "PUT",
        url: "/api/dreamer/user-settings",
        headers: ctx.as(stranger),
        payload: { instructions: "Sam's own." },
      });
      expect(written.statusCode, written.body).toBe(200);
    } finally {
      await otherApp.close();
    }
    expect(
      await DreamerUserSettingsModel.find({
        organizationId: other.id,
        userId: stranger.id,
      }),
    ).toMatchObject({ instructions: "Sam's own." });
    expect(
      await DreamerUserSettingsModel.find({
        organizationId: ctx.organizationId,
        userId: stranger.id,
      }),
    ).toBeNull();
    expect(await read(ctx.alice)).toBe("In this one.");
  });

  test("the steering is capped, and blank is none", async () => {
    expect(
      (
        await put(ctx.alice, {
          instructions: "x".repeat(DREAMER_INSTRUCTIONS_MAX),
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await put(ctx.alice, {
          instructions: "x".repeat(DREAMER_INSTRUCTIONS_MAX + 1),
        })
      ).statusCode,
    ).toBe(400);
    expect(await read(ctx.alice)).toHaveLength(DREAMER_INSTRUCTIONS_MAX);

    expect((await put(ctx.alice, { instructions: " \n " })).statusCode).toBe(
      200,
    );
    expect(await read(ctx.alice)).toBeNull();
  });

  test("a run reads the organization's steering and each person's own", async ({
    makeOrganization,
  }) => {
    expect(
      (await put(ctx.admin, { instructions: "Admin's own." })).statusCode,
    ).toBe(200);
    expect(
      (await put(ctx.alice, { instructions: "Alice's own." })).statusCode,
    ).toBe(200);
    expect((await put(ctx.bob, { instructions: "" })).statusCode).toBe(200);
    expect(
      (
        await ctx.app.inject({
          method: "PUT",
          url: "/api/dreamer/settings/admin",
          headers: ctx.as(ctx.admin),
          payload: { instructions: "Focus on CI.", decision: null },
        })
      ).statusCode,
    ).toBe(200);
    const other = await makeOrganization();
    await DreamerUserSettingsModel.put({
      organizationId: other.id,
      userId: ctx.carol.id,
      instructions: "Elsewhere.",
    });

    const effective = await DreamerSettingsModel.effectiveInstructions(
      ctx.organizationId,
    );

    expect(effective.organization).toBe("Focus on CI.");
    expect(Object.fromEntries(effective.personal)).toEqual({
      [ctx.admin.id]: "Admin's own.",
      [ctx.alice.id]: "Alice's own.",
    });
  });
});
