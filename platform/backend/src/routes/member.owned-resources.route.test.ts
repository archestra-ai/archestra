import { ADMIN_ROLE_NAME, RouteId } from "@archestra/shared";
import { requiredEndpointPermissionsMap } from "@archestra/shared/access-control";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { ProjectModel, SkillModel } from "@/models";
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
    await makeInternalAgent({
      organizationId,
      authorId: member.id,
      access: "personal",
    });
    await makeInternalAgent({
      organizationId,
      authorId: member.id,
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
          sharedWith: {
            organization: false,
            teams: ["Support team"],
            people: 0,
          },
        },
        {
          id: sharedSkill.id,
          kind: "skill",
          name: sharedSkill.name,
          sharedWith: { organization: false, teams: [], people: 1 },
        },
      ]),
    );
    expect(body.shared).toHaveLength(2);
    expect(body.personal).toEqual([{ kind: "agent", count: 2 }]);
  });

  test("lists the teams the member created and the projects they share as moving, and counts their private projects as deleted", async ({
    makeMember,
    makeTeam,
    makeTeamMember,
    makeUser,
  }) => {
    const member = await makeUser();
    await makeMember(member.id, organizationId);
    const colleague = await makeUser();
    await makeMember(colleague.id, organizationId);
    const created = await makeTeam(organizationId, member.id, {
      name: "Field team",
    });
    await makeTeamMember(created.id, member.id);
    await makeTeamMember(created.id, colleague.id);
    await makeTeam(organizationId, user.id, { name: "Someone else's team" });
    const shared = await ProjectModel.create(
      { organizationId, userId: member.id, name: "Launch plan" },
      {
        initialPermissionGrants: [
          {
            subject: { type: "team", id: created.id },
            actions: ["read", "use"],
          },
        ],
      },
    );
    await ProjectModel.create({
      organizationId,
      userId: member.id,
      name: "Private notes",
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
          id: created.id,
          kind: "team",
          name: "Field team",
          // Its members, without the one leaving.
          sharedWith: { organization: false, teams: [], people: 1 },
        },
        {
          id: shared.id,
          kind: "project",
          name: "Launch plan",
          sharedWith: {
            organization: false,
            teams: ["Field team"],
            people: 0,
          },
        },
      ]),
    );
    expect(body.shared).toHaveLength(2);
    expect(body.personal).toEqual([{ kind: "project", count: 1 }]);
  });

  test("someone who may remove members but holds less than the member is told so, and the removal is refused", async ({
    makeCustomRole,
    makeMember,
    makeSkill,
    makeUser,
  }) => {
    // The new owner gets full access to what moves. A role that can remove
    // members and nothing else must not collect an admin's work that way.
    const offboarder = await makeUser();
    const role = await makeCustomRole(organizationId, {
      permission: { member: ["read", "delete"] },
    });
    await makeMember(offboarder.id, organizationId, { role: role.role });
    const departing = await makeUser();
    const membership = await makeMember(departing.id, organizationId, {
      role: ADMIN_ROLE_NAME,
    });
    const skill = await makeSkill(organizationId, {
      authorId: departing.id,
      access: "org",
    });

    // An admin asking sees no warning.
    const asAdmin = await app.inject({
      url: `/api/members/${departing.id}/owned-resources`,
    });
    expect(asAdmin.json().blockedReason).toBeNull();
    expect(asAdmin.json().missingPermissions).toEqual([]);

    user = offboarder;
    const owned = await app.inject({
      url: `/api/members/${departing.id}/owned-resources`,
    });
    expect(owned.json().blockedReason).toContain("Ask an administrator");
    expect(owned.json().missingPermissions).toContain("agent:read");
    expect(owned.json().missingPermissions).not.toContain("member:delete");

    const removal = await app.inject({
      method: "DELETE",
      url: "/api/members/bulk",
      payload: { targets: [{ kind: "member", id: membership.id }] },
    });
    expect(removal.json().succeeded).toEqual([]);
    expect(removal.json().failed[0].error).toBe(owned.json().blockedReason);
    expect((await SkillModel.findById(skill.id))?.authorId).toBe(departing.id);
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
  });
});
