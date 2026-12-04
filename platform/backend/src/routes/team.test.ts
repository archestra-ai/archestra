import { vi } from "vitest";
import { betterAuth } from "@/auth";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import { MemberModel } from "@/models";
import AuditLogModel from "@/models/audit-log";
import TeamModel from "@/models/team";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { User } from "@/types";

describe("team routes", () => {
  let app: FastifyInstanceWithZod;
  let adminUser: User;
  let organizationId: string;

  beforeEach(async ({ makeAdmin, makeMember, makeOrganization }) => {
    vi.clearAllMocks();
    vi.spyOn(betterAuth.api, "getSession").mockImplementation(
      async () => ({ user: { id: adminUser.id } }) as never,
    );

    adminUser = await makeAdmin();
    const organization = await makeOrganization();
    organizationId = organization.id;
    await makeMember(adminUser.id, organizationId, { role: "admin" });

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      (
        request as typeof request & {
          user: unknown;
          organizationId: string;
        }
      ).user = adminUser;
      (
        request as typeof request & {
          user: { id: string };
          organizationId: string;
        }
      ).organizationId = organizationId;
    });

    const { default: teamRoutes } = await import("./team");
    registerAuditLogHook(app);
    await app.register(teamRoutes);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  test("persists and audits team role replacement and rejects grants the caller lacks", async ({
    makeTeam,
    makeCustomRole,
  }) => {
    const team = await makeTeam(organizationId, adminUser.id);
    const role = await makeCustomRole(organizationId, {
      role: "log_reader",
      permission: { log: ["read"] },
    });
    const result = await app.inject({
      method: "PUT",
      url: `/api/teams/${team.id}`,
      payload: { roles: [role.role] },
    });
    expect(result.statusCode).toBe(200);
    expect(result.json().roles).toEqual([role.role]);
    const audit = await AuditLogModel.findPaginated({
      organizationId,
      limit: 10,
      offset: 0,
      resourceId: team.id,
    });
    expect(audit.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "team.updated",
          before: expect.objectContaining({ roles: [] }),
          after: expect.objectContaining({ roles: [role.role] }),
        }),
      ]),
    );
    await MemberModel.updateRole(adminUser.id, organizationId, "member");
    const denied = await app.inject({
      method: "PUT",
      url: `/api/teams/${team.id}`,
      payload: { roles: ["admin"] },
    });
    expect(denied.statusCode).toBe(403);
  });

  test("checks a team's organization without loading its members", async ({
    makeTeam,
  }) => {
    const team = await makeTeam(organizationId, adminUser.id);
    const doomed = await makeTeam(organizationId, adminUser.id);
    const loadMembers = vi.spyOn(TeamModel, "getTeamMembers");

    const update = await app.inject({
      method: "PUT",
      url: `/api/teams/${team.id}`,
      payload: { name: "Renamed team" },
    });
    expect(update.statusCode, update.body).toBe(200);
    // Only the updated team in the response lists its members.
    expect(loadMembers).toHaveBeenCalledTimes(1);
    loadMembers.mockClear();

    const added = await app.inject({
      method: "POST",
      url: `/api/teams/${team.id}/external-groups`,
      payload: { groupIdentifier: "engineering" },
    });
    expect(added.statusCode, added.body).toBe(200);
    const groups = await app.inject({
      method: "GET",
      url: `/api/teams/${team.id}/external-groups`,
    });
    expect(groups.statusCode, groups.body).toBe(200);
    const removed = await app.inject({
      method: "DELETE",
      url: `/api/teams/${team.id}/external-groups/${added.json().id}`,
    });
    expect(removed.statusCode, removed.body).toBe(200);
    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/teams/${doomed.id}`,
    });
    expect(deleted.statusCode, deleted.body).toBe(200);

    expect(loadMembers).not.toHaveBeenCalled();
  });

  test("a team manager links a group only to a team whose access they could hand a member", async ({
    makeTeam,
    makeUser,
    makeMember,
    makeCustomRole,
    makeAgent,
  }) => {
    const shared = await makeTeam(organizationId, adminUser.id);
    const plain = await makeTeam(organizationId, adminUser.id);
    await makeAgent({
      organizationId,
      agentType: "agent",
      access: { teams: [shared.id], level: "use" },
    });
    const role = await makeCustomRole(organizationId, {
      permission: { team: ["read", "update"] },
    });
    const manager = await makeUser();
    await makeMember(manager.id, organizationId, { role: role.role });
    adminUser = manager;
    const link = (teamId: string) =>
      app.inject({
        method: "POST",
        url: `/api/teams/${teamId}/external-groups`,
        payload: { groupIdentifier: "engineering" },
      });

    const refused = await link(shared.id);
    expect(refused.statusCode, refused.body).toBe(403);
    expect(await TeamModel.getExternalGroups(shared.id)).toEqual([]);

    const linked = await link(plain.id);
    expect(linked.statusCode, linked.body).toBe(200);
  });

  test("a team manager makes someone a team's admin only when they could add a member to it", async ({
    makeTeam,
    makeTeamMember,
    makeUser,
    makeMember,
    makeCustomRole,
    makeAgent,
  }) => {
    const shared = await makeTeam(organizationId, adminUser.id);
    const plain = await makeTeam(organizationId, adminUser.id);
    await makeAgent({
      organizationId,
      agentType: "agent",
      access: { teams: [shared.id], level: "use" },
    });
    const teammate = await makeUser();
    await makeTeamMember(shared.id, teammate.id);
    await makeTeamMember(plain.id, teammate.id);
    const role = await makeCustomRole(organizationId, {
      permission: { team: ["read", "update"] },
    });
    const manager = await makeUser();
    await makeMember(manager.id, organizationId, { role: role.role });
    adminUser = manager;
    const promote = (teamId: string) =>
      app.inject({
        method: "PUT",
        url: `/api/teams/${teamId}/members/${teammate.id}`,
        payload: { role: "admin" },
      });

    // A team's admin adds members without the delegation check.
    const refused = await promote(shared.id);
    expect(refused.statusCode, refused.body).toBe(403);
    expect(await TeamModel.isUserTeamAdmin(shared.id, teammate.id)).toBe(false);

    const promoted = await promote(plain.id);
    expect(promoted.statusCode, promoted.body).toBe(200);
  });

  describe("PUT /api/teams/:id", () => {
    test("team admins may edit their own team's metadata without organization-wide team update", async ({
      makeTeam,
      makeTeamMember,
    }) => {
      await MemberModel.updateRole(adminUser.id, organizationId, "member");
      const own = await makeTeam(organizationId, adminUser.id);
      const other = await makeTeam(organizationId, adminUser.id);
      await makeTeamMember(own.id, adminUser.id, { role: "admin" });
      await makeTeamMember(other.id, adminUser.id, { role: "member" });
      const response = await app.inject({
        method: "PUT",
        url: `/api/teams/${own.id}`,
        payload: { name: "Renamed team", description: "Updated team metadata" },
      });
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json()).toMatchObject({
        name: "Renamed team",
        description: "Updated team metadata",
      });
      const audit = await AuditLogModel.findPaginated({
        organizationId,
        resourceId: own.id,
        offset: 0,
        limit: 10,
      });
      expect(audit.data).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            after: expect.objectContaining({ name: "Renamed team" }),
          }),
        ]),
      );
      const denied = await app.inject({
        method: "PUT",
        url: `/api/teams/${other.id}`,
        payload: { name: "Unauthorized rename" },
      });
      expect(denied.statusCode).toBe(403);
    });
  });
});
