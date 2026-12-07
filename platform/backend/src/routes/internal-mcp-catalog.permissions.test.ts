import {
  ARCHESTRA_MCP_CATALOG_ID,
  PLAYWRIGHT_MCP_CATALOG_ID,
} from "@archestra/shared";
import Fastify, { type FastifyInstance } from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { vi } from "vitest";
import { auth as betterAuth } from "@/auth/better-auth";
import { InternalMcpCatalogModel } from "@/models";
import {
  accessGrants,
  afterEach,
  beforeEach,
  describe,
  expect,
  test,
} from "@/test";
import { ApiError, type User } from "@/types";
import internalMcpCatalogRoutes from "./internal-mcp-catalog";

const UNKNOWN_ID = "00000000-0000-4000-8000-000000000099";

describe("internal MCP catalog built-in protection & ownership gates", () => {
  let app: FastifyInstance;
  let organizationId: string;
  let user: User;

  beforeEach(async ({ makeMember, makeOrganization, makeUser }) => {
    vi.clearAllMocks();
    vi.spyOn(betterAuth.api, "getSession").mockImplementation(
      async () => ({ user: { id: user.id } }) as never,
    );

    const organization = await makeOrganization();
    organizationId = organization.id;
    user = await makeUser();
    await makeMember(user.id, organization.id, { role: "admin" });

    app = Fastify().withTypeProvider<ZodTypeProvider>();
    app.setValidatorCompiler(validatorCompiler);
    app.setSerializerCompiler(serializerCompiler);
    app.setErrorHandler((error, _request, reply) => {
      if (error instanceof ApiError) {
        return reply.status(error.statusCode).send({
          error: { message: error.message, type: error.type },
        });
      }
      const err = error as Error & { statusCode?: number };
      const status = err.statusCode ?? 500;
      return reply.status(status).send({ error: { message: err.message } });
    });
    app.addHook("onRequest", async (request) => {
      (
        request as typeof request & { user: User; organizationId: string }
      ).user = user;
      (
        request as typeof request & { user: User; organizationId: string }
      ).organizationId = organization.id;
    });
    await app.register(internalMcpCatalogRoutes);
  });

  afterEach(async () => {
    vi.restoreAllMocks();
    await app.close();
  });

  test("PUT rejects a built-in catalog item with 403", async () => {
    const response = await app.inject({
      method: "PUT",
      url: `/api/internal_mcp_catalog/${ARCHESTRA_MCP_CATALOG_ID}`,
      payload: { description: "should not be editable" },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.message).toBe(
      "Built-in catalog items cannot be modified",
    );
  });

  test("PUT rejects the managed Playwright catalog item with 403", async () => {
    const response = await app.inject({
      method: "PUT",
      url: `/api/internal_mcp_catalog/${PLAYWRIGHT_MCP_CATALOG_ID}`,
      payload: { description: "should not be editable" },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.message).toBe(
      "Built-in catalog items cannot be modified",
    );
  });

  test("DELETE rejects a built-in catalog item with 403", async () => {
    const response = await app.inject({
      method: "DELETE",
      url: `/api/internal_mcp_catalog/${ARCHESTRA_MCP_CATALOG_ID}`,
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.message).toBe(
      "Built-in catalog items cannot be deleted",
    );
  });

  test("DELETE returns 404 for an unknown catalog id", async () => {
    const response = await app.inject({
      method: "DELETE",
      url: `/api/internal_mcp_catalog/${UNKNOWN_ID}`,
    });

    expect(response.statusCode).toBe(404);
    expect(response.json().error.message).toBe("Catalog item not found");
  });

  test("GET returns 404 for an unknown catalog id", async () => {
    const response = await app.inject({
      method: "GET",
      url: `/api/internal_mcp_catalog/${UNKNOWN_ID}`,
    });

    expect(response.statusCode).toBe(404);
    expect(response.json().error.message).toBe("Catalog item not found");
  });

  test("GET tools returns 404 for an unknown non-builtin catalog id", async () => {
    const response = await app.inject({
      method: "GET",
      url: `/api/internal_mcp_catalog/${UNKNOWN_ID}/tools`,
    });

    expect(response.statusCode).toBe(404);
    expect(response.json().error.message).toBe("Catalog item not found");
  });

  test("DELETE lets an author with delete permission remove their own personal item", async ({
    makeUser,
    makeMember,
    makeCustomRole,
  }) => {
    const member = await makeUser();
    const role = await makeCustomRole(organizationId, {
      permission: { mcpRegistry: ["read", "delete"] },
    });
    await makeMember(member.id, organizationId, { role: role.role });
    const personal = await InternalMcpCatalogModel.create(
      {
        name: "members-personal-server",
        serverType: "remote",
        serverUrl: "https://example.com/mcp",
      },
      { organizationId, authorId: member.id },
    );
    user = member;

    const response = await app.inject({
      method: "DELETE",
      url: `/api/internal_mcp_catalog/${personal.id}`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ success: true });
    await expect(
      InternalMcpCatalogModel.findById(personal.id),
    ).resolves.toBeNull();
  });

  test("DELETE forbids a non-admin from removing an org-scoped item (403)", async ({
    makeUser,
    makeMember,
    makeInternalMcpCatalog,
  }) => {
    const orgItem = await makeInternalMcpCatalog({
      name: "org-shared-server",
      serverType: "remote",
      serverUrl: "https://example.com/mcp",
      organizationId,
      authorId: user.id,
      access: "org",
    });

    const member = await makeUser();
    await makeMember(member.id, organizationId, { role: "member" });
    user = member;

    const response = await app.inject({
      method: "DELETE",
      url: `/api/internal_mcp_catalog/${orgItem.id}`,
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.message).toBe(
      "You do not have permission to perform this action on this resource",
    );
    await expect(
      InternalMcpCatalogModel.findById(orgItem.id),
    ).resolves.not.toBeNull();
  });

  test("DELETE forbids an admin of a write-level team, though they may edit (403)", async ({
    makeUser,
    makeMember,
    makeTeam,
    makeTeamMember,
    makeInternalMcpCatalog,
  }) => {
    const author = await makeUser();
    const teamAdmin = await makeUser();
    await makeMember(teamAdmin.id, organizationId, { role: "member" });
    const team = await makeTeam(organizationId, author.id);
    await makeTeamMember(team.id, teamAdmin.id, { role: "admin" });

    const teamItem = await makeInternalMcpCatalog({
      name: "team-write-server",
      serverType: "remote",
      serverUrl: "https://example.com/mcp",
      organizationId,
      authorId: author.id,
      access: { teams: [{ id: team.id, level: "edit" }] },
    });

    user = teamAdmin;

    // The same actor holds write — an edit at the item's scope succeeds.
    const edit = await app.inject({
      method: "PUT",
      url: `/api/internal_mcp_catalog/${teamItem.id}`,
      payload: {
        name: "team-write-server",
        serverType: "remote",
        serverUrl: "https://example.com/mcp",
        description: "edited by the team admin",
      },
    });
    expect(edit.statusCode).toBe(200);

    // …but write does not confer deletion, which cascades to installs/secrets.
    const del = await app.inject({
      method: "DELETE",
      url: `/api/internal_mcp_catalog/${teamItem.id}`,
    });
    expect(del.statusCode).toBe(403);
    expect(del.json().error.message).toBe(
      "You do not have permission to perform this action on this resource",
    );
    await expect(
      InternalMcpCatalogModel.findById(teamItem.id),
    ).resolves.not.toBeNull();
  });

  test("DELETE by-name forbids a non-admin from removing an org-scoped item (403)", async ({
    makeUser,
    makeMember,
  }) => {
    await InternalMcpCatalogModel.create(
      {
        name: "org-shared-by-name",
        serverType: "remote",
        serverUrl: "https://example.com/mcp",
      },
      { organizationId, authorId: user.id, ...accessGrants("org") },
    );

    const member = await makeUser();
    await makeMember(member.id, organizationId, { role: "member" });
    user = member;

    const response = await app.inject({
      method: "DELETE",
      url: "/api/internal_mcp_catalog/by-name/org-shared-by-name",
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.message).toBe(
      "You do not have permission to perform this action on this resource",
    );
  });

  describe("stored secret values", () => {
    const localConfig = (value?: string) => ({
      command: "node",
      arguments: ["server.js"],
      environment: [
        {
          key: "QA_SECRET",
          type: "secret" as const,
          promptOnInstallation: false,
          ...(value ? { value } : {}),
        },
      ],
    });

    async function createSource(
      grants: { userId: string; actions: string[] }[],
    ) {
      const response = await app.inject({
        method: "POST",
        url: "/api/internal_mcp_catalog",
        payload: {
          name: `secret-src-${crypto.randomUUID().slice(0, 8)}`,
          serverType: "local",
          localConfig: localConfig("stored-value"),
          initialGrants: grants.map((g) => ({
            subject: { type: "user", id: g.userId },
            actions: g.actions,
          })),
        },
      });
      expect(response.statusCode).toBe(200);
      return response.json() as { id: string; name: string };
    }

    async function makeEditor(
      makeUser: () => Promise<User>,
      makeMember: (
        userId: string,
        organizationId: string,
        options: { role: string },
      ) => Promise<unknown>,
    ) {
      const editor = await makeUser();
      await makeMember(editor.id, organizationId, { role: "editor" });
      return editor;
    }

    test("GET by id never returns a stored secret value", async ({
      makeUser,
      makeMember,
    }) => {
      const reader = await makeUser();
      await makeMember(reader.id, organizationId, { role: "member" });
      const source = await createSource([
        { userId: reader.id, actions: ["read", "use"] },
      ]);

      for (const caller of [user, reader]) {
        user = caller;
        const response = await app.inject({
          method: "GET",
          url: `/api/internal_mcp_catalog/${source.id}`,
        });
        expect(response.statusCode).toBe(200);
        const env = response.json().localConfig.environment;
        expect(env[0].key).toBe("QA_SECRET");
        expect(env[0].value).toBeUndefined();
        expect(response.body).not.toContain("stored-value");
      }
    });

    test("a secret keeps no default, and no value when each installer enters one", async ({
      makeUser,
      makeMember,
    }) => {
      const reader = await makeUser();
      await makeMember(reader.id, organizationId, { role: "member" });
      const environment = [
        {
          key: "ASKED",
          type: "secret" as const,
          promptOnInstallation: true,
          value: "plain-asked",
          default: "plain-asked-default",
        },
        {
          key: "SET",
          type: "secret" as const,
          promptOnInstallation: false,
          default: "plain-set-default",
        },
      ];

      // Saved through the API: neither is stored.
      const saved = await app.inject({
        method: "POST",
        url: "/api/internal_mcp_catalog",
        payload: {
          name: `inline-${crypto.randomUUID().slice(0, 8)}`,
          serverType: "local",
          localConfig: { command: "node", environment },
        },
      });
      expect(saved.statusCode).toBe(200);
      const stored = await InternalMcpCatalogModel.findById(saved.json().id);
      expect(JSON.stringify(stored?.localConfig)).not.toContain("plain-");

      // Saved before this rule: stored, but not served.
      const older = await InternalMcpCatalogModel.create(
        {
          name: `inline-old-${crypto.randomUUID().slice(0, 8)}`,
          serverType: "local",
          scope: "personal",
          localConfig: { command: "node", environment },
        },
        {
          organizationId,
          authorId: user.id,
          initialPermissionGrants: [
            {
              subject: { type: "user", id: reader.id },
              actions: ["read", "use"],
            },
          ],
        },
      );
      user = reader;
      const served = await app.inject({
        method: "GET",
        url: `/api/internal_mcp_catalog/${older.id}`,
      });
      expect(served.statusCode).toBe(200);
      expect(served.body).not.toContain("plain-");
    });

    test("a clone by someone who may not edit the source gets none of its secrets", async ({
      makeUser,
      makeMember,
    }) => {
      const editor = await makeEditor(makeUser, makeMember);
      const source = await createSource([
        { userId: editor.id, actions: ["read", "use"] },
      ]);

      user = editor;
      const response = await app.inject({
        method: "POST",
        url: "/api/internal_mcp_catalog",
        payload: {
          name: `${source.name}-copy`,
          serverType: "local",
          clonedFrom: source.id,
          localConfig: localConfig(),
        },
      });

      expect(response.statusCode).toBe(200);
      const clone = await InternalMcpCatalogModel.findById(response.json().id);
      expect(clone?.localConfig?.environment?.[0]?.value).toBeUndefined();
    });

    test("a clone by someone who may edit the source keeps its secrets", async ({
      makeUser,
      makeMember,
    }) => {
      const editor = await makeEditor(makeUser, makeMember);
      const source = await createSource([
        { userId: editor.id, actions: ["read", "use", "update"] },
      ]);

      user = editor;
      const response = await app.inject({
        method: "POST",
        url: "/api/internal_mcp_catalog",
        payload: {
          name: `${source.name}-copy`,
          serverType: "local",
          clonedFrom: source.id,
          localConfig: localConfig(),
        },
      });

      expect(response.statusCode).toBe(200);
      const clone = await InternalMcpCatalogModel.findById(response.json().id);
      expect(clone?.localConfig?.environment?.[0]?.value).toBe("stored-value");
    });
  });
});
