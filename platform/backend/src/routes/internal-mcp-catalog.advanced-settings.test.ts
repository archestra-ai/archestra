import {
  type ResourcePermissionAction,
  RouteId,
  resourcePermissionPresets,
  topResourcePermissionPreset,
} from "@archestra/shared";
import type { FastifyReply } from "fastify";
import { type Mock, vi } from "vitest";
import { z } from "zod";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import mcpServerRuntimeManager from "@/k8s/mcp-server-runtime/manager";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import { InternalMcpCatalogModel, ServiceAccountModel } from "@/models";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import { ResourcePermissions } from "@/services/resource-permissions";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { constructResponseSchema, type User } from "@/types";

vi.mock("@/auth");
vi.mock("@/auth/better-auth");

import { hasPermission } from "@/auth";
import { auth as betterAuth } from "@/auth/better-auth";
import { authPlugin } from "@/auth/fastify-plugin/plugin";
import { hasPermission as checkPermissions } from "@/auth/utils";

const mockHasPermission = hasPermission as Mock;

const DEPLOYMENT_YAML = `apiVersion: apps/v1
kind: Deployment
metadata:
  name: custom
spec:
  template:
    spec:
      containers:
        - name: mcp-server
          image: example.invalid/mcp-server:1.0
`;

/**
 * Deployment YAML requires `configure-deployment-spec` on the MCP registry
 * entry (the "Full access + deploy" preset). Full access alone stops short.
 * Session identity is stubbed; middleware and database-backed policies are real.
 */
const DEPLOY_ACTIONS = topResourcePermissionPreset("mcpRegistry").actions;

