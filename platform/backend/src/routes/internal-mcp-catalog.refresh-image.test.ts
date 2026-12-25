import Fastify, { type FastifyInstance } from "fastify";
import {
  serializerCompiler,
  validatorCompiler,
  type ZodTypeProvider,
} from "fastify-type-provider-zod";
import { type Mock, vi } from "vitest";
import { hasPermission } from "@/auth";
import {
  ClusterLeaseHeldError,
  InternalMcpCatalogModel,
  McpServerModel,
} from "@/models";
import {
  autoReinstallServer,
  reinstallMultitenantCatalog,
} from "@/services/mcp-reinstall";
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

vi.mock("@/auth");

vi.mock("@/services/mcp-reinstall", async (importOriginal) => {
  const original =
    await importOriginal<typeof import("@/services/mcp-reinstall")>();
  return {
    ...original,
    autoReinstallServer: vi.fn(),
    reinstallMultitenantCatalog: vi.fn(),
  };
});

const mockHasPermission = hasPermission as Mock;
const mockAutoReinstallServer = autoReinstallServer as Mock;
const mockReinstallMultitenantCatalog = reinstallMultitenantCatalog as Mock;

describe("POST /api/internal_mcp_catalog/:id/refresh-image", () => {
  let app: FastifyInstance;
  let organizationId: string;
  let user: User;

  beforeEach(async ({ makeMember, makeOrganization, makeUser }) => {
    vi.clearAllMocks();
    mockHasPermission.mockResolvedValue({ success: true, error: null });
    mockAutoReinstallServer.mockResolvedValue(undefined);
    mockReinstallMultitenantCatalog.mockResolvedValue(undefined);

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
        request as typeof request & {
          user: User;
          organizationId: string;
        }
      ).user = user;
      (
        request as typeof request & {
          user: User;
          organizationId: string;
        }
      ).organizationId = organization.id;
    });
    await app.register(internalMcpCatalogRoutes);
  });

  afterEach(async () => {
    await app.close();
  });

  test("restarts pods without a pending catalog reinstall", async () => {
    const catalog = await InternalMcpCatalogModel.create(
      {
        name: "restartable-pods",
        serverType: "local",
        multitenant: true,
        catalogReinstallRequired: false,
        localConfig: {
          dockerImage: "registry.example.com/mcp:latest",
        },
      },
      { organizationId, authorId: user.id, ...accessGrants("org") },
    );

    const response = await app.inject({
      method: "POST",
      url: `/api/internal_mcp_catalog/${catalog.id}/refresh-image`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ success: true });
    expect(mockReinstallMultitenantCatalog).toHaveBeenCalledWith(
      expect.objectContaining({
        id: catalog.id,
        catalogReinstallRequired: false,
      }),
      // Refreshing the image is the one path that must bypass the node's
      // cached copy.
      { freshImagePull: true },
    );
  });

  test("restarts pods for local catalogs that use the default image", async () => {
    const catalog = await InternalMcpCatalogModel.create(
      {
        name: "default-image",
        serverType: "local",
        multitenant: true,
        localConfig: {
          command: "node",
          arguments: ["server.js"],
        },
      },
      { organizationId, authorId: user.id, ...accessGrants("org") },
    );

    const response = await app.inject({
      method: "POST",
      url: `/api/internal_mcp_catalog/${catalog.id}/refresh-image`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ success: true });
    expect(mockReinstallMultitenantCatalog).toHaveBeenCalledWith(
      expect.objectContaining({
        id: catalog.id,
      }),
      { freshImagePull: true },
    );
  });

  test("rejects non-local catalogs", async () => {
    const catalog = await InternalMcpCatalogModel.create(
      {
        name: "remote-server",
        serverType: "remote",
        serverUrl: "https://example.com/mcp",
      },
      { organizationId, authorId: user.id, ...accessGrants("org") },
    );

    const response = await app.inject({
      method: "POST",
      url: `/api/internal_mcp_catalog/${catalog.id}/refresh-image`,
    });

    expect(response.statusCode).toBe(400);
    expect(response.json().error.message).toBe(
      "Pod restart is only supported for local catalogs",
    );
    expect(mockReinstallMultitenantCatalog).not.toHaveBeenCalled();
  });

  test("returns 404 when the catalog does not exist", async () => {
    const response = await app.inject({
      method: "POST",
      url: "/api/internal_mcp_catalog/00000000-0000-4000-8000-000000000000/refresh-image",
    });

    expect(response.statusCode).toBe(404);
    expect(response.json().error.message).toBe("Catalog item not found");
    expect(mockReinstallMultitenantCatalog).not.toHaveBeenCalled();
  });

  test("rejects non-editors for shared catalogs", async ({
    makeUser,
    makeMember,
  }) => {
    const catalog = await InternalMcpCatalogModel.create(
      {
        name: "shared-local-server",
        serverType: "local",
        multitenant: true,
        localConfig: {
          dockerImage: "registry.example.com/mcp:latest",
        },
      },
      { organizationId, authorId: user.id, ...accessGrants("org") },
    );

    // Act as a plain member: no mcpRegistry:team-admin and not an admin, so
    // they cannot manage an org-scoped catalog.
    const member = await makeUser();
    await makeMember(member.id, organizationId, { role: "member" });
    user = member;

    const response = await app.inject({
      method: "POST",
      url: `/api/internal_mcp_catalog/${catalog.id}/refresh-image`,
    });

    expect(response.statusCode).toBe(403);
    expect(response.json().error.message).toMatch(/permission/i);
    expect(mockReinstallMultitenantCatalog).not.toHaveBeenCalled();
  });

  test("does not fail the request when one single-tenant install restart succeeds", async () => {
    const catalog = await InternalMcpCatalogModel.create(
      {
        name: "single-tenant-local-server",
        serverType: "local",
        multitenant: false,
        localConfig: {
          dockerImage: "registry.example.com/mcp:latest",
        },
      },
      { organizationId, authorId: user.id, ...accessGrants("org") },
    );
    await McpServerModel.create({
      name: "single-tenant-local-server-a",
      catalogId: catalog.id,
      serverType: "local",
      scope: "org",
    });
    await McpServerModel.create({
      name: "single-tenant-local-server-b",
      catalogId: catalog.id,
      serverType: "local",
      scope: "org",
    });
    mockAutoReinstallServer
      .mockRejectedValueOnce(new Error("restart failed"))
      .mockResolvedValueOnce(undefined);

    const response = await app.inject({
      method: "POST",
      url: `/api/internal_mcp_catalog/${catalog.id}/refresh-image`,
    });

    expect(response.statusCode).toBe(200);
    expect(response.json()).toEqual({ success: true });
    expect(mockAutoReinstallServer).toHaveBeenCalledTimes(2);
  });

  test("surfaces an MCP runtime failure as a 502 upstream error", async () => {
    const catalog = await InternalMcpCatalogModel.create(
      {
        name: "single-tenant-crashing-server",
        serverType: "local",
        multitenant: false,
        localConfig: {
          dockerImage: "registry.example.com/mcp:latest",
        },
      },
      { organizationId, authorId: user.id, ...accessGrants("org") },
    );
    await McpServerModel.create({
      name: "single-tenant-crashing-server-a",
      catalogId: catalog.id,
      serverType: "local",
      scope: "org",
    });
    // The user's container crashing on start is their server's fault, not a
    // crash of ours — surfaced as an upstream failure.
    const deploymentFailure = new Error(
      "Deployment mcp-crashing failed: CrashLoopBackOff - back-off restarting failed container",
    );
    deploymentFailure.name = "McpServerDeploymentFailedError";
    mockAutoReinstallServer.mockRejectedValueOnce(deploymentFailure);

    const response = await app.inject({
      method: "POST",
      url: `/api/internal_mcp_catalog/${catalog.id}/refresh-image`,
    });

    expect(response.statusCode).toBe(502);
    expect(response.json().error.message).toContain("CrashLoopBackOff");
  });

  test("explains a deployment readiness timeout without exposing its internal name", async () => {
    const catalog = await InternalMcpCatalogModel.create(
      {
        name: "single-tenant-slow-server",
        serverType: "local",
        multitenant: false,
        localConfig: { dockerImage: "registry.example.com/mcp:latest" },
      },
      { organizationId, authorId: user.id, ...accessGrants("org") },
    );
    await McpServerModel.create({
      name: "single-tenant-slow-server-a",
      catalogId: catalog.id,
      serverType: "local",
      scope: "org",
    });
    const readinessError = new Error(
      "Deployment internal-pod-name did not become ready after 60 attempts",
    );
    readinessError.name = "McpServerReadinessTimeoutError";
    mockAutoReinstallServer.mockRejectedValueOnce(readinessError);

    const response = await app.inject({
      method: "POST",
      url: `/api/internal_mcp_catalog/${catalog.id}/refresh-image`,
    });

    expect(response.statusCode).toBe(502);
    expect(response.json().error.message).toBe(
      "MCP server did not become ready. Check its deployment status and pod logs, then retry.",
    );
    expect(response.body).not.toContain("internal-pod-name");
  });

  test("answers 409 while another replica is still changing the deployment", async () => {
    const catalog = await InternalMcpCatalogModel.create(
      {
        name: "multitenant-busy-deployment",
        serverType: "local",
        multitenant: true,
        localConfig: { dockerImage: "registry.example.com/mcp:latest" },
      },
      { organizationId, authorId: user.id, ...accessGrants("org") },
    );
    mockReinstallMultitenantCatalog.mockRejectedValueOnce(
      new ClusterLeaseHeldError(
        "mcp-idle-hibernation-transition",
        "archestra/mcp-internal-deployment-name",
      ),
    );

    const response = await app.inject({
      method: "POST",
      url: `/api/internal_mcp_catalog/${catalog.id}/refresh-image`,
    });

    expect(response.statusCode).toBe(409);
    expect(response.json().error.message).toBe(
      "Another change to this MCP server's deployment is still in progress. Retry when it finishes.",
    );
    expect(response.body).not.toContain("mcp-internal-deployment-name");
  });

  test("maps Kubernetes API throttling to a retryable 503 with a readable message", async () => {
    const catalog = await InternalMcpCatalogModel.create(
      {
        name: "single-tenant-throttled-server",
        serverType: "local",
        multitenant: false,
        localConfig: {
          dockerImage: "registry.example.com/mcp:latest",
        },
      },
      { organizationId, authorId: user.id, ...accessGrants("org") },
    );
    await McpServerModel.create({
      name: "single-tenant-throttled-server-a",
      catalogId: catalog.id,
      serverType: "local",
      scope: "org",
    });
    // Shape of the Kubernetes client's ApiException during control-plane
    // throttling: code 429 and an "HTTP-Code: 429" message.
    const throttled = Object.assign(
      new Error("HTTP-Code: 429\nMessage: Unknown API Status Code!\nBody: ..."),
      { code: 429 },
    );
    mockAutoReinstallServer.mockRejectedValueOnce(throttled);

    const response = await app.inject({
      method: "POST",
      url: `/api/internal_mcp_catalog/${catalog.id}/refresh-image`,
    });

    expect(response.statusCode).toBe(503);
    expect(response.json().error.message).toContain("throttling");
  });
});
