// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import A2AContextModel from "@/models/a2a/context";
import A2ATaskModel from "@/models/a2a/task";
import AgentModel from "@/models/agent";
import AgentRunModel from "@/models/agent-run";
import ConversationModel from "@/models/conversation";
import ManagedOauthClientModel from "@/models/managed-oauth-client";
import McpCatalogTeamModel from "@/models/mcp-catalog-team";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import ResourcePermissionSubjectModel from "@/models/resource-permission-subject";
import ServiceAccountModel from "@/models/service-account";
import TeamModel from "@/models/team";
import { describe, expect, test } from "@/test";
import { ResourcePermissions } from "./resource-permissions";

describe("resource permissions", () => {
  test("a service account manages the sharing of a project it owns, granted or not, until disabled", async ({
    makeOrganization,
    makeServiceAccount,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const owner = await makeServiceAccount(org.id);
    const other = await makeServiceAccount(org.id);
    const reader = await makeUser();
    await makeMember(reader.id, org.id, { role: "member" });
    const [project] = await db
      .insert(schema.projectsTable)
      .values({
        organizationId: org.id,
        ownerServiceAccountId: owner.id,
        name: "made-by-terraform",
        slug: "made-by-terraform",
      })
      .returning();
    const key = {
      organizationId: org.id,
      resource: "project" as const,
      scope: project.id,
    };
    // Terraform declares the sharing, which replaces the creator's grant.
    await ResourcePermissionPolicyModel.replace({
      ...key,
      revision: 0,
      grants: [{ subject: { type: "role", id: "admin" }, actions: ["read"] }],
    });
    const asOwner = { ...key, userId: `service-account:${owner.id}` };

    const policy = await ResourcePermissions.getPolicy(asOwner);
    await ResourcePermissions.updatePolicy({
      ...asOwner,
      revision: policy.revision,
      grants: [
        { subject: { type: "role", id: "admin" }, actions: ["read"] },
        { subject: { type: "user", id: reader.id }, actions: ["read"] },
      ],
    });
    expect(
      (await ResourcePermissionPolicyModel.find(key))?.grants,
    ).toHaveLength(2);

    await expect(
      ResourcePermissions.getPolicy({
        ...key,
        userId: `service-account:${other.id}`,
      }),
    ).rejects.toMatchObject({ statusCode: 403 });

    await db
      .update(schema.serviceAccountsTable)
      .set({ disabled: true })
      .where(eq(schema.serviceAccountsTable.id, owner.id));
    await expect(ResourcePermissions.getPolicy(asOwner)).rejects.toMatchObject({
      statusCode: 403,
    });
  });

  test("a request's shared lookups read only the resources asked for, each set once", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
    makeSkill,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "member" });
    const agent = await makeAgent({
      organizationId: org.id,
      authorId: user.id,
      agentType: "agent",
      access: "personal",
    });
    const skill = await makeSkill(org.id, { authorId: user.id });
    const context = { organizationId: org.id, userId: user.id };
    const memo = new Map<string, Promise<unknown>>();
    const lookups = {
      principal: (params: { userId: string; organizationId: string }) =>
        ResourcePermissionSubjectModel.resolvePrincipal(params),
      memo: <T>(key: string, load: () => Promise<T>) => {
        if (!memo.has(key)) memo.set(key, load());
        return memo.get(key) as Promise<T>;
      },
    };
    const read = (resources?: Array<"agent" | "skill">) =>
      ResourcePermissions.resolveAll({ ...context, lookups, resources });

    const agents = await read(["agent"]);
    expect(agents.every((grant) => grant.resource === "agent")).toBe(true);
    expect(agents.some((grant) => grant.scope === agent.id)).toBe(true);
    // A later question about another resource is not answered from the first.
    const skills = await read(["skill"]);
    expect(skills.some((grant) => grant.scope === skill.id)).toBe(true);
    expect(skills.every((grant) => grant.resource === "skill")).toBe(true);
    // Same answers as an unshared read, and a repeat is served from the memo.
    expect(skills).toEqual(
      await ResourcePermissions.resolveAll({
        ...context,
        resources: ["skill"],
      }),
    );
    const sizeBefore = memo.size;
    agents.length = 0;
    expect(await read(["agent"])).not.toHaveLength(0);
    expect(memo.size).toBe(sizeBefore);
    // Every resource still has its own entry.
    const all = await read();
    expect(all.some((grant) => grant.scope === agent.id)).toBe(true);
    expect(all.some((grant) => grant.scope === skill.id)).toBe(true);
  });

  test("resource-filtered capabilities retain user, team, role and wildcard grants without crossing organizations", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeTeam,
    makeAgent,
    makeSkill,
  }) => {
    const org = await makeOrganization();
    const other = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "member" });
    const team = await makeTeam(org.id, user.id);
    await TeamModel.addMember(team.id, user.id);
    const personal = await makeAgent({
      organizationId: org.id,
      authorId: user.id,
      agentType: "agent",
      access: "personal",
    });
    const shared = await makeAgent({
      organizationId: org.id,
      agentType: "agent",
      access: { teams: [team.id], level: "use" },
    });
    const skill = await makeSkill(org.id, { authorId: user.id });
    await replacePolicy({
      organizationId: org.id,
      resource: "agent",
      scope: "*",
      revision: 0,
      grants: [{ subject: { type: "role", id: "member" }, actions: ["read"] }],
    });
    const foreign = await makeAgent({
      organizationId: other.id,
      authorId: user.id,
      agentType: "agent",
      access: "personal",
    });
    const context = { organizationId: org.id, userId: user.id };
    const all = await ResourcePermissions.resolveAll(context);
    const agents = await ResourcePermissions.resolveAll({
      ...context,
      resources: ["agent"],
    });
    expect(agents.some((grant) => grant.scope === foreign.id)).toBe(false);
    expect(agents.every((grant) => grant.organizationId === org.id)).toBe(true);
    expect(agents).toHaveLength(
      all.filter((grant) => grant.resource === "agent").length,
    );
    expect(agents).toEqual(
      expect.arrayContaining(all.filter((grant) => grant.resource === "agent")),
    );
    for (const scope of [personal.id, shared.id, "*"]) {
      expect(agents).toContainEqual({
        organizationId: org.id,
        resource: "agent",
        scope,
        action: "read",
      });
    }
    const skills = await ResourcePermissions.resolveAll({
      ...context,
      resources: ["skill"],
    });
    expect(skills).toHaveLength(
      all.filter((grant) => grant.resource === "skill").length,
    );
    expect(skills).toEqual(
      expect.arrayContaining(all.filter((grant) => grant.resource === "skill")),
    );
    expect(skills).toContainEqual({
      organizationId: org.id,
      resource: "skill",
      scope: skill.id,
      action: "read",
    });
    const { subjects } =
      await ResourcePermissionSubjectModel.resolvePrincipal(context);
    expect(
      await ResourcePermissions.resolveAll({
        organizationId: org.id,
        subjects,
        resources: ["agent", "skill"],
      }),
    ).toEqual(
      expect.arrayContaining(
        all.filter((grant) => ["agent", "skill"].includes(grant.resource)),
      ),
    );
    expect(
      await ResourcePermissions.resolveAll({ ...context, resources: [] }),
    ).toEqual([]);
    expect(
      await ResourcePermissions.resolveAll({
        organizationId: org.id,
        subjects: [],
        resources: ["agent"],
      }),
    ).toEqual([]);
  });
  test("retired team-relative policies cannot upgrade direct team access or leak into capabilities", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeTeam,
    makeAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "editor" });
    const team = await makeTeam(org.id, user.id);
    await TeamModel.addMember(team.id, user.id);
    const agent = await makeAgent({
      organizationId: org.id,
      authorId: user.id,
      agentType: "agent",
      access: "personal",
    });
    const context = {
      organizationId: org.id,
      userId: user.id,
      resource: "agent" as const,
      scope: agent.id,
    };
    await replacePolicy({
      ...context,
      scope: "teams:*",
      revision: 0,
      grants: [
        {
          subject: { type: "role", id: "editor" },
          actions: ["use", "update", "manage-permissions"],
        },
      ],
    });
    const grants = [
      {
        subject: { type: "team" as const, id: team.id },
        actions: ["read" as const],
      },
    ];
    // Sharing view access requires only view + permission-management authority,
    // regardless of obsolete rules still present during an upgrade.
    const policy = await ResourcePermissionPolicyModel.find(context);
    await ResourcePermissions.replace({
      ...context,
      revision: policy?.revision ?? 0,
      grants,
      authority: [
        { ...context, action: "read" },
        { ...context, action: "manage-permissions" },
      ],
    });
    expect((await ResourcePermissionPolicyModel.find(context))?.grants).toEqual(
      grants,
    );
    expect(
      await ResourcePermissions.allows({ ...context, action: "read" }),
    ).toBe(true);
    expect(
      await ResourcePermissions.allows({ ...context, action: "update" }),
    ).toBe(false);
    const capabilities = await ResourcePermissions.resolveAll(context);
    expect(capabilities.some((grant) => grant.scope === "teams:*")).toBe(false);
    expect(
      capabilities.some(
        (grant) => grant.resource === "agent" && grant.action === "update",
      ),
    ).toBe(false);
    expect(
      await AgentModel.findUsableChatopsAgents({
        ...context,
        includePersonal: true,
      }),
    ).toEqual([]);
    const display = await ResourcePermissions.getPolicy(context);
    expect(
      display.inheritedGrants.every((grant) => grant.sourceScope === "*"),
    ).toBe(true);
    await replacePolicy({
      ...context,
      revision: 0,
      grants: [
        { subject: { type: "team", id: team.id }, actions: ["read", "use"] },
      ],
    });
    expect(
      await AgentModel.findUsableChatopsAgents({
        ...context,
        includePersonal: true,
      }),
    ).toEqual([{ id: agent.id, name: agent.name }]);
    const subjects = [{ type: "role" as const, id: "editor" }];
    expect(
      (
        await ResourcePermissionPolicyModel.findForSubjects({
          ...context,
          subjects,
        })
      ).some((policy) => policy.scope === "teams:*"),
    ).toBe(false);
  });
  test("service accounts receive exact and wildcard grants, and disabled or foreign accounts cannot use them", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const other = await makeOrganization();
    const account = await ServiceAccountModel.create({
      createdBy: null,
      organizationId: org.id,
      name: "Release automation",
      role: "member",
    });
    const context = {
      organizationId: org.id,
      userId: `service-account:${account.id}`,
      resource: "mcpRegistry" as const,
      scope: "00000000-0000-4000-8000-000000000001",
    };
    const subject = { type: "serviceAccount" as const, id: account.id };
    await replacePolicy({
      ...context,
      revision: 0,
      grants: [{ subject, actions: ["update"] }],
    });
    await replacePolicy({
      ...context,
      scope: "*",
      revision: 0,
      grants: [{ subject, actions: ["read"] }],
    });
    expect(
      await ResourcePermissions.allows({ ...context, action: "update" }),
    ).toBe(true);
    expect(
      await ResourcePermissions.allows({
        ...context,
        scope: "00000000-0000-4000-8000-000000000002",
        action: "update",
      }),
    ).toBe(false);
    expect(
      await ResourcePermissions.allows({
        ...context,
        scope: "00000000-0000-4000-8000-000000000002",
        action: "read",
      }),
    ).toBe(true);
    expect(
      await ResourcePermissions.allows({
        ...context,
        organizationId: other.id,
        action: "read",
      }),
    ).toBe(false);
    await ServiceAccountModel.update(account.id, org.id, { disabled: true });
    expect(
      await ResourcePermissions.allows({ ...context, action: "read" }),
    ).toBe(false);
    await expect(
      ResourcePermissions.validateRecipients({
        organizationId: org.id,
        resource: "agent",
        grants: [{ subject, actions: ["read"] }],
      }),
    ).rejects.toThrow("disabled");
  });
  test("inherits grants down the team hierarchy and revokes them when membership ends", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const creator = await makeUser();
    await makeMember(user.id, org.id);
    const parent = await TeamModel.create({
      name: "Engineering",
      organizationId: org.id,
      createdBy: creator.id,
    });
    const child = await TeamModel.create({
      name: "Frontend",
      organizationId: org.id,
      createdBy: creator.id,
      parentId: parent.id,
    });
    await TeamModel.addMember(child.id, user.id);
    const context = {
      organizationId: org.id,
      userId: user.id,
      resource: "agent" as const,
      scope: "00000000-0000-4000-8000-000000000001",
    };
    await replacePolicy({
      ...context,
      revision: 0,
      grants: [{ subject: { type: "team", id: parent.id }, actions: ["read"] }],
    });
    expect(
      await ResourcePermissions.allows({ ...context, action: "read" }),
    ).toBe(true);
    expect(
      await ResourcePermissions.allows({ ...context, action: "update" }),
    ).toBe(false);
    await TeamModel.removeMember(child.id, user.id);
    expect(
      await ResourcePermissions.allows({ ...context, action: "read" }),
    ).toBe(false);
  });

  test("a registry runtime variant answers with its parent's grants", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalMcpCatalog,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id, { role: "member" });
    const parent = await makeInternalMcpCatalog({
      organizationId: org.id,
      access: { users: [user.id], preset: "use" },
    });
    const [variant] = await db
      .insert(schema.internalMcpCatalogTable)
      .values({
        name: `${parent.name}-prod`,
        serverType: parent.serverType,
        organizationId: org.id,
        childName: "prod",
        parentCatalogItemId: parent.id,
      })
      .returning({ id: schema.internalMcpCatalogTable.id });
    const context = {
      organizationId: org.id,
      userId: user.id,
      resource: "mcpRegistry" as const,
      scope: variant.id,
    };

    expect(
      await ResourcePermissions.allows({ ...context, action: "use" }),
    ).toBe(true);
    expect(
      await ResourcePermissions.allows({ ...context, action: "update" }),
    ).toBe(false);
    expect(
      await McpCatalogTeamModel.userHasCatalogAccess({
        userId: user.id,
        catalogId: variant.id,
        organizationId: org.id,
        action: "use",
      }),
    ).toBe(true);
  });

  test("an organization grant never grants access to nonmembers", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const otherOrg = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, otherOrg.id);
    const context = {
      organizationId: org.id,
      userId: user.id,
      resource: "mcpRegistry" as const,
      scope: "*" as const,
    };
    await replacePolicy({
      ...context,
      revision: 0,
      grants: [
        { subject: { type: "organization", id: "*" }, actions: ["read"] },
      ],
    });
    expect(
      await ResourcePermissions.allows({ ...context, action: "read" }),
    ).toBe(false);
    await makeMember(user.id, org.id);
    expect(
      await ResourcePermissions.allows({ ...context, action: "read" }),
    ).toBe(true);
  });

  test("role recipients follow inherited assignments using immutable role ids", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeCustomRole,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    const role = await makeCustomRole(org.id, {
      role: "resource_reader",
      permission: {},
    });
    await makeMember(user.id, org.id, { role: role.role });
    const context = {
      organizationId: org.id,
      userId: user.id,
      resource: "skill" as const,
      scope: "*" as const,
    };
    await replacePolicy({
      ...context,
      revision: 0,
      grants: [{ subject: { type: "role", id: role.id }, actions: ["read"] }],
    });
    expect(
      await ResourcePermissions.allows({ ...context, action: "read" }),
    ).toBe(true);
    expect(
      await ResourcePermissions.allows({ ...context, action: "delete" }),
    ).toBe(false);
  });

  test("rejects foreign recipients and rejects delegation beyond the caller's scope", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const other = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, other.id);
    const key = {
      organizationId: org.id,
      userId: user.id,
      resource: "agent" as const,
      scope: "00000000-0000-4000-8000-000000000001",
    };
    const grant = {
      subject: { type: "user" as const, id: user.id },
      actions: ["read" as const],
    };
    await expect(
      ResourcePermissions.validateRecipients({
        organizationId: org.id,
        resource: "agent",
        grants: [grant],
      }),
    ).rejects.toThrow("does not exist");
    await expect(
      ResourcePermissions.replace({
        ...key,
        revision: 0,
        grants: [grant],
        authority: [{ ...key, action: "manage-permissions" }],
      }),
    ).rejects.toThrow("only grant permissions you hold");
    expect(await ResourcePermissionPolicyModel.find(key)).toBeNull();
  });

  test("refuses a grant that is not one of the resource's permission levels", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const subject = { type: "user" as const, id: user.id };
    // Between Can edit and Full access: manage-permissions without delete.
    await expect(
      ResourcePermissions.validateRecipients({
        organizationId: org.id,
        resource: "agent",
        grants: [
          {
            subject,
            actions: ["read", "use", "update", "manage-permissions"],
          },
        ],
      }),
    ).rejects.toThrow("permission levels this resource offers");
    // A preset of one resource is not a preset of every resource.
    await expect(
      ResourcePermissions.validateRecipients({
        organizationId: org.id,
        resource: "agent",
        grants: [{ subject, actions: ["read", "manage-permissions"] }],
      }),
    ).rejects.toThrow("permission levels this resource offers");
    await expect(
      ResourcePermissions.validateRecipients({
        organizationId: org.id,
        resource: "conversation",
        grants: [{ subject, actions: ["read", "manage-permissions"] }],
      }),
    ).resolves.toBeUndefined();
  });

  test("a new chat and a new agent run give their owner the session manage preset, and only them", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
  }) => {
    const org = await makeOrganization();
    const owner = await makeUser();
    const other = await makeUser();
    await makeMember(owner.id, org.id);
    await makeMember(other.id, org.id);
    const agent = await makeAgent({ organizationId: org.id });
    const chat = await ConversationModel.create({
      userId: owner.id,
      organizationId: org.id,
      agentId: agent.id,
    });
    const context = await A2AContextModel.create({
      actorKind: "user",
      actorId: owner.id,
    });
    const task = await A2ATaskModel.create({
      contextId: context.id,
      agentId: agent.id,
      state: "TASK_STATE_COMPLETED",
    });
    await AgentRunModel.create({
      organizationId: org.id,
      taskId: task.id,
      agentId: agent.id,
      actorKind: "user",
      actorId: owner.id,
      actorUserId: owner.id,
      workloadName: `test-${task.id}`,
      backend: "kubernetes",
      runtimeScope: "test",
    });
    for (const [resource, scope] of [
      ["conversation", chat.id],
      ["agentRun", task.id],
    ] as const) {
      const key = { organizationId: org.id, resource, scope };
      const policy = await ResourcePermissionPolicyModel.find(key);
      // Sessions have no use, update or delete, so the manage preset stores
      // as read plus manage-permissions.
      expect(policy?.grants).toEqual([
        {
          subject: { type: "user", id: owner.id },
          actions: ["read", "manage-permissions"],
        },
      ]);
      expect(policy?.legacySharingMigrated).toBe(true);
      // The owner can open the share editor straight away; nobody else can.
      const effective = await ResourcePermissions.getPolicy({
        ...key,
        userId: owner.id,
      });
      expect(effective.effectiveActions).toEqual([
        "read",
        "manage-permissions",
      ]);
      await expect(
        ResourcePermissions.getPolicy({ ...key, userId: other.id }),
      ).rejects.toMatchObject({ statusCode: 403 });
    }
  });

  test("OAuth clients can be granted access on agents, knowledge bases, connectors, and files, and are rejected elsewhere or when disabled", async ({
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const org = await makeOrganization();
    const admin = await makeUser();
    await makeMember(admin.id, org.id, { role: "admin" });
    const { oauthClient } = await ManagedOauthClientModel.create({
      organizationId: org.id,
      authorId: admin.id,
      name: "Knowledge search client",
      grantType: "client_credentials",
      scopes: ["mcp"],
      allowedGatewayIds: [],
    });
    const subject = { type: "oauthClient" as const, id: oauthClient.id };

    for (const resource of [
      "agent",
      "knowledgeBase",
      "knowledgeConnector",
      "knowledgeFile",
    ] as const) {
      await expect(
        ResourcePermissions.validateRecipients({
          organizationId: org.id,
          resource,
          grants: [{ subject, actions: ["read", "use"] }],
        }),
      ).resolves.toBeUndefined();
      const recipients = await ResourcePermissions.searchInitialSubjects({
        organizationId: org.id,
        userId: admin.id,
        resource,
        query: "Knowledge search",
      });
      expect(recipients).toContainEqual({
        subject,
        name: "Knowledge search client",
      });
    }

    await expect(
      ResourcePermissions.validateRecipients({
        organizationId: org.id,
        resource: "mcpGateway",
        grants: [{ subject, actions: ["read", "use"] }],
      }),
    ).rejects.toThrow(
      "OAuth clients can only be granted access to agents, knowledge bases, connectors, and files",
    );

    const gatewayRecipients = await ResourcePermissions.searchInitialSubjects({
      organizationId: org.id,
      userId: admin.id,
      resource: "mcpGateway",
      query: "Knowledge search",
    });
    expect(
      gatewayRecipients.some(
        (recipient) => recipient.subject.type === "oauthClient",
      ),
    ).toBe(false);

    await db
      .update(schema.oauthClientsTable)
      .set({ disabled: true })
      .where(eq(schema.oauthClientsTable.id, oauthClient.id));
    await expect(
      ResourcePermissions.validateRecipients({
        organizationId: org.id,
        resource: "knowledgeBase",
        grants: [{ subject, actions: ["read", "use"] }],
      }),
    ).rejects.toThrow("disabled");
  });
});

async function replacePolicy(
  params: Parameters<typeof ResourcePermissionPolicyModel.replace>[0],
) {
  const current = await ResourcePermissionPolicyModel.find(params);
  const updated = await ResourcePermissionPolicyModel.replace({
    ...params,
    revision: current?.revision ?? 0,
  });
  expect(updated).not.toBeNull();
  return updated;
}