describe("internal MCP catalog deployment YAML permission", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;
  let admin: User;
  let editor: User;
  let currentUser: User;

  beforeEach(async ({ makeOrganization, makeUser, makeMember }) => {
    vi.clearAllMocks();
    // Stub session identity only; exercise the real middleware, DB role
    // composition, endpoint map and field-level checks.
    mockHasPermission.mockImplementation(checkPermissions);
    vi.mocked(betterAuth.api.getSession).mockImplementation(
      async () =>
        ({
          response: {
            user: currentUser,
            session: { activeOrganizationId: organizationId },
          },
          headers: new Headers(),
        }) as never,
    );

    organizationId = (await makeOrganization()).id;
    admin = await makeUser();
    await makeMember(admin.id, organizationId, { role: "admin" });
    editor = await makeUser();
    await makeMember(editor.id, organizationId, { role: "editor" });
    currentUser = admin;
    const policy = {
      organizationId,
      resource: "mcpRegistry" as const,
      scope: "*",
    };
    const previous = await ResourcePermissionPolicyModel.find(policy);
    await ResourcePermissionPolicyModel.replace({
      ...policy,
      revision: previous?.revision ?? 0,
      grants: [
        ...(previous?.grants ?? []),
        {
          subject: { type: "role", id: "editor" },
          actions: [...resourcePermissionPresets.edit.actions],
        },
      ],
    });

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      request.headers.cookie = "test-session";
    });
    await app.register(authPlugin);
    registerAuditLogHook(app);
    const { default: routes } = await import("./internal-mcp-catalog");
    await app.register(routes);
  });

  afterEach(async () => {
    await app.close();
  });

  test("an editor cannot create a server with custom deployment YAML", async () => {
    currentUser = editor;

    const response = await app.inject({
      method: "POST",
      url: "/api/internal_mcp_catalog",
      payload: {
        name: "Editor Custom Yaml",
        serverType: "local",
        localConfig: { command: "node", arguments: ["server.js"] },
        deploymentSpecYaml: DEPLOYMENT_YAML,
      },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.message).toContain(
      "configure-deployment-spec",
    );
    expect(
      await InternalMcpCatalogModel.findRootByNameInOrg({
        name: "Editor Custom Yaml",
        organizationId,
      }),
    ).toBeFalsy();
  });

  test("an editor can still create a server without custom deployment YAML", async () => {
    currentUser = editor;

    const response = await app.inject({
      method: "POST",
      url: "/api/internal_mcp_catalog",
      payload: {
        name: "Editor Default Yaml",
        serverType: "local",
        localConfig: { command: "node", arguments: ["server.js"] },
      },
    });

    expect(response.statusCode, response.body).toBe(200);
  });

  test("a creator shares the deploy level at creation only when they hold it on every server", async ({
    makeTeam,
    makeTeamMember,
  }) => {
    const team = await makeTeam(organizationId, editor.id);
    await makeTeamMember(team.id, editor.id);
    const create = (name: string) =>
      app.inject({
        method: "POST",
        url: "/api/internal_mcp_catalog",
        payload: {
          name,
          serverType: "local",
          localConfig: { command: "node", arguments: ["server.js"] },
          initialGrants: [
            {
              subject: { type: "team", id: team.id },
              actions: [...DEPLOY_ACTIONS],
            },
          ],
        },
      });

    const grantEditorEverywhere = async (
      actions: readonly ResourcePermissionAction[],
    ) => {
      const key = {
        organizationId,
        resource: "mcpRegistry" as const,
        scope: "*",
      };
      const policy = await ResourcePermissionPolicyModel.find(key);
      await ResourcePermissionPolicyModel.replace({
        ...key,
        revision: policy?.revision ?? 0,
        grants: [
          ...(policy?.grants ?? []).filter(
            ({ subject }) => subject.type !== "role" || subject.id !== "editor",
          ),
          { subject: { type: "role", id: "editor" }, actions: [...actions] },
        ],
      });
    };

    currentUser = editor;
    const refused = await create("Editor Deploy Grant");
    expect(refused.statusCode, refused.body).toBe(403);

    // Full access to every server still stops short of the deploy level.
    await grantEditorEverywhere(resourcePermissionPresets.manage.actions);
    const stillRefused = await create("Editor Deploy Grant");
    expect(stillRefused.statusCode, stillRefused.body).toBe(403);
    expect(
      await InternalMcpCatalogModel.findRootByNameInOrg({
        name: "Editor Deploy Grant",
        organizationId,
      }),
    ).toBeFalsy();

    await grantEditorEverywhere(DEPLOY_ACTIONS);
    const created = await create("Editor Deploy Grant");
    expect(created.statusCode, created.body).toBe(200);
    const policy = await ResourcePermissionPolicyModel.find({
      organizationId,
      resource: "mcpRegistry",
      scope: created.json().id,
    });
    expect(policy?.grants).toContainEqual({
      subject: { type: "team", id: team.id },
      actions: expect.arrayContaining(["configure-deployment-spec"]),
    });
  });

  test("an editor cannot change stored YAML, and the rejected update writes nothing", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      name: "Stored Yaml",
      serverType: "local",
      localConfig: { command: "node", arguments: ["server.js"] },
      deploymentSpecYaml: DEPLOYMENT_YAML,
      authorId: admin.id,
    });
    currentUser = editor;

    const response = await app.inject({
      method: "PUT",
      url: `/api/internal_mcp_catalog/${catalog.id}`,
      payload: {
        name: "Renamed Stored Yaml",
        deploymentSpecYaml: DEPLOYMENT_YAML.replace("custom", "changed"),
      },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.message).toContain(
      "configure-deployment-spec",
    );
    const persisted = await InternalMcpCatalogModel.findById(catalog.id);
    expect(persisted?.name).toBe("Stored Yaml");
    expect(persisted?.deploymentSpecYaml).toBe(DEPLOYMENT_YAML);
  });

  test("an editor cannot clear stored YAML", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "local",
      localConfig: { command: "node", arguments: ["server.js"] },
      deploymentSpecYaml: DEPLOYMENT_YAML,
      authorId: admin.id,
    });
    currentUser = editor;

    const response = await app.inject({
      method: "PUT",
      url: `/api/internal_mcp_catalog/${catalog.id}`,
      payload: { deploymentSpecYaml: null },
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.message).toContain(
      "configure-deployment-spec",
    );
    const persisted = await InternalMcpCatalogModel.findById(catalog.id);
    expect(persisted?.deploymentSpecYaml).toBeTruthy();
  });

  test("an editor can edit other fields of a server whose YAML they cannot change", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "local",
      localConfig: { command: "node", arguments: ["server.js"] },
      deploymentSpecYaml: DEPLOYMENT_YAML,
      authorId: admin.id,
    });
    currentUser = editor;

    const response = await app.inject({
      method: "PUT",
      url: `/api/internal_mcp_catalog/${catalog.id}`,
      payload: {
        description: "Edited by an editor",
        // An unchanged value echoed back is not a change.
        deploymentSpecYaml: DEPLOYMENT_YAML,
      },
    });

    expect(response.statusCode, response.body).toBe(200);
    const persisted = await InternalMcpCatalogModel.findById(catalog.id);
    expect(persisted?.description).toBe("Edited by an editor");
    expect(persisted?.deploymentSpecYaml).toBe(DEPLOYMENT_YAML);
  });

  test("an admin can set custom deployment YAML", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      serverType: "local",
      localConfig: { command: "node", arguments: ["server.js"] },
    });

    const response = await app.inject({
      method: "PUT",
      url: `/api/internal_mcp_catalog/${catalog.id}`,
      payload: { deploymentSpecYaml: DEPLOYMENT_YAML },
    });

    expect(response.statusCode, response.body).toBe(200);
    const persisted = await InternalMcpCatalogModel.findById(catalog.id);
    expect(persisted?.deploymentSpecYaml).toBe(DEPLOYMENT_YAML);
  });

  test("runtime tiers persist through create/read/update and reject unknown tier names", async () => {
    const runtimeTier = "S";
    const created = await app.inject({
      method: "POST",
      url: "/api/internal_mcp_catalog",
      payload: {
        name: "Resource settings",
        serverType: "local",
        localConfig: { command: "node", runtimeTier },
      },
    });
    expect(created.statusCode, created.body).toBe(200);
    expect(created.json().localConfig.runtimeTier).toEqual(runtimeTier);
    const id = created.json().id;
    const read = await app.inject({
      method: "GET",
      url: `/api/internal_mcp_catalog/${id}`,
    });
    expect(read.statusCode, read.body).toBe(200);
    expect(read.json().localConfig.runtimeTier).toEqual(runtimeTier);
    const preview = await app.inject({
      method: "GET",
      url: `/api/internal_mcp_catalog/${id}/deployment-yaml-preview`,
    });
    expect(preview.statusCode, preview.body).toBe(200);
    expect(preview.json().yaml).toContain("cpu: 100m");
    expect(preview.json().yaml).toContain("memory: 128Mi");
    for (const invalid of ["Missing", " "]) {
      const response = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${id}`,
        payload: { localConfig: { command: "node", runtimeTier: invalid } },
      });
      expect(response.statusCode, response.body).toBe(400);
      expect(
        (await InternalMcpCatalogModel.findById(id))?.localConfig?.runtimeTier,
      ).toEqual(runtimeTier);
    }
    const cleared = await app.inject({
      method: "PUT",
      url: `/api/internal_mcp_catalog/${id}`,
      payload: { localConfig: { command: "node" } },
    });
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect(cleared.json().localConfig.runtimeTier).toBeUndefined();
  });

  test("custom YAML cannot hide an invalid runtime tier reference on create or update", async () => {
    const payload = {
      name: "Custom YAML tier",
      serverType: "local",
      localConfig: { command: "node", runtimeTier: "Missing" },
      deploymentSpecYaml: DEPLOYMENT_YAML,
    };
    const invalidCreate = await app.inject({
      method: "POST",
      url: "/api/internal_mcp_catalog",
      payload,
    });
    expect(invalidCreate.statusCode, invalidCreate.body).toBe(400);
    const created = await app.inject({
      method: "POST",
      url: "/api/internal_mcp_catalog",
      payload: {
        ...payload,
        localConfig: { command: "node", runtimeTier: "S" },
      },
    });
    expect(created.statusCode, created.body).toBe(200);
    const id = created.json().id;
    const invalidUpdate = await app.inject({
      method: "PUT",
      url: `/api/internal_mcp_catalog/${id}`,
      payload: { localConfig: payload.localConfig },
    });
    expect(invalidUpdate.statusCode, invalidUpdate.body).toBe(400);
    expect(
      (await InternalMcpCatalogModel.findById(id))?.localConfig?.runtimeTier,
    ).toBe("S");
  });

  for (const serverType of ["remote", "desktop_mcp"] as const) {
    test(`${serverType} servers cannot acquire hidden runtime tier references`, async ({
      makeInternalMcpCatalog,
    }) => {
      const invalid = await app.inject({
        method: "POST",
        url: "/api/internal_mcp_catalog",
        payload: {
          name: "Invalid tier",
          serverType,
          localConfig: { command: "node", runtimeTier: "S" },
        },
      });
      expect(invalid.statusCode, invalid.body).toBe(400);
      expect(invalid.body).toContain("Runtime tiers are only supported");
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        authorId: admin.id,
        serverType,
        localConfig: { command: "node" },
      });
      const assignment = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${catalog.id}`,
        payload: { localConfig: { command: "node", runtimeTier: "S" } },
      });
      expect(assignment.statusCode, assignment.body).toBe(400);
      expect(
        (await InternalMcpCatalogModel.findById(catalog.id))?.localConfig
          ?.runtimeTier,
      ).toBeUndefined();
      await expect(
        InternalMcpCatalogModel.create(
          {
            name: "Invalid model tier",
            serverType,
            localConfig: { runtimeTier: "S" },
          },
          { organizationId },
        ),
      ).rejects.toThrow("Runtime tiers are only supported");
      const local = await makeInternalMcpCatalog({
        organizationId,
        authorId: admin.id,
        serverType: "local",
        localConfig: { command: "node", runtimeTier: "S" },
      });
      const switchType = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${local.id}`,
        payload: { serverType },
      });
      expect(switchType.statusCode, switchType.body).toBe(400);
      await expect(
        InternalMcpCatalogModel.update(local.id, { serverType }),
      ).rejects.toThrow("Runtime tiers are only supported");
      expect(await InternalMcpCatalogModel.findById(local.id)).toMatchObject({
        serverType: "local",
        localConfig: { runtimeTier: "S" },
      });
      const cleared = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${local.id}`,
        payload: { serverType, localConfig: { command: "node" } },
      });
      expect(cleared.statusCode, cleared.body).toBe(200);
    });
  }

  test("an editor cannot add, change or remove runtime tiers", async ({
    makeInternalMcpCatalog,
  }) => {
    const runtimeTier = "S";
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      authorId: admin.id,
      serverType: "local",
      localConfig: { command: "node", runtimeTier },
    });
    currentUser = editor;
    for (const next of [undefined, "M"]) {
      const response = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${catalog.id}`,
        payload: { localConfig: { command: "node", runtimeTier: next } },
      });
      expect(response.statusCode, response.body).toBe(403);
      expect(
        (await InternalMcpCatalogModel.findById(catalog.id))?.localConfig
          ?.runtimeTier,
      ).toEqual(runtimeTier);
    }
    const created = await app.inject({
      method: "POST",
      url: "/api/internal_mcp_catalog",
      payload: {
        name: "Unauthorized runtimeTier",
        serverType: "local",
        localConfig: { command: "node", runtimeTier },
      },
    });
    expect(created.statusCode, created.body).toBe(403);
  });

  describe("platform credentials", () => {
    const PLATFORM_SECRET_YAML = DEPLOYMENT_YAML.replace(
      "          image: example.invalid/mcp-server:1.0\n",
      `          image: example.invalid/mcp-server:1.0
          envFrom:
            - secretRef:
                name: archestra-platform-auth
`,
    );

    // The Kubernetes API is the boundary: stand in for the platform pod read.
    let platformRead: { mockRestore: () => void };
    beforeEach(() => {
      platformRead = vi
        .spyOn(mcpServerRuntimeManager, "getPlatformCredentials")
        .mockResolvedValue({
          serviceAccounts: new Set(["archestra-platform"]),
          secrets: new Set(["archestra-platform-auth"]),
          persistentVolumeClaims: new Set(),
        });
    });
    afterEach(() => platformRead.mockRestore());

    test("an admin cannot save YAML that reads the platform's Secret", async ({
      makeInternalMcpCatalog,
    }) => {
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        serverType: "local",
        localConfig: { command: "node", arguments: ["server.js"] },
      });

      const response = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${catalog.id}`,
        payload: { deploymentSpecYaml: PLATFORM_SECRET_YAML },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toContain(
        'Secret "archestra-platform-auth"',
      );
      const persisted = await InternalMcpCatalogModel.findById(catalog.id);
      expect(persisted?.deploymentSpecYaml).toBeNull();
    });

    test("an admin cannot create a server that runs as the platform's service account", async () => {
      const response = await app.inject({
        method: "POST",
        url: "/api/internal_mcp_catalog",
        payload: {
          name: "Platform Identity",
          serverType: "local",
          localConfig: {
            command: "node",
            arguments: ["server.js"],
            serviceAccount: "archestra-platform",
          },
        },
      });

      expect(response.statusCode).toBe(400);
      expect(response.json().error.message).toContain(
        'Service account "archestra-platform"',
      );
      expect(
        await InternalMcpCatalogModel.findRootByNameInOrg({
          name: "Platform Identity",
          organizationId,
        }),
      ).toBeFalsy();
    });

    test("an admin can still reference a Secret the platform does not use", async ({
      makeInternalMcpCatalog,
    }) => {
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        serverType: "local",
        localConfig: { command: "node", arguments: ["server.js"] },
      });
      const yaml = PLATFORM_SECRET_YAML.replace(
        "archestra-platform-auth",
        "github-token",
      );

      const response = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${catalog.id}`,
        payload: { deploymentSpecYaml: yaml },
      });

      expect(response.statusCode, response.body).toBe(200);
      const persisted = await InternalMcpCatalogModel.findById(catalog.id);
      expect(persisted?.deploymentSpecYaml).toBe(yaml);
    });
  });

  test("an editor cannot add, replace or remove Kubernetes Secret references", async ({
    makeInternalMcpCatalog,
  }) => {
    const original = [
      { type: "secret" as const, name: "trusted-runtime", prefix: "" },
    ];
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      authorId: admin.id,
      serverType: "local",
      localConfig: { command: "node", arguments: [], envFrom: original },
    });
    currentUser = editor;
    for (const envFrom of [
      [],
      [{ type: "secret", name: "platform-secret", prefix: "" }],
    ]) {
      const response = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${catalog.id}`,
        payload: { localConfig: { command: "node", arguments: [], envFrom } },
      });
      expect(response.statusCode).toBe(403);
      expect(
        (await InternalMcpCatalogModel.findById(catalog.id))?.localConfig
          ?.envFrom,
      ).toEqual(original);
    }
    const unchanged = await app.inject({
      method: "PUT",
      url: `/api/internal_mcp_catalog/${catalog.id}`,
      payload: {
        description: "ordinary edit",
        localConfig: { command: "node", arguments: [], envFrom: original },
      },
    });
    expect(unchanged.statusCode).toBe(200);
  });

  test("nested YAML responses are redacted without corrupting dates or shared payloads", async () => {
    const payload = {
      createdAt: new Date("2026-01-01T00:00:00Z"),
      installations: [{ catalog: { deploymentSpecYaml: DEPLOYMENT_YAML } }],
      audit: { before: { deploymentSpecYaml: DEPLOYMENT_YAML } },
    };
    app.get(
      "/api/rbac-response-fixture",
      { schema: { operationId: RouteId.GetInternalMcpCatalog } },
      async () => payload,
    );
    currentUser = editor;
    const denied = await app.inject("/api/rbac-response-fixture");
    expect(denied.statusCode, denied.body).toBe(200);
    expect(denied.json()).toEqual({
      createdAt: "2026-01-01T00:00:00.000Z",
      installations: [{ catalog: { deploymentSpecYaml: null } }],
      audit: { before: { deploymentSpecYaml: null } },
    });
    currentUser = admin;
    const allowed = await app.inject("/api/rbac-response-fixture");
    expect(allowed.statusCode, allowed.body).toBe(200);
    expect(allowed.json().installations[0].catalog.deploymentSpecYaml).toBe(
      DEPLOYMENT_YAML,
    );
    expect(payload.audit.before.deploymentSpecYaml).toBe(DEPLOYMENT_YAML);
  });

  test("clearing or replacing localConfig cannot remove protected references without permission", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      authorId: admin.id,
      serverType: "local",
      localConfig: {
        command: "node",
        envFrom: [{ type: "secret", name: "trusted-runtime", prefix: "" }],
      },
    });
    currentUser = editor;
    for (const localConfig of [null, { command: "node" }]) {
      const response = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${catalog.id}`,
        payload: { localConfig },
      });
      expect(response.statusCode, response.body).toBe(403);
    }
    expect(
      (await InternalMcpCatalogModel.findById(catalog.id))?.localConfig
        ?.envFrom?.[0].name,
    ).toBe("trusted-runtime");
  });
  test.for(["read", "edit", "full", "deploy", "wildcard"] as const)(
    "%s grants apply to exactly their YAML scope",
    async (level, { makeInternalMcpCatalog }) => {
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        authorId: admin.id,
        serverType: "local",
        localConfig: { command: "node", arguments: [] },
        deploymentSpecYaml: DEPLOYMENT_YAML,
      });
      const other = await makeInternalMcpCatalog({
        organizationId,
        authorId: admin.id,
        serverType: "local",
        localConfig: { command: "node", arguments: [] },
        deploymentSpecYaml: DEPLOYMENT_YAML,
      });
      const context = {
        organizationId,
        resource: "mcpRegistry" as const,
        scope: level === "wildcard" ? "*" : catalog.id,
      };
      const previous = await ResourcePermissionPolicyModel.find(context);
      const actions =
        level === "read"
          ? resourcePermissionPresets.view.actions
          : level === "edit"
            ? resourcePermissionPresets.edit.actions
            : level === "full"
              ? resourcePermissionPresets.manage.actions
              : DEPLOY_ACTIONS;
      await ResourcePermissionPolicyModel.replace({
        ...context,
        revision: previous?.revision ?? 0,
        grants: [
          ...(previous?.grants ?? []).filter(
            (g) => !(g.subject.type === "user" && g.subject.id === editor.id),
          ),
          { subject: { type: "user", id: editor.id }, actions: [...actions] },
        ],
      });
      currentUser = editor;
      // Full access is not enough: deployment settings need their own action.
      const allowed = level === "deploy" || level === "wildcard";
      for (const target of [catalog, other]) {
        const expected =
          allowed && (target.id === catalog.id || level === "wildcard");
        const preview = await app.inject({
          method: "GET",
          url: `/api/internal_mcp_catalog/${target.id}/deployment-yaml-preview`,
        });
        expect(preview.statusCode, preview.body).toBe(expected ? 200 : 403);
        const validate = await app.inject({
          method: "POST",
          url: "/api/internal_mcp_catalog/validate-deployment-yaml",
          payload: { yaml: DEPLOYMENT_YAML, catalogId: target.id },
        });
        expect(validate.statusCode, validate.body).toBe(expected ? 200 : 403);
        const update = await app.inject({
          method: "PUT",
          url: `/api/internal_mcp_catalog/${target.id}`,
          payload: { deploymentSpecYaml: `${DEPLOYMENT_YAML}# scoped edit\n` },
        });
        expect(update.statusCode, update.body).toBe(expected ? 200 : 403);
        const get = await app.inject({
          method: "GET",
          url: `/api/internal_mcp_catalog/${target.id}`,
        });
        if (get.statusCode === 200)
          expect(get.json().deploymentSpecYaml).toBe(
            expected ? `${DEPLOYMENT_YAML}# scoped edit\n` : null,
          );
        {
          const reset = await app.inject({
            method: "POST",
            url: `/api/internal_mcp_catalog/${target.id}/reset-deployment-yaml`,
          });
          expect(reset.statusCode, reset.body).toBe(expected ? 200 : 403);
        }
      }
      const unscoped = await app.inject({
        method: "POST",
        url: "/api/internal_mcp_catalog/validate-deployment-yaml",
        payload: { yaml: DEPLOYMENT_YAML },
      });
      expect(unscoped.statusCode).toBe(level === "wildcard" ? 200 : 403);
    },
  );
  test.for(["editor", "admin"])(
    "a %s service-account token gets its actual YAML permissions",
    async (role, { makeServiceAccount, makeInternalMcpCatalog }) => {
      const account = await makeServiceAccount(organizationId, { role });
      const token = await ServiceAccountModel.createToken({
        serviceAccountId: account.id,
        organizationId,
        name: "rbac-check",
      });
      vi.mocked(betterAuth.api.getSession).mockResolvedValue({
        response: null,
        headers: new Headers(),
      } as never);
      const catalog = await makeInternalMcpCatalog({
        organizationId,
        authorId: admin.id,
        serverType: "local",
        deploymentSpecYaml: DEPLOYMENT_YAML,
        localConfig: { command: "node", arguments: [] },
      });
      const headers = { authorization: token.token };
      const preview = await app.inject({
        method: "GET",
        url: `/api/internal_mcp_catalog/${catalog.id}/deployment-yaml-preview`,
        headers,
      });
      expect(preview.statusCode, preview.body).toBe(
        role === "admin" ? 200 : 403,
      );
      const write = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${catalog.id}`,
        headers,
        payload: { deploymentSpecYaml: `${DEPLOYMENT_YAML}\n` },
      });
      expect(write.statusCode, write.body).toBe(role === "admin" ? 200 : 403);
      expect(
        (await InternalMcpCatalogModel.findById(catalog.id))
          ?.deploymentSpecYaml,
      ).toBe(role === "admin" ? `${DEPLOYMENT_YAML}\n` : DEPLOYMENT_YAML);
    },
  );
  test("Full access composed across roles still needs the deployment action", async ({
    makeUser,
    makeMember,
    makeCustomRole,
    makeInternalMcpCatalog,
  }) => {
    const role = await makeCustomRole(organizationId, {
      permission: { mcpRegistry: ["read", "update"] },
    });
    const user = await makeUser();
    await makeMember(user.id, organizationId, { role: `editor,${role.role}` });
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      authorId: admin.id,
      serverType: "local",
      localConfig: { command: "node", arguments: [] },
    });
    const previous = await ResourcePermissionPolicyModel.find({
      organizationId,
      resource: "mcpRegistry",
      scope: catalog.id,
    });
    await ResourcePermissionPolicyModel.replace({
      organizationId,
      resource: "mcpRegistry",
      scope: catalog.id,
      revision: previous?.revision ?? 0,
      grants: [
        {
          subject: { type: "role", id: "editor" },
          actions: ["read", "use", "update"],
        },
        {
          subject: { type: "role", id: role.id },
          actions: ["delete", "manage-permissions"],
        },
      ],
    });
    currentUser = user;
    const denied = await app.inject({
      method: "PUT",
      url: `/api/internal_mcp_catalog/${catalog.id}`,
      payload: { deploymentSpecYaml: DEPLOYMENT_YAML },
    });
    expect(denied.statusCode, denied.body).toBe(403);

    const composed = await ResourcePermissionPolicyModel.find({
      organizationId,
      resource: "mcpRegistry",
      scope: catalog.id,
    });
    await ResourcePermissionPolicyModel.replace({
      organizationId,
      resource: "mcpRegistry",
      scope: catalog.id,
      revision: composed?.revision ?? 0,
      grants: [
        ...(composed?.grants ?? []).filter(
          (grant) => grant.subject.id !== role.id,
        ),
        {
          subject: { type: "role", id: role.id },
          actions: [...DEPLOY_ACTIONS],
        },
      ],
    });
    const allowed = await app.inject({
      method: "PUT",
      url: `/api/internal_mcp_catalog/${catalog.id}`,
      payload: { deploymentSpecYaml: DEPLOYMENT_YAML },
    });
    expect(allowed.statusCode, allowed.body).toBe(200);
  });
  test("a scoped service-account deployment grant does not reach another entry", async ({
    makeServiceAccount,
    makeInternalMcpCatalog,
  }) => {
    const account = await makeServiceAccount(organizationId, {
      role: "editor",
    });
    const token = await ServiceAccountModel.createToken({
      serviceAccountId: account.id,
      organizationId,
      name: "scoped-check",
    });
    vi.mocked(betterAuth.api.getSession).mockResolvedValue({
      response: null,
      headers: new Headers(),
    } as never);
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      authorId: admin.id,
      serverType: "local",
      localConfig: { command: "node", arguments: [] },
    });
    const other = await makeInternalMcpCatalog({
      organizationId,
      authorId: admin.id,
      serverType: "local",
      localConfig: { command: "node", arguments: [] },
    });
    const previous = await ResourcePermissionPolicyModel.find({
      organizationId,
      resource: "mcpRegistry",
      scope: catalog.id,
    });
    await ResourcePermissionPolicyModel.replace({
      organizationId,
      resource: "mcpRegistry",
      scope: catalog.id,
      revision: previous?.revision ?? 0,
      grants: [
        ...(previous?.grants ?? []),
        {
          subject: { type: "serviceAccount", id: account.id },
          actions: [...DEPLOY_ACTIONS],
        },
      ],
    });
    for (const target of [catalog, other]) {
      const response = await app.inject({
        method: "PUT",
        url: `/api/internal_mcp_catalog/${target.id}`,
        headers: { authorization: token.token },
        payload: { deploymentSpecYaml: DEPLOYMENT_YAML },
      });
      expect(response.statusCode, response.body).toBe(
        target.id === catalog.id ? 200 : 403,
      );
    }
  });

  test("typed routes redact the field only where their response schema can carry it", async () => {
    const resolve = vi.spyOn(ResourcePermissions, "resolve");
    // Every response map carries the shared error schemas, whose 403 has open
    // `details`, as real routes do.
    const route = (url: string, response: z.ZodType) =>
      app.get(
        url,
        {
          schema: {
            operationId: RouteId.GetInternalMcpCatalog,
            response: constructResponseSchema(response),
          },
        },
        async () => ({
          items: [{ name: "entry", deploymentSpecYaml: DEPLOYMENT_YAML }],
        }),
      );
    route(
      "/api/typed-catalog-fixture",
      z.object({
        items: z.array(
          z.object({
            name: z.string(),
            deploymentSpecYaml: z.string().nullable(),
          }),
        ),
      }),
    );
    route(
      "/api/audit-snapshot-fixture",
      z.object({ items: z.array(z.record(z.string(), z.unknown())) }),
    );
    route(
      "/api/typed-list-fixture",
      z.object({ items: z.array(z.object({ name: z.string() })) }),
    );
    // A status the route declares no schema for is sent as is, so it walks.
    app.get(
      "/api/undeclared-status-fixture",
      {
        schema: {
          operationId: RouteId.GetInternalMcpCatalog,
          response: { 200: z.object({ name: z.string() }) },
        },
      },
      async (_request, reply: FastifyReply) =>
        reply
          .code(202)
          .send({ name: "entry", deploymentSpecYaml: DEPLOYMENT_YAML }),
    );
    currentUser = editor;

    for (const url of [
      "/api/typed-catalog-fixture",
      "/api/audit-snapshot-fixture",
    ]) {
      const response = await app.inject(url);
      expect(response.statusCode, response.body).toBe(200);
      expect(response.json().items[0].deploymentSpecYaml).toBeNull();
    }

    resolve.mockClear();
    const list = await app.inject("/api/typed-list-fixture");
    expect(list.statusCode, list.body).toBe(200);
    // Nothing to redact: the schema drops the field, so no grant is checked,
    // although the route's shared 403 schema has open error details.
    expect(list.json()).toEqual({ items: [{ name: "entry" }] });
    expect(resolve).not.toHaveBeenCalled();

    const undeclared = await app.inject("/api/undeclared-status-fixture");
    expect(undeclared.statusCode, undeclared.body).toBe(202);
    expect(undeclared.json().deploymentSpecYaml).toBeNull();
  });

  test("nested responses check each catalog id rather than treating one grant as global", async ({
    makeInternalMcpCatalog,
  }) => {
    const catalog = await makeInternalMcpCatalog({
      organizationId,
      authorId: admin.id,
      serverType: "local",
    });
    const other = await makeInternalMcpCatalog({
      organizationId,
      authorId: admin.id,
      serverType: "local",
    });
    const previous = await ResourcePermissionPolicyModel.find({
      organizationId,
      resource: "mcpRegistry",
      scope: catalog.id,
    });
    await ResourcePermissionPolicyModel.replace({
      organizationId,
      resource: "mcpRegistry",
      scope: catalog.id,
      revision: previous?.revision ?? 0,
      grants: [
        ...(previous?.grants ?? []),
        {
          subject: { type: "user", id: editor.id },
          actions: [...DEPLOY_ACTIONS],
        },
      ],
    });
    app.get(
      "/api/scoped-response-fixture",
      { schema: { operationId: RouteId.GetInternalMcpCatalog } },
      async () => ({
        installations: [
          { catalog: { id: catalog.id, deploymentSpecYaml: DEPLOYMENT_YAML } },
          { catalog: { id: other.id, deploymentSpecYaml: DEPLOYMENT_YAML } },
        ],
      }),
    );
    currentUser = editor;
    const response = await app.inject("/api/scoped-response-fixture");
    expect(response.statusCode).toBe(200);
    expect(
      response
        .json()
        .installations.map(
          (install: { catalog: { deploymentSpecYaml: string | null } }) =>
            install.catalog.deploymentSpecYaml,
        ),
    ).toEqual([DEPLOYMENT_YAML, null]);
  });
});
