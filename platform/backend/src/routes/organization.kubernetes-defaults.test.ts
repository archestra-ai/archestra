import type { RouteId } from "@archestra/shared";
import { requiredEndpointPermissionsMap } from "@archestra/shared/access-control";
import { type Mock, vi } from "vitest";
import config from "@/config";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import OrganizationModel from "@/models/organization";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { ApiError, type User } from "@/types";

// The harness of organization.default-environment.test.ts: the route plugin on
// its own, with the middleware's permission gate replicated from the real
// requiredEndpointPermissionsMap.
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
import mcpServerRuntimeManager from "@/k8s/mcp-server-runtime/manager";
import { InternalMcpCatalogModel } from "@/models";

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
      if (!result.success) throw new ApiError(403, "Forbidden");
    }
  });
  const { default: organizationRoutes } = await import("./organization");
  await app.register(organizationRoutes);
  return app;
}

describe("PATCH /api/organization/kubernetes-defaults", () => {
  let app: FastifyInstanceWithZod;
  const previous = {
    nodePools: config.orchestrator.kubernetes.nodePools,
    environmentNamespaces: config.orchestrator.kubernetes.environmentNamespaces,
  };

  beforeEach(() => {
    vi.clearAllMocks();
    mockHasPermission.mockResolvedValue({ success: true, error: null });
    config.orchestrator.kubernetes.nodePools = [
      { name: "runs", nodeSelector: { pool: "runs" }, allowPrivileged: false },
      {
        name: "docker",
        nodeSelector: { pool: "docker" },
        allowPrivileged: true,
      },
    ];
    config.orchestrator.kubernetes.environmentNamespaces = ["agent-runs"];
  });

  afterEach(async () => {
    Object.assign(config.orchestrator.kubernetes, previous);
    vi.restoreAllMocks();
    if (app) await app.close();
  });

  const patch = (payload: Record<string, string | null>) =>
    app.inject({
      method: "PATCH",
      url: "/api/organization/kubernetes-defaults",
      payload,
    });

  test("saves the defaults, and clears one with null", async ({
    makeUser,
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    app = await buildApp(await makeUser(), organization.id);

    const saved = await patch({
      agentRuntimeNamespace: "agent-runs",
      agentRuntimeNodePool: "runs",
      agentRuntimePrivilegedNodePool: "docker",
      mcpServerNodePool: "runs",
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      agentRuntimeNamespace: "agent-runs",
      agentRuntimeNodePool: "runs",
      agentRuntimePrivilegedNodePool: "docker",
      mcpServerNodePool: "runs",
    });
    expect(mcpServerRuntimeManager.validateNamespace).toHaveBeenCalledWith(
      "agent-runs",
    );

    const cleared = await patch({ agentRuntimeNodePool: null });
    expect(cleared.statusCode).toBe(200);
    expect(await OrganizationModel.getById(organization.id)).toMatchObject({
      agentRuntimeNamespace: "agent-runs",
      agentRuntimeNodePool: null,
      agentRuntimePrivilegedNodePool: "docker",
    });
  });

  test("refuses a node pool or namespace the deployment does not list, and a privileged pool that takes no privileged runs", async ({
    makeUser,
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    app = await buildApp(await makeUser(), organization.id);

    const refused: Record<string, string>[] = [
      { agentRuntimeNodePool: "elsewhere" },
      { mcpServerNodePool: "elsewhere" },
      { agentRuntimeNamespace: "kube-system" },
      { agentRuntimePrivilegedNodePool: "runs" },
    ];
    for (const payload of refused) {
      const response = await patch(payload);
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
    }
    expect(await OrganizationModel.getById(organization.id)).toMatchObject({
      agentRuntimeNamespace: null,
      agentRuntimeNodePool: null,
      agentRuntimePrivilegedNodePool: null,
      mcpServerNodePool: null,
    });
  });

  test("the MCP server namespace is saved as the default environment's, and only a listed one is taken", async ({
    makeUser,
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    app = await buildApp(await makeUser(), organization.id);

    const refused = await patch({ mcpServerNamespace: "kube-system" });
    expect(refused.statusCode).toBe(400);

    const saved = await patch({
      mcpServerNamespace: "agent-runs",
      agentRuntimeNodePool: "runs",
    });
    expect(saved.statusCode).toBe(200);
    expect(saved.json()).toMatchObject({
      defaultEnvironmentNamespace: "agent-runs",
      agentRuntimeNodePool: "runs",
    });

    const cleared = await patch({ mcpServerNamespace: null });
    expect(cleared.statusCode).toBe(200);
    expect(await OrganizationModel.getById(organization.id)).toMatchObject({
      defaultEnvironmentNamespace: null,
      agentRuntimeNodePool: "runs",
    });
  });

  test("a value the operator has since removed can stay while another default changes", async ({
    makeUser,
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    await OrganizationModel.patch(organization.id, {
      agentRuntimeNodePool: "retired",
    });
    app = await buildApp(await makeUser(), organization.id);

    const response = await patch({
      agentRuntimeNodePool: "retired",
      mcpServerNodePool: "runs",
    });
    expect(response.statusCode).toBe(200);
    expect(response.json()).toMatchObject({
      agentRuntimeNodePool: "retired",
      mcpServerNodePool: "runs",
    });
  });

  test("restarts the MCP servers that follow the default only when the MCP server node pool changes", async ({
    makeUser,
    makeOrganization,
  }) => {
    const organization = await makeOrganization();
    app = await buildApp(await makeUser(), organization.id);
    const following = vi
      .spyOn(InternalMcpCatalogModel, "findLocalCatalogsOnDefaultNodePool")
      .mockResolvedValue([]);

    await patch({ agentRuntimeNodePool: "runs" });
    expect(following).not.toHaveBeenCalled();
    await patch({ mcpServerNodePool: "runs" });
    expect(following).toHaveBeenCalledWith(organization.id);
  });

  test("needs permission to update environments", async ({
    makeUser,
    makeOrganization,
  }) => {
    mockHasPermission.mockResolvedValue({ success: false, error: null });
    const organization = await makeOrganization();
    app = await buildApp(await makeUser(), organization.id);

    const response = await patch({ agentRuntimeNodePool: "runs" });
    expect(response.statusCode).toBe(403);
    expect(mockHasPermission).toHaveBeenCalledWith(
      { environment: ["update"] },
      expect.anything(),
    );
  });
});
