import type { RouteId } from "@archestra/shared";
import { requiredEndpointPermissionsMap } from "@archestra/shared/access-control";
import { type Mock, vi } from "vitest";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import OrganizationModel from "@/models/organization";
import { afterEach, describe, expect, test } from "@/test";
import { ApiError, type User } from "@/types";

// Mirrors the harness in environment.test.ts: the route plugin is registered on
// its own, with `user`/`organizationId` injected via an onRequest hook and
// `hasPermission` mocked. To exercise the real route -> permission map wiring
// (and a genuine 403 for a non-permitted member), the hook replicates the
// middleware's authorization gate using the actual requiredEndpointPermissionsMap.
vi.mock("@/auth");

vi.mock("@/k8s/mcp-server-runtime/manager", () => ({
  default: {
    isEnabled: true,
    restartServer: vi.fn().mockResolvedValue(undefined),
    reinstallSharedDeployment: vi.fn().mockResolvedValue(undefined),
    validateNamespace: vi.fn().mockResolvedValue(undefined),
    getOrLoadDeployment: vi.fn().mockResolvedValue(undefined),
  },
}));

import { hasPermission } from "@/auth";
import { daggerEnvironmentRuntimeManager } from "@/k8s/dagger-environment-runtime/manager";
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

  const { default: organizationRoutes } = await import("./organization");
  await app.register(organizationRoutes);
  return app;
}

