import type { RouteId } from "@archestra/shared";
import { requiredEndpointPermissionsMap } from "@archestra/shared/access-control";
import { type Mock, vi } from "vitest";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import AuditLogModel from "@/models/audit-log";
import OrganizationModel from "@/models/organization";
import { afterEach, describe, expect, test } from "@/test";
import { ApiError, type User } from "@/types";

// Mirrors the harness in mcp-preset-entry.validation-regex.test.ts: the route
// plugin is registered on its own, with `user`/`organizationId` injected via an
// onRequest hook and `hasPermission` mocked. To exercise the real route ->
// permission map wiring (and a genuine 403 for a non-permitted member), the hook
// replicates the middleware's authorization gate using the actual
// requiredEndpointPermissionsMap.
vi.mock("@/auth");

// Keep the K8s runtime ENABLED but stub the actual cluster calls, so the route
// exercises its real namespace-validation branch without depending on whether
// the machine running the test has a reachable kubeconfig (it does locally, not
// in CI). validateNamespace resolves → the namespace is treated as valid.
vi.mock("@/k8s/mcp-server-runtime/manager", () => ({
  default: {
    isEnabled: true,
    validateNamespace: vi.fn().mockResolvedValue(undefined),
    getOrLoadDeployment: vi.fn().mockResolvedValue(undefined),
    restartServer: vi.fn().mockResolvedValue(undefined),
    reinstallSharedDeployment: vi.fn().mockResolvedValue(undefined),
  },
}));

import { hasPermission } from "@/auth";
import mcpServerRuntimeManager from "@/k8s/mcp-server-runtime/manager";
import { EnvironmentModel, InternalMcpCatalogModel } from "@/models";

const mockHasPermission = hasPermission as Mock;

async function buildApp(user: User, organizationId: string) {
  const app = createFastifyInstance();
  app.addHook("onRequest", async (request) => {
    (request as typeof request & { user: unknown }).user = user;
    (request as typeof request & { organizationId: string }).organizationId =
      organizationId;

    const routeId = request.routeOptions.schema?.operationId as
      | RouteId
      | undefined;
    const requiredPermissions = routeId
      ? requiredEndpointPermissionsMap[routeId]
      : undefined;
    if (requiredPermissions && Object.keys(requiredPermissions).length > 0) {
      const result = await hasPermission(requiredPermissions, request.headers);
      if (!result.success) {
        throw new ApiError(403, "Forbidden");
      }
    }
  });
  registerAuditLogHook(app);

  const { default: environmentRoutes } = await import("./environment");
  await app.register(environmentRoutes);
  return app;
}

async function settleAuditWrites() {
  await new Promise((resolve) => setTimeout(resolve, 50));
}

async function getAuditRows(organizationId: string) {
  const { data } = await AuditLogModel.findPaginated({
    organizationId,
    resourceType: "environment",
    sortDirection: "asc",
    limit: 50,
    offset: 0,
  });
  return data;
}

