import {
  ADMIN_ROLE_NAME,
  ARCHESTRA_TOKEN_PREFIX,
  MEMBER_ROLE_NAME,
  PLATFORM_ADMIN_ROLE_NAME,
  ROLE_ASSIGNMENT_BLOCKED_CODE,
} from "@archestra/shared";
import { adminPermissions } from "@archestra/shared/access-control";
import { PGlite } from "@electric-sql/pglite";
import { auth as betterAuth } from "@/auth/better-auth";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import AuditLogModel from "@/models/audit-log";
import ConversationModel from "@/models/conversation";
import MemberModel from "@/models/member";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import ServiceAccountModel from "@/models/service-account";
import TeamModel from "@/models/team";
import { runScopedResourcePermissionCutover } from "@/services/resource-permissions-cutover";
import { afterEach, beforeEach, describe, expect, test, vi } from "@/test";
import { grantRoleEverywhere } from "@/test/wildcard-grants";
import type { User } from "@/types";

describe("service account routes", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let user: User;

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    const organization = await makeOrganization();
    user = await makeUser();
    organizationId = organization.id;
    // Assigning a role to a service account grants that role's permissions to
    // any token holder, so the route only lets a caller grant permissions they
    // hold themselves. That check reads the caller's role off their member
    // record, so the acting user needs one.
    await makeMember(user.id, organizationId, { role: ADMIN_ROLE_NAME });

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      request.user = user;
      request.organizationId = organizationId;
      request.authMethod = "session";
    });

    const { default: serviceAccountRoutes } = await import("./service-account");
    registerAuditLogHook(app);
    await app.register(serviceAccountRoutes);
  });

  afterEach(async () => {
    await app.close();
  });

  test("persists icons through create, list, edit, omission, and removal", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/service-accounts",
      payload: { name: "Icon automation", role: "member", icon: "🤖" },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json().icon).toBe("🤖");
    const id = created.json().id;
    const readIcon = async () => {
      const detail = await app.inject({
        method: "GET",
        url: `/api/service-accounts/${id}`,
      });
      expect(detail.statusCode).toBe(200);
      const list = await app.inject({
        method: "GET",
        url: "/api/service-accounts",
      });
      expect(
        list.json().find((item: { id: string }) => item.id === id).icon,
      ).toBe(detail.json().icon);
      return detail.json().icon;
    };
    expect(await readIcon()).toBe("🤖");
    for (const icon of [
      "logo:github",
      "data:image/svg+xml;base64,PHN2Zy8+",
      null,
    ]) {
      const changed = await app.inject({
        method: "PATCH",
        url: `/api/service-accounts/${id}`,
        payload: { icon },
      });
      expect(changed.statusCode).toBe(200);
      expect(await readIcon()).toBe(icon);
      const renamed = await app.inject({
        method: "PATCH",
        url: `/api/service-accounts/${id}`,
        payload: { name: "Renamed automation" },
      });
      expect(renamed.statusCode).toBe(200);
      expect(await readIcon()).toBe(icon);
    }
  });

  test("persists and audits multiple roles and rejects an unknown component", async ({
    makeCustomRole,
  }) => {
    const reader = await makeCustomRole(organizationId, {
      role: "log_reader",
      permission: { log: ["read"] },
    });
    const editor = await makeCustomRole(organizationId, {
      role: "agent_editor",
      permission: { agent: ["update"] },
    });
    const created = await app.inject({
      method: "POST",
      url: "/api/service-accounts",
      payload: {
        name: "Combined automation",
        role: `${reader.role},${editor.role}`,
      },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json().role).toBe(`${reader.role},${editor.role}`);
    const changed = await app.inject({
      method: "PATCH",
      url: `/api/service-accounts/${created.json().id}`,
      payload: { role: reader.role },
    });
    expect(changed.statusCode).toBe(200);
    const audit = await AuditLogModel.findPaginated({
      organizationId,
      resourceId: created.json().id,
      limit: 10,
      offset: 0,
    });
    expect(audit.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          before: expect.objectContaining({
            role: `${reader.role},${editor.role}`,
          }),
          after: expect.objectContaining({ role: reader.role }),
        }),
      ]),
    );
    const invalid = await app.inject({
      method: "POST",
      url: "/api/service-accounts",
      payload: {
        name: "Invalid automation",
        role: `${reader.role},unknown_role`,
      },
    });
    expect(invalid.statusCode).toBe(400);
  });

  test("persists and audits a description, and a blank one clears it", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/service-accounts",
      payload: {
        name: "Nightly sync",
        role: MEMBER_ROLE_NAME,
        description: "  Copies tickets into the knowledge base every night  ",
      },
    });
    expect(created.statusCode).toBe(200);
    const id = created.json().id;
    expect(created.json().description).toBe(
      "Copies tickets into the knowledge base every night",
    );
    const listed = await app.inject({
      method: "GET",
      url: "/api/service-accounts",
    });
    expect(
      listed.json().find((item: { id: string }) => item.id === id).description,
    ).toBe("Copies tickets into the knowledge base every night");

    // Editing another field leaves it alone; a blank value clears it.
    await app.inject({
      method: "PATCH",
      url: `/api/service-accounts/${id}`,
      payload: { name: "Nightly ticket sync" },
    });
    const cleared = await app.inject({
      method: "PATCH",
      url: `/api/service-accounts/${id}`,
      payload: { description: "   " },
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().description).toBeNull();

    const audit = await AuditLogModel.findPaginated({
      organizationId,
      resourceId: id,
      limit: 10,
      offset: 0,
    });
    expect(audit.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          before: expect.objectContaining({
            description: "Copies tickets into the knowledge base every night",
          }),
          after: expect.objectContaining({ description: null }),
        }),
      ]),
    );
  });

  test("assigns fixed roles a caller holds and refuses ones carrying permissions they lack", async ({
    makeUser,
    makeMember,
  }) => {
    // The caller holds no basic role: only fixed ones, composed. Granting
    // reads their permissions through the same resolution a request does.
    const composer = await makeUser();
    await makeMember(composer.id, organizationId, {
      role: "fixed:service-accounts:writer,fixed:agents:reader",
    });
    user = composer;

    const granted = await app.inject({
      method: "POST",
      url: "/api/service-accounts",
      payload: {
        name: "Agent lister",
        role: "fixed:agents:reader,fixed:service-accounts:reader",
      },
    });
    expect(granted.statusCode, granted.body).toBe(200);
    expect(granted.json().role).toBe(
      "fixed:agents:reader,fixed:service-accounts:reader",
    );

    const refused = await app.inject({
      method: "POST",
      url: "/api/service-accounts",
      payload: { name: "User manager", role: "fixed:users:writer" },
    });
    expect(refused.statusCode).toBe(403);
    expect(refused.json().error.message).toContain("member:create");

    const unknown = await app.inject({
      method: "POST",
      url: "/api/service-accounts",
      payload: { name: "Typo", role: "fixed:agents:readr" },
    });
    expect(unknown.statusCode).toBe(400);
  });

  test("a custom access-policy editor can create an account with a role sharing items they cannot manage", async ({
    makeCustomRole,
    makeAgent,
  }) => {
    const role = await makeCustomRole(organizationId, {
      permission: adminPermissions,
    });
    await MemberModel.updateRole(user.id, organizationId, role.role);
    const agent = await makeAgent({
      organizationId,
      agentType: "agent",
      access: "org",
    });

    const created = await app.inject({
      method: "POST",
      url: "/api/service-accounts",
      payload: { name: "Role delegation regression", role: "member" },
    });

    expect(created.statusCode, created.body).toBe(200);
    expect(
      await ServiceAccountModel.findById(created.json().id, organizationId),
    ).toMatchObject({ role: "member", createdBy: { id: user.id } });
    const audit = await AuditLogModel.findPaginated({
      organizationId,
      resourceId: created.json().id,
      limit: 10,
      offset: 0,
    });
    expect(audit.data).toContainEqual(
      expect.objectContaining({
        action: "serviceAccount.created",
        after: expect.objectContaining({ role: "member" }),
      }),
    );

    // Removing only policy administration must restore scoped delegation checks.
    const restricted = await makeCustomRole(organizationId, {
      permission: { ...adminPermissions, accessPolicies: [] },
    });
    await MemberModel.updateRole(user.id, organizationId, restricted.role);
    const refused = await app.inject({
      method: "POST",
      url: "/api/service-accounts",
      payload: { name: "Refused role delegation", role: "member" },
    });
    expect(refused.statusCode, refused.body).toBe(403);
    expect(refused.json().error).toMatchObject({
      internal_code: ROLE_ASSIGNMENT_BLOCKED_CODE,
      details: {
        subjectType: "role",
        total: 1,
        items: [
          {
            resource: "agent",
            scope: agent.id,
            name: agent.name,
            missing: ["manage-permissions"],
          },
        ],
      },
    });
  });

  test("stamps the acting user as creator and returns them resolved", async () => {
    const created = await app.inject({
      method: "POST",
      url: "/api/service-accounts",
      payload: { name: "nightly-sync", role: ADMIN_ROLE_NAME },
    });
    expect(created.statusCode).toBe(200);
    // Name and email both, not just an id: the column exists so somebody can be
    // contacted, and the caller cannot resolve an id it has no roster for.
    expect(created.json().createdBy).toEqual({
      id: user.id,
      name: user.name || null,
      email: user.email || null,
    });

    const listed = await app.inject({
      method: "GET",
      url: "/api/service-accounts",
    });
    expect(
      listed.json().find((a: { name: string }) => a.name === "nightly-sync")
        .createdBy.email,
    ).toBe(user.email);
  });

  test("reports no creator for a row that predates creator tracking", async () => {
    const orphan = await ServiceAccountModel.create({
      organizationId,
      name: "legacy-etl",
      role: ADMIN_ROLE_NAME,
      createdBy: null,
    });

    const listed = await app.inject({
      method: "GET",
      url: "/api/service-accounts",
    });
    expect(
      listed.json().find((a: { id: string }) => a.id === orphan.id).createdBy,
    ).toBeNull();
  });

  test("creates, lists, updates, creates a token, and deletes a service account", async () => {
    const createResponse = await app.inject({
      method: "POST",
      url: "/api/service-accounts",
      payload: {
        name: "Build Automation",
        role: ADMIN_ROLE_NAME,
      },
    });

    expect(createResponse.statusCode).toBe(200);
    const created = createResponse.json();
    expect(created).toMatchObject({
      name: "Build Automation",
      icon: null,
      role: ADMIN_ROLE_NAME,
      disabled: false,
      tokenCount: 0,
    });

    const tokenResponse = await app.inject({
      method: "POST",
      url: `/api/service-accounts/${created.id}/tokens`,
      payload: {
        name: "CI token",
        expiresIn: 3600,
      },
    });

    expect(tokenResponse.statusCode).toBe(200);
    const createdToken = tokenResponse.json();
    expect(createdToken).toMatchObject({
      name: "CI token",
      disabled: false,
      tokenStart: expect.any(String),
      token: expect.stringMatching(new RegExp(`^${ARCHESTRA_TOKEN_PREFIX}`)),
    });

    const updateTokenResponse = await app.inject({
      method: "PATCH",
      url: `/api/service-accounts/${created.id}/tokens/${createdToken.id}`,
      payload: {
        name: "CI token disabled",
        disabled: true,
        expiresAt: null,
      },
    });

    expect(updateTokenResponse.statusCode).toBe(200);
    expect(updateTokenResponse.json()).toMatchObject({
      id: createdToken.id,
      name: "CI token disabled",
      disabled: true,
      expiresAt: null,
    });

    const listResponse = await app.inject({
      method: "GET",
      url: "/api/service-accounts",
    });

    expect(listResponse.statusCode).toBe(200);
    expect(listResponse.json()).toMatchObject([
      {
        id: created.id,
        name: "Build Automation",
        tokenCount: 1,
      },
    ]);

    const updateResponse = await app.inject({
      method: "PATCH",
      url: `/api/service-accounts/${created.id}`,
      payload: {
        name: "Build Automation Updated",
        disabled: true,
      },
    });

    expect(updateResponse.statusCode).toBe(200);
    expect(updateResponse.json()).toMatchObject({
      id: created.id,
      name: "Build Automation Updated",
      disabled: true,
    });

    const deleteResponse = await app.inject({
      method: "DELETE",
      url: `/api/service-accounts/${created.id}`,
    });

    expect(deleteResponse.statusCode).toBe(200);
    expect(deleteResponse.json()).toEqual({ success: true });
  });

  test("a maintainer cannot issue or revive keys for an account whose role outranks them", async ({
    makeUser,
    makeMember,
  }) => {
    const maintainer = await makeUser();
    await makeMember(maintainer.id, organizationId, {
      role: PLATFORM_ADMIN_ROLE_NAME,
    });
    user = maintainer;
    const account = (
      await app.inject({
        method: "POST",
        url: "/api/service-accounts",
        payload: { name: "Provisioner", role: MEMBER_ROLE_NAME },
      })
    ).json();
    const issue = () =>
      app.inject({
        method: "POST",
        url: `/api/service-accounts/${account.id}/tokens`,
        payload: { name: "key" },
      });
    const key = await issue();
    expect(key.statusCode, key.body).toBe(200);
    const patchKey = (payload: Record<string, unknown>) =>
      app.inject({
        method: "PATCH",
        url: `/api/service-accounts/${account.id}/tokens/${key.json().id}`,
        payload,
      });
    const shortLived = (
      await app.inject({
        method: "POST",
        url: `/api/service-accounts/${account.id}/tokens`,
        payload: { name: "short-lived", expiresIn: 3600 },
      })
    ).json();
    const storedTokens = async () =>
      (await ServiceAccountModel.findById(account.id, organizationId))
        ?.tokens ?? [];
    const expiry = async () =>
      (await storedTokens()).find((token) => token.id === shortLived.id)
        ?.expiresAt;
    const issuedExpiry = await expiry();
    expect(issuedExpiry).toBeInstanceOf(Date);
    const patchAccount = (payload: Record<string, unknown>) =>
      app.inject({
        method: "PATCH",
        url: `/api/service-accounts/${account.id}`,
        payload,
      });

    // An administrator raises the account above its maintainer.
    await ServiceAccountModel.update(account.id, organizationId, {
      role: ADMIN_ROLE_NAME,
    });

    expect((await issue()).statusCode).toBe(403);
    expect((await patchKey({ name: "renamed" })).statusCode).toBe(200);
    expect((await patchKey({ disabled: true })).statusCode).toBe(200);
    expect((await patchKey({ disabled: false })).statusCode).toBe(403);
    const extended = await app.inject({
      method: "PATCH",
      url: `/api/service-accounts/${account.id}/tokens/${shortLived.id}`,
      payload: { expiresAt: new Date(Date.now() + 30 * 86_400_000) },
    });
    expect(extended.statusCode).toBe(403);
    expect(await expiry()).toEqual(issuedExpiry);

    expect((await patchAccount({ disabled: true })).statusCode).toBe(200);
    expect((await patchAccount({ name: "Renamed" })).statusCode).toBe(200);
    expect((await patchAccount({ disabled: false })).statusCode).toBe(403);
    const bulk = await app.inject({
      method: "PATCH",
      url: "/api/service-accounts/bulk",
      payload: { ids: [account.id], disabled: false },
    });
    expect(bulk.json().succeeded).toEqual([]);
    expect(
      await ServiceAccountModel.findById(account.id, organizationId),
    ).toMatchObject({ disabled: true });
    expect(await storedTokens()).toContainEqual(
      expect.objectContaining({ id: key.json().id, disabled: true }),
    );
  });

  test("rejects service account creation with an unknown role", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/service-accounts",
      payload: {
        name: "Unknown Role Account",
        role: "missing-role",
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: {
        message: "Role not found",
        type: "api_validation_error",
      },
    });
  });

  test("rejects a duplicate name on create and rename with a conflict", async () => {
    const create = (name: string) =>
      app.inject({
        method: "POST",
        url: "/api/service-accounts",
        payload: { name, role: "member" },
      });
    expect((await create("Nightly sync")).statusCode).toBe(200);
    const other = await create("Weekly sync");
    expect(other.statusCode).toBe(200);

    const duplicate = await create("Nightly sync");
    expect(duplicate.statusCode).toBe(409);
    expect(duplicate.json()).toEqual({
      error: {
        message: 'A service account named "Nightly sync" already exists',
        type: "api_conflict_error",
      },
    });

    const rename = await app.inject({
      method: "PATCH",
      url: `/api/service-accounts/${other.json().id}`,
      payload: { name: "Nightly sync" },
    });
    expect(rename.statusCode).toBe(409);
    expect(rename.json().error.type).toBe("api_conflict_error");

    const list = await app.inject({
      method: "GET",
      url: "/api/service-accounts",
    });
    expect(
      list
        .json()
        .map((item: { name: string }) => item.name)
        .sort(),
    ).toEqual(["Nightly sync", "Weekly sync"]);
  });

  test("rejects token creation after the service account token limit", async () => {
    const serviceAccount = await ServiceAccountModel.create({
      organizationId,
      name: "Token limit automation",
      role: ADMIN_ROLE_NAME,
      createdBy: null,
    });

    for (
      let index = 0;
      index < ServiceAccountModel.MAX_TOKENS_PER_SERVICE_ACCOUNT;
      index += 1
    ) {
      await ServiceAccountModel.createToken({
        serviceAccountId: serviceAccount.id,
        organizationId,
        name: `Token ${index + 1}`,
      });
    }

    const response = await app.inject({
      method: "POST",
      url: `/api/service-accounts/${serviceAccount.id}/tokens`,
      payload: {
        name: "One token too many",
      },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json()).toEqual({
      error: {
        message: "Service account token limit exceeded",
        type: "api_validation_error",
      },
    });
  });

  test("links an account to a team and audits the change", async ({
    makeTeam,
  }) => {
    const team = await makeTeam(organizationId, user.id);
    const created = await app.inject({
      method: "POST",
      url: "/api/service-accounts",
      payload: { name: "team-bot", role: MEMBER_ROLE_NAME, teamId: team.id },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json().teamId).toBe(team.id);

    const fetched = await app.inject({
      method: "GET",
      url: `/api/service-accounts/${created.json().id}`,
    });
    expect(fetched.json().teamId).toBe(team.id);
    const listed = await app.inject({
      method: "GET",
      url: "/api/service-accounts",
    });
    expect(
      listed.json().find((a: { id: string }) => a.id === created.json().id)
        .teamId,
    ).toBe(team.id);

    const unlinked = await app.inject({
      method: "PATCH",
      url: `/api/service-accounts/${created.json().id}`,
      payload: { teamId: null },
    });
    expect(unlinked.statusCode).toBe(200);
    expect(unlinked.json().teamId).toBeNull();

    const audit = await AuditLogModel.findPaginated({
      organizationId,
      resourceId: created.json().id,
      limit: 10,
      offset: 0,
    });
    expect(audit.data).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          before: expect.objectContaining({ teamId: team.id }),
          after: expect.objectContaining({ teamId: null }),
        }),
      ]),
    );
  });

  test("rejects a team outside the organization or an unknown team", async ({
    makeOrganization,
    makeTeam,
  }) => {
    const otherOrganization = await makeOrganization();
    const foreignTeam = await makeTeam(otherOrganization.id, user.id);

    for (const teamId of [foreignTeam.id, crypto.randomUUID()]) {
      const created = await app.inject({
        method: "POST",
        url: "/api/service-accounts",
        payload: { name: `bot-${teamId}`, role: MEMBER_ROLE_NAME, teamId },
      });
      expect(created.statusCode).toBe(400);
    }

    const account = await app.inject({
      method: "POST",
      url: "/api/service-accounts",
      payload: { name: "unlinked-bot", role: MEMBER_ROLE_NAME },
    });
    const updated = await app.inject({
      method: "PATCH",
      url: `/api/service-accounts/${account.json().id}`,
      payload: { teamId: foreignTeam.id },
    });
    expect(updated.statusCode).toBe(400);
  });

  test("lets only an org team manager or the team's admin link an account to a team", async ({
    makeUser,
    makeMember,
    makeTeam,
    makeTeamMember,
  }) => {
    const admin = user;
    const team = await makeTeam(organizationId, admin.id);
    const member = await makeUser();
    await makeMember(member.id, organizationId, { role: MEMBER_ROLE_NAME });
    await makeTeamMember(team.id, member.id, { role: "member" });
    user = member;

    const refused = await app.inject({
      method: "POST",
      url: "/api/service-accounts",
      payload: { name: "member-bot", role: MEMBER_ROLE_NAME, teamId: team.id },
    });
    expect(refused.statusCode).toBe(403);

    const unlinked = await app.inject({
      method: "POST",
      url: "/api/service-accounts",
      payload: { name: "member-bot", role: MEMBER_ROLE_NAME },
    });
    expect(unlinked.statusCode).toBe(200);
    const refusedUpdate = await app.inject({
      method: "PATCH",
      url: `/api/service-accounts/${unlinked.json().id}`,
      payload: { teamId: team.id },
    });
    expect(refusedUpdate.statusCode).toBe(403);

    // Promoted to the team's admin, the same member may link it.
    await TeamModel.removeMember(team.id, member.id);
    await makeTeamMember(team.id, member.id, { role: "admin" });
    const linked = await app.inject({
      method: "PATCH",
      url: `/api/service-accounts/${unlinked.json().id}`,
      payload: { teamId: team.id },
    });
    expect(linked.statusCode).toBe(200);
    expect(linked.json().teamId).toBe(team.id);
  });

  test("a team manager links an account only to a team whose access they could hand a member", async ({
    makeUser,
    makeMember,
    makeTeam,
    makeTeamMember,
    makeCustomRole,
    makeAgent,
  }) => {
    // The account is reached by the grants of the team's ancestors too.
    const parent = await makeTeam(organizationId, user.id);
    const team = await TeamModel.create({
      organizationId,
      name: "Child team",
      createdBy: user.id,
      parentId: parent.id,
    });
    await makeAgent({
      organizationId,
      agentType: "agent",
      access: { teams: [parent.id], level: "use" },
    });
    const role = await makeCustomRole(organizationId, {
      permission: {
        team: ["read", "update"],
        serviceAccount: ["read", "create"],
      },
    });
    const manager = await makeUser();
    await makeMember(manager.id, organizationId, { role: role.role });
    user = manager;

    const refused = await app.inject({
      method: "POST",
      url: "/api/service-accounts",
      payload: { name: "team-bot", role: role.role, teamId: team.id },
    });
    expect(refused.statusCode, refused.body).toBe(403);

    const unlinked = await app.inject({
      method: "POST",
      url: "/api/service-accounts",
      payload: { name: "team-bot", role: role.role },
    });
    expect(unlinked.statusCode, unlinked.body).toBe(200);
    const account = `/api/service-accounts/${unlinked.json().id}`;
    const refusedUpdate = await app.inject({
      method: "PATCH",
      url: account,
      payload: { teamId: team.id },
    });
    expect(refusedUpdate.statusCode, refusedUpdate.body).toBe(403);

    // The team's admin decides who is in it, so they may link the account.
    await makeTeamMember(team.id, manager.id, { role: "admin" });
    const linked = await app.inject({
      method: "PATCH",
      url: account,
      payload: { teamId: team.id },
    });
    expect(linked.statusCode, linked.body).toBe(200);

    // Keeping the link hands out nothing new, so a later edit needs no more.
    await TeamModel.removeMember(team.id, manager.id);
    const renamed = await app.inject({
      method: "PATCH",
      url: account,
      payload: { name: "renamed-bot", teamId: team.id },
    });
    expect(renamed.statusCode, renamed.body).toBe(200);
    expect(renamed.json()).toMatchObject({
      name: "renamed-bot",
      teamId: team.id,
    });
  });
});

