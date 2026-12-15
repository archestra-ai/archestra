import { vi } from "vitest";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import {
  canManageTeam,
  canReadTeam,
  cleanupCredentialSourcesAfterMemberRemoval,
  getTeamForOrg,
  holdsTeamGrant,
} from "./team-authorization";

describe("team-authorization service", () => {
  let organizationId: string;
  let creatorId: string;

  afterEach(() => vi.restoreAllMocks());

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    const org = await makeOrganization();
    organizationId = org.id;
    const creator = await makeUser();
    creatorId = creator.id;
    await makeMember(creator.id, org.id, { role: "admin" });
  });

  describe("getTeamForOrg", () => {
    test("returns the team when it belongs to the org", async ({
      makeTeam,
    }) => {
      const team = await makeTeam(organizationId, creatorId, { name: "T" });
      const result = await getTeamForOrg({ teamId: team.id, organizationId });
      expect(result?.id).toBe(team.id);
    });

    test("returns the team without its members unless asked", async ({
      makeTeam,
      makeTeamMember,
    }) => {
      const team = await makeTeam(organizationId, creatorId);
      await makeTeamMember(team.id, creatorId);

      const row = await getTeamForOrg({ teamId: team.id, organizationId });
      expect(row).not.toHaveProperty("members");
      const withMembers = await getTeamForOrg({
        teamId: team.id,
        organizationId,
        includeMembers: true,
      });
      expect(withMembers?.members).toHaveLength(1);
    });

    test("returns null for a team in another org", async ({
      makeTeam,
      makeOrganization,
      makeUser,
    }) => {
      const otherOrg = await makeOrganization();
      const otherUser = await makeUser();
      const team = await makeTeam(otherOrg.id, otherUser.id);
      const result = await getTeamForOrg({ teamId: team.id, organizationId });
      expect(result).toBeNull();
    });

    test("returns null for a missing team", async () => {
      const result = await getTeamForOrg({
        teamId: crypto.randomUUID(),
        organizationId,
      });
      expect(result).toBeNull();
    });
  });

  describe("canManageTeam", () => {
    test("an org team manager can manage any team", async ({ makeTeam }) => {
      const team = await makeTeam(organizationId, creatorId);
      const result = await canManageTeam({
        isOrgTeamManager: true,
        userId: creatorId,
        organizationId,
        teamId: team.id,
      });
      expect(result).toBe(true);
    });

    test("someone given edit access to a team can manage it", async ({
      makeTeam,
      makeUser,
      makeMember,
      makeTeamMember,
    }) => {
      const team = await makeTeam(organizationId, creatorId);
      const user = await makeUser();
      await makeMember(user.id, organizationId, { role: "member" });
      await makeTeamMember(team.id, user.id, { manages: true });
      const result = await canManageTeam({
        isOrgTeamManager: false,
        userId: user.id,
        organizationId,
        teamId: team.id,
      });
      expect(result).toBe(true);
    });

    test("a plain team member cannot manage the team", async ({
      makeTeam,
      makeUser,
      makeMember,
      makeTeamMember,
    }) => {
      const team = await makeTeam(organizationId, creatorId);
      const user = await makeUser();
      await makeMember(user.id, organizationId, { role: "member" });
      await makeTeamMember(team.id, user.id);
      const result = await canManageTeam({
        isOrgTeamManager: false,
        userId: user.id,
        organizationId,
        teamId: team.id,
      });
      expect(result).toBe(false);
    });
  });

  describe("canReadTeam", () => {
    test("an org team manager can read any team", async ({ makeTeam }) => {
      const team = await makeTeam(organizationId, creatorId);
      const result = await canReadTeam({
        isOrgTeamManager: true,
        userId: creatorId,
        organizationId,
        teamId: team.id,
      });
      expect(result).toBe(true);
    });

    test("a team member can read their team", async ({
      makeTeam,
      makeUser,
      makeMember,
      makeTeamMember,
    }) => {
      const team = await makeTeam(organizationId, creatorId);
      const user = await makeUser();
      await makeMember(user.id, organizationId, { role: "member" });
      await makeTeamMember(team.id, user.id);
      const result = await canReadTeam({
        isOrgTeamManager: false,
        userId: user.id,
        organizationId,
        teamId: team.id,
      });
      expect(result).toBe(true);
    });

    test("a non-member cannot read the team", async ({
      makeTeam,
      makeUser,
    }) => {
      const team = await makeTeam(organizationId, creatorId);
      const outsider = await makeUser();
      const result = await canReadTeam({
        isOrgTeamManager: false,
        userId: outsider.id,
        organizationId,
        teamId: team.id,
      });
      expect(result).toBe(false);
    });
  });

  describe("holdsTeamGrant", () => {
    test("read access to a team lets someone outside it read it, and nothing more", async ({
      makeTeam,
      makeUser,
      makeMember,
    }) => {
      const team = await makeTeam(organizationId, creatorId);
      const reader = await makeUser();
      await makeMember(reader.id, organizationId, { role: "member" });
      await ResourcePermissionPolicyModel.addSubjectGrant({
        organizationId,
        resource: "team",
        scope: team.id,
        subject: { type: "user", id: reader.id },
        actions: ["read"],
      });
      const caller = { userId: reader.id, organizationId, teamId: team.id };

      expect(await canReadTeam({ ...caller, isOrgTeamManager: false })).toBe(
        true,
      );
      expect(await canManageTeam({ ...caller, isOrgTeamManager: false })).toBe(
        false,
      );
      expect(await holdsTeamGrant({ ...caller, action: "delete" })).toBe(false);
    });

    test("a grant on one team does not reach another", async ({
      makeTeam,
      makeUser,
      makeMember,
      makeTeamMember,
    }) => {
      const managed = await makeTeam(organizationId, creatorId);
      const other = await makeTeam(organizationId, creatorId);
      const user = await makeUser();
      await makeMember(user.id, organizationId, { role: "member" });
      await makeTeamMember(managed.id, user.id, { manages: true });

      expect(
        await holdsTeamGrant({
          userId: user.id,
          organizationId,
          teamId: other.id,
          action: "update",
        }),
      ).toBe(false);
    });

    test("ownOnly leaves out a grant held on every team", async ({
      makeTeam,
      makeUser,
      makeMember,
    }) => {
      const team = await makeTeam(organizationId, creatorId);
      const user = await makeUser();
      await makeMember(user.id, organizationId, { role: "member" });
      await ResourcePermissionPolicyModel.addSubjectGrant({
        organizationId,
        resource: "team",
        scope: "*",
        subject: { type: "user", id: user.id },
        actions: ["read", "update"],
      });
      const caller = {
        userId: user.id,
        organizationId,
        teamId: team.id,
        action: "update" as const,
      };

      expect(await holdsTeamGrant(caller)).toBe(true);
      expect(await holdsTeamGrant({ ...caller, ownOnly: true })).toBe(false);
    });
  });

  describe("cleanupCredentialSourcesAfterMemberRemoval", () => {
    test("returns 0 when the team has no agents", async ({
      makeTeam,
      makeUser,
      makeMember,
    }) => {
      const team = await makeTeam(organizationId, creatorId);
      const removed = await makeUser();
      await makeMember(removed.id, organizationId, { role: "member" });
      const cleaned = await cleanupCredentialSourcesAfterMemberRemoval({
        removedUserId: removed.id,
        teamId: team.id,
        organizationId,
      });
      expect(cleaned).toBe(0);
    });
  });
});
