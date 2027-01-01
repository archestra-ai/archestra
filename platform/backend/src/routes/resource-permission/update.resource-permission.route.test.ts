import {
  type ResourcePermissionGrant,
  resourcePermissionPresetsFor,
} from "@archestra/shared";
import { eq } from "drizzle-orm";
import config from "@/config";
import db, { schema } from "@/database";
import { enterpriseTier } from "@/enterprise-tier";
import {
  createFastifyInstance,
  type FastifyInstanceWithZod,
} from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import AgentModel from "@/models/agent";
import AuditLogModel from "@/models/audit-log";
import ConversationModel from "@/models/conversation";
import MemberModel from "@/models/member";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import ServiceAccountModel from "@/models/service-account";
import { createEnvironment } from "@/services/environments/environment";
import { ResourcePermissions } from "@/services/resource-permissions";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { createRestrictedEnvironment } from "@/test/environments";
import type { User } from "@/types";
import resourcePermissionRoutes from "./resource-permission.routes";

/** Drop the display name the GET response adds, so the grants can be sent back. */
function keptGrants(
  grants: Array<ResourcePermissionGrant & { name?: string }>,
): ResourcePermissionGrant[] {
  return grants.map(({ subject, actions }) => ({ subject, actions }));
}

describe("resource permission routes", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    config.enterpriseFeatures.core = false;
    enterpriseTier.setUserCountForTesting(0);
    const org = await makeOrganization();
    organizationId = org.id;
    user = await makeUser();
    await makeMember(user.id, organizationId, { role: "admin" });
    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      request.user = user;
      request.organizationId = organizationId;
    });
    registerAuditLogHook(app);
    await app.register(resourcePermissionRoutes);
  });

  afterEach(async () => {
    await app.close();
  });

  test("a member who manages an agent cannot make it org-wide, while an admin can", async ({
    makeAgent,
    makeTeam,
    makeTeamMember,
  }) => {
    const admin = user;
    const team = await makeTeam(organizationId, admin.id);
    await makeTeamMember(team.id, admin.id);
    const agent = await makeAgent({
      organizationId,
      agentType: "agent",
      access: "personal",
    });
    const url = `/api/resource-permissions/agent/${agent.id}`;
    const own = {
      subject: { type: "user", id: admin.id },
      actions: ["read", "use", "update", "delete", "manage-permissions"],
    };
    const everyone = {
      subject: { type: "organization", id: "*" },
      actions: ["read", "use"],
    };
    const put = async (grants: unknown[]) => {
      const current = await app.inject({ method: "GET", url });
      return app.inject({
        method: "PUT",
        url,
        payload: { revision: current.json().revision, grants },
      });
    };
    expect((await put([own])).statusCode).toBe(200);

    await MemberModel.updateRole(admin.id, organizationId, "member");
    const policy = await app.inject({ method: "GET", url });
    expect(policy.json().canShareOrganizationWide).toBe(false);
    const refused = await put([own, everyone]);
    expect(refused.statusCode, refused.body).toBe(403);
    expect(refused.json().error.message).toBe(
      "Only someone with Full access to every agent can share it with everyone in the organization or with a role.",
    );
    const shared = await put([
      own,
      { subject: { type: "team", id: team.id }, actions: ["read", "use"] },
    ]);
    expect(shared.statusCode, shared.body).toBe(200);

    await MemberModel.updateRole(admin.id, organizationId, "admin");
    const published = await put([own, everyone]);
    expect(published.statusCode, published.body).toBe(200);
    expect(published.json().canShareOrganizationWide).toBe(true);
  });

  test("a manager suggests or requires an agent for a team, and only an admin for everyone", async ({
    makeAgent,
    makeTeam,
  }) => {
    const team = await makeTeam(organizationId, user.id, { name: "Payments" });
    const agent = await makeAgent({
      organizationId,
      agentType: "agent",
      access: "personal",
    });
    const url = `/api/resource-permissions/agent/${agent.id}`;
    const own = {
      subject: { type: "user", id: user.id },
      actions: ["read", "use", "update", "delete", "manage-permissions"],
    };
    const grant = (type: string, id: string, promotion?: string) => ({
      subject: { type, id },
      actions: ["read", "use"],
      ...(promotion && { promotion }),
    });
    const put = async (grants: unknown[]) => {
      const current = await app.inject({ method: "GET", url });
      return app.inject({
        method: "PUT",
        url,
        payload: { revision: current.json().revision, grants },
      });
    };
    const everyone = (promotion?: string) =>
      grant("organization", "*", promotion);
    expect((await put([own, everyone()])).statusCode).toBe(200);

    await MemberModel.updateRole(user.id, organizationId, "member");
    const required = await put([
      own,
      everyone(),
      grant("team", team.id, "required"),
    ]);
    expect(required.statusCode, required.body).toBe(200);
    expect(required.json().grants).toContainEqual(
      expect.objectContaining({
        name: "Payments",
        promotion: "required",
        memberCount: 0,
      }),
    );
    expect((await put([own, everyone("suggested")])).statusCode).toBe(403);

    await MemberModel.updateRole(user.id, organizationId, "admin");
    expect((await put([own, everyone("required")])).statusCode).toBe(200);
    // Someone who may not reach everyone can still take it down a level.
    await MemberModel.updateRole(user.id, organizationId, "member");
    expect((await put([own, everyone("suggested")])).statusCode).toBe(200);

    // A person is given access, never a promotion.
    const person = await put([{ ...own, promotion: "required" }]);
    expect(person.statusCode, person.body).toBe(400);
  });

  test("object managers share across teams while viewers and foreign teams remain restricted", async ({
    makeAgent,
    makeCustomRole,
    makeTeam,
    makeOrganization,
    makeUser,
    makeMember,
  }) => {
    const role = await makeCustomRole(organizationId, {
      permission: {
        agent: ["read", "create"],
      },
    });
    const other = await makeUser();
    await makeMember(other.id, organizationId);
    const team = await makeTeam(organizationId, other.id, {
      name: "Unrelated team",
    });
    const foreignOrg = await makeOrganization();
    const foreign = await makeTeam(foreignOrg.id, other.id, {
      name: "Foreign team",
    });
    const agent = await makeAgent({
      organizationId,
      agentType: "agent",
      authorId: user.id,
      access: "personal",
    });
    const url = `/api/resource-permissions/agent/${agent.id}`;
    const own = {
      subject: { type: "user", id: user.id },
      actions: ["read", "use", "update", "delete", "manage-permissions"],
    };
    const shared = {
      subject: { type: "team", id: team.id },
      actions: ["read", "use"],
    };
    const put = async (grants: unknown[]) => {
      const current = await app.inject({ method: "GET", url });
      return app.inject({
        method: "PUT",
        url,
        payload: { revision: current.json().revision, grants },
      });
    };
    const search = async (query: string) =>
      app.inject({
        method: "GET",
        url: `${url}/subjects?query=${encodeURIComponent(query)}`,
      });

    await MemberModel.updateRole(user.id, organizationId, "member");
    expect((await put([own, shared])).statusCode).toBe(200);
    await MemberModel.updateRole(user.id, organizationId, role.role);
    expect((await search("Unrelated")).json()).toEqual([
      expect.objectContaining({ subject: shared.subject }),
    ]);
    expect((await search("Foreign")).json()).toEqual([]);
    const saved = await put([own, shared]);
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json().grants).toEqual(
      expect.arrayContaining([expect.objectContaining(shared)]),
    );
    expect(saved.json().canShareOrganizationWide).toBe(false);
    for (const subject of [
      { type: "organization", id: "*" },
      { type: "role", id: "member" },
    ]) {
      expect(
        (await put([own, shared, { subject, actions: ["read"] }])).statusCode,
      ).toBe(403);
    }
    expect(
      (
        await put([
          own,
          { ...shared, subject: { type: "team", id: foreign.id } },
        ])
      ).statusCode,
    ).toBe(400);

    // A custom role does not grant management on someone else's item.
    const unshared = await makeAgent({
      organizationId,
      authorId: other.id,
      agentType: "agent",
      access: "personal",
    });
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/api/resource-permissions/agent/${unshared.id}`,
          payload: { revision: 1, grants: [shared] },
        })
      ).statusCode,
    ).toBe(403);

    await MemberModel.updateRole(user.id, organizationId, "member");
    expect((await search("Unrelated")).json()).toEqual([
      expect.objectContaining({ subject: shared.subject }),
    ]);
    expect((await put([own, shared])).statusCode).toBe(200);
    expect(
      (await put([own, { ...shared, actions: ["read", "use", "update"] }]))
        .statusCode,
    ).toBe(200);
    expect(
      (await put([own, { ...shared, actions: ["read"] }])).statusCode,
    ).toBe(200);
    expect((await put([own])).statusCode).toBe(200);
    expect(
      (
        await put([
          own,
          {
            subject: { type: "user", id: other.id },
            actions: own.actions,
          },
        ])
      ).statusCode,
    ).toBe(200);
    const originalUser = user;
    user = other;
    expect(
      (
        await put([
          own,
          { subject: { type: "user", id: other.id }, actions: own.actions },
          shared,
        ])
      ).statusCode,
    ).toBe(200);
    user = originalUser;
    expect(
      (
        await put([
          own,
          { subject: { type: "user", id: other.id }, actions: ["read", "use"] },
          shared,
        ])
      ).statusCode,
    ).toBe(200);
    user = other;
    expect((await put([own, shared])).statusCode).toBe(403);
    user = originalUser;
  });

  test("saves and audits mixed chat recipients and denies changes from a viewer", async ({
    makeAgent,
    makeUser,
    makeMember,
    makeTeam,
  }) => {
    const owner = user;
    const reader = await makeUser();
    await makeMember(reader.id, organizationId);
    const team = await makeTeam(organizationId, owner.id);
    const agent = await makeAgent({ organizationId });
    const conversation = await ConversationModel.create({
      organizationId,
      userId: owner.id,
      agentId: agent.id,
    });
    const url = `/api/resource-permissions/conversation/${conversation.id}`;
    const grants = [
      {
        subject: { type: "user", id: owner.id },
        actions: ["read", "manage-permissions"],
      },
      { subject: { type: "user", id: reader.id }, actions: ["read"] },
      { subject: { type: "team", id: team.id }, actions: ["read"] },
    ];
    const saved = await app.inject({
      method: "PUT",
      url,
      // Creating the chat wrote its owner's policy at revision 1.
      payload: { revision: 1, grants },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect(saved.json()).toMatchObject({ revision: 2, grants });
    const audit = await AuditLogModel.findPaginated({
      organizationId,
      resourceId: conversation.id,
      limit: 10,
      offset: 0,
    });
    expect(audit.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "resourcePermissions.updated",
          after: expect.objectContaining({ grants }),
        }),
      ]),
    );
    user = reader;
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(200);
    expect(
      (
        await app.inject({
          method: "PUT",
          url,
          payload: { revision: 2, grants: [] },
        })
      ).statusCode,
    ).toBe(403);
  });

  for (const endpoint of ["creation-subjects", "*/subjects"]) {
    test(`${endpoint} searches people by name or email without exposing other organizations`, async ({
      makeUser,
      makeMember,
      makeOrganization,
    }) => {
      const recipient = await makeUser({
        name: "Synthetic Recipient",
        email: "recipient_unique@example.com",
      });
      await makeMember(recipient.id, organizationId);
      const foreignOrganization = await makeOrganization();
      const outsider = await makeUser({
        name: "Synthetic Recipient Elsewhere",
        email: "recipient_unique@elsewhere.example.com",
      });
      await makeMember(outsider.id, foreignOrganization.id);
      const wildcardMatch = await makeUser({
        name: "Unrelated Person",
        email: "recipientXunique@example.com",
      });
      await makeMember(wildcardMatch.id, organizationId);

      for (const query of ["synthetic recipient", "RECIPIENT_UNIQUE"]) {
        const response = await app.inject({
          method: "GET",
          url: `/api/resource-permissions/agent/${endpoint}?query=${encodeURIComponent(query)}`,
        });
        expect(response.statusCode, response.body).toBe(200);
        expect(response.json()).toEqual([
          {
            subject: { type: "user", id: recipient.id },
            name: recipient.name,
            email: recipient.email,
          },
        ]);
      }
    });
  }

  test.each(["agent", "mcpGateway", "skill", "log", "auditLog"] as const)(
    "%s rejects retired team-relative scope",
    async (resource) => {
      const key = { organizationId, resource, scope: "teams:*" };
      const before = await ResourcePermissionPolicyModel.find(key);
      const url = `/api/resource-permissions/${resource}/teams:*`;
      expect((await app.inject({ method: "GET", url })).statusCode).toBe(400);
      expect(
        (await app.inject({ method: "GET", url: `${url}/subjects` }))
          .statusCode,
      ).toBe(400);
      const response = await app.inject({
        method: "PUT",
        url,
        payload: { revision: 0, grants: [] },
      });
      expect(response.statusCode, response.body).toBe(400);
      expect(await ResourcePermissionPolicyModel.find(key)).toEqual(before);
    },
  );

  test("service accounts remain available for explicit all-resource grants", async () => {
    const account = await ServiceAccountModel.create({
      organizationId,
      createdBy: user.id,
      name: "Synthetic release automation",
      role: "member",
    });
    const response = await app.inject({
      method: "GET",
      url: "/api/resource-permissions/agent/*/subjects",
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          subject: { type: "serviceAccount", id: account.id },
        }),
      ]),
    );
  });

  test("audits retiring the legacy audience even when the selected recipients are unchanged", async ({
    makeAgent,
  }) => {
    const agent = await makeAgent({
      organizationId,
      agentType: "agent",
      authorId: user.id,
    });
    const policy = await ResourcePermissionPolicyModel.find({
      organizationId,
      resource: "agent",
      scope: agent.id,
    });
    expect(policy?.legacyOrganizationAudience).toBe(true);
    const response = await app.inject({
      method: "PUT",
      url: `/api/resource-permissions/agent/${agent.id}`,
      payload: { revision: policy?.revision, grants: policy?.grants },
    });
    expect(response.statusCode, response.body).toBe(200);
    const audit = await AuditLogModel.findPaginated({
      organizationId,
      limit: 10,
      offset: 0,
      resourceId: agent.id,
    });
    expect(audit.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "resourcePermissions.updated",
          before: expect.objectContaining({ legacyOrganizationAudience: true }),
          after: expect.objectContaining({ legacyOrganizationAudience: false }),
        }),
      ]),
    );
  });

  test("an expired enterprise entitlement still permits revocation but rejects new grants", async ({
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const agent = await makeAgent({
      organizationId,
      agentType: "agent",
      authorId: user.id,
    });
    const reader = await makeUser();
    await makeMember(reader.id, organizationId);
    const url = `/api/resource-permissions/agent/${agent.id}`;
    const grants = [
      { subject: { type: "user", id: reader.id }, actions: ["read"] },
    ];
    const initial = await app.inject({
      method: "PUT",
      url,
      payload: { revision: 1, grants },
    });
    expect(initial.statusCode, initial.body).toBe(200);
    enterpriseTier.setUserCountForTesting(1000);
    const expanded = await app.inject({
      method: "PUT",
      url,
      payload: {
        revision: 2,
        grants: [{ ...grants[0], actions: ["read", "update"] }],
      },
    });
    expect(expanded.statusCode, expanded.body).toBe(403);
    const revoked = await app.inject({
      method: "PUT",
      url,
      payload: { revision: 2, grants: [] },
    });
    expect(revoked.statusCode, revoked.body).toBe(200);
    expect(revoked.json().grants).toEqual([]);
  });

  test("migrated resources do not resurrect legacy elevated role flags", async ({
    makeUser,
    makeMember,
    makeCustomRole,
    makeAgent,
  }) => {
    const readerRole = await makeCustomRole(organizationId, {
      permission: { agent: ["read", "update"] },
    });
    const scopeRole = await makeCustomRole(organizationId, {
      permission: { agent: ["admin"] },
    });
    const editor = await makeUser({ name: "Composed editor" });
    const flagOnly = await makeUser({ name: "Scope flag only" });
    await makeMember(editor.id, organizationId, {
      role: `${readerRole.role},${scopeRole.role}`,
    });
    await makeMember(flagOnly.id, organizationId, { role: scopeRole.role });
    const account = await ServiceAccountModel.create({
      organizationId,
      name: "Deployment automation",
      role: `${readerRole.role},${scopeRole.role}`,
      createdBy: user.id,
    });
    const agent = await makeAgent({
      organizationId,
      agentType: "agent",
      authorId: user.id,
    });
    const response = await app.inject({
      method: "GET",
      url: `/api/resource-permissions/agent/${agent.id}`,
    });
    expect(response.statusCode, response.body).toBe(200);
    for (const userId of [
      editor.id,
      flagOnly.id,
      `service-account:${account.id}`,
    ]) {
      expect(
        await ResourcePermissions.allows({
          organizationId,
          userId,
          resource: "agent",
          scope: agent.id,
          action: "update",
        }),
      ).toBe(false);
    }
  });

  test("names the object's owner, and no owner for the all-objects policy", async ({
    makeAgent,
  }) => {
    const agent = await makeAgent({
      organizationId,
      agentType: "agent",
      authorId: user.id,
      access: "personal",
    });
    const read = await app.inject({
      method: "GET",
      url: `/api/resource-permissions/agent/${agent.id}`,
    });
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json().ownerId).toBe(user.id);
    const global = await app.inject({
      method: "GET",
      url: "/api/resource-permissions/agent/*",
    });
    expect(global.statusCode, global.body).toBe(200);
    expect(global.json().ownerId).toBeNull();
  });

  test("a permission manager who is not the owner can revoke access while preserving the owner's grant", async ({
    makeAgent,
    makeUser,
    makeMember,
    makeCustomRole,
  }) => {
    const agent = await makeAgent({
      organizationId,
      agentType: "agent",
      authorId: user.id,
      access: "personal",
    });
    const manager = await makeUser();
    const reader = await makeUser();
    const role = await makeCustomRole(organizationId, { permission: {} });
    await makeMember(manager.id, organizationId, { role: role.role });
    await makeMember(reader.id, organizationId, { role: role.role });
    const url = `/api/resource-permissions/agent/${agent.id}`;
    const current = await ResourcePermissionPolicyModel.find({
      organizationId,
      resource: "agent",
      scope: agent.id,
    });
    const grants = [
      ...(current?.grants ?? []),
      // Every grant is one preset, and the only one carrying
      // manage-permissions is full access, so a manager below full access
      // no longer exists. Refusing delegation beyond the caller's own grants
      // is covered in services/resource-permissions.test.ts.
      {
        subject: { type: "user", id: manager.id },
        actions: ["read", "use", "update", "delete", "manage-permissions"],
      },
      { subject: { type: "user", id: reader.id }, actions: ["read"] },
    ];
    const setup = await app.inject({
      method: "PUT",
      url,
      payload: { revision: current?.revision, grants },
    });
    expect(setup.statusCode, setup.body).toBe(200);
    user = manager;
    const retained = grants.filter((grant) => grant.subject.id !== reader.id);
    const revoked = await app.inject({
      method: "PUT",
      url,
      payload: { revision: setup.json().revision, grants: retained },
    });
    expect(revoked.statusCode, revoked.body).toBe(200);
    expect((await app.inject({ method: "GET", url })).json().grants).toEqual(
      expect.arrayContaining(
        retained.map((grant) => expect.objectContaining(grant)),
      ),
    );
    expect(
      await ResourcePermissions.allows({
        organizationId,
        userId: reader.id,
        resource: "agent",
        scope: agent.id,
        action: "read",
      }),
    ).toBe(false);
    const audit = await AuditLogModel.findPaginated({
      organizationId,
      limit: 10,
      offset: 0,
      resourceId: agent.id,
    });
    expect(audit.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "resourcePermissions.updated",
          before: expect.objectContaining({ grants }),
          after: expect.objectContaining({ grants: retained }),
        }),
      ]),
    );
  });

  test("an environment grant can be limited to some kinds of object, by anyone who may deploy every kind there", async ({
    makeUser,
    makeMember,
  }) => {
    const environment = await createRestrictedEnvironment({
      organizationId,
      data: { name: "Launch" },
    });
    const manager = await makeUser();
    const builder = await makeUser();
    await makeMember(manager.id, organizationId);
    await makeMember(builder.id, organizationId);
    const url = `/api/resource-permissions/environment/${environment.id}`;
    const key = {
      organizationId,
      resource: "environment" as const,
      scope: environment.id,
    };
    const full = {
      subject: { type: "user" as const, id: manager.id },
      actions: ["read", "use", "update", "delete", "manage-permissions"],
    };
    const setup = await app.inject({
      method: "PUT",
      url,
      payload: {
        revision: (await ResourcePermissionPolicyModel.find(key))?.revision,
        grants: [full],
      },
    });
    expect(setup.statusCode, setup.body).toBe(200);

    // The manager holds `use`, which deploys every kind, so they may hand on
    // any one kind without holding its action by name.
    user = manager;
    const limited = {
      subject: { type: "user" as const, id: builder.id },
      actions: ["read", "deploy-agent", "deploy-app"],
    };
    const saved = await app.inject({
      method: "PUT",
      url,
      payload: { revision: setup.json().revision, grants: [full, limited] },
    });
    expect(saved.statusCode, saved.body).toBe(200);
    expect((await app.inject({ method: "GET", url })).json().grants).toEqual(
      expect.arrayContaining([expect.objectContaining(limited)]),
    );
    const deploys = (action: "deploy-agent" | "deploy-mcp-registry" | "use") =>
      ResourcePermissions.allows({
        ...key,
        userId: builder.id,
        action,
      });
    expect(await deploys("deploy-agent")).toBe(true);
    expect(await deploys("deploy-mcp-registry")).toBe(false);
    expect(await deploys("use")).toBe(false);

    // Kinds beside `use` say nothing `use` does not, so the mix is refused
    // rather than stored as a level the editor cannot show.
    const mixed = await app.inject({
      method: "PUT",
      url,
      payload: {
        revision: saved.json().revision,
        grants: [
          full,
          { ...limited, actions: ["read", "use", "deploy-agent"] },
        ],
      },
    });
    expect(mixed.statusCode).toBe(400);

    // A limited grant never lets its holder widen itself or anyone else.
    user = builder;
    const selfWidened = await app.inject({
      method: "PUT",
      url,
      payload: {
        revision: saved.json().revision,
        grants: [full, { ...limited, actions: ["read", "use"] }],
      },
    });
    expect(selfWidened.statusCode).toBe(403);
    expect(await deploys("use")).toBe(false);
  });

  test("can revoke one's last direct grant without a misleading failed save", async ({
    makeUser,
    makeMember,
    makeCustomRole,
    makeAgent,
  }) => {
    const agent = await makeAgent({
      agentType: "agent",
      organizationId,
      authorId: user.id,
      access: "personal",
    });
    const recipient = await makeUser();
    const role = await makeCustomRole(organizationId, { permission: {} });
    await makeMember(recipient.id, organizationId, { role: role.role });
    const url = `/api/resource-permissions/agent/${agent.id}`;
    const granted = await app.inject({
      method: "PUT",
      url,
      payload: {
        revision: 1,
        grants: [
          {
            subject: { type: "user", id: recipient.id },
            // The only agent preset carrying manage-permissions.
            actions: ["read", "use", "update", "delete", "manage-permissions"],
          },
        ],
      },
    });
    expect(granted.statusCode).toBe(200);
    user = recipient;
    const removed = await app.inject({
      method: "PUT",
      url,
      payload: { revision: 2, grants: [] },
    });
    expect(removed.statusCode, removed.body).toBe(200);
    expect(removed.json()).toMatchObject({
      revision: 3,
      grants: [],
      effectiveActions: [],
    });
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(403);
  });

  test("reports wildcard access separately and cannot revoke it through the object policy", async ({
    makeAgent,
    makeUser,
    makeMember,
  }) => {
    const agent = await makeAgent({
      agentType: "agent",
      organizationId,
      authorId: user.id,
    });
    const recipient = await makeUser({ name: "Resource reader" });
    await makeMember(recipient.id, organizationId);
    const wildcard = await app.inject({
      method: "PUT",
      url: "/api/resource-permissions/agent/*",
      payload: {
        revision: 1,
        grants: [
          // Somebody must keep Full access on every agent.
          {
            subject: { type: "role", id: "admin" },
            actions: ["read", "use", "update", "delete", "manage-permissions"],
          },
          { subject: { type: "user", id: recipient.id }, actions: ["read"] },
        ],
      },
    });
    expect(wildcard.statusCode, wildcard.body).toBe(200);
    const url = `/api/resource-permissions/agent/${agent.id}`;
    const cleared = await app.inject({
      method: "PUT",
      url,
      payload: { revision: 1, grants: [] },
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json()).toMatchObject({
      grants: [],
      inheritedGrants: expect.arrayContaining([
        expect.objectContaining({
          name: "Resource reader",
          subject: { type: "user", id: recipient.id },
          actions: ["read"],
        }),
      ]),
    });
  });

  test("an organization-wide grant does not open the sharing of another user's own provider key", async ({
    makeUser,
    makeMember,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const owner = await makeUser();
    await makeMember(owner.id, organizationId);
    const secret = await makeSecret({ secret: { apiKey: "sk-owner-only" } });
    const ownKey = await makeLlmProviderApiKey(organizationId, secret.id, {
      provider: "openai",
      userId: owner.id,
    });
    const wildcard = {
      organizationId,
      resource: "llmProviderApiKey" as const,
      scope: "*",
    };
    const initial = await ResourcePermissionPolicyModel.find(wildcard);
    await ResourcePermissionPolicyModel.replace({
      ...wildcard,
      revision: initial?.revision ?? 0,
      grants: [
        ...(initial?.grants ?? []),
        {
          subject: { type: "user", id: user.id },
          actions: ["read", "use", "update", "delete", "manage-permissions"],
        },
      ],
    });
    const url = `/api/resource-permissions/llmProviderApiKey/${ownKey.id}`;
    const before = await ResourcePermissionPolicyModel.find({
      organizationId,
      resource: "llmProviderApiKey",
      scope: ownKey.id,
    });

    const read = await app.inject({ method: "GET", url });
    expect(read.statusCode, read.body).toBe(403);
    const saved = await app.inject({
      method: "PUT",
      url,
      payload: {
        revision: before?.revision ?? 0,
        grants: [
          {
            subject: { type: "user", id: user.id },
            actions: ["read", "use"],
          },
        ],
      },
    });
    expect(saved.statusCode, saved.body).toBe(403);
    expect(
      await ResourcePermissionPolicyModel.find({
        organizationId,
        resource: "llmProviderApiKey",
        scope: ownKey.id,
      }),
    ).toEqual(before);
  });

  test("a personal MCP gateway cannot be shared beyond its owner", async ({
    makeUser,
    makeMember,
  }) => {
    const colleague = await makeUser();
    await makeMember(colleague.id, organizationId);
    const gateway = await AgentModel.ensurePersonalMcpGateway({
      userId: user.id,
      organizationId,
    });
    const url = `/api/resource-permissions/mcpGateway/${gateway.id}`;
    const { revision } = (await ResourcePermissionPolicyModel.find({
      organizationId,
      resource: "mcpGateway",
      scope: gateway.id,
    })) ?? { revision: 0 };
    const [narrowest] = Object.values(
      resourcePermissionPresetsFor("mcpGateway"),
    );
    const ownerOnly = [
      { subject: { type: "user", id: user.id }, actions: narrowest.actions },
    ];

    const shared = await app.inject({
      method: "PUT",
      url,
      payload: {
        revision,
        grants: [
          ...ownerOnly,
          {
            subject: { type: "user", id: colleague.id },
            actions: narrowest.actions,
          },
        ],
      },
    });
    expect(shared.json().error.message).toBe(
      "Personal MCP gateways cannot be shared",
    );
    expect(shared.statusCode).toBe(400);

    const kept = await app.inject({
      method: "PUT",
      url,
      payload: { revision, grants: ownerOnly },
    });
    expect(kept.statusCode, kept.body).toBe(200);
  });

  test("rejects duplicate recipient rows without saving an ambiguous policy", async ({
    makeAgent,
  }) => {
    const agent = await makeAgent({
      agentType: "agent",
      organizationId,
      authorId: user.id,
    });
    const before = await ResourcePermissionPolicyModel.find({
      organizationId,
      resource: "agent",
      scope: agent.id,
    });
    const response = await app.inject({
      method: "PUT",
      url: `/api/resource-permissions/agent/${agent.id}`,
      payload: {
        revision: 1,
        grants: [
          { subject: { type: "user", id: user.id }, actions: ["read"] },
          { subject: { type: "user", id: user.id }, actions: ["update"] },
        ],
      },
    });
    expect(response.statusCode).toBe(400);
    expect(
      await ResourcePermissionPolicyModel.find({
        organizationId,
        resource: "agent",
        scope: agent.id,
      }),
    ).toEqual(before);
  });

  test("persists and audits service-account grants, returns them on reload, and rejects stale saves", async ({
    makeAgent,
  }) => {
    const agent = await makeAgent({
      agentType: "agent",
      organizationId,
      authorId: user.id,
    });
    const account = await ServiceAccountModel.create({
      createdBy: null,
      organizationId,
      name: "Release automation",
      role: "member",
    });
    const url = `/api/resource-permissions/agent/${agent.id}`;
    const grants = [
      {
        subject: { type: "serviceAccount", id: account.id },
        // The edit preset: every stored grant is exactly one preset.
        actions: ["read", "use", "update"],
      },
    ];
    const before = await ResourcePermissionPolicyModel.find({
      organizationId,
      resource: "agent",
      scope: agent.id,
    });
    const saved = await app.inject({
      method: "PUT",
      url,
      payload: { revision: 1, grants },
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({ revision: 2, grants });
    expect((await app.inject({ method: "GET", url })).json()).toMatchObject({
      grants,
    });
    const stale = await app.inject({
      method: "PUT",
      url,
      payload: { revision: 1, grants: [] },
    });
    expect(stale.statusCode).toBe(409);
    const audit = await AuditLogModel.findPaginated({
      organizationId,
      limit: 10,
      offset: 0,
      resourceId: agent.id,
    });
    expect(audit.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          action: "resourcePermissions.updated",
          before: expect.objectContaining({ grants: before?.grants }),
          after: expect.objectContaining({ grants }),
        }),
      ]),
    );
  });

  test("cannot grant access to a foreign resource or recipient", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeAgent,
  }) => {
    const foreign = await makeOrganization();
    const outsider = await makeUser();
    await makeMember(outsider.id, foreign.id);
    const foreignAgent = await makeAgent({
      agentType: "agent",
      organizationId: foreign.id,
      authorId: outsider.id,
    });
    const localAgent = await makeAgent({
      agentType: "agent",
      organizationId,
      authorId: user.id,
    });
    const before = await ResourcePermissionPolicyModel.find({
      organizationId,
      resource: "agent",
      scope: localAgent.id,
    });
    const payload = {
      revision: 1,
      grants: [
        { subject: { type: "user", id: outsider.id }, actions: ["read"] },
      ],
    };
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/api/resource-permissions/agent/${foreignAgent.id}`,
          payload,
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/api/resource-permissions/agent/${localAgent.id}`,
          payload,
        })
      ).statusCode,
    ).toBe(400);
    expect(
      await ResourcePermissionPolicyModel.find({
        organizationId,
        resource: "agent",
        scope: localAgent.id,
      }),
    ).toEqual(before);
  });

  test("sharing a personal server refuses a name a shared server already has in the same environment", async ({
    makeInternalMcpCatalog,
  }) => {
    await makeInternalMcpCatalog({
      organizationId,
      name: "Weather",
      authorId: user.id,
      access: "org",
    });
    const personal = await makeInternalMcpCatalog({
      organizationId,
      name: "Weather",
      authorId: user.id,
      access: "personal",
    });
    const url = `/api/resource-permissions/mcpRegistry/${personal.id}`;
    const current = await app.inject({ method: "GET", url });
    expect(current.statusCode).toBe(200);
    const before = await ResourcePermissionPolicyModel.find({
      organizationId,
      resource: "mcpRegistry",
      scope: personal.id,
    });

    const response = await app.inject({
      method: "PUT",
      url,
      payload: {
        revision: current.json().revision,
        grants: [
          ...keptGrants(current.json().grants),
          {
            subject: { type: "organization", id: "*" },
            actions: ["read", "use"],
          },
        ],
      },
    });

    expect(response.statusCode).toBe(409);
    expect(response.json().error.internal_code).toBe("catalog_name_conflict");
    expect(response.json().error.message).toBe(
      'An MCP server named "Weather" already exists in Default environment. Rename it first.',
    );
    expect(
      await ResourcePermissionPolicyModel.find({
        organizationId,
        resource: "mcpRegistry",
        scope: personal.id,
      }),
    ).toEqual(before);
  });

  test("narrowing a shared server to its author refuses a name the author's personal server has", async ({
    makeInternalMcpCatalog,
  }) => {
    await makeInternalMcpCatalog({
      organizationId,
      name: "Weather",
      authorId: user.id,
      access: "personal",
    });
    const sharedServer = await makeInternalMcpCatalog({
      organizationId,
      name: "Weather",
      authorId: user.id,
      access: "org",
    });
    const url = `/api/resource-permissions/mcpRegistry/${sharedServer.id}`;
    const current = await app.inject({ method: "GET", url });
    expect(current.statusCode).toBe(200);
    const before = await ResourcePermissionPolicyModel.find({
      organizationId,
      resource: "mcpRegistry",
      scope: sharedServer.id,
    });

    const response = await app.inject({
      method: "PUT",
      url,
      payload: {
        revision: current.json().revision,
        grants: keptGrants(current.json().grants).filter(
          (grant: { subject: { type: string } }) =>
            grant.subject.type === "user",
        ),
      },
    });

    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().error.internal_code).toBe("catalog_name_conflict");
    expect(
      await ResourcePermissionPolicyModel.find({
        organizationId,
        resource: "mcpRegistry",
        scope: sharedServer.id,
      }),
    ).toEqual(before);
  });

  test("sharing a personal server is accepted when the shared server is in another environment", async ({
    makeInternalMcpCatalog,
  }) => {
    const staging = await createEnvironment({
      organizationId,
      data: { name: "Staging" },
    });
    await makeInternalMcpCatalog({
      organizationId,
      name: "Weather",
      authorId: user.id,
      access: "org",
      environmentId: staging.id,
    });
    const personal = await makeInternalMcpCatalog({
      organizationId,
      name: "Weather",
      authorId: user.id,
      access: "personal",
    });
    const url = `/api/resource-permissions/mcpRegistry/${personal.id}`;
    const current = await app.inject({ method: "GET", url });

    const response = await app.inject({
      method: "PUT",
      url,
      payload: {
        revision: current.json().revision,
        grants: [
          ...keptGrants(current.json().grants),
          {
            subject: { type: "organization", id: "*" },
            actions: ["read", "use"],
          },
        ],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    expect(response.json().grants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          subject: { type: "organization", id: "*" },
        }),
      ]),
    );
  });

  test("a grants change on an already shared legacy duplicate is not refused", async ({
    makeInternalMcpCatalog,
    makeUser,
    makeMember,
  }) => {
    const reader = await makeUser();
    await makeMember(reader.id, organizationId);
    const first = await makeInternalMcpCatalog({
      organizationId,
      name: "Weather",
      authorId: user.id,
      access: "org",
    });
    const duplicate = await makeInternalMcpCatalog({
      organizationId,
      name: "Weather",
      authorId: user.id,
      access: "org",
    });
    expect(first.id).not.toBe(duplicate.id);
    const url = `/api/resource-permissions/mcpRegistry/${duplicate.id}`;
    const current = await app.inject({ method: "GET", url });

    const response = await app.inject({
      method: "PUT",
      url,
      payload: {
        revision: current.json().revision,
        grants: [
          ...keptGrants(current.json().grants),
          {
            subject: { type: "user", id: reader.id },
            actions: ["read", "use"],
          },
        ],
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    const stored = await db
      .select({ grants: schema.resourcePermissionPoliciesTable.grants })
      .from(schema.resourcePermissionPoliciesTable)
      .where(eq(schema.resourcePermissionPoliciesTable.scope, duplicate.id));
    expect(stored[0]?.grants).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ subject: { type: "user", id: reader.id } }),
      ]),
    );
  });

  test("read-only access cannot change grants or enumerate grant recipients", async ({
    makeAgent,
    makeCustomRole,
  }) => {
    // The role exists before the agent: organization-wide visibility is stored
    // as a grant to every role that holds `agent:read`, so a role created
    // afterwards reaches nothing until someone grants it.
    const role = await makeCustomRole(organizationId, {
      role: "agent_reader",
      permission: { agent: ["read"] },
    });
    const agent = await makeAgent({
      agentType: "agent",
      organizationId,
    });
    await MemberModel.updateRole(user.id, organizationId, role.role);
    const url = `/api/resource-permissions/agent/${agent.id}`;
    expect((await app.inject({ method: "GET", url })).statusCode).toBe(200);
    expect(
      (await app.inject({ method: "GET", url: `${url}/subjects` })).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "PUT",
          url,
          payload: { revision: 1, grants: [] },
        })
      ).statusCode,
    ).toBe(403);
  });
});
