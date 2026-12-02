import { ADMIN_ROLE_NAME, RouteId } from "@archestra/shared";
import { requiredEndpointPermissionsMap } from "@archestra/shared/access-control";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { User } from "@/types";
import memberRoutes from "./member";

describe("GET /api/members/:userId/owned-resources", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let user: User;

  beforeEach(async ({ makeAdmin, makeMember, makeOrganization }) => {
    organizationId = (await makeOrganization()).id;
    user = await makeAdmin();
    await makeMember(user.id, organizationId, { role: ADMIN_ROLE_NAME });

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      Object.assign(request, { organizationId, user });
    });
    await app.register(memberRoutes);
  });

  afterEach(async () => {
    await app.close();
  });

  test("lists what moves to a new owner, with who uses it, and counts what is deleted", async ({
    makeInternalAgent,
    makeMember,
    makeSkill,
    makeTeam,
    makeUser,
  }) => {
    const member = await makeUser();
    await makeMember(member.id, organizationId);
    const colleague = await makeUser();
    await makeMember(colleague.id, organizationId);
    const team = await makeTeam(organizationId, user.id, {
      name: "Support team",
    });
    const teamAgent = await makeInternalAgent({
      organizationId,
      authorId: member.id,
      name: "Support triage",
      access: { teams: [team.id] },
    });
    const sharedSkill = await makeSkill(organizationId, {
      authorId: member.id,
      access: { users: [colleague.id] },
    });
    const personalAlpha = await makeInternalAgent({
      organizationId,
      authorId: member.id,
      name: "Alpha Personal",
      access: "personal",
    });
    const personalBeta = await makeInternalAgent({
      organizationId,
      authorId: member.id,
      name: "Beta Personal",
      access: "personal",
    });

    const response = await app.inject({
      method: "GET",
      url: `/api/members/${member.id}/owned-resources`,
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    expect(body.shared).toEqual(
      expect.arrayContaining([
        {
          id: teamAgent.id,
          kind: "agent",
          name: "Support triage",
          ownerId: member.id,
          sharedWith: {
            organization: false,
            teams: ["Support team"],
            people: 0,
            leavingPeople: 0,
          },
        },
        {
          id: sharedSkill.id,
          kind: "skill",
          name: sharedSkill.name,
          ownerId: member.id,
          sharedWith: {
            organization: false,
            teams: [],
            people: 1,
            leavingPeople: 0,
          },
        },
      ]),
    );
    expect(body.shared).toHaveLength(2);
    expect(body.personal).toEqual([
      {
        kind: "agent",
        count: 2,
        items: [
          { id: personalAlpha.id, name: "Alpha Personal", ownerId: member.id },
          { id: personalBeta.id, name: "Beta Personal", ownerId: member.id },
        ],
      },
    ]);
  });

  test("answers 404 for someone outside the organization", async ({
    makeUser,
  }) => {
    const outsider = await makeUser();
    const response = await app.inject({
      method: "GET",
      url: `/api/members/${outsider.id}/owned-resources`,
    });
    expect(response.statusCode).toBe(404);
  });

  test("requires member delete permission", () => {
    expect(
      requiredEndpointPermissionsMap[RouteId.GetMemberOwnedResources],
    ).toEqual({ member: ["delete"] });
    expect(
      requiredEndpointPermissionsMap[RouteId.GetMembersOwnedResources],
    ).toEqual({ member: ["delete"] });
  });

  test("POST /api/members/owned-resources describes several members together, each resource against its own owner", async ({
    makeInternalAgent,
    makeMember,
    makeSkill,
    makeUser,
  }) => {
    const first = await makeUser();
    await makeMember(first.id, organizationId);
    const second = await makeUser();
    await makeMember(second.id, organizationId);
    const outsider = await makeUser();
    // Shared by the first member with the second, who leaves with them: it
    // still moves to the new owner, and nobody who stays is counted.
    const sharedSkill = await makeSkill(organizationId, {
      authorId: first.id,
      access: { users: [second.id] },
    });
    const secondAgent = await makeInternalAgent({
      organizationId,
      authorId: second.id,
      name: "Second's shared agent",
      access: { users: [first.id, user.id] },
    });
    const createdPersonal = [];
    for (const [index, authorId] of [
      first.id,
      second.id,
      second.id,
    ].entries()) {
      createdPersonal.push(
        await makeInternalAgent({
          organizationId,
          authorId,
          name: `Personal Agent ${index + 1}`,
          access: "personal",
        }),
      );
    }
    // Owned by someone who is not in the request.
    await makeInternalAgent({
      organizationId,
      authorId: user.id,
      access: "personal",
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/members/owned-resources",
      payload: { userIds: [first.id, second.id, second.id, outsider.id] },
    });

    expect(response.statusCode, response.body).toBe(200);
    const body = response.json();
    expect(body.shared).toHaveLength(2);
    expect(body.shared).toEqual(
      expect.arrayContaining([
        {
          id: sharedSkill.id,
          kind: "skill",
          name: sharedSkill.name,
          ownerId: first.id,
          sharedWith: {
            organization: false,
            teams: [],
            people: 0,
            leavingPeople: 1,
          },
        },
        {
          // Used by the first member, who leaves, and by the admin, who stays.
          id: secondAgent.id,
          kind: "agent",
          name: "Second's shared agent",
          ownerId: second.id,
          sharedWith: {
            organization: false,
            teams: [],
            people: 1,
            leavingPeople: 1,
          },
        },
      ]),
    );
    expect(body.personal).toEqual([
      {
        kind: "agent",
        count: 3,
        items: [
          {
            id: createdPersonal[0].id,
            name: "Personal Agent 1",
            ownerId: first.id,
          },
          {
            id: createdPersonal[1].id,
            name: "Personal Agent 2",
            ownerId: second.id,
          },
          {
            id: createdPersonal[2].id,
            name: "Personal Agent 3",
            ownerId: second.id,
          },
        ],
      },
    ]);

    const none = await app.inject({
      method: "POST",
      url: "/api/members/owned-resources",
      payload: { userIds: [outsider.id] },
    });
    expect(none.json()).toEqual({ shared: [], personal: [] });
    const empty = await app.inject({
      method: "POST",
      url: "/api/members/owned-resources",
      payload: { userIds: [] },
    });
    expect(empty.statusCode).toBe(400);
  });
});