describe("service account API authentication", () => {
  let app: FastifyInstanceWithZod;

  beforeEach(async () => {
    app = createFastifyInstance();
    const { authPlugin: fastifyAuthPlugin } =
      await import("@/auth/fastify-plugin");
    const { default: serviceAccountRoutes } = await import("./service-account");
    await app.register(fastifyAuthPlugin);
    registerAuditLogHook(app);
    await app.register(serviceAccountRoutes);
  });

  afterEach(async () => {
    await app.close();
  });

  test("authorizes protected routes from the service account role", async ({
    makeCustomRole,
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    const role = await makeCustomRole(organization.id, {
      permission: { serviceAccount: ["read"] },
    });
    const serviceAccount = await ServiceAccountModel.create({
      organizationId: organization.id,
      name: "Read-only automation",
      role: role.role,
      createdBy: null,
    });
    const serviceToken = await ServiceAccountModel.createToken({
      serviceAccountId: serviceAccount.id,
      organizationId: organization.id,
      name: "Route token",
    });
    // Which accounts a caller reaches is a grant now. The organization's
    // service-account policy is already converted when it is created, so a
    // role added afterwards reaches accounts only through a grant an
    // administrator gives it, never through its role actions.
    await grantRoleEverywhere({
      organizationId: organization.id,
      resource: "serviceAccount",
      roleId: role.id,
      actions: ["read"],
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/service-accounts",
      headers: {
        authorization: serviceToken.token,
      },
    });

    expect(response.statusCode, JSON.stringify(response.json())).toBe(200);
    expect(response.json()).toMatchObject([
      {
        id: serviceAccount.id,
        name: "Read-only automation",
      },
    ]);
  });

  test("authorizes a token from the fixed roles on its account", async ({
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    const tokenFor = async (role: string) => {
      const account = await ServiceAccountModel.create({
        organizationId: organization.id,
        name: role,
        role,
        createdBy: null,
      });
      const token = await ServiceAccountModel.createToken({
        serviceAccountId: account.id,
        organizationId: organization.id,
        name: "Route token",
      });
      return token.token;
    };
    const labelKeys = async (role: string) =>
      app.inject({
        method: "GET",
        url: "/api/service-accounts/labels/keys",
        headers: { authorization: await tokenFor(role) },
      });

    expect((await labelKeys("fixed:service-accounts:reader")).statusCode).toBe(
      200,
    );
    expect(
      (await labelKeys("fixed:agents:reader,fixed:service-accounts:reader"))
        .statusCode,
    ).toBe(200);
    expect((await labelKeys("fixed:agents:reader")).statusCode).toBe(403);
  });

  test("reuses service account token verification during request authentication", async ({
    makeCustomRole,
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    const role = await makeCustomRole(organization.id, {
      permission: { serviceAccount: ["read"] },
    });
    const serviceAccount = await ServiceAccountModel.create({
      organizationId: organization.id,
      name: "Cached token automation",
      role: role.role,
      createdBy: null,
    });
    const serviceToken = await ServiceAccountModel.createToken({
      serviceAccountId: serviceAccount.id,
      organizationId: organization.id,
      name: "Route token",
    });
    await runScopedResourcePermissionCutover();
    const verifyTokenSpy = vi.spyOn(ServiceAccountModel, "verifyToken");

    const response = await app.inject({
      method: "GET",
      url: "/api/service-accounts",
      headers: {
        authorization: serviceToken.token,
      },
    });

    expect(response.statusCode, JSON.stringify(response.json())).toBe(200);
    expect(verifyTokenSpy).toHaveBeenCalledOnce();
  });

  // A service-account token is one indexed lookup by hash. Checking Better
  // Auth's API keys first cost every service-account request two misses on
  // the apikey table (each logged as an error), and the token's last_used_at
  // was rewritten on every request.
  test("a service-account request skips the API-key lookup and writes last_used_at once a minute", async ({
    makeCustomRole,
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    const role = await makeCustomRole(organization.id, {
      permission: { serviceAccount: ["read"] },
    });
    const serviceAccount = await ServiceAccountModel.create({
      organizationId: organization.id,
      name: "Crawler automation",
      role: role.role,
      createdBy: null,
    });
    const serviceToken = await ServiceAccountModel.createToken({
      serviceAccountId: serviceAccount.id,
      organizationId: organization.id,
      name: "Route token",
    });
    await runScopedResourcePermissionCutover();
    const verifyApiKeySpy = vi.spyOn(betterAuth.api, "verifyApiKey");
    const query = vi.spyOn(PGlite.prototype, "query");

    try {
      for (let i = 0; i < 2; i++) {
        const response = await app.inject({
          method: "GET",
          url: "/api/service-accounts",
          headers: {
            authorization: serviceToken.token,
          },
        });
        expect(response.statusCode, JSON.stringify(response.json())).toBe(200);
      }

      expect(verifyApiKeySpy).not.toHaveBeenCalled();
      const lastUsedWrites = query.mock.calls.filter(
        ([statement]) =>
          typeof statement === "string" &&
          statement.includes('update "service_account_tokens"'),
      );
      expect(lastUsedWrites).toHaveLength(1);
    } finally {
      verifyApiKeySpy.mockRestore();
      query.mockRestore();
    }
  });

  // Listing accounts is no longer role-gated — it answers from grants and a
  // caller with none simply sees nothing — so the route that still asks for
  // `serviceAccount:read` is the one that proves the middleware refuses a
  // service-account principal whose role withholds it.
  test("rejects protected routes when the service account role lacks permission", async ({
    makeCustomRole,
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    const role = await makeCustomRole(organization.id, {
      permission: { agent: ["read"] },
    });
    const serviceAccount = await ServiceAccountModel.create({
      organizationId: organization.id,
      name: "Limited automation",
      role: role.role,
      createdBy: null,
    });
    const serviceToken = await ServiceAccountModel.createToken({
      serviceAccountId: serviceAccount.id,
      organizationId: organization.id,
      name: "Route token",
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/service-accounts/labels/keys",
      headers: {
        authorization: serviceToken.token,
      },
    });

    expect(response.statusCode).toBe(403);
  });

  test("rejects protected routes when the service account token is disabled", async ({
    makeCustomRole,
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    const role = await makeCustomRole(organization.id, {
      permission: { serviceAccount: ["read"] },
    });
    const serviceAccount = await ServiceAccountModel.create({
      organizationId: organization.id,
      name: "Disabled token automation",
      role: role.role,
      createdBy: null,
    });
    const serviceToken = await ServiceAccountModel.createToken({
      serviceAccountId: serviceAccount.id,
      organizationId: organization.id,
      name: "Disabled route token",
    });
    await ServiceAccountModel.updateToken({
      serviceAccountId: serviceAccount.id,
      tokenId: serviceToken.id,
      organizationId: organization.id,
      data: { disabled: true },
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/service-accounts",
      headers: {
        authorization: serviceToken.token,
      },
    });

    expect(response.statusCode).toBe(401);
  });

  test("rejects protected routes when the service account is disabled", async ({
    makeCustomRole,
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    const role = await makeCustomRole(organization.id, {
      permission: { serviceAccount: ["read"] },
    });
    const serviceAccount = await ServiceAccountModel.create({
      organizationId: organization.id,
      name: "Disabled automation",
      role: role.role,
      createdBy: null,
    });
    const serviceToken = await ServiceAccountModel.createToken({
      serviceAccountId: serviceAccount.id,
      organizationId: organization.id,
      name: "Route token",
    });
    await ServiceAccountModel.update(serviceAccount.id, organization.id, {
      disabled: true,
    });

    const response = await app.inject({
      method: "GET",
      url: "/api/service-accounts",
      headers: {
        authorization: serviceToken.token,
      },
    });

    expect(response.statusCode).toBe(401);
  });

  test("creates a conversation using service account user context", async ({
    makeAgent,
    makeCustomRole,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const owner = await makeUser();
    const agent = await makeAgent({
      agentType: "agent",
      organizationId: organization.id,
      authorId: owner.id,
      access: "personal",
    });
    const role = await makeCustomRole(organization.id, {
      permission: {
        chat: ["create"],
      },
    });
    const serviceAccount = await ServiceAccountModel.create({
      organizationId: organization.id,
      name: "Chat automation",
      role: role.role,
      createdBy: null,
    });
    const key = {
      organizationId: organization.id,
      resource: "agent" as const,
      scope: agent.id,
    };
    const policy = await ResourcePermissionPolicyModel.find(key);
    const granted = await ResourcePermissionPolicyModel.replace({
      ...key,
      revision: policy?.revision ?? 0,
      grants: [
        {
          subject: { type: "serviceAccount", id: serviceAccount.id },
          actions: ["read", "use"],
        },
      ],
    });
    expect(granted).not.toBeNull();
    const serviceToken = await ServiceAccountModel.createToken({
      serviceAccountId: serviceAccount.id,
      organizationId: organization.id,
      name: "Chat route token",
    });

    const { default: chatRoutes } = await import("./chat/routes");
    await app.register(chatRoutes);

    const response = await app.inject({
      method: "POST",
      url: "/api/chat/conversations",
      headers: {
        authorization: serviceToken.token,
      },
      payload: {
        agentId: agent.id,
        title: "Automation conversation",
      },
    });

    expect(response.statusCode, JSON.stringify(response.json())).toBe(200);
    expect(response.json()).toMatchObject({
      agentId: agent.id,
      title: "Automation conversation",
      userId: `service-account:${serviceAccount.id}`,
    });

    const stored = await ConversationModel.findById({
      id: response.json().id,
      userId: `service-account:${serviceAccount.id}`,
      organizationId: organization.id,
    });
    expect(stored?.userId).toBe(`service-account:${serviceAccount.id}`);
  });

  test("scopes agent and credential cost breakdowns to a service account's own usage without member:read", async ({
    makeAgent,
    makeCustomRole,
    makeInteraction,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const user = await makeUser();
    const proxy = await makeAgent({
      organizationId: organization.id,
      agentType: "llm_proxy",
    });
    const role = await makeCustomRole(organization.id, {
      permission: { usage: ["read"] },
    });
    const account = await ServiceAccountModel.create({
      organizationId: organization.id,
      name: "Cost automation",
      role: role.role,
      createdBy: null,
    });
    const { token } = await ServiceAccountModel.createToken({
      serviceAccountId: account.id,
      organizationId: organization.id,
      name: "Cost token",
    });
    // The account's own proxy traffic carries no user, only the account.
    await makeInteraction(proxy.id, {
      serviceAccountId: account.id,
      model: "example",
      cost: "3",
    });
    await makeInteraction(proxy.id, {
      userId: user.id,
      model: "example",
      cost: "5",
    });

    const { default: statisticsRoutes } = await import("./statistics");
    await app.register(statisticsRoutes);
    const get = async (url: string) => {
      const response = await app.inject({
        method: "GET",
        url,
        headers: { authorization: token },
      });
      expect(response.statusCode).toBe(200);
      return response.json();
    };

    const [agents, proxyUsage, byAgent] = await Promise.all([
      get("/api/statistics/agents?timeframe=24h"),
      get("/api/statistics/llm-proxy?timeframe=24h"),
      get(
        "/api/statistics/model-usage?timeframe=24h&model=example&groupBy=agent",
      ),
    ]);
    expect(agents.map((row: { cost: number }) => row.cost)).toEqual([3]);
    expect(proxyUsage.totals.billedCost).toBe(3);
    expect(
      byAgent.data.map((row: { billedCost: number }) => row.billedCost),
    ).toEqual([3]);
    const byCredential = await get(
      "/api/statistics/llm-usage?timeframe=24h&groupBy=credentialId",
    );
    expect(byCredential.totals.billedCost).toBe(3);
  });

  test("applies cost and log scopes to service account tokens", async ({
    makeAgent,
    makeCustomRole,
    makeInteraction,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const user = await makeUser();
    const agent = await makeAgent({
      organizationId: organization.id,
      authorId: user.id,
    });
    await makeInteraction(agent.id, {
      userId: user.id,
      inputTokens: 80,
      outputTokens: 20,
      model: "gpt-4o",
    });

    const ownDataRole = await makeCustomRole(organization.id, {
      permission: { usage: ["read"], log: ["read"] },
    });
    const ownDataAccount = await ServiceAccountModel.create({
      organizationId: organization.id,
      name: "Cost automation",
      role: ownDataRole.role,
      createdBy: null,
    });
    const ownDataToken = await ServiceAccountModel.createToken({
      serviceAccountId: ownDataAccount.id,
      organizationId: organization.id,
      name: "Cost token",
    });

    const organizationDataRole = await makeCustomRole(organization.id, {
      permission: {
        usage: ["read"],
        log: ["read", "admin"],
        member: ["read"],
      },
    });
    const organizationDataAccount = await ServiceAccountModel.create({
      organizationId: organization.id,
      name: "Reporting automation",
      role: organizationDataRole.role,
      createdBy: null,
    });
    const organizationDataToken = await ServiceAccountModel.createToken({
      serviceAccountId: organizationDataAccount.id,
      organizationId: organization.id,
      name: "Reporting token",
    });

    const { default: interactionRoutes } = await import("./interaction");
    const { default: statisticsRoutes } = await import("./statistics");
    await app.register(interactionRoutes);
    await app.register(statisticsRoutes);

    const authorization = (token: string) => ({ authorization: token });
    const [overview, ownLogs, ownUsage, ownUserStatistics, allLogs, allUsers] =
      await Promise.all([
        app.inject({
          method: "GET",
          url: "/api/statistics/overview?timeframe=24h",
          headers: authorization(ownDataToken.token),
        }),
        app.inject({
          method: "GET",
          url: "/api/interactions?limit=10&offset=0",
          headers: authorization(ownDataToken.token),
        }),
        app.inject({
          method: "GET",
          url: "/api/statistics/me?timeframe=24h",
          headers: authorization(ownDataToken.token),
        }),
        app.inject({
          method: "GET",
          url: "/api/statistics/users?timeframe=24h&includeModelTimeSeries=true&includeTimeSeries=true",
          headers: authorization(ownDataToken.token),
        }),
        app.inject({
          method: "GET",
          url: "/api/interactions?limit=10&offset=0",
          headers: authorization(organizationDataToken.token),
        }),
        app.inject({
          method: "GET",
          url: "/api/statistics/users?timeframe=24h&includeModelTimeSeries=true&includeTimeSeries=true",
          headers: authorization(organizationDataToken.token),
        }),
      ]);

    expect(overview.statusCode).toBe(200);
    expect(overview.json().totalRequests).toBe(1);
    expect(ownLogs.statusCode).toBe(200);
    expect(ownLogs.json().data).toEqual([]);
    expect(ownUsage.statusCode).toBe(200);
    expect(ownUsage.json().requests).toBe(0);
    expect(ownUserStatistics.statusCode).toBe(200);
    expect(ownUserStatistics.json().data).toEqual([]);
    expect(allLogs.statusCode).toBe(200);
    expect(allLogs.json().data).toHaveLength(1);
    expect(allUsers.statusCode).toBe(200);
    expect(allUsers.json().data).toEqual([
      expect.objectContaining({
        userId: user.id,
        timeSeries: [
          expect.objectContaining({
            requests: 1,
            inputTokens: 80,
            outputTokens: 20,
          }),
        ],
        models: [
          expect.objectContaining({
            model: "gpt-4o",
            timeSeries: [
              expect.objectContaining({
                requests: 1,
                inputTokens: 80,
                outputTokens: 20,
              }),
            ],
          }),
        ],
      }),
    ]);
  });
});
