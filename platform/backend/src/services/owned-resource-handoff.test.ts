import { ADMIN_ROLE_NAME, OWNER_ROLE_NAME } from "@archestra/shared";
import { and, eq } from "drizzle-orm";
import db, { schema } from "@/database";
import {
  AgentModel,
  InternalMcpCatalogModel,
  MemberModel,
  OrganizationModel,
  ProjectModel,
  SkillModel,
  TeamModel,
  UserModel,
} from "@/models";
import FileModel from "@/models/file";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import ScheduleTriggerModel from "@/models/schedule-trigger";
import WebhookTriggerModel from "@/models/webhook-trigger";
import { describe, expect, type TestFixtures, test } from "@/test";
import { removeMemberTarget } from "./member-removal";
import { describeOwnedResources } from "./owned-resource-handoff";

describe("handing off a departing member's shared resources", () => {
  test("an admin who removes a member becomes the owner of everything the member shared, and personal items are still deleted", async ({
    makeAccount,
    makeInternalAgent,
    makeInternalMcpCatalog,
    makeMember,
    makeOrganization,
    makeSkill,
    makeTeam,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const admin = await makeUser();
    const departing = await makeUser();
    await makeMember(admin.id, organization.id, { role: ADMIN_ROLE_NAME });
    await makeMember(departing.id, organization.id);
    await makeAccount(departing.id);
    const team = await makeTeam(organization.id, admin.id);

    const teamAgent = await makeInternalAgent({
      organizationId: organization.id,
      authorId: departing.id,
      access: { teams: [team.id] },
    });
    const personalAgent = await makeInternalAgent({
      organizationId: organization.id,
      authorId: departing.id,
      access: "personal",
    });
    const teamSkill = await makeSkill(organization.id, {
      authorId: departing.id,
      access: { teams: [team.id] },
    });
    const orgCatalog = await makeInternalMcpCatalog({
      organizationId: organization.id,
      authorId: departing.id,
      access: "org",
    });

    const member = await MemberModel.getByUserId(departing.id, organization.id);
    await expect(
      removeMemberTarget({
        organizationId: organization.id,
        actorUserId: admin.id,
        target: { kind: "member", id: member?.id ?? "" },
      }),
    ).resolves.toEqual({ status: "removed" });

    expect((await AgentModel.findById(teamAgent.id))?.authorId).toBe(admin.id);
    expect((await SkillModel.findById(teamSkill.id))?.authorId).toBe(admin.id);
    expect(
      (
        await InternalMcpCatalogModel.findById(orgCatalog.id, {
          organizationId: organization.id,
          expandSecrets: false,
        })
      )?.authorId,
    ).toBe(admin.id);
    const [personalRow] = await db
      .select({ deletedAt: schema.agentsTable.deletedAt })
      .from(schema.agentsTable)
      .where(eq(schema.agentsTable.id, personalAgent.id));
    expect(personalRow?.deletedAt).not.toBeNull();

    // The new owner holds the creator's grant, so they can manage the agent.
    const policy = await ResourcePermissionPolicyModel.find({
      organizationId: organization.id,
      resource: "agent",
      scope: teamAgent.id,
    });
    expect(
      policy?.grants.find(
        (grant) =>
          grant.subject.type === "user" && grant.subject.id === admin.id,
      )?.actions,
    ).toContain("manage-permissions");

    const [audit] = await db
      .select()
      .from(schema.auditLogsTable)
      .where(
        and(
          eq(schema.auditLogsTable.resourceId, teamAgent.id),
          eq(schema.auditLogsTable.action, "agent.updated"),
        ),
      );
    expect(audit).toMatchObject({
      actorId: admin.id,
      actorType: "user",
      before: { authorId: departing.id },
      after: { authorId: admin.id },
    });
  });

  test("without a named recipient (a member leaving on their own), an admin receives the shared resources", async ({
    makeAccount,
    makeInternalAgent,
    makeMember,
    makeOrganization,
    makeTeam,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const admin = await makeUser();
    const departing = await makeUser();
    await makeMember(admin.id, organization.id, { role: ADMIN_ROLE_NAME });
    await makeMember(departing.id, organization.id);
    await makeAccount(departing.id);
    const team = await makeTeam(organization.id, admin.id);
    const teamAgent = await makeInternalAgent({
      organizationId: organization.id,
      authorId: departing.id,
      access: { teams: [team.id] },
    });

    const member = await MemberModel.getByUserId(departing.id, organization.id);
    await removeMemberTarget({
      organizationId: organization.id,
      target: { kind: "member", id: member?.id ?? "" },
    });

    expect((await AgentModel.findById(teamAgent.id))?.authorId).toBe(admin.id);
  });

  test("with no admin left, removal still succeeds and shared resources survive without being handed to a non-admin", async ({
    makeAccount,
    makeInternalAgent,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const colleague = await makeUser();
    const departing = await makeUser();
    await makeMember(colleague.id, organization.id);
    await makeMember(departing.id, organization.id, { role: ADMIN_ROLE_NAME });
    await makeAccount(departing.id);
    const sharedAgent = await makeInternalAgent({
      organizationId: organization.id,
      authorId: departing.id,
      access: { users: [colleague.id] },
    });

    const member = await MemberModel.getByUserId(departing.id, organization.id);
    await expect(
      removeMemberTarget({
        organizationId: organization.id,
        target: { kind: "member", id: member?.id ?? "" },
      }),
    ).resolves.toEqual({ status: "removed" });

    // Nobody can take over, so nothing moves; deleting the departing user's
    // account then clears the owner, but the agent itself is kept.
    const agent = await AgentModel.findById(sharedAgent.id);
    expect(agent).not.toBeNull();
    expect(agent?.authorId).not.toBe(colleague.id);
  });
  test("a member holding a custom role named owner is not an admin to hand shared resources to", async ({
    makeAccount,
    makeCustomRole,
    makeInternalAgent,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const colleague = await makeUser();
    const departing = await makeUser();
    await makeCustomRole(organization.id, {
      role: OWNER_ROLE_NAME,
      name: "Owner",
      permission: { agent: ["read"] },
    });
    await makeMember(colleague.id, organization.id, { role: OWNER_ROLE_NAME });
    await makeMember(departing.id, organization.id, { role: ADMIN_ROLE_NAME });
    await makeAccount(departing.id);
    const sharedAgent = await makeInternalAgent({
      organizationId: organization.id,
      authorId: departing.id,
      access: { users: [colleague.id] },
    });

    const member = await MemberModel.getByUserId(departing.id, organization.id);
    await expect(
      removeMemberTarget({
        organizationId: organization.id,
        target: { kind: "member", id: member?.id ?? "" },
      }),
    ).resolves.toEqual({ status: "removed" });

    const agent = await AgentModel.findById(sharedAgent.id);
    expect(agent).not.toBeNull();
    expect(agent?.authorId).not.toBe(colleague.id);
  });

  test("without a named recipient, the organization's configured new owner receives the shared resources", async ({
    makeAccount,
    makeInternalAgent,
    makeMember,
    makeOrganization,
    makeTeam,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const admin = await makeUser();
    const configuredOwner = await makeUser();
    const departing = await makeUser();
    await makeMember(admin.id, organization.id, { role: ADMIN_ROLE_NAME });
    await makeMember(configuredOwner.id, organization.id);
    await makeMember(departing.id, organization.id);
    await makeAccount(departing.id);
    await OrganizationModel.patch(organization.id, {
      departingMemberOwnerId: configuredOwner.id,
    });
    const team = await makeTeam(organization.id, admin.id);
    const teamAgent = await makeInternalAgent({
      organizationId: organization.id,
      authorId: departing.id,
      access: { teams: [team.id] },
    });

    const member = await MemberModel.getByUserId(departing.id, organization.id);
    await removeMemberTarget({
      organizationId: organization.id,
      target: { kind: "member", id: member?.id ?? "" },
    });

    expect((await AgentModel.findById(teamAgent.id))?.authorId).toBe(
      configuredOwner.id,
    );
  });

  test("when the configured new owner is the one leaving, the longest-standing admin receives the shared resources", async ({
    makeAccount,
    makeInternalAgent,
    makeMember,
    makeOrganization,
    makeTeam,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const admin = await makeUser();
    const departing = await makeUser();
    await makeMember(admin.id, organization.id, { role: ADMIN_ROLE_NAME });
    await makeMember(departing.id, organization.id);
    await makeAccount(departing.id);
    await OrganizationModel.patch(organization.id, {
      departingMemberOwnerId: departing.id,
    });
    const team = await makeTeam(organization.id, admin.id);
    const teamAgent = await makeInternalAgent({
      organizationId: organization.id,
      authorId: departing.id,
      access: { teams: [team.id] },
    });

    const member = await MemberModel.getByUserId(departing.id, organization.id);
    await removeMemberTarget({
      organizationId: organization.id,
      target: { kind: "member", id: member?.id ?? "" },
    });

    expect((await AgentModel.findById(teamAgent.id))?.authorId).toBe(admin.id);
  });

  test("a shared project moves to the new owner with everyone's files, takes a free name, and a private one is deleted", async ({
    makeAccount,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const admin = await makeUser();
    const departing = await makeUser();
    const colleague = await makeUser();
    await makeMember(admin.id, organization.id, { role: ADMIN_ROLE_NAME });
    await makeMember(colleague.id, organization.id);
    const member = await makeMember(departing.id, organization.id);
    await makeAccount(departing.id);
    const createProject = (userId: string, name: string, shared = false) =>
      ProjectModel.create(
        { organizationId: organization.id, userId, name },
        shared
          ? {
              initialPermissionGrants: [
                {
                  subject: { type: "user", id: colleague.id },
                  actions: ["read", "use"],
                },
              ],
            }
          : undefined,
      );
    await createProject(admin.id, "Launch");
    const shared = await createProject(departing.id, "Launch", true);
    const personal = await createProject(departing.id, "Notes");
    for (const author of [departing, colleague])
      await FileModel.insertRow({
        organizationId: organization.id,
        userId: author.id,
        projectId: shared.id,
        conversationId: null,
        filename: `${author.id}.txt`,
        mimeType: "text/plain",
        sizeBytes: 5,
        storageProvider: "db",
        data: Buffer.from("notes"),
        objectKey: null,
      });

    await expect(
      removeMemberTarget({
        organizationId: organization.id,
        actorUserId: admin.id,
        target: { kind: "member", id: member.id },
      }),
    ).resolves.toEqual({ status: "removed" });

    expect(await UserModel.getById(departing.id)).toBeUndefined();
    expect(await ProjectModel.findById(shared.id)).toMatchObject({
      userId: admin.id,
      name: "Launch (2)",
    });
    const files = await FileModel.listByProject({
      organizationId: organization.id,
      projectId: shared.id,
    });
    expect(files.map((file) => file.filename).sort()).toEqual(
      [`${departing.id}.txt`, `${colleague.id}.txt`].sort(),
    );
    expect(await ProjectModel.findById(personal.id)).toBeNull();

    const policy = await ResourcePermissionPolicyModel.find({
      organizationId: organization.id,
      resource: "project",
      scope: shared.id,
    });
    expect(policy?.grants.map((grant) => grant.subject.id).sort()).toEqual(
      [admin.id, colleague.id].sort(),
    );
  });

  test("a team the departing member created moves to the new owner the admin picked, with its members", async ({
    makeAccount,
    makeMember,
    makeOrganization,
    makeTeamMember,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const admin = await makeUser();
    const picked = await makeUser();
    const departing = await makeUser();
    const colleague = await makeUser();
    await makeMember(admin.id, organization.id, { role: ADMIN_ROLE_NAME });
    await makeMember(picked.id, organization.id);
    await makeMember(colleague.id, organization.id);
    const member = await makeMember(departing.id, organization.id);
    await makeAccount(departing.id);
    const team = await TeamModel.create({
      name: "Support",
      organizationId: organization.id,
      createdBy: departing.id,
    });
    await makeTeamMember(team.id, colleague.id);

    await expect(
      removeMemberTarget({
        organizationId: organization.id,
        actorUserId: admin.id,
        newOwnerId: picked.id,
        target: { kind: "member", id: member.id },
      }),
    ).resolves.toEqual({ status: "removed" });

    expect(await UserModel.getById(departing.id)).toBeUndefined();
    const moved = await TeamModel.findById(team.id);
    expect(moved?.createdBy).toBe(picked.id);
    // Owning a team does not join it: only the colleague is left in it.
    expect(moved?.members?.map((row) => row.userId)).toEqual([colleague.id]);

    // The new owner holds the creator's grant, so they can manage the team.
    const policy = await ResourcePermissionPolicyModel.find({
      organizationId: organization.id,
      resource: "team",
      scope: team.id,
    });
    expect(
      policy?.grants.find(
        (grant) =>
          grant.subject.type === "user" && grant.subject.id === picked.id,
      )?.actions,
    ).toContain("manage-permissions");

    const [audit] = await db
      .select()
      .from(schema.auditLogsTable)
      .where(
        and(
          eq(schema.auditLogsTable.resourceId, team.id),
          eq(schema.auditLogsTable.action, "team.updated"),
        ),
      );
    expect(audit).toMatchObject({
      before: { createdBy: departing.id },
      after: { createdBy: picked.id },
    });
  });

  test("without a named recipient, a team the departing member created moves to the organization's configured new owner", async ({
    makeAccount,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const admin = await makeUser();
    const configuredOwner = await makeUser();
    const departing = await makeUser();
    await makeMember(admin.id, organization.id, { role: ADMIN_ROLE_NAME });
    await makeMember(configuredOwner.id, organization.id);
    const member = await makeMember(departing.id, organization.id);
    await makeAccount(departing.id);
    await OrganizationModel.patch(organization.id, {
      departingMemberOwnerId: configuredOwner.id,
    });
    // Nobody else is in the team, and nothing is shared with it: it still moves.
    const team = await TeamModel.create({
      name: "Field",
      organizationId: organization.id,
      createdBy: departing.id,
    });

    await removeMemberTarget({
      organizationId: organization.id,
      target: { kind: "member", id: member.id },
    });

    expect(await UserModel.getById(departing.id)).toBeUndefined();
    expect((await TeamModel.findById(team.id))?.createdBy).toBe(
      configuredOwner.id,
    );
  });

  test("with no admin left, a team the departing member created stays, without a creator", async ({
    makeAccount,
    makeMember,
    makeOrganization,
    makeTeamMember,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const colleague = await makeUser();
    const departing = await makeUser();
    await makeMember(colleague.id, organization.id);
    const member = await makeMember(departing.id, organization.id, {
      role: ADMIN_ROLE_NAME,
    });
    await makeAccount(departing.id);
    const team = await TeamModel.create({
      name: "Field",
      organizationId: organization.id,
      createdBy: departing.id,
    });
    await makeTeamMember(team.id, colleague.id);

    await removeMemberTarget({
      organizationId: organization.id,
      target: { kind: "member", id: member.id },
    });

    expect(await UserModel.getById(departing.id)).toBeUndefined();
    const kept = await TeamModel.findById(team.id);
    expect(kept?.createdBy).toBeNull();
    expect(kept?.members?.map((row) => row.userId)).toEqual([colleague.id]);
  });

  test("scheduled tasks and webhook triggers that run as the departing member move to the new owner, paused, and the audit log names the admin who removed them", async ({
    makeAccount,
    makeInternalAgent,
    makeMember,
    makeOrganization,
    makeScheduleTrigger,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const admin = await makeUser();
    const picked = await makeUser();
    const departing = await makeUser();
    await makeMember(admin.id, organization.id, { role: ADMIN_ROLE_NAME });
    await makeMember(picked.id, organization.id);
    const member = await makeMember(departing.id, organization.id);
    await makeAccount(departing.id);
    const sharedAgent = await makeInternalAgent({
      organizationId: organization.id,
      authorId: admin.id,
      access: "org",
    });
    const personalAgent = await makeInternalAgent({
      organizationId: organization.id,
      authorId: departing.id,
      access: "personal",
    });
    const schedule = await makeScheduleTrigger({
      organizationId: organization.id,
      agentId: sharedAgent.id,
      actorUserId: departing.id,
    });
    const personalSchedule = await makeScheduleTrigger({
      organizationId: organization.id,
      agentId: personalAgent.id,
      actorUserId: departing.id,
    });
    const webhook = await WebhookTriggerModel.create({
      organizationId: organization.id,
      name: "Issue opened",
      agentId: sharedAgent.id,
      enabled: true,
      signatureScheme: "hmac_sha256",
      hmac: {
        signatureHeader: "x-signature",
        signaturePrefix: null,
        timestampHeader: null,
        deliveryIdHeader: null,
      },
      instructions: "Triage the issue.",
      fields: {},
      filters: {},
      dedupWindowSeconds: null,
      groupFields: [],
      cooldownSeconds: null,
      actorUserId: departing.id,
      secretId: null,
    });

    const owned = await describeOwnedResources({
      userId: departing.id,
      organizationId: organization.id,
    });
    expect(
      owned.shared
        .filter((item) => item.kind !== "agent")
        .map((item) => [item.kind, item.id]),
    ).toEqual(
      expect.arrayContaining([
        ["scheduledTask", schedule.id],
        ["webhookTrigger", webhook.id],
      ]),
    );
    // The one on their private agent goes with that agent.
    expect(owned.shared.map((item) => item.id)).not.toContain(
      personalSchedule.id,
    );

    await removeMemberTarget({
      organizationId: organization.id,
      actorUserId: admin.id,
      newOwnerId: picked.id,
      target: { kind: "member", id: member?.id ?? "" },
    });

    expect(await ScheduleTriggerModel.findById(schedule.id)).toMatchObject({
      actorUserId: picked.id,
      enabled: false,
    });
    expect(await WebhookTriggerModel.findById(webhook.id)).toMatchObject({
      actorUserId: picked.id,
      enabled: false,
    });

    const [audit] = await db
      .select()
      .from(schema.auditLogsTable)
      .where(eq(schema.auditLogsTable.resourceId, schedule.id));
    expect(audit).toMatchObject({
      action: "scheduleTrigger.updated",
      actorId: admin.id,
      actorType: "user",
      actorEmail: admin.email,
      before: { actorUserId: departing.id, enabled: true },
      after: { actorUserId: picked.id, enabled: false },
    });
  });

  test("files the departing member wrote in someone else's project stay, with the project's owner as their author", async ({
    makeAccount,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const admin = await makeUser();
    const departing = await makeUser();
    await makeMember(admin.id, organization.id, { role: ADMIN_ROLE_NAME });
    const member = await makeMember(departing.id, organization.id);
    await makeAccount(departing.id);
    const project = await ProjectModel.create({
      organizationId: organization.id,
      userId: admin.id,
      name: "Launch",
    });
    await FileModel.insertRow({
      organizationId: organization.id,
      userId: departing.id,
      projectId: project.id,
      conversationId: null,
      filename: "notes.md",
      mimeType: "text/markdown",
      sizeBytes: 5,
      storageProvider: "db",
      data: Buffer.from("notes"),
      objectKey: null,
    });

    await removeMemberTarget({
      organizationId: organization.id,
      actorUserId: admin.id,
      target: { kind: "member", id: member?.id ?? "" },
    });

    expect(await UserModel.getById(departing.id)).toBeFalsy();
    const [file] = await db
      .select()
      .from(schema.filesTable)
      .where(eq(schema.filesTable.projectId, project.id));
    expect(file).toMatchObject({ filename: "notes.md", userId: admin.id });
  });

  describe("who becomes the new owner when an admin removes a member", () => {
    const setUp = async ({
      makeAccount,
      makeInternalAgent,
      makeMember,
      makeOrganization,
      makeUser,
    }: Pick<
      TestFixtures,
      | "makeAccount"
      | "makeInternalAgent"
      | "makeMember"
      | "makeOrganization"
      | "makeUser"
    >) => {
      const organization = await makeOrganization();
      const founder = await makeUser();
      const admin = await makeUser();
      const configured = await makeUser();
      const picked = await makeUser();
      const departing = await makeUser();
      await makeMember(founder.id, organization.id, { role: ADMIN_ROLE_NAME });
      await makeMember(admin.id, organization.id, { role: ADMIN_ROLE_NAME });
      await makeMember(configured.id, organization.id);
      await makeMember(picked.id, organization.id);
      const member = await makeMember(departing.id, organization.id);
      await makeAccount(departing.id);
      const agent = await makeInternalAgent({
        organizationId: organization.id,
        authorId: departing.id,
        access: "org",
      });
      const remove = (params: { actorUserId?: string; newOwnerId?: string }) =>
        removeMemberTarget({
          organizationId: organization.id,
          ...params,
          target: { kind: "member", id: member?.id ?? "" },
        });
      const owner = async () => (await AgentModel.findById(agent.id))?.authorId;
      return {
        organization,
        founder,
        admin,
        configured,
        picked,
        remove,
        owner,
      };
    };

    test("the owner they pick wins over the organization's configured new owner", async ({
      makeAccount,
      makeInternalAgent,
      makeMember,
      makeOrganization,
      makeUser,
    }) => {
      const fixtures = {
        makeAccount,
        makeInternalAgent,
        makeMember,
        makeOrganization,
        makeUser,
      };
      const { organization, admin, configured, picked, remove, owner } =
        await setUp(fixtures);
      await OrganizationModel.patch(organization.id, {
        departingMemberOwnerId: configured.id,
      });

      await remove({ actorUserId: admin.id, newOwnerId: picked.id });

      expect(await owner()).toBe(picked.id);
    });

    test("with nobody picked, the configured new owner wins over the admin", async ({
      makeAccount,
      makeInternalAgent,
      makeMember,
      makeOrganization,
      makeUser,
    }) => {
      const fixtures = {
        makeAccount,
        makeInternalAgent,
        makeMember,
        makeOrganization,
        makeUser,
      };
      const { organization, admin, configured, remove, owner } =
        await setUp(fixtures);
      await OrganizationModel.patch(organization.id, {
        departingMemberOwnerId: configured.id,
      });

      await remove({ actorUserId: admin.id });

      expect(await owner()).toBe(configured.id);
    });

    test("with nobody picked and nothing configured, the admin becomes the owner", async ({
      makeAccount,
      makeInternalAgent,
      makeMember,
      makeOrganization,
      makeUser,
    }) => {
      const fixtures = {
        makeAccount,
        makeInternalAgent,
        makeMember,
        makeOrganization,
        makeUser,
      };
      const { admin, remove, owner } = await setUp(fixtures);

      await remove({ actorUserId: admin.id });

      expect(await owner()).toBe(admin.id);
    });

    test("a configured new owner who is no longer a member is skipped for the admin", async ({
      makeAccount,
      makeInternalAgent,
      makeMember,
      makeOrganization,
      makeUser,
    }) => {
      const fixtures = {
        makeAccount,
        makeInternalAgent,
        makeMember,
        makeOrganization,
        makeUser,
      };
      const { organization, admin, configured, remove, owner } =
        await setUp(fixtures);
      await OrganizationModel.patch(organization.id, {
        departingMemberOwnerId: configured.id,
      });
      await db
        .delete(schema.membersTable)
        .where(eq(schema.membersTable.userId, configured.id));

      await remove({ actorUserId: admin.id });

      expect(await owner()).toBe(admin.id);
    });

    test("a deactivated configured new owner is skipped for the admin", async ({
      makeAccount,
      makeInternalAgent,
      makeMember,
      makeOrganization,
      makeUser,
    }) => {
      const fixtures = {
        makeAccount,
        makeInternalAgent,
        makeMember,
        makeOrganization,
        makeUser,
      };
      const { organization, admin, configured, remove, owner } =
        await setUp(fixtures);
      await OrganizationModel.patch(organization.id, {
        departingMemberOwnerId: configured.id,
      });
      await db
        .update(schema.usersTable)
        .set({ softDeleted: new Date() })
        .where(eq(schema.usersTable.id, configured.id));

      await remove({ actorUserId: admin.id });

      expect(await owner()).toBe(admin.id);
    });

    test("with nobody picked, nothing configured and no person asking, the longest-standing admin becomes the owner", async ({
      makeAccount,
      makeInternalAgent,
      makeMember,
      makeOrganization,
      makeUser,
    }) => {
      const fixtures = {
        makeAccount,
        makeInternalAgent,
        makeMember,
        makeOrganization,
        makeUser,
      };
      const { founder, remove, owner } = await setUp(fixtures);

      await remove({});

      expect(await owner()).toBe(founder.id);
    });
  });
});