describe("environment routes", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (app) await app.close();
  });

  test("admin can create, list, update, and delete an environment", async ({
    makeUser,
    makeOrganization,
  }) => {
    vi.clearAllMocks();
    mockHasPermission.mockResolvedValue({ success: true, error: null });
    const user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    app = await buildApp(user, organizationId);

    const created = await app.inject({
      method: "POST",
      url: "/api/environments",
      payload: { name: "Production", namespace: "prod" },
    });
    expect(created.statusCode).toBe(200);
    const env = created.json();
    expect(env.name).toBe("Production");
    expect(env.namespace).toBe("prod");

    const list = await app.inject({
      method: "GET",
      url: "/api/environments",
    });
    expect(list.statusCode).toBe(200);
    expect(list.json().environments).toHaveLength(1);
    expect(list.json().environments[0].assignedCatalogCount).toBe(0);
    expect(list.json().defaultAssignedCatalogCount).toBe(0);

    const updated = await app.inject({
      method: "PATCH",
      url: `/api/environments/${env.id}`,
      payload: { name: "Production EU", namespace: "prod-eu" },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().namespace).toBe("prod-eu");
    expect(updated.json().name).toBe("Production EU");

    const deleted = await app.inject({
      method: "DELETE",
      url: `/api/environments/${env.id}`,
    });
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json().success).toBe(true);

    await settleAuditWrites();
    const auditRows = await getAuditRows(organizationId);
    expect(auditRows).toHaveLength(3);
    expect(auditRows.map((row) => row.action)).toEqual([
      "environment.created",
      "environment.updated",
      "environment.deleted",
    ]);
    expect(auditRows.map((row) => row.resourceId)).toEqual([
      env.id,
      env.id,
      env.id,
    ]);
    expect(auditRows.every((row) => row.outcome === "success")).toBe(true);
    expect(auditRows[0].before).toBeNull();
    expect(auditRows[0].after).toMatchObject({
      id: env.id,
      name: "Production",
      namespace: "prod",
    });
    expect(auditRows[1].before).toMatchObject({
      id: env.id,
      name: "Production",
      namespace: "prod",
    });
    expect(auditRows[1].after).toMatchObject({
      id: env.id,
      name: "Production EU",
      namespace: "prod-eu",
    });
    expect(auditRows[2].before).toMatchObject({
      id: env.id,
      name: "Production EU",
      namespace: "prod-eu",
    });
    expect(auditRows[2].after).toBeNull();
  });

  test("updates and clears labels without changing environment fields and audits both changes", async ({
    makeUser,
    makeOrganization,
  }) => {
    vi.clearAllMocks();
    mockHasPermission.mockResolvedValue({ success: true, error: null });
    const user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    app = await buildApp(user, organizationId);

    const created = await app.inject({
      method: "POST",
      url: "/api/environments",
      payload: { name: "Label test", description: "Keep this description" },
    });
    expect(created.statusCode).toBe(200);
    const environment = created.json();
    const labels = [{ key: "region", value: "west" }];

    for (const nextLabels of [labels, []]) {
      const updated = await app.inject({
        method: "PATCH",
        url: `/api/environments/${environment.id}`,
        payload: { labels: nextLabels },
      });
      expect(updated.statusCode).toBe(200);
      expect(updated.json()).toMatchObject({
        name: environment.name,
        description: environment.description,
      });
      const list = await app.inject({
        method: "GET",
        url: "/api/environments",
      });
      expect(list.statusCode).toBe(200);
      const saved = list.json().environments[0];
      expect(saved.labels).toHaveLength(nextLabels.length);
      expect(saved.labels).toMatchObject(nextLabels);
    }

    await settleAuditWrites();
    const updates = (await getAuditRows(organizationId)).filter(
      (row) => row.action === "environment.updated",
    );
    expect(updates).toHaveLength(2);
    expect(updates[0]).toMatchObject({
      resourceId: environment.id,
      outcome: "success",
      before: { labels: [] },
      after: { labels },
    });
    expect(updates[1]).toMatchObject({
      resourceId: environment.id,
      outcome: "success",
      before: { labels },
      after: { labels: [] },
    });
  });

  test("empty updates preserve the row and cannot access another organization's environment", async ({
    makeUser,
    makeOrganization,
  }) => {
    vi.clearAllMocks();
    mockHasPermission.mockResolvedValue({ success: true, error: null });
    const user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    app = await buildApp(user, organizationId);
    const environment = await EnvironmentModel.create({
      organizationId,
      name: "Unchanged environment",
    });

    const unchanged = await app.inject({
      method: "PATCH",
      url: `/api/environments/${environment.id}`,
      payload: {},
    });
    expect(unchanged.statusCode).toBe(200);
    expect(unchanged.json()).toMatchObject({
      id: environment.id,
      name: environment.name,
      updatedAt: environment.updatedAt.toISOString(),
    });

    const otherOrganization = await makeOrganization();
    const otherEnvironment = await EnvironmentModel.create({
      organizationId: otherOrganization.id,
      name: "Other environment",
    });
    for (const id of [otherEnvironment.id, crypto.randomUUID()]) {
      for (const payload of [
        {},
        { labels: [{ key: "region", value: "west" }] },
      ]) {
        const response = await app.inject({
          method: "PATCH",
          url: `/api/environments/${id}`,
          payload,
        });
        expect(response.statusCode).toBe(404);
      }
    }
    expect(
      await EnvironmentModel.findByIdForAudit(
        otherEnvironment.id,
        organizationId,
      ),
    ).toBeNull();
  });

  test("persists, updates, and clears a validation regex; rejects an invalid one", async ({
    makeUser,
    makeOrganization,
  }) => {
    vi.clearAllMocks();
    mockHasPermission.mockResolvedValue({ success: true, error: null });
    const user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    app = await buildApp(user, organizationId);

    const created = await app.inject({
      method: "POST",
      url: "/api/environments",
      payload: { name: "Staging", validationRegex: "^(?!.*prod).*$" },
    });
    expect(created.statusCode).toBe(200);
    const env = created.json();
    expect(env.validationRegex).toBe("^(?!.*prod).*$");

    const cleared = await app.inject({
      method: "PATCH",
      url: `/api/environments/${env.id}`,
      payload: { validationRegex: null },
    });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().validationRegex).toBeNull();

    const invalid = await app.inject({
      method: "POST",
      url: "/api/environments",
      payload: { name: "Broken", validationRegex: "([unclosed" },
    });
    expect(invalid.statusCode).toBe(400);
  });

  test("can create and update an environment network egress policy", async ({
    makeUser,
    makeOrganization,
  }) => {
    vi.clearAllMocks();
    mockHasPermission.mockResolvedValue({ success: true, error: null });
    const user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    app = await buildApp(user, organizationId);
    const policy = {
      egressMode: "restricted",
      domainPreset: "package_managers",
      allowedDomains: ["registry.npmjs.org"],
      allowedCidrs: ["203.0.113.0/24"],
    };

    const created = await app.inject({
      method: "POST",
      url: "/api/environments",
      payload: { name: "Sandbox", networkPolicy: policy },
    });
    expect(created.statusCode).toBe(200);
    expect(created.json().networkPolicy).toEqual(policy);

    const publicWithPrivateException = {
      egressMode: "unrestricted",
      domainPreset: "none",
      allowedDomains: [],
      allowedCidrs: ["10.20.0.0/16"],
    };
    const madePublic = await app.inject({
      method: "PATCH",
      url: `/api/environments/${created.json().id}`,
      payload: { networkPolicy: publicWithPrivateException },
    });
    expect(madePublic.statusCode).toBe(200);
    expect(madePublic.json().networkPolicy).toEqual(publicWithPrivateException);

    const updated = await app.inject({
      method: "PATCH",
      url: `/api/environments/${created.json().id}`,
      payload: { networkPolicy: null },
    });
    expect(updated.statusCode).toBe(200);
    expect(updated.json().networkPolicy).toBeNull();
  });

  test("a refused egress allowlist names the entry that is wrong", async ({
    makeUser,
    makeOrganization,
  }) => {
    vi.clearAllMocks();
    mockHasPermission.mockResolvedValue({ success: true, error: null });
    const user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    app = await buildApp(user, organizationId);
    const create = (networkPolicy: Record<string, unknown>) =>
      app.inject({
        method: "POST",
        url: "/api/environments",
        payload: { name: "Sandbox", networkPolicy },
      });

    const badCidrs = await create({
      egressMode: "restricted",
      allowedCidrs: ["203.0.113.0/24", "not-a-cidr", "999.1.1.1/33"],
    });
    expect(badCidrs.statusCode).toBe(400);
    expect(badCidrs.json().error.message).toBe(
      '"not-a-cidr" is not a CIDR range. Use one such as 203.0.113.0/24 or 2001:db8::/32. "999.1.1.1/33" is not a CIDR range. Use one such as 203.0.113.0/24 or 2001:db8::/32.',
    );

    const repeatedCidr = await create({
      egressMode: "restricted",
      allowedCidrs: ["10.0.0.0/8", " 10.0.0.0/8 "],
    });
    expect(repeatedCidr.statusCode).toBe(400);
    expect(repeatedCidr.json().error.message).toBe(
      '"10.0.0.0/8" is listed more than once.',
    );

    const repeatedIpv6 = await create({
      egressMode: "restricted",
      allowedCidrs: ["2001:DB8::/32", "2001:db8::/32"],
    });
    expect(repeatedIpv6.statusCode).toBe(400);
    expect(repeatedIpv6.json().error.message).toBe(
      '"2001:db8::/32" is listed more than once.',
    );

    const badDomain = await create({
      egressMode: "restricted",
      allowedDomains: ["https://api.example.com"],
    });
    expect(badDomain.statusCode).toBe(400);
    expect(badDomain.json().error.message).toBe(
      '"https://api.example.com" is not a domain. Use one such as api.example.com or *.example.com.',
    );

    const repeatedDomain = await create({
      egressMode: "restricted",
      allowedDomains: ["API.example.com", "api.example.com"],
    });
    expect(repeatedDomain.statusCode).toBe(400);
    expect(repeatedDomain.json().error.message).toBe(
      '"api.example.com" is listed more than once.',
    );
  });

  test("reconciles assigned MCP deployments when network policy changes", async ({
    makeUser,
    makeOrganization,
    makeMcpServer,
  }) => {
    vi.clearAllMocks();
    mockHasPermission.mockResolvedValue({ success: true, error: null });
    const user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    app = await buildApp(user, organizationId);
    const initialPolicy = {
      egressMode: "restricted",
      domainPreset: "package_managers",
      allowedDomains: ["registry.npmjs.org"],
      allowedCidrs: [],
    };
    const updatedPolicy = {
      ...initialPolicy,
      allowedDomains: ["registry.npmjs.org", "browser-target.example.com"],
    };
    const environment = await app.inject({
      method: "POST",
      url: "/api/environments",
      payload: { name: "Browser", networkPolicy: initialPolicy },
    });
    expect(environment.statusCode).toBe(200);
    const singleTenantCatalog = await InternalMcpCatalogModel.create(
      {
        name: "single-tenant-browser",
        serverType: "local",
        multitenant: false,
        environmentId: environment.json().id,
        localConfig: { command: "node", arguments: ["server.js"] },
        scope: "org",
      },
      { organizationId },
    );
    const sharedCatalog = await InternalMcpCatalogModel.create(
      {
        name: "shared-browser",
        serverType: "local",
        multitenant: true,
        environmentId: environment.json().id,
        localConfig: { command: "node", arguments: ["server.js"] },
        scope: "org",
      },
      { organizationId },
    );
    const server = await makeMcpServer({ catalogId: singleTenantCatalog.id });
    await makeMcpServer({ catalogId: sharedCatalog.id });

    const updated = await app.inject({
      method: "PATCH",
      url: `/api/environments/${environment.json().id}`,
      payload: { networkPolicy: updatedPolicy },
    });

    expect(updated.statusCode).toBe(200);
    expect(updated.json().networkPolicy).toEqual(updatedPolicy);
    expect(mcpServerRuntimeManager.restartServer).toHaveBeenCalledWith(
      server.id,
    );
    expect(
      mcpServerRuntimeManager.reinstallSharedDeployment,
    ).toHaveBeenCalledWith(sharedCatalog.id, { awaitReady: false });
    expect(mcpServerRuntimeManager.getOrLoadDeployment).not.toHaveBeenCalled();
  });

  test("member without environment:create is forbidden from creating", async ({
    makeUser,
    makeOrganization,
  }) => {
    vi.clearAllMocks();
    mockHasPermission.mockResolvedValue({
      success: false,
      error: new Error("Forbidden"),
    });
    const user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    app = await buildApp(user, organizationId);

    const res = await app.inject({
      method: "POST",
      url: "/api/environments",
      payload: { name: "Nope" },
    });
    expect(res.statusCode).toBe(403);
  });

  test("duplicate name returns 409", async ({ makeUser, makeOrganization }) => {
    vi.clearAllMocks();
    mockHasPermission.mockResolvedValue({ success: true, error: null });
    const user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    app = await buildApp(user, organizationId);

    const payload = { name: "Staging" };
    const first = await app.inject({
      method: "POST",
      url: "/api/environments",
      payload,
    });
    expect(first.statusCode).toBe(200);
    const second = await app.inject({
      method: "POST",
      url: "/api/environments",
      payload,
    });
    expect(second.statusCode).toBe(409);

    // Case and spacing do not make a new name, on create or on rename.
    const caseOnly = await app.inject({
      method: "POST",
      url: "/api/environments",
      payload: { name: " STAGING " },
    });
    expect(caseOnly.statusCode).toBe(409);
    const other = await app.inject({
      method: "POST",
      url: "/api/environments",
      payload: { name: "Production" },
    });
    const renamed = await app.inject({
      method: "PATCH",
      url: `/api/environments/${other.json().id}`,
      payload: { name: "staging" },
    });
    expect(renamed.statusCode).toBe(409);
    expect(renamed.json().error.message).toBe(
      "An environment with this name already exists.",
    );
    // An environment may change the case of its own name.
    const recased = await app.inject({
      method: "PATCH",
      url: `/api/environments/${other.json().id}`,
      payload: { name: "PRODUCTION" },
    });
    expect(recased.statusCode, recased.body).toBe(200);
  });

  test("the built-in Default environment's name is taken, under its own name or the one it was given", async ({
    makeUser,
    makeOrganization,
  }) => {
    vi.clearAllMocks();
    mockHasPermission.mockResolvedValue({ success: true, error: null });
    const user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    app = await buildApp(user, organizationId);
    const create = (name: string) =>
      app.inject({
        method: "POST",
        url: "/api/environments",
        payload: { name },
      });

    expect((await create("default")).statusCode).toBe(409);

    await OrganizationModel.patch(organizationId, {
      defaultEnvironmentName: "Primary",
    });
    expect((await create("PRIMARY")).statusCode).toBe(409);
    // The built-in label is free once the Default environment has another name.
    expect((await create("Default")).statusCode).toBe(200);
  });
});
