import {
  ADMIN_ROLE_NAME,
  AUTO_PROVISIONED_INVITATION_STATUS,
} from "@archestra/shared";
import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import {
  InvitationModel,
  KbChunkModel,
  KbDocumentModel,
  KbFileModel,
  MemberModel,
  ProjectModel,
  TeamModel,
  UserModel,
  UserTokenModel,
} from "@/models";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import { createKnowledgeFile } from "@/services/knowledge-file-bytes";
import { ResourcePermissions } from "@/services/resource-permissions";
import { describe, expect, test } from "@/test";
import { removeMemberTarget } from "./member-removal";

describe("removeMemberTarget", () => {
  test("removes private agents and MCP gateways for a departing member while retaining shared and other-organization agents", async ({
    makeAccount,
    makeAgent,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const otherOrganization = await makeOrganization();
    const owner = await makeUser();
    const recipient = await makeUser();
    await makeMember(owner.id, organization.id);
    await makeMember(owner.id, otherOrganization.id);
    await makeMember(recipient.id, organization.id);
    await makeAccount(owner.id);
    const privateAgent = await makeAgent({
      organizationId: organization.id,
      authorId: owner.id,
      agentType: "agent",
      name: "Renamed assistant",
      access: "personal",
    });
    const sharedAgent = await makeAgent({
      organizationId: organization.id,
      authorId: owner.id,
      agentType: "agent",
      access: { users: [recipient.id] },
    });
    const otherAgent = await makeAgent({
      organizationId: otherOrganization.id,
      authorId: owner.id,
      agentType: "agent",
      access: "personal",
    });
    const privateGateway = await makeAgent({
      organizationId: organization.id,
      authorId: owner.id,
      agentType: "mcp_gateway",
      access: "personal",
    });
    const sharedGateway = await makeAgent({
      organizationId: organization.id,
      authorId: owner.id,
      agentType: "mcp_gateway",
      access: { users: [recipient.id] },
    });

    const member = await MemberModel.getByUserId(owner.id, organization.id);
    await expect(
      removeMemberTarget({
        organizationId: organization.id,
        target: { kind: "member", id: member?.id ?? "" },
      }),
    ).resolves.toEqual({ status: "removed" });

    const rows = await db
      .select({
        id: schema.agentsTable.id,
        deletedAt: schema.agentsTable.deletedAt,
      })
      .from(schema.agentsTable)
      .where(eq(schema.agentsTable.authorId, owner.id));
    expect(
      rows.find((row) => row.id === privateAgent.id)?.deletedAt,
    ).not.toBeNull();
    expect(rows.find((row) => row.id === sharedAgent.id)?.deletedAt).toBeNull();
    expect(rows.find((row) => row.id === otherAgent.id)?.deletedAt).toBeNull();
    expect(
      rows.find((row) => row.id === privateGateway.id)?.deletedAt,
    ).not.toBeNull();
    expect(
      rows.find((row) => row.id === sharedGateway.id)?.deletedAt,
    ).toBeNull();
  });

  test("withdraws only this organization's pending invitation and retains a user with another membership", async ({
    makeInvitation,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const otherOrganization = await makeOrganization();
    const actor = await makeUser();
    const pendingUser = await makeUser({ email: "pending@example.com" });
    await makeMember(pendingUser.id, organization.id);
    await makeMember(pendingUser.id, otherOrganization.id);
    const invitation = await makeInvitation(organization.id, actor.id, {
      email: pendingUser.email,
      status: `${AUTO_PROVISIONED_INVITATION_STATUS}:slack`,
    });
    const otherInvitation = await makeInvitation(
      otherOrganization.id,
      actor.id,
      {
        email: pendingUser.email,
        status: `${AUTO_PROVISIONED_INVITATION_STATUS}:slack`,
      },
    );

    await expect(
      removeMemberTarget({
        organizationId: organization.id,
        actorUserId: actor.id,
        target: { kind: "pendingSignup", id: pendingUser.id },
      }),
    ).resolves.toEqual({ status: "removed" });

    expect(
      await MemberModel.getByUserId(pendingUser.id, organization.id),
    ).toBeUndefined();
    expect(
      await MemberModel.getByUserId(pendingUser.id, otherOrganization.id),
    ).toBeDefined();
    expect(await InvitationModel.getById(invitation.id)).toBeUndefined();
    expect(await InvitationModel.getById(otherInvitation.id)).toBeDefined();
    expect(await UserModel.getById(pendingUser.id)).toBeDefined();
  });

  test("runs accepted-member cleanup after removing a last membership", async ({
    makeAgent,
    makeAccount,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const actor = await makeUser();
    const acceptedUser = await makeUser();
    const member = await makeMember(acceptedUser.id, organization.id);
    const duplicate = await makeMember(acceptedUser.id, organization.id);
    await makeAccount(acceptedUser.id);
    const personalAgent = await makeAgent({
      organizationId: organization.id,
      authorId: acceptedUser.id,
      agentType: "agent",
      access: "personal",
    });

    await expect(
      removeMemberTarget({
        organizationId: organization.id,
        actorUserId: actor.id,
        target: { kind: "member", id: member.id },
      }),
    ).resolves.toEqual({ status: "removed" });

    expect(await MemberModel.getById(member.id)).toBeUndefined();
    expect(await MemberModel.getById(duplicate.id)).toBeUndefined();
    expect(await UserModel.getById(acceptedUser.id)).toBeUndefined();
    const [agent] = await db
      .select({ deletedAt: schema.agentsTable.deletedAt })
      .from(schema.agentsTable)
      .where(eq(schema.agentsTable.id, personalAgent.id));
    expect(agent.deletedAt).not.toBeNull();
  });

  test("keeps a team the departing member created, with its members and what is shared with it", async ({
    makeAccount,
    makeInternalAgent,
    makeMember,
    makeOrganization,
    makeTeam,
    makeTeamMember,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const actor = await makeUser();
    const departing = await makeUser();
    const colleague = await makeUser();
    await makeMember(actor.id, organization.id, { role: ADMIN_ROLE_NAME });
    await makeMember(colleague.id, organization.id);
    const member = await makeMember(departing.id, organization.id, {
      role: ADMIN_ROLE_NAME,
    });
    await makeAccount(departing.id);
    const team = await makeTeam(organization.id, departing.id);
    await makeTeamMember(team.id, departing.id);
    await makeTeamMember(team.id, colleague.id);
    const agent = await makeInternalAgent({
      organizationId: organization.id,
      authorId: actor.id,
      access: { teams: [team.id] },
    });
    const colleagueCanUseAgent = () =>
      ResourcePermissions.allows({
        userId: colleague.id,
        organizationId: organization.id,
        resource: "agent",
        scope: agent.id,
        action: "use",
      });
    expect(await colleagueCanUseAgent()).toBe(true);

    await expect(
      removeMemberTarget({
        organizationId: organization.id,
        actorUserId: actor.id,
        target: { kind: "member", id: member.id },
      }),
    ).resolves.toEqual({ status: "removed" });

    expect(await UserModel.getById(departing.id)).toBeUndefined();
    const kept = await TeamModel.findById(team.id);
    expect(kept?.createdBy).toBe(actor.id);
    expect(kept?.members?.map((row) => row.userId)).toEqual([colleague.id]);
    expect(await colleagueCanUseAgent()).toBe(true);
  });

  test("keeps the user when a project they share cannot be handed over", async ({
    makeAccount,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const departing = await makeUser();
    const colleague = await makeUser();
    // Nobody who stays is an admin, so there is no one to receive the project.
    await makeMember(colleague.id, organization.id);
    const member = await makeMember(departing.id, organization.id, {
      role: ADMIN_ROLE_NAME,
    });
    await makeAccount(departing.id);
    const project = await ProjectModel.create(
      {
        organizationId: organization.id,
        userId: departing.id,
        name: "Launch",
      },
      {
        initialPermissionGrants: [
          {
            subject: { type: "user", id: colleague.id },
            actions: ["read", "use"],
          },
        ],
      },
    );

    await expect(
      removeMemberTarget({
        organizationId: organization.id,
        target: { kind: "member", id: member.id },
      }),
    ).resolves.toEqual({ status: "removed" });

    expect(
      await MemberModel.getByUserId(departing.id, organization.id),
    ).toBeUndefined();
    expect(await ProjectModel.findById(project.id)).not.toBeNull();
  });

  test("revokes only the removed organization's token for a multi-org member", async ({
    makeAccount,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const otherOrganization = await makeOrganization();
    const actor = await makeUser();
    const acceptedUser = await makeUser();
    const member = await makeMember(acceptedUser.id, organization.id);
    await makeMember(acceptedUser.id, otherOrganization.id);
    await makeAccount(acceptedUser.id);
    await UserTokenModel.create(acceptedUser.id, organization.id);
    await UserTokenModel.create(acceptedUser.id, otherOrganization.id);

    await expect(
      removeMemberTarget({
        organizationId: organization.id,
        actorUserId: actor.id,
        target: { kind: "member", id: member.id },
      }),
    ).resolves.toEqual({ status: "removed" });

    expect(
      await UserTokenModel.findByUserAndOrg(acceptedUser.id, organization.id),
    ).toBeNull();
    expect(
      await UserTokenModel.findByUserAndOrg(
        acceptedUser.id,
        otherOrganization.id,
      ),
    ).toBeDefined();
    expect(await UserModel.getById(acceptedUser.id)).toBeDefined();
  });

  test("takes the departing member's grants out of this organization's policies only", async ({
    makeAccount,
    makeAgent,
    makeMember,
    makeOrganization,
    makeSkill,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const otherOrganization = await makeOrganization();
    const actor = await makeUser();
    const departing = await makeUser();
    const colleague = await makeUser();
    await makeMember(actor.id, organization.id, { role: "admin" });
    await makeMember(actor.id, otherOrganization.id, { role: "admin" });
    await makeMember(colleague.id, organization.id);
    const member = await makeMember(departing.id, organization.id);
    await makeMember(departing.id, otherOrganization.id);
    await makeAccount(departing.id);
    const agent = await makeAgent({
      organizationId: organization.id,
      authorId: actor.id,
      agentType: "agent",
      access: { users: [departing.id, colleague.id] },
    });
    const skill = await makeSkill(organization.id, {
      authorId: actor.id,
      access: { users: [departing.id], preset: "edit" },
    });
    const otherAgent = await makeAgent({
      organizationId: otherOrganization.id,
      authorId: actor.id,
      agentType: "agent",
      access: { users: [departing.id] },
    });

    await expect(
      removeMemberTarget({
        organizationId: organization.id,
        actorUserId: actor.id,
        target: { kind: "member", id: member.id },
      }),
    ).resolves.toEqual({ status: "removed" });

    expect(
      await grantees({
        organizationId: organization.id,
        resource: "agent",
        scope: agent.id,
      }),
    ).toEqual([actor.id, colleague.id].sort());
    expect(
      await grantees({
        organizationId: organization.id,
        resource: "skill",
        scope: skill.id,
      }),
    ).toEqual([actor.id]);
    expect(
      await grantees({
        organizationId: otherOrganization.id,
        resource: "agent",
        scope: otherAgent.id,
      }),
    ).toEqual([actor.id, departing.id].sort());
  });

  test("drops the departing member from the retrieval ACL of knowledge files shared with them", async ({
    makeAccount,
    makeKnowledgeBase,
    makeKnowledgeBaseConnector,
    makeMember,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const actor = await makeUser();
    const departing = await makeUser();
    await makeMember(actor.id, organization.id, { role: "admin" });
    const member = await makeMember(departing.id, organization.id);
    await makeAccount(departing.id);
    const knowledgeBase = await makeKnowledgeBase(organization.id);
    const connector = await makeKnowledgeBaseConnector(
      knowledgeBase.id,
      organization.id,
    );
    const file = await createKnowledgeFile({
      organizationId: organization.id,
      uploadedBy: actor.id,
      filename: "handbook.txt",
      directoryId: null,
      mimeType: "text/plain",
      sizeBytes: 8,
      contentHash: "handbook",
      data: Buffer.from("handbook"),
      initialPermissionGrants: [
        {
          subject: { type: "user", id: departing.id },
          actions: ["read", "use"],
        },
      ],
    });
    const document = await KbDocumentModel.create({
      organizationId: organization.id,
      connectorId: connector.id,
      title: "Handbook",
      content: "handbook",
      contentHash: "handbook",
      acl: [],
    });
    await KbFileModel.linkDocument({
      kbFileId: file.id,
      kbDocumentId: document.id,
    });
    await KbChunkModel.insertMany([
      { documentId: document.id, chunkIndex: 0, content: "handbook", acl: [] },
    ]);
    await KbFileModel.refreshDocumentAcl({
      fileId: file.id,
      organizationId: organization.id,
    });
    const chunkAcl = async () =>
      (await KbChunkModel.findByDocument(document.id)).flatMap(
        (chunk) => chunk.acl,
      );
    expect(await chunkAcl()).toContain(`user_email:${departing.email}`);

    await expect(
      removeMemberTarget({
        organizationId: organization.id,
        actorUserId: actor.id,
        target: { kind: "member", id: member.id },
      }),
    ).resolves.toEqual({ status: "removed" });

    expect(await chunkAcl()).not.toContain(`user_email:${departing.email}`);
  });
});

async function grantees(
  key: Parameters<typeof ResourcePermissionPolicyModel.find>[0],
): Promise<string[]> {
  const policy = await ResourcePermissionPolicyModel.find(key);
  return (policy?.grants ?? [])
    .filter((grant) => grant.subject.type === "user")
    .map((grant) => grant.subject.id)
    .sort();
}
