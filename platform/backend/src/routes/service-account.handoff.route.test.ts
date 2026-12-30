import { ADMIN_ROLE_NAME, MEMBER_ROLE_NAME } from "@archestra/shared";
import { eq } from "drizzle-orm";
import { serviceAccountUserId } from "@/auth/service-account-user-id";
import db, { schema } from "@/database";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import {
  AgentModel,
  OrganizationModel,
  ProjectModel,
  SkillModel,
  TeamModel,
} from "@/models";
import FileModel from "@/models/file";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import ScheduleTriggerModel from "@/models/schedule-trigger";
import ServiceAccountModel from "@/models/service-account";
import { deleteServiceAccount } from "@/services/service-account";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { User } from "@/types";
import serviceAccountRoutes from "./service-account";

describe("deleting a service account hands over what it created", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;

  beforeEach(async ({ makeOrganization, makeAdmin, makeMember }) => {
    organizationId = (await makeOrganization()).id;
    user = await makeAdmin();
    await makeMember(user.id, organizationId, { role: ADMIN_ROLE_NAME });

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      Object.assign(request, { user, organizationId });
    });
    await app.register(serviceAccountRoutes);
  });

  afterEach(async () => {
    await app.close();
  });

  const createAccount = async (role = MEMBER_ROLE_NAME) =>
    ServiceAccountModel.create({
      organizationId,
      name: `account-${crypto.randomUUID().slice(0, 8)}`,
      role,
      teamId: null,
      createdBy: null,
    });

  /** A project the account owns, holding one file it wrote. */
  const createProjectWithFile = async (accountId: string, name: string) => {
    const project = await ProjectModel.create({
      organizationId,
      userId: serviceAccountUserId(accountId),
      name,
    });
    await db.insert(schema.filesTable).values({
      organizationId,
      serviceAccountId: accountId,
      projectId: project.id,
      filename: "runbook.md",
      mimeType: "text/markdown",
      sizeBytes: 5,
      storageProvider: "db",
      data: Buffer.from("notes"),
    });
    return project;
  };

  const holdsFullAccess = async (params: {
    resource: "skill" | "agent" | "team" | "project";
    scope: string;
    userId: string;
  }) =>
    (
      await ResourcePermissionPolicyModel.find({
        organizationId,
        resource: params.resource,
        scope: params.scope,
      })
    )?.grants
      .find(
        (grant) =>
          grant.subject.type === "user" && grant.subject.id === params.userId,
      )
      ?.actions.includes("manage-permissions") ?? false;

  test("everything it created moves to the picked owner, and its project keeps its files", async ({
    makeInternalAgent,
    makeMember,
    makeSkill,
    makeUser,
  }) => {
    const picked = await makeUser();
    await makeMember(picked.id, organizationId);
    const account = await createAccount();
    const principal = serviceAccountUserId(account.id);
    const agent = await makeInternalAgent({
      organizationId,
      authorId: principal,
      access: "org",
    });
    const skill = await makeSkill(organizationId, { authorId: principal });
    const team = await TeamModel.create({
      name: "Deploy bots",
      organizationId,
      createdBy: principal,
    });
    const project = await createProjectWithFile(account.id, "Runbooks");

    const response = await app.inject({
      method: "DELETE",
      url: `/api/service-accounts/${account.id}?newOwnerId=${picked.id}`,
    });

    expect(response.statusCode).toBe(200);
    expect(
      await ServiceAccountModel.findById(account.id, organizationId),
    ).toBeNull();
    expect((await AgentModel.findById(agent.id))?.authorId).toBe(picked.id);
    expect((await SkillModel.findById(skill.id))?.authorId).toBe(picked.id);
    expect((await TeamModel.findById(team.id))?.createdBy).toBe(picked.id);
    expect(await ProjectModel.findById(project.id)).toMatchObject({
      userId: picked.id,
      name: "Runbooks",
    });
    const files = await FileModel.listByProject({
      organizationId,
      projectId: project.id,
    });
    expect(files.map((file) => file.filename)).toEqual(["runbook.md"]);

    // The new owner can manage each of them.
    for (const [resource, scope] of [
      ["agent", agent.id],
      ["skill", skill.id],
      ["team", team.id],
      ["project", project.id],
    ] as const)
      expect(
        await holdsFullAccess({ resource, scope, userId: picked.id }),
        resource,
      ).toBe(true);
  });

  test("with no owner named, a person who deletes it becomes the owner", async ({
    makeSkill,
  }) => {
    const account = await createAccount();
    const skill = await makeSkill(organizationId, {
      authorId: serviceAccountUserId(account.id),
    });
    const project = await createProjectWithFile(account.id, "Runbooks");

    const response = await app.inject({
      method: "DELETE",
      url: "/api/service-accounts/bulk",
      payload: { ids: [account.id] },
    });

    expect(response.statusCode).toBe(200);
    expect(
      response.json().succeeded.map((item: { id: string }) => item.id),
    ).toEqual([account.id]);
    expect((await SkillModel.findById(skill.id))?.authorId).toBe(user.id);
    expect((await ProjectModel.findById(project.id))?.userId).toBe(user.id);
  });

  test("with no owner named, the organization's configured new owner wins over the person who deletes it", async ({
    makeMember,
    makeSkill,
    makeUser,
  }) => {
    const configuredOwner = await makeUser();
    await makeMember(configuredOwner.id, organizationId);
    await OrganizationModel.patch(organizationId, {
      departingMemberOwnerId: configuredOwner.id,
    });
    const account = await createAccount();
    const skill = await makeSkill(organizationId, {
      authorId: serviceAccountUserId(account.id),
    });
    const other = await createAccount();
    const otherSkill = await makeSkill(organizationId, {
      authorId: serviceAccountUserId(other.id),
    });

    await app.inject({
      method: "DELETE",
      url: `/api/service-accounts/${account.id}`,
    });
    await app.inject({
      method: "DELETE",
      url: "/api/service-accounts/bulk",
      payload: { ids: [other.id] },
    });

    expect((await SkillModel.findById(skill.id))?.authorId).toBe(
      configuredOwner.id,
    );
    expect((await SkillModel.findById(otherSkill.id))?.authorId).toBe(
      configuredOwner.id,
    );
  });

  test("with no owner named, nothing configured and a service account asking, the longest-standing admin receives it", async ({
    makeSkill,
  }) => {
    const automation = await createAccount(ADMIN_ROLE_NAME);
    const account = await createAccount();
    const skill = await makeSkill(organizationId, {
      authorId: serviceAccountUserId(account.id),
    });

    await deleteServiceAccount({
      caller: { userId: serviceAccountUserId(automation.id), organizationId },
      id: account.id,
    });

    expect((await SkillModel.findById(skill.id))?.authorId).toBe(user.id);
  });

  test("with no owner named and no person asking, the organization's configured new owner receives it", async ({
    makeMember,
    makeUser,
  }) => {
    const configuredOwner = await makeUser();
    await makeMember(configuredOwner.id, organizationId);
    await OrganizationModel.patch(organizationId, {
      departingMemberOwnerId: configuredOwner.id,
    });
    // Infrastructure as code: one service account deletes another.
    const automation = await createAccount(ADMIN_ROLE_NAME);
    const account = await createAccount();
    const project = await createProjectWithFile(account.id, "Runbooks");

    await deleteServiceAccount({
      caller: {
        userId: serviceAccountUserId(automation.id),
        organizationId,
      },
      id: account.id,
    });

    expect((await ProjectModel.findById(project.id))?.userId).toBe(
      configuredOwner.id,
    );
  });

  test("refuses the deletion when nobody can take over a project it owns", async ({
    makeOrganization,
  }) => {
    // An organization with no person in it.
    const emptyOrganizationId = (await makeOrganization()).id;
    const automation = await ServiceAccountModel.create({
      organizationId: emptyOrganizationId,
      name: "automation",
      role: ADMIN_ROLE_NAME,
      teamId: null,
      createdBy: null,
    });
    const account = await ServiceAccountModel.create({
      organizationId: emptyOrganizationId,
      name: "builder",
      role: MEMBER_ROLE_NAME,
      teamId: null,
      createdBy: null,
    });
    const project = await ProjectModel.create({
      organizationId: emptyOrganizationId,
      userId: serviceAccountUserId(account.id),
      name: "Runbooks",
    });

    await expect(
      deleteServiceAccount({
        caller: {
          userId: serviceAccountUserId(automation.id),
          organizationId: emptyOrganizationId,
        },
        id: account.id,
      }),
    ).rejects.toMatchObject({ statusCode: 409 });

    expect(
      await ServiceAccountModel.findById(account.id, emptyOrganizationId),
    ).not.toBeNull();
    expect(await ProjectModel.findById(project.id)).not.toBeNull();
  });

  test("refuses a new owner who is not an active member", async ({
    makeUser,
  }) => {
    const outsider = await makeUser();
    const account = await createAccount();

    const response = await app.inject({
      method: "DELETE",
      url: `/api/service-accounts/${account.id}?newOwnerId=${outsider.id}`,
    });

    expect(response.statusCode).toBe(400);
    expect(
      await ServiceAccountModel.findById(account.id, organizationId),
    ).not.toBeNull();
  });

  test("reading the account lists what moves and counts what is deleted with it, and its scheduled tasks move paused", async ({
    makeInternalAgent,
    makeScheduleTrigger,
    makeSkill,
  }) => {
    const account = await createAccount();
    const principal = serviceAccountUserId(account.id);
    const skill = await makeSkill(organizationId, {
      authorId: principal,
      name: "deploy-checks",
    });
    const project = await createProjectWithFile(account.id, "Runbooks");
    const agent = await makeInternalAgent({ organizationId, access: "org" });
    const schedule = await makeScheduleTrigger({
      organizationId,
      agentId: agent.id,
      actorUserId: principal,
    });
    await ServiceAccountModel.createToken({
      serviceAccountId: account.id,
      organizationId,
      name: "ci",
    });

    const response = await app.inject({
      method: "GET",
      url: `/api/service-accounts/${account.id}/owned-resources`,
    });

    expect(response.statusCode).toBe(200);
    const ownedResources = response.json();
    expect(
      ownedResources.shared.map((item: { id: string; kind: string }) => [
        item.kind,
        item.id,
      ]),
    ).toEqual(
      expect.arrayContaining([
        ["skill", skill.id],
        ["project", project.id],
        ["scheduledTask", schedule.id],
      ]),
    );
    expect(ownedResources.shared).toHaveLength(3);
    expect(ownedResources.deleted).toEqual([{ kind: "apiKey", count: 1 }]);

    await app.inject({
      method: "DELETE",
      url: `/api/service-accounts/${account.id}`,
    });
    expect(await ScheduleTriggerModel.findById(schedule.id)).toMatchObject({
      actorUserId: user.id,
      enabled: false,
    });
    const [audit] = await db
      .select()
      .from(schema.auditLogsTable)
      .where(eq(schema.auditLogsTable.resourceId, skill.id));
    expect(audit).toMatchObject({
      action: "skill.updated",
      actorId: user.id,
      actorType: "user",
      after: { authorId: user.id },
    });
  });

  test("a service account that deletes another is named as the actor in the audit log", async ({
    makeMember,
    makeSkill,
    makeUser,
  }) => {
    const owner = await makeUser();
    await makeMember(owner.id, organizationId);
    const automation = await createAccount(ADMIN_ROLE_NAME);
    const account = await createAccount();
    const skill = await makeSkill(organizationId, {
      authorId: serviceAccountUserId(account.id),
    });

    await deleteServiceAccount({
      caller: { userId: serviceAccountUserId(automation.id), organizationId },
      id: account.id,
      newOwnerId: owner.id,
    });

    const [audit] = await db
      .select()
      .from(schema.auditLogsTable)
      .where(eq(schema.auditLogsTable.resourceId, skill.id));
    expect(audit).toMatchObject({
      actorId: null,
      actorType: "service_account",
      actorName: automation.name,
      after: { authorId: owner.id },
    });
  });

  test("files it wrote in someone else's project stay, with the project's owner as their author", async () => {
    const account = await createAccount();
    const project = await ProjectModel.create({
      organizationId,
      userId: user.id,
      name: "Launch",
    });
    await db.insert(schema.filesTable).values({
      organizationId,
      serviceAccountId: account.id,
      projectId: project.id,
      filename: "report.md",
      mimeType: "text/markdown",
      sizeBytes: 5,
      storageProvider: "db",
      data: Buffer.from("notes"),
    });

    const owned = await app.inject({
      method: "GET",
      url: `/api/service-accounts/${account.id}/owned-resources`,
    });
    expect(owned.json().deleted).toEqual([]);

    const response = await app.inject({
      method: "DELETE",
      url: `/api/service-accounts/${account.id}`,
    });

    expect(response.statusCode).toBe(200);
    const [file] = await db
      .select()
      .from(schema.filesTable)
      .where(eq(schema.filesTable.projectId, project.id));
    expect(file).toMatchObject({
      filename: "report.md",
      userId: user.id,
      serviceAccountId: null,
    });
  });

  test("its own grants on other objects are removed with it", async ({
    makeSkill,
  }) => {
    const account = await createAccount();
    const skill = await makeSkill(organizationId, { authorId: user.id });
    await ResourcePermissionPolicyModel.addSubjectGrant({
      organizationId,
      resource: "skill",
      scope: skill.id,
      subject: { type: "serviceAccount", id: account.id },
      actions: ["read", "use"],
    });
    const project = await createProjectWithFile(account.id, "Runbooks");

    await app.inject({
      method: "DELETE",
      url: `/api/service-accounts/${account.id}`,
    });

    for (const [resource, scope] of [
      ["skill", skill.id],
      ["project", project.id],
    ] as const) {
      const policy = await ResourcePermissionPolicyModel.find({
        organizationId,
        resource,
        scope,
      });
      expect(
        policy?.grants.filter(
          (grant) => grant.subject.type === "serviceAccount",
        ),
        resource,
      ).toEqual([]);
    }
  });
});
