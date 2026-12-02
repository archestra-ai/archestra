import { and, eq, inArray } from "drizzle-orm";
import { vi } from "vitest";
import { auth as betterAuth } from "@/auth/better-auth";
import config from "@/config";
import db, { schema } from "@/database";
import { enterpriseTier } from "@/enterprise-tier";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import OrganizationRoleModel from "@/models/organization-role";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import TeamModel from "@/models/team";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { User } from "@/types";
import resourcePermissionRoutes from "./resource-permission/resource-permission.routes";

describe("custom role routes", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;
  let authenticatedUser: User;

  beforeEach(async ({ makeAdmin, makeMember, makeOrganization }) => {
    vi.clearAllMocks();

    // Small team => enterprise core active. The shared setup's reset targets
    // the clean project's module registry; this mocked-project file has to
    // seed the instance its own route imports.
    enterpriseTier.setUserCountForTesting(0);

    user = await makeAdmin();
    authenticatedUser = user;
    const organization = await makeOrganization();
    organizationId = organization.id;
    await makeMember(user.id, organizationId, { role: "admin" });

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      (
        request as typeof request & {
          user: unknown;
          organizationId: string;
        }
      ).user = authenticatedUser;
      (
        request as typeof request & {
          user: { id: string };
          organizationId: string;
        }
      ).organizationId = organizationId;
    });

    // Permission checks resolve the authenticated user (an admin by default).
    vi.spyOn(betterAuth.api, "getSession").mockImplementation(
      async () => ({ user: { id: authenticatedUser.id } }) as never,
    );

    const { default: organizationRoleRoutes } =
      await import("./organization-role");
    const { default: customRoleRoutes } = await import("./custom-role.ee");
    await app.register(organizationRoleRoutes);
    await app.register(customRoleRoutes);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  for (const method of ["POST", "PUT"] as const) {
    for (const scenario of [
      "admin",
      "custom",
      "limited",
      "foreign",
      "disabled",
    ] as const) {
      test(`${method} resolves ${scenario} service-account grants without permitting escalation`, async ({
        makeServiceAccount,
        makeCustomRole,
        makeOrganization,
      }) => {
        const limitedRole = await makeCustomRole(organizationId, {
          permission: { ac: ["create", "update"], agent: ["read"] },
        });
        const account = await makeServiceAccount(
          scenario === "foreign"
            ? (await makeOrganization()).id
            : organizationId,
          {
            role:
              scenario === "limited" || scenario === "custom"
                ? limitedRole.role
                : "admin",
            disabled: scenario === "disabled",
          },
        );
        authenticatedUser = { ...user, id: `service-account:${account.id}` };
        const target = await makeCustomRole(organizationId, {
          permission: { agent: ["read"] },
        });
        const allowed = scenario === "admin" || scenario === "custom";
        const payload = {
          name: "Automation Role",
          permission: {
            agent: scenario === "custom" ? ["read"] : ["read", "create"],
          },
        };
        const response = await app.inject({
          method,
          url: method === "POST" ? "/api/roles" : `/api/roles/${target.id}`,
          payload,
        });

        expect(response.statusCode).toBe(allowed ? 200 : 403);
        if (allowed) {
          expect(response.json().permission).toEqual(payload.permission);
        } else {
          expect(response.json().error.message).toContain("agent:create");
          expect(
            (await OrganizationRoleModel.getById(target.id, organizationId))
              ?.permission,
          ).toEqual({ agent: ["read"] });
          if (method === "POST") {
            expect(
              await OrganizationRoleModel.getByIdentifier(
                "automation_role",
                organizationId,
              ),
            ).toBeNull();
          }
        }
      });
    }
  }

  /**
   * Regression: role creation used to be delegated to better-auth's
   * `createOrgRole`, which re-checked every `resource:action` pair against
   * the author's role with rules of its own — no exemption for the UI-only
   * resources, and no tolerance for the vestigial actions the predefined sets
   * still carry. Duplicating a role carried those pairs along in the payload
   * and the write was refused ("You are not allowed to create a role") even
   * though `/api/roles` had already cleared it. Authorization now lives in
   * one place: `findUngrantablePermissions`.
   */
  test("accepts a vestigial action the predefined editor role still lists", async () => {
    // `invitation: ["read"]` is not in the permission universe — it grants
    // nothing, and it rides along whenever the Editor role is duplicated.
    const response = await app.inject({
      method: "POST",
      url: "/api/roles",
      payload: {
        name: "Editor Copy",
        permission: { invitation: ["read"], agent: ["read"] },
      },
    });

    expect(response.statusCode).toBe(200);
    // Stored sanitized: the pair grants nothing, so it does not survive.
    expect(response.json().permission).toEqual({ agent: ["read"] });
  });

  test("rejects creating a role with permissions the user does not have", async ({
    makeCustomRole,
    makeMember,
    makeUser,
  }) => {
    const limitedUser = await makeUser();
    const limitedRole = await makeCustomRole(organizationId, {
      role: "limited_admin",
      name: "Limited Admin",
      permission: { ac: ["create"] },
    });
    await makeMember(limitedUser.id, organizationId, {
      role: limitedRole.role,
    });
    authenticatedUser = limitedUser;

    const response = await app.inject({
      method: "POST",
      url: "/api/roles",
      payload: {
        name: "Too Powerful",
        description: "Should fail",
        permission: {
          ac: ["create"],
          apiKey: ["read"],
        },
      },
    });

    expect(response.statusCode).toBe(403);
    expect(
      await OrganizationRoleModel.getByIdentifier(
        "too_powerful",
        organizationId,
      ),
    ).toBeNull();
  });

  test("rejects updating a role to grant permissions the user does not have", async ({
    makeUser,
    makeCustomRole,
    makeMember,
  }) => {
    const limitedUser = await makeUser();
    const limitedRole = await makeCustomRole(organizationId, {
      permission: { ac: ["read", "update"] },
    });
    await makeMember(limitedUser.id, organizationId, {
      role: limitedRole.role,
    });
    const targetRole = await makeCustomRole(organizationId, {
      permission: { ac: ["read"] },
    });

    authenticatedUser = limitedUser;
    const response = await app.inject({
      method: "PUT",
      url: `/api/roles/${targetRole.id}`,
      payload: { permission: { ac: ["read"], auditLog: ["read"] } },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.message).toContain("auditLog:read");
    expect(
      (await OrganizationRoleModel.getById(targetRole.id, organizationId))
        ?.permission,
    ).toEqual({ ac: ["read"] });
  });

  test("rejects updates to predefined roles", async () => {
    const response = await app.inject({
      method: "PUT",
      url: "/api/roles/admin",
      payload: {
        name: "Still Admin",
      },
    });

    expect(response.statusCode).toBe(403);
  });

  test("supports the custom role create, update, and delete lifecycle", async () => {
    const createResponse = await app.inject({
      method: "POST",
      url: "/api/roles",
      payload: {
        name: "Ops Admin",
        description: "Operations access",
        permission: { ac: ["read"] },
      },
    });

    expect(createResponse.statusCode).toBe(200);
    expect(createResponse.json()).toMatchObject({
      role: "ops_admin",
      name: "Ops Admin",
      description: "Operations access",
      permission: { ac: ["read"] },
      predefined: false,
    });
    const roleId = createResponse.json().id;

    const updateResponse = await app.inject({
      method: "PUT",
      url: `/api/roles/${roleId}`,
      payload: {
        name: "Ops Admin Plus",
        description: "Updated description",
        permission: { ac: ["read", "update"] },
      },
    });

    expect(updateResponse.statusCode).toBe(200);
    expect(updateResponse.json()).toMatchObject({
      id: roleId,
      // The identifier is immutable; only the display name changes.
      role: "ops_admin",
      name: "Ops Admin Plus",
      permission: { ac: ["read", "update"] },
    });

    const clear = await app.inject({
      method: "PUT",
      url: `/api/roles/${roleId}`,
      payload: { description: "  " },
    });
    expect(clear.statusCode).toBe(200);
    expect(
      (await OrganizationRoleModel.getById(roleId, organizationId))
        ?.description,
    ).toBeNull();

    const deleteResponse = await app.inject({
      method: "DELETE",
      url: `/api/roles/${roleId}`,
    });

    expect(deleteResponse.statusCode).toBe(200);
    expect(deleteResponse.json()).toEqual({ success: true });
    expect(
      await OrganizationRoleModel.getById(roleId, organizationId),
    ).toBeNull();
  });

  test.for(["direct", "inherited"])(
    "permission edits resync %s holders' system-level user.role",
    async (assignment, { makeCustomRole, makeUser, makeMember }) => {
      const role = await makeCustomRole(organizationId, {
        role: "sec_auditor",
        name: "Security Auditor",
        permission: { member: ["read"] },
      });
      const holder = await makeUser();
      await makeMember(holder.id, organizationId, {
        role: assignment === "direct" ? `member,${role.role}` : "member",
      });
      if (assignment === "inherited") {
        const parent = await TeamModel.create({
          name: "Security",
          organizationId,
          createdBy: user.id,
          roles: [role.role],
        });
        const child = await TeamModel.create({
          name: "Audit",
          organizationId,
          createdBy: user.id,
          parentId: parent.id,
        });
        await TeamModel.addMember(child.id, holder.id);
      }

      const grantResponse = await app.inject({
        method: "PUT",
        url: `/api/roles/${role.id}`,
        payload: { permission: { member: ["read", "impersonate"] } },
      });
      expect(grantResponse.statusCode).toBe(200);

      const [afterGrant] = await db
        .select({ role: schema.usersTable.role })
        .from(schema.usersTable)
        .where(eq(schema.usersTable.id, holder.id));
      expect(afterGrant.role).toBe("admin");

      const revokeResponse = await app.inject({
        method: "PUT",
        url: `/api/roles/${role.id}`,
        payload: { permission: { member: ["read"] } },
      });
      expect(revokeResponse.statusCode).toBe(200);

      const [afterRevoke] = await db
        .select({ role: schema.usersTable.role })
        .from(schema.usersTable)
        .where(eq(schema.usersTable.id, holder.id));
      expect(afterRevoke.role).toBeNull();
    },
  );

  test("update invalidates cached permissions so the latest role data is visible immediately", async ({
    makeCustomRole,
  }) => {
    const existingRole = await makeCustomRole(organizationId, {
      role: "reader",
      name: "Reader",
      permission: { ac: ["read"] },
    });

    await expect(
      OrganizationRoleModel.getPermissions(existingRole.role, organizationId),
    ).resolves.toEqual({ ac: ["read"] });

    const updateResponse = await app.inject({
      method: "PUT",
      url: `/api/roles/${existingRole.id}`,
      payload: {
        name: "Reader Plus",
        description: "Updated description",
        permission: { ac: ["read", "update"] },
      },
    });

    expect(updateResponse.statusCode).toBe(200);
    expect(updateResponse.json()).toMatchObject({
      id: existingRole.id,
      name: "Reader Plus",
      permission: { ac: ["read", "update"] },
    });

    await expect(
      OrganizationRoleModel.getPermissions(existingRole.role, organizationId),
    ).resolves.toEqual({ ac: ["read", "update"] });
  });

  test("delete invalidates cached permissions so the removed role disappears immediately", async ({
    makeCustomRole,
  }) => {
    const existingRole = await makeCustomRole(organizationId, {
      role: "reader",
      name: "Reader",
      permission: { ac: ["read"] },
    });

    await expect(
      OrganizationRoleModel.getPermissions(existingRole.role, organizationId),
    ).resolves.toEqual({ ac: ["read"] });

    const deleteResponse = await app.inject({
      method: "DELETE",
      url: `/api/roles/${existingRole.id}`,
    });

    expect(deleteResponse.statusCode).toBe(200);
    expect(deleteResponse.json()).toEqual({ success: true });

    await expect(
      OrganizationRoleModel.getPermissions(existingRole.role, organizationId),
    ).resolves.toEqual({});
  });

  // === GET /api/roles - List all roles ===

  test("GET /api/roles returns predefined roles (admin, editor, member)", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/roles",
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    const roles = body.data;

    expect(Array.isArray(roles)).toBe(true);
    expect(roles.length).toBeGreaterThanOrEqual(3);

    const adminRole = roles.find((r: { role: string }) => r.role === "admin");
    const editorRole = roles.find((r: { role: string }) => r.role === "editor");
    const memberRole = roles.find((r: { role: string }) => r.role === "member");

    expect(adminRole).toBeDefined();
    expect(adminRole.predefined).toBe(true);
    expect(editorRole).toBeDefined();
    expect(editorRole.predefined).toBe(true);
    expect(memberRole).toBeDefined();
    expect(memberRole.predefined).toBe(true);
  });

  test("GET /api/roles includes custom roles alongside predefined", async ({
    makeCustomRole,
  }) => {
    const customRole = await makeCustomRole(organizationId, {
      role: "viewer",
      name: "Viewer",
      permission: { agent: ["read"] },
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/roles",
    });

    expect(response.statusCode).toBe(200);
    const body = response.json();
    const roles = body.data;
    const found = roles.find((r: { id: string }) => r.id === customRole.id);
    expect(found).toBeDefined();
    expect(found.name).toBe("Viewer");
    expect(found.predefined).toBe(false);
  });

  test("GET /api/roles shows a caller who cannot create roles the built-in ones only", async ({
    makeCustomRole,
    makeMember,
    makeUser,
  }) => {
    await makeCustomRole(organizationId, { permission: { agent: ["read"] } });
    const reader = await makeUser();
    const readerRole = await makeCustomRole(organizationId, {
      permission: { ac: ["read"] },
    });
    await makeMember(reader.id, organizationId, { role: readerRole.role });
    authenticatedUser = reader;

    const response = await app.inject({ method: "GET", url: "/api/roles" });

    expect(response.statusCode).toBe(200);
    const roles = response.json().data as { predefined: boolean }[];
    expect(roles.length).toBeGreaterThan(0);
    expect(roles.every((role) => role.predefined)).toBe(true);
  });

  test("GET /api/roles?withUsage=true counts who holds each role, and a role is deletable exactly when every count is zero", async ({
    makeCustomRole,
    makeUser,
    makeMember,
    makeInvitation,
    makeTeam,
    makeServiceAccount,
  }) => {
    const held = await makeCustomRole(organizationId, {
      role: "support_lead",
      name: "Support lead",
      permission: { agent: ["read"] },
    });
    const unused = await makeCustomRole(organizationId, {
      role: "unused_role",
      name: "Unused",
      permission: { agent: ["read"] },
    });
    // Two members hold it among other roles, and one member holds a role
    // whose identifier only starts the same way.
    for (const role of ["member,support_lead", "support_lead"]) {
      const holder = await makeUser();
      await makeMember(holder.id, organizationId, { role });
    }
    const lookalike = await makeUser();
    await makeMember(lookalike.id, organizationId, {
      role: "support_lead_2",
    });
    const pending = await makeInvitation(organizationId, user.id, {
      role: "member,support_lead",
    });
    await makeInvitation(organizationId, user.id, {
      role: "support_lead",
      status: "canceled",
    });
    const team = await makeTeam(organizationId, user.id);
    await db
      .update(schema.teamsTable)
      .set({ roles: ["support_lead"] })
      .where(eq(schema.teamsTable.id, team.id));
    const account = await makeServiceAccount(organizationId, {
      role: "editor,support_lead",
    });

    const listed = await app.inject({
      method: "GET",
      url: "/api/roles?kind=custom&withUsage=true",
    });
    expect(listed.statusCode, listed.body).toBe(200);
    const usageOf = (id: string) =>
      listed.json().data.find((role: { id: string }) => role.id === id).usage;
    expect(usageOf(held.id)).toEqual({
      users: 2,
      invitations: 1,
      teams: 1,
      serviceAccounts: 1,
    });
    expect(usageOf(unused.id)).toEqual({
      users: 0,
      invitations: 0,
      teams: 0,
      serviceAccounts: 0,
    });

    // The counts are extra work, so a plain read leaves them out.
    const plain = await app.inject({ method: "GET", url: "/api/roles" });
    expect(
      plain.json().data.every((role: { usage?: unknown }) => !role.usage),
    ).toBe(true);
    const one = await app.inject({
      method: "GET",
      url: `/api/roles/${held.id}?withUsage=true`,
    });
    expect(one.json().usage).toEqual(usageOf(held.id));
    const builtIn = await app.inject({
      method: "GET",
      url: "/api/roles/admin?withUsage=true",
    });
    expect(builtIn.json().usage.users).toBe(1);

    const refused = await app.inject({
      method: "DELETE",
      url: `/api/roles/${held.id}`,
    });
    expect(refused.statusCode).toBe(400);

    // Take the role away from every holder: the counts reach zero and the
    // role can go.
    await db
      .update(schema.membersTable)
      .set({ role: "member" })
      .where(
        and(
          eq(schema.membersTable.organizationId, organizationId),
          inArray(schema.membersTable.role, [
            "member,support_lead",
            "support_lead",
          ]),
        ),
      );
    await db
      .update(schema.invitationsTable)
      .set({ status: "canceled" })
      .where(eq(schema.invitationsTable.id, pending.id));
    await db
      .update(schema.teamsTable)
      .set({ roles: [] })
      .where(eq(schema.teamsTable.id, team.id));
    await db
      .update(schema.serviceAccountsTable)
      .set({ role: "editor" })
      .where(eq(schema.serviceAccountsTable.id, account.id));
    const cleared = await app.inject({
      method: "GET",
      url: `/api/roles/${held.id}?withUsage=true`,
    });
    expect(cleared.json().usage).toEqual({
      users: 0,
      invitations: 0,
      teams: 0,
      serviceAccounts: 0,
    });
    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/roles/${held.id}`,
    });
    expect(deleted.statusCode, deleted.body).toBe(200);
  });

  // === GET /api/roles/:roleId - Get by ID ===

  test("GET /api/roles/:roleId returns a predefined role by name", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/roles/admin",
    });

    expect(response.statusCode).toBe(200);
    const role = response.json();
    expect(role.id).toBe("admin");
    expect(role.name).toBe("Admin");
    expect(role.predefined).toBe(true);
    expect(role.permission).toBeDefined();
  });

  test("GET /api/roles/:roleId returns a custom role by ID", async ({
    makeCustomRole,
  }) => {
    const customRole = await makeCustomRole(organizationId, {
      role: "analyst",
      name: "Analyst",
      permission: { log: ["read"] },
    });

    const response = await app.inject({
      method: "GET",
      url: `/api/roles/${customRole.id}`,
    });

    expect(response.statusCode).toBe(200);
    const role = response.json();
    expect(role.id).toBe(customRole.id);
    expect(role.name).toBe("Analyst");
  });

  test("GET /api/roles/:roleId strips stale invalid permissions from custom roles", async ({
    makeCustomRole,
  }) => {
    const customRole = await makeCustomRole(organizationId, {
      role: "legacy_analyst",
      name: "Legacy Analyst",
      permission: { log: ["read"] },
    });

    await db
      .update(schema.organizationRolesTable)
      .set({
        permission: JSON.stringify({
          log: ["read", "create", "update", "delete"],
          llmLimit: ["team-admin"],
          unknownResource: ["read"],
        }),
      })
      .where(
        and(
          eq(schema.organizationRolesTable.id, customRole.id),
          eq(schema.organizationRolesTable.organizationId, organizationId),
        ),
      );

    const response = await app.inject({
      method: "GET",
      url: `/api/roles/${customRole.id}`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      id: customRole.id,
      permission: {
        log: ["read"],
      },
    });
  });

  test("GET /api/roles/:roleId returns 404 for non-existent role", async () => {
    const response = await app.inject({
      method: "GET",
      url: "/api/roles/c7528140-07b0-4870-841d-6886a6daeb36",
    });

    expect(response.statusCode).toBe(404);
  });

  // === POST /api/roles - Create ===

  test("POST /api/roles creates a new custom role", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/roles",
      payload: {
        name: "Test Role",
        permission: { agent: ["read"], mcpRegistry: ["read", "create"] },
      },
    });

    expect(response.statusCode).toBe(200);
    const role = response.json();
    expect(role.role).toBe("test_role");
    expect(role.name).toBe("Test Role");
    expect(role.permission).toEqual({
      agent: ["read"],
      mcpRegistry: ["read", "create"],
    });
    expect(role.predefined).toBe(false);
    expect(
      (await OrganizationRoleModel.getById(role.id, organizationId))?.name,
    ).toBe("Test Role");
  });

  test("POST /api/roles rejects a name another custom role already has, whatever the case or spacing", async ({
    makeCustomRole,
  }) => {
    await makeCustomRole(organizationId, {
      role: "duplicate_role",
      name: "Duplicate Role",
    });

    const response = await app.inject({
      method: "POST",
      url: "/api/roles",
      payload: {
        name: "  duplicate   role ",
        permission: { agent: ["read"] },
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toBe(
      "That role name is already taken",
    );
  });

  test("POST /api/roles accepts a free name whose identifier is used, and gives it its own identifier", async ({
    makeCustomRole,
  }) => {
    await makeCustomRole(organizationId, {
      role: "ops_role",
      name: "Ops Role",
    });

    const first = await app.inject({
      method: "POST",
      url: "/api/roles",
      payload: { name: "Ops Role!", permission: { agent: ["read"] } },
    });
    const second = await app.inject({
      method: "POST",
      url: "/api/roles",
      payload: { name: "Ops-Role", permission: { agent: ["read"] } },
    });

    expect(first.statusCode).toBe(200);
    expect(first.json()).toMatchObject({
      name: "Ops Role!",
      role: "ops_role_2",
    });
    expect(second.json()).toMatchObject({
      name: "Ops-Role",
      role: "ops_role_3",
    });
  });

  test("POST /api/roles rejects a reserved predefined name", async () => {
    for (const name of ["Admin", " platform ADMIN ", "User Writer"]) {
      const response = await app.inject({
        method: "POST",
        url: "/api/roles",
        payload: { name, permission: { agent: ["read"] } },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toContain("predefined role name");
    }
  });

  test("POST /api/roles rejects a name with no letters or numbers", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/roles",
      payload: { name: "***", permission: { agent: ["read"] } },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toBe(
      "Role name must include a letter or number",
    );
  });

  test("POST /api/roles accepts names in any script and keeps the identifier ASCII", async () => {
    const chinese = await app.inject({
      method: "POST",
      url: "/api/roles",
      payload: { name: "角色", permission: { agent: ["read"] } },
    });
    const japanese = await app.inject({
      method: "POST",
      url: "/api/roles",
      payload: { name: "役割", permission: { agent: ["read"] } },
    });
    const accented = await app.inject({
      method: "POST",
      url: "/api/roles",
      payload: { name: "Équipe Zoë", permission: { agent: ["read"] } },
    });

    expect(chinese.json()).toMatchObject({ name: "角色", role: "role" });
    expect(japanese.json()).toMatchObject({ name: "役割", role: "role_2" });
    expect(accented.json()).toMatchObject({
      name: "Équipe Zoë",
      role: "equipe_zoe",
    });
  });

  test("POST /api/roles stores the trimmed name and counts its length after trimming", async () => {
    const fifty = "N".repeat(50);
    const accepted = await app.inject({
      method: "POST",
      url: "/api/roles",
      payload: { name: `  ${fifty}  `, permission: { agent: ["read"] } },
    });
    const refused = await app.inject({
      method: "POST",
      url: "/api/roles",
      payload: { name: `${fifty}N`, permission: { agent: ["read"] } },
    });

    expect(accepted.statusCode).toBe(200);
    expect(accepted.json().name).toBe(fifty);
    expect(refused.statusCode).toBe(400);
    expect(refused.json().error.message).toBe(
      "Role name must be at most 50 characters",
    );
  });

  test("POST /api/roles refuses a role that grants nothing, as the wizard does", async () => {
    for (const permission of [{}, { agent: [] }]) {
      const response = await app.inject({
        method: "POST",
        url: "/api/roles",
        payload: { name: "Empty Perms", permission },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toBe(
        "Select at least one permission for the role",
      );
    }
    expect(
      (await OrganizationRoleModel.getAll(organizationId)).some(
        (role) => role.name === "Empty Perms",
      ),
    ).toBe(false);
  });

  test("POST /api/roles creates role with multiple complex permissions", async () => {
    const complexPermissions = {
      agent: ["read", "create", "delete"],
      llmLimit: ["read", "create", "update", "delete"],
      log: ["read"],
      mcpServerInstallation: ["read", "create", "delete"],
    };

    const response = await app.inject({
      method: "POST",
      url: "/api/roles",
      payload: {
        name: "Complex Role",
        permission: complexPermissions,
      },
    });

    expect(response.statusCode).toBe(200);
    const role = response.json();
    expect(role.permission).toEqual(complexPermissions);
  });

  // === PUT /api/roles/:roleId - Update ===

  test("PUT /api/roles/:roleId updates custom role name", async ({
    makeCustomRole,
  }) => {
    const existingRole = await makeCustomRole(organizationId, {
      role: "updatable",
      name: "Updatable",
      permission: { agent: ["read"] },
    });

    const response = await app.inject({
      method: "PUT",
      url: `/api/roles/${existingRole.id}`,
      payload: { name: "Updated Name" },
    });

    expect(response.statusCode).toBe(200);
    const role = response.json();
    expect(role.id).toBe(existingRole.id);
    expect(role.name).toBe("Updated Name");
    expect(role.permission).toEqual({ agent: ["read"] });
  });

  test("PUT /api/roles/:roleId refuses a rename onto a built-in name, another role's name, or a blank", async ({
    makeCustomRole,
  }) => {
    await makeCustomRole(organizationId, { role: "taken", name: "Taken" });
    const role = await makeCustomRole(organizationId, {
      role: "renamable",
      name: "Renamable",
      permission: { agent: ["read"] },
    });
    const rename = (name: string) =>
      app.inject({
        method: "PUT",
        url: `/api/roles/${role.id}`,
        payload: { name },
      });

    const builtIn = await rename("Admin");
    expect(builtIn.statusCode).toBe(400);
    expect(builtIn.json().error.message).toContain("predefined role name");

    const taken = await rename(" taken ");
    expect(taken.statusCode).toBe(400);
    expect(taken.json().error.message).toBe("That role name is already taken");

    const blank = await rename("   ");
    expect(blank.statusCode).toBe(400);
    expect(blank.json().error.message).toBe("Role name is required");

    expect(
      (await OrganizationRoleModel.getById(role.id, organizationId))?.name,
    ).toBe("Renamable");
  });

  test("PUT /api/roles/:roleId lets a role keep its own name in another case, and stores it trimmed", async ({
    makeCustomRole,
  }) => {
    const role = await makeCustomRole(organizationId, {
      role: "ios_devs",
      name: "Ios Devs",
      permission: { agent: ["read"] },
    });

    const response = await app.inject({
      method: "PUT",
      url: `/api/roles/${role.id}`,
      payload: { name: "  iOS devs " },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      name: "iOS devs",
      role: "ios_devs",
    });
  });

  test("PUT /api/roles/:roleId still saves a role whose stored name breaks the rule, until it is renamed", async ({
    makeCustomRole,
  }) => {
    // Two rows from before the rule: a duplicate of a built-in name and of
    // each other.
    await makeCustomRole(organizationId, { role: "legacy_a", name: "Admin" });
    const legacy = await makeCustomRole(organizationId, {
      role: "legacy_b",
      name: "Admin",
      permission: { agent: ["read"] },
    });

    const unchangedName = await app.inject({
      method: "PUT",
      url: `/api/roles/${legacy.id}`,
      payload: {
        name: "Admin",
        description: "kept",
        permission: { agent: ["read", "create"] },
      },
    });

    expect(unchangedName.statusCode).toBe(200);
    expect(unchangedName.json()).toMatchObject({
      name: "Admin",
      role: "legacy_b",
      description: "kept",
      permission: { agent: ["read", "create"] },
    });
  });

  test("PUT /api/roles/:roleId cannot empty a role, but saves one that already grants nothing", async ({
    makeCustomRole,
  }) => {
    const granting = await makeCustomRole(organizationId, {
      role: "granting",
      name: "Granting",
      permission: { agent: ["read"] },
    });
    const empty = await makeCustomRole(organizationId, {
      role: "legacy_empty",
      name: "Legacy Empty",
      permission: {},
    });

    const emptied = await app.inject({
      method: "PUT",
      url: `/api/roles/${granting.id}`,
      payload: { permission: {} },
    });
    const renamedEmpty = await app.inject({
      method: "PUT",
      url: `/api/roles/${empty.id}`,
      payload: { name: "Still Empty", permission: {} },
    });

    expect(emptied.statusCode).toBe(400);
    expect(emptied.json().error.message).toBe(
      "Select at least one permission for the role",
    );
    expect(
      (await OrganizationRoleModel.getById(granting.id, organizationId))
        ?.permission,
    ).toEqual({ agent: ["read"] });
    expect(renamedEmpty.statusCode).toBe(200);
    expect(renamedEmpty.json()).toMatchObject({
      name: "Still Empty",
      permission: {},
    });
  });

  test("PUT /api/roles/:roleId updates custom role permissions", async ({
    makeCustomRole,
  }) => {
    const existingRole = await makeCustomRole(organizationId, {
      role: "perm_update",
      name: "Perm Update",
      permission: { agent: ["read"] },
    });

    const newPermissions = {
      agent: ["read", "create"],
      mcpRegistry: ["read"],
    };

    const response = await app.inject({
      method: "PUT",
      url: `/api/roles/${existingRole.id}`,
      payload: { permission: newPermissions },
    });

    expect(response.statusCode).toBe(200);
    const role = response.json();
    expect(role.id).toBe(existingRole.id);
    expect(role.permission).toEqual(newPermissions);
  });

  test("PUT /api/roles/:roleId accepts pairs the no-escalation rule exempts", async ({
    makeCustomRole,
    makeMember,
    makeUser,
  }) => {
    // Same as on create: leaving a vestigial action in place is not
    // escalation.
    const author = await makeUser();
    const authorRole = await makeCustomRole(organizationId, {
      role: "role_editor",
      name: "Role Editor",
      permission: { ac: ["read", "update"], agent: ["read"] },
    });
    await makeMember(author.id, organizationId, { role: authorRole.role });
    const target = await makeCustomRole(organizationId, {
      role: "target_role",
      name: "Target Role",
      permission: { agent: ["read"] },
    });
    authenticatedUser = author;

    const response = await app.inject({
      method: "PUT",
      url: `/api/roles/${target.id}`,
      payload: {
        permission: {
          agent: ["read"],
          invitation: ["read"],
        },
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().permission).toEqual({ agent: ["read"] });
  });

  test("PUT /api/roles/admin rejects update to predefined role", async () => {
    const response = await app.inject({
      method: "PUT",
      url: "/api/roles/admin",
      payload: { name: "New Admin Name" },
    });

    expect(response.statusCode).toBe(403);
    const error = response.json();
    expect(error.error.message).toContain("Cannot update predefined roles");
  });

  test("a fixed role reads like a predefined one and cannot be edited or deleted", async () => {
    const url = `/api/roles/${encodeURIComponent("fixed:users:writer")}`;
    const read = await app.inject({ method: "GET", url });
    expect(read.statusCode).toBe(200);
    expect(read.json()).toMatchObject({
      id: "fixed:users:writer",
      name: "User Writer",
      predefined: true,
    });
    // Inviting is part of adding members, so the derived invitation actions
    // come with member:create — Better Auth checks them on invite.
    expect(read.json().permission.invitation).toEqual(
      expect.arrayContaining(["create"]),
    );

    const updated = await app.inject({
      method: "PUT",
      url,
      payload: { name: "Renamed" },
    });
    expect(updated.statusCode).toBe(403);
    const deleted = await app.inject({ method: "DELETE", url });
    expect(deleted.statusCode).toBe(403);
    expect((await app.inject({ method: "GET", url })).json().name).toBe(
      "User Writer",
    );
  });

  // === DELETE /api/roles/:roleId ===

  for (const mode of ["single", "bulk"] as const) {
    test(`${mode} role deletion removes direct and inherited recipients and rejects stale saves`, async ({
      makeCustomRole,
      makeAgent,
    }) => {
      await app.register(resourcePermissionRoutes);
      const role = await makeCustomRole(organizationId, {
        role: "deletable",
        name: "Deletable",
        permission: {},
      });
      const agent = await makeAgent({
        organizationId,
        authorId: user.id,
        agentType: "mcp_gateway",
        access: "personal",
      });
      const roleGrant = {
        subject: { type: "role" as const, id: role.id },
        actions: ["read" as const, "use" as const],
      };
      const key = {
        organizationId,
        resource: "mcpGateway" as const,
        scope: agent.id,
      };
      const direct = await ResourcePermissionPolicyModel.find(key);
      const wildcardKey = { ...key, scope: "*" };
      const wildcard = await ResourcePermissionPolicyModel.find(wildcardKey);
      await ResourcePermissionPolicyModel.replace({
        ...key,
        revision: direct?.revision ?? 0,
        grants: [...(direct?.grants ?? []), roleGrant],
      });
      await ResourcePermissionPolicyModel.replace({
        ...wildcardKey,
        revision: wildcard?.revision ?? 0,
        grants: [...(wildcard?.grants ?? []), roleGrant],
      });
      const url = `/api/resource-permissions/mcpGateway/${agent.id}`;
      const before = await app.inject({ method: "GET", url });
      expect(before.statusCode, before.body).toBe(200);
      expect(before.json().grants).toContainEqual({
        ...roleGrant,
        name: "Deletable",
      });
      expect(before.json().inheritedGrants).toContainEqual({
        ...roleGrant,
        name: "Deletable",
        sourceScope: "*",
      });

      const deleted = await app.inject(
        mode === "single"
          ? { method: "DELETE", url: `/api/roles/${role.id}` }
          : {
              method: "DELETE",
              url: "/api/roles/bulk",
              payload: { ids: [role.id] },
            },
      );
      expect(deleted.statusCode, deleted.body).toBe(200);
      if (mode === "bulk") expect(deleted.json().failed).toEqual([]);
      expect(
        (await app.inject({ method: "GET", url: `/api/roles/${role.id}` }))
          .statusCode,
      ).toBe(404);
      const after = await app.inject({ method: "GET", url });
      expect(after.statusCode, after.body).toBe(200);
      expect(after.json().grants).toEqual(
        before
          .json()
          .grants.filter(
            (grant: { subject: { id: string } }) =>
              grant.subject.id !== role.id,
          ),
      );
      expect(after.json().inheritedGrants).toEqual(
        before
          .json()
          .inheritedGrants.filter(
            (grant: { subject: { id: string } }) =>
              grant.subject.id !== role.id,
          ),
      );
      expect(after.json().revision).toBe(before.json().revision + 1);

      // Even a client with the latest revision cannot reintroduce a deleted role.
      const saved = await app.inject({
        method: "PUT",
        url,
        payload: { revision: after.json().revision, grants: [roleGrant] },
      });
      expect(saved.statusCode, saved.body).toBe(400);
      expect(saved.json().error.message).toContain("recipient does not exist");
      const stale = await app.inject({
        method: "PUT",
        url,
        payload: { revision: before.json().revision, grants: [] },
      });
      expect(stale.statusCode, stale.body).toBe(409);
      expect((await app.inject({ method: "GET", url })).json()).toEqual(
        after.json(),
      );
    });
  }

  test("DELETE /api/roles/member answers 403 like an update of a predefined role", async () => {
    const response = await app.inject({
      method: "DELETE",
      url: "/api/roles/member",
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error).toMatchObject({
      message: "Cannot delete predefined roles",
      type: "api_authorization_error",
    });
  });

  test("DELETE /api/roles/:roleId returns 404 for non-existent role", async () => {
    const response = await app.inject({
      method: "DELETE",
      url: "/api/roles/c7528140-07b0-4870-841d-6886a6daeb36",
    });

    expect(response.statusCode).toBe(404);
  });

  // === Enterprise licence gate ===

  describe("without an enterprise licence", () => {
    // Past the small-team threshold with no licence flag: core inactive.
    beforeEach(() => {
      config.enterpriseFeatures.core = false;
      enterpriseTier.setUserCountForTesting(1_000);
    });

    test("refuses to create a custom role", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/roles",
        payload: { name: "Ops Admin", permission: { agent: ["read"] } },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json().error.message).toContain("enterprise feature");
      expect(
        await OrganizationRoleModel.getByIdentifier(
          "ops_admin",
          organizationId,
        ),
      ).toBeNull();
    });

    test("refuses to update a custom role", async ({ makeCustomRole }) => {
      // An editable role is a creatable role by another name: renaming one and
      // rewriting its permissions would otherwise walk straight around the
      // create gate.
      const role = await makeCustomRole(organizationId, {
        role: "ops_admin",
        name: "Ops Admin",
        permission: { agent: ["read"] },
      });

      const response = await app.inject({
        method: "PUT",
        url: `/api/roles/${role.id}`,
        payload: { name: "Ops Superadmin", permission: { apiKey: ["read"] } },
      });

      expect(response.statusCode).toBe(403);
      expect(response.json().error.message).toContain("enterprise feature");
      expect(
        (await OrganizationRoleModel.getById(role.id, organizationId))?.name,
      ).toBe("Ops Admin");
    });

    test("still deletes a custom role, so an org that outgrew the free tier can unwind", async ({
      makeCustomRole,
    }) => {
      const role = await makeCustomRole(organizationId, {
        role: "ops_admin",
        name: "Ops Admin",
        permission: { agent: ["read"] },
      });
      const response = await app.inject({
        method: "DELETE",
        url: `/api/roles/${role.id}`,
      });

      expect(response.statusCode).toBe(200);
      expect(
        await OrganizationRoleModel.getById(role.id, organizationId),
      ).toBeNull();
    });

    test("still lists roles, so the page renders its list dimmed rather than empty", async ({
      makeCustomRole,
    }) => {
      await makeCustomRole(organizationId, {
        role: "ops_admin",
        name: "Ops Admin",
        permission: { agent: ["read"] },
      });

      const response = await app.inject({ method: "GET", url: "/api/roles" });

      expect(response.statusCode).toBe(200);
      expect(
        (response.json() as { data: { role: string }[] }).data.map(
          (r) => r.role,
        ),
      ).toContain("ops_admin");
    });
  });
});
