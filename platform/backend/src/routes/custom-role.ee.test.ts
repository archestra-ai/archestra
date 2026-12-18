import { and, eq } from "drizzle-orm";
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

  test("GET /api/roles shows custom roles to a caller who can read roles but not create them", async ({
    makeCustomRole,
    makeMember,
    makeUser,
  }) => {
    const listed = await makeCustomRole(organizationId, {
      permission: { agent: ["read"] },
    });
    const reader = await makeUser();
    const readerRole = await makeCustomRole(organizationId, {
      permission: { ac: ["read"] },
    });
    await makeMember(reader.id, organizationId, { role: readerRole.role });
    authenticatedUser = reader;

    const response = await app.inject({ method: "GET", url: "/api/roles" });

    expect(response.statusCode).toBe(200);
    const roles = response.json().data as { id: string; predefined: boolean }[];
    expect(roles.some((role) => role.predefined)).toBe(true);
    expect(roles.map((role) => role.id)).toEqual(
      expect.arrayContaining([listed.id, readerRole.id]),
    );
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
        // log:read implies log:read-metadata.
        log: ["read", "read-metadata"],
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

  test("POST /api/roles rejects a name whose identifier is already taken", async ({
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
        // Different display name, same derived identifier.
        name: "Duplicate role",
        permission: { agent: ["read"] },
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain("already taken");
  });

  test("POST /api/roles rejects better-auth's legacy owner name, which means Admin to members who hold it", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/roles",
      payload: {
        name: "Owner",
        permission: { agent: ["read"] },
      },
    });

    expect(response.statusCode, response.body).toBe(400);
    expect(
      await OrganizationRoleModel.getByIdentifier("owner", organizationId),
    ).toBeNull();
  });

  test("POST /api/roles rejects a reserved predefined name", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/roles",
      payload: {
        name: "Admin",
        permission: { agent: ["read"] },
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain("predefined role name");
  });

  test("POST /api/roles rejects a name with no letters or numbers", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/roles",
      payload: { name: "***", permission: { agent: ["read"] } },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain(
      "must contain at least one letter or number",
    );
  });

  test("POST /api/roles creates role with empty permissions", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/roles",
      payload: {
        name: "Empty Perms",
        permission: {},
      },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().permission).toEqual({});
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
    // log:read implies log:read-metadata.
    expect(role.permission).toEqual({
      ...complexPermissions,
      log: ["read", "read-metadata"],
    });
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
    expect(deleted.statusCode).toBeGreaterThanOrEqual(400);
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