describe("PATCH /api/organization/default-environment", () => {
  let app: FastifyInstanceWithZod;
  let organizationId: string;

  afterEach(async () => {
    vi.restoreAllMocks();
    if (app) await app.close();
  });

  test("admin can set both name and namespace", async ({
    makeUser,
    makeOrganization,
  }) => {
    vi.clearAllMocks();
    mockHasPermission.mockResolvedValue({ success: true, error: null });
    const user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    app = await buildApp(user, organizationId);

    const res = await app.inject({
      method: "PATCH",
      url: "/api/organization/default-environment",
      payload: {
        name: "Primary",
        description: "Primary deployment target",
        namespace: "primary-ns",
      },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().defaultEnvironmentName).toBe("Primary");
    expect(res.json().defaultEnvironmentDescription).toBe(
      "Primary deployment target",
    );
    expect(res.json().defaultEnvironmentNamespace).toBe("primary-ns");

    // Re-fetch the org to confirm all fields persisted.
    const reloaded = await OrganizationModel.getById(organizationId);
    expect(reloaded?.defaultEnvironmentName).toBe("Primary");
    expect(reloaded?.defaultEnvironmentDescription).toBe(
      "Primary deployment target",
    );
    expect(reloaded?.defaultEnvironmentNamespace).toBe("primary-ns");
  });

  test("refuses to rename the Default environment onto another environment's name, and keeps a stored duplicate editable", async ({
    makeUser,
    makeOrganization,
  }) => {
    vi.clearAllMocks();
    mockHasPermission.mockResolvedValue({ success: true, error: null });
    const user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    app = await buildApp(user, organizationId);
    await EnvironmentModel.create({ organizationId, name: "Staging" });
    const rename = (payload: Record<string, unknown>) =>
      app.inject({
        method: "PATCH",
        url: "/api/organization/default-environment",
        payload,
      });

    const taken = await rename({ name: " staging " });
    expect(taken.statusCode).toBe(409);
    expect(taken.json().error.message).toBe(
      "An environment with this name already exists.",
    );
    expect(
      (await OrganizationModel.getById(organizationId))?.defaultEnvironmentName,
    ).toBeNull();

    // Saved before the rule: the Default environment shares a name.
    await OrganizationModel.patch(organizationId, {
      defaultEnvironmentName: "Staging",
    });
    const unchanged = await rename({
      name: "Staging",
      description: "Edited without a rename",
    });
    expect(unchanged.statusCode, unchanged.body).toBe(200);

    // Resetting to the built-in label is a rename too.
    await EnvironmentModel.create({ organizationId, name: "default" });
    expect((await rename({ name: null })).statusCode).toBe(409);
  });

  // The Default environment's name is a column of the organization, so no
  // index holds it apart from the other environments. An environment created
  // between this request's check and its write must still be seen.
  test("refuses a name an environment took after the first check", async ({
    makeUser,
    makeOrganization,
  }) => {
    vi.clearAllMocks();
    mockHasPermission.mockResolvedValue({ success: true, error: null });
    const user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    app = await buildApp(user, organizationId);
    await EnvironmentModel.create({ organizationId, name: "Staging" });
    // The first check runs as if "Staging" had not been committed yet.
    vi.spyOn(EnvironmentModel, "listNames").mockResolvedValueOnce([]);

    const response = await app.inject({
      method: "PATCH",
      url: "/api/organization/default-environment",
      payload: { name: "staging" },
    });

    expect(response.statusCode, response.body).toBe(409);
    expect(response.json().error.message).toBe(
      "An environment with this name already exists.",
    );
    expect(
      (await OrganizationModel.getById(organizationId))?.defaultEnvironmentName,
    ).toBeNull();
  });

  test("rejects a namespace that is not a valid Kubernetes namespace", async ({
    makeUser,
    makeOrganization,
  }) => {
    vi.clearAllMocks();
    mockHasPermission.mockResolvedValue({ success: true, error: null });
    const user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    app = await buildApp(user, organizationId);

    // The namespace becomes the code-managed engine's namespace + kube-pod://
    // target, so an invalid value (uppercase, dots, >63 chars) must be rejected
    // at write time — not persisted and later breaking every sandbox run.
    for (const namespace of ["Team-A", "a.b.example.com", "x".repeat(64)]) {
      const res = await app.inject({
        method: "PATCH",
        url: "/api/organization/default-environment",
        payload: { namespace },
      });
      expect(res.statusCode).toBe(400);
    }

    // The bad values did not persist.
    const reloaded = await OrganizationModel.getById(organizationId);
    expect(reloaded?.defaultEnvironmentNamespace).toBeNull();
  });

  test("omitting a field leaves it unchanged", async ({
    makeUser,
    makeOrganization,
  }) => {
    vi.clearAllMocks();
    mockHasPermission.mockResolvedValue({ success: true, error: null });
    const user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    app = await buildApp(user, organizationId);

    // Seed both fields.
    const setBoth = await app.inject({
      method: "PATCH",
      url: "/api/organization/default-environment",
      payload: { name: "Primary", namespace: "primary-ns" },
    });
    expect(setBoth.statusCode).toBe(200);

    // PATCH only name; namespace must be preserved.
    const updateName = await app.inject({
      method: "PATCH",
      url: "/api/organization/default-environment",
      payload: { name: "Renamed" },
    });
    expect(updateName.statusCode).toBe(200);
    expect(updateName.json().defaultEnvironmentName).toBe("Renamed");
    expect(updateName.json().defaultEnvironmentNamespace).toBe("primary-ns");

    // PATCH only namespace; name must be preserved.
    const updateNamespace = await app.inject({
      method: "PATCH",
      url: "/api/organization/default-environment",
      payload: { namespace: "renamed-ns" },
    });
    expect(updateNamespace.statusCode).toBe(200);
    expect(updateNamespace.json().defaultEnvironmentName).toBe("Renamed");
    expect(updateNamespace.json().defaultEnvironmentNamespace).toBe(
      "renamed-ns",
    );
  });

  test("persists description and leaves it unchanged when omitted", async ({
    makeUser,
    makeOrganization,
  }) => {
    vi.clearAllMocks();
    mockHasPermission.mockResolvedValue({ success: true, error: null });
    const user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    app = await buildApp(user, organizationId);

    // Set the description.
    const setDescription = await app.inject({
      method: "PATCH",
      url: "/api/organization/default-environment",
      payload: { description: "Default target" },
    });
    expect(setDescription.statusCode).toBe(200);
    expect(setDescription.json().defaultEnvironmentDescription).toBe(
      "Default target",
    );

    // PATCH only name; description must be preserved.
    const updateName = await app.inject({
      method: "PATCH",
      url: "/api/organization/default-environment",
      payload: { name: "Renamed" },
    });
    expect(updateName.statusCode).toBe(200);
    expect(updateName.json().defaultEnvironmentName).toBe("Renamed");
    expect(updateName.json().defaultEnvironmentDescription).toBe(
      "Default target",
    );

    // Explicit null clears it.
    const clearDescription = await app.inject({
      method: "PATCH",
      url: "/api/organization/default-environment",
      payload: { description: null },
    });
    expect(clearDescription.statusCode).toBe(200);
    expect(clearDescription.json().defaultEnvironmentDescription).toBeNull();
  });

  test("explicit null clears a field", async ({
    makeUser,
    makeOrganization,
  }) => {
    vi.clearAllMocks();
    mockHasPermission.mockResolvedValue({ success: true, error: null });
    const user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    app = await buildApp(user, organizationId);

    await app.inject({
      method: "PATCH",
      url: "/api/organization/default-environment",
      payload: { name: "Primary", namespace: "primary-ns" },
    });

    const res = await app.inject({
      method: "PATCH",
      url: "/api/organization/default-environment",
      payload: { namespace: null },
    });
    expect(res.statusCode).toBe(200);
    expect(res.json().defaultEnvironmentName).toBe("Primary");
    expect(res.json().defaultEnvironmentNamespace).toBeNull();
  });

  test("refuses the retired restricted field", async ({
    makeUser,
    makeOrganization,
  }) => {
    vi.clearAllMocks();
    mockHasPermission.mockResolvedValue({ success: true, error: null });
    const user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    app = await buildApp(user, organizationId);

    // The Default environment is open to all now; a client that still asks to
    // restrict it must hear that it did not happen.
    const response = await app.inject({
      method: "PATCH",
      url: "/api/organization/default-environment",
      payload: { restricted: true },
    });
    expect(response.statusCode).toBe(400);
    expect(response.body).toContain("This field is retired");
  });

  test("can set and clear the default environment network policy", async ({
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

    const setPolicy = await app.inject({
      method: "PATCH",
      url: "/api/organization/default-environment",
      payload: { networkPolicy: policy },
    });
    expect(setPolicy.statusCode).toBe(200);
    expect(setPolicy.json().defaultNetworkPolicy).toEqual(policy);

    const clearPolicy = await app.inject({
      method: "PATCH",
      url: "/api/organization/default-environment",
      payload: { networkPolicy: null },
    });
    expect(clearPolicy.statusCode).toBe(200);
    expect(clearPolicy.json().defaultNetworkPolicy).toBeNull();
  });

  test("reconciles default-environment MCP deployments when network policy changes", async ({
    makeUser,
    makeOrganization,
    makeMcpServer,
  }) => {
    vi.clearAllMocks();
    mockHasPermission.mockResolvedValue({ success: true, error: null });
    const user = await makeUser();
    const organization = await makeOrganization();
    await OrganizationModel.patch(organization.id, {
      defaultNetworkPolicy: {
        egressMode: "restricted",
        domainPreset: "package_managers",
        allowedDomains: ["registry.npmjs.org"],
        allowedCidrs: [],
      },
    });
    organizationId = organization.id;
    app = await buildApp(user, organizationId);
    const singleTenantCatalog = await InternalMcpCatalogModel.create(
      {
        name: "default-single-tenant-browser",
        serverType: "local",
        multitenant: false,
        environmentId: null,
        localConfig: { command: "node", arguments: ["server.js"] },
        scope: "org",
      },
      { organizationId },
    );
    const sharedCatalog = await InternalMcpCatalogModel.create(
      {
        name: "default-shared-browser",
        serverType: "local",
        multitenant: true,
        environmentId: null,
        localConfig: { command: "node", arguments: ["server.js"] },
        scope: "org",
      },
      { organizationId },
    );
    const server = await makeMcpServer({ catalogId: singleTenantCatalog.id });
    await makeMcpServer({ catalogId: sharedCatalog.id });
    const policy = {
      egressMode: "restricted",
      domainPreset: "package_managers",
      allowedDomains: ["registry.npmjs.org", "browser-target.example.com"],
      allowedCidrs: [],
    };

    const response = await app.inject({
      method: "PATCH",
      url: "/api/organization/default-environment",
      payload: { networkPolicy: policy },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().defaultNetworkPolicy).toEqual(policy);
    expect(mcpServerRuntimeManager.restartServer).toHaveBeenCalledWith(
      server.id,
    );
    expect(
      mcpServerRuntimeManager.reinstallSharedDeployment,
    ).toHaveBeenCalledWith(sharedCatalog.id, { awaitReady: false });
  });

  test("reconciles default-environment MCP deployments when the namespace changes", async ({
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
    const singleTenantCatalog = await InternalMcpCatalogModel.create(
      {
        name: "default-ns-single-tenant",
        serverType: "local",
        multitenant: false,
        environmentId: null,
        localConfig: { command: "node", arguments: ["server.js"] },
        scope: "org",
      },
      { organizationId },
    );
    const sharedCatalog = await InternalMcpCatalogModel.create(
      {
        name: "default-ns-shared",
        serverType: "local",
        multitenant: true,
        environmentId: null,
        localConfig: { command: "node", arguments: ["server.js"] },
        scope: "org",
      },
      { organizationId },
    );
    const server = await makeMcpServer({ catalogId: singleTenantCatalog.id });
    await makeMcpServer({ catalogId: sharedCatalog.id });

    const response = await app.inject({
      method: "PATCH",
      url: "/api/organization/default-environment",
      payload: { namespace: "relocated-ns" },
    });

    expect(response.statusCode).toBe(200);
    expect(response.json().defaultEnvironmentNamespace).toBe("relocated-ns");
    expect(mcpServerRuntimeManager.validateNamespace).toHaveBeenCalledWith(
      "relocated-ns",
    );
    // Deployments are pre-loaded while the OLD namespace is still in the DB so
    // the restart's teardown targets the old namespace.
    expect(mcpServerRuntimeManager.getOrLoadDeployment).toHaveBeenCalledWith(
      server.id,
    );
    expect(mcpServerRuntimeManager.restartServer).toHaveBeenCalledWith(
      server.id,
    );
    expect(
      mcpServerRuntimeManager.reinstallSharedDeployment,
    ).toHaveBeenCalledWith(sharedCatalog.id, { awaitReady: false });
  });

  test("tears down the old-namespace default engine on a namespace change, but not on a policy-only change", async ({
    makeUser,
    makeOrganization,
  }) => {
    vi.clearAllMocks();
    mockHasPermission.mockResolvedValue({ success: true, error: null });
    const teardown = vi
      .spyOn(
        daggerEnvironmentRuntimeManager,
        "teardownOrganizationDefaultEngine",
      )
      .mockResolvedValue();
    const user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    app = await buildApp(user, organizationId);

    // Policy-only change: no engine relocation, so no teardown.
    await app.inject({
      method: "PATCH",
      url: "/api/organization/default-environment",
      payload: { networkPolicy: { egressMode: "off" } },
    });
    expect(teardown).not.toHaveBeenCalled();

    // Namespace change: tear down the engine in the previous namespace (null,
    // the org's default) while reconciling the new one.
    await app.inject({
      method: "PATCH",
      url: "/api/organization/default-environment",
      payload: { namespace: "moved-ns" },
    });
    expect(teardown).toHaveBeenCalledWith(
      expect.objectContaining({ id: organizationId }),
      null,
    );
  });

  test("does not reconcile when the namespace is unchanged", async ({
    makeUser,
    makeOrganization,
  }) => {
    vi.clearAllMocks();
    mockHasPermission.mockResolvedValue({ success: true, error: null });
    const user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    app = await buildApp(user, organizationId);

    const first = await app.inject({
      method: "PATCH",
      url: "/api/organization/default-environment",
      payload: { namespace: "stable-ns" },
    });
    expect(first.statusCode).toBe(200);
    vi.mocked(mcpServerRuntimeManager.restartServer).mockClear();
    vi.mocked(mcpServerRuntimeManager.reinstallSharedDeployment).mockClear();

    const second = await app.inject({
      method: "PATCH",
      url: "/api/organization/default-environment",
      payload: { namespace: "stable-ns" },
    });
    expect(second.statusCode).toBe(200);
    expect(mcpServerRuntimeManager.restartServer).not.toHaveBeenCalled();
    expect(
      mcpServerRuntimeManager.reinstallSharedDeployment,
    ).not.toHaveBeenCalled();
  });

  test("rejects a namespace the cluster does not accept with 400", async ({
    makeUser,
    makeOrganization,
  }) => {
    vi.clearAllMocks();
    mockHasPermission.mockResolvedValue({ success: true, error: null });
    const user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;
    app = await buildApp(user, organizationId);
    vi.mocked(mcpServerRuntimeManager.validateNamespace).mockRejectedValueOnce(
      new Error('Namespace "missing-ns" is not accessible'),
    );

    const response = await app.inject({
      method: "PATCH",
      url: "/api/organization/default-environment",
      payload: { namespace: "missing-ns" },
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toContain("missing-ns");
    // The rejected namespace must not be persisted.
    const reloaded = await OrganizationModel.getById(organizationId);
    expect(reloaded?.defaultEnvironmentNamespace).toBeNull();
  });

  test("member without environment:update is forbidden", async ({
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
      method: "PATCH",
      url: "/api/organization/default-environment",
      payload: { name: "Nope" },
    });
    expect(res.statusCode).toBe(403);
  });
});
