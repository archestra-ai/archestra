import { type Mock, vi } from "vitest";
import type { FastifyInstanceWithZod } from "@/fastify-instance";
import { createFastifyInstance } from "@/fastify-instance";
import { InternalMcpCatalogModel } from "@/models";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { overrideConfig } from "@/test/config";
import type { User } from "@/types";

vi.mock("@/auth");

// The cluster is the boundary: the routes only ask it to restart servers.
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
import config from "@/config";
import mcpServerRuntimeManager from "@/k8s/mcp-server-runtime/manager";

const mockHasPermission = hasPermission as Mock;

describe("Environment node pool", () => {
  let app: FastifyInstanceWithZod;
  let user: User;
  let organizationId: string;

  overrideConfig({
    orchestrator: {
      kubernetes: {
        nodePlacements: [
          {
            name: "untrusted",
            nodeSelector: { pool: "untrusted" },
            allowPrivileged: false,
          },
          {
            name: "untrusted-docker",
            nodeSelector: { pool: "untrusted-docker" },
            allowPrivileged: true,
          },
        ],
      },
    },
  });

  beforeEach(async ({ makeOrganization, makeUser }) => {
    vi.clearAllMocks();
    mockHasPermission.mockResolvedValue({ success: true, error: null });

    user = await makeUser();
    const organization = await makeOrganization();
    organizationId = organization.id;

    app = createFastifyInstance();
    app.addHook("onRequest", async (request) => {
      (request as typeof request & { user: unknown }).user = user;
      (request as typeof request & { organizationId: string }).organizationId =
        organizationId;
    });

    const { default: environmentRoutes } = await import("./environment");
    await app.register(environmentRoutes);
  });

  afterEach(async () => {
    await app.close();
  });

  const create = (payload: Record<string, unknown>) =>
    app.inject({ method: "POST", url: "/api/environments", payload });
  const patch = (id: string, payload: Record<string, unknown>) =>
    app.inject({ method: "PATCH", url: `/api/environments/${id}`, payload });

  test("an environment has no node pool unless it is given a declared one", async () => {
    const plain = await create({ name: "staging" });
    expect(plain.statusCode).toBe(200);
    expect(plain.json().placement).toBeNull();

    const pooled = await create({ name: "public", placement: "untrusted" });
    expect(pooled.statusCode).toBe(200);
    expect(pooled.json().placement).toBe("untrusted");

    const list = await app.inject({ method: "GET", url: "/api/environments" });
    expect(
      Object.fromEntries(
        list
          .json()
          .environments.map((e: { name: string; placement: string | null }) => [
            e.name,
            e.placement,
          ]),
      ),
    ).toEqual({ staging: null, public: "untrusted" });
  });

  test("creating an environment on an undeclared node pool is refused, naming the declared ones", async () => {
    const res = await create({ name: "public", placement: "elsewhere" });
    expect(res.statusCode).toBe(400);
    expect(res.json().error.message).toMatch(
      /"elsewhere".*untrusted, untrusted-docker/,
    );
    const list = await app.inject({ method: "GET", url: "/api/environments" });
    expect(list.json().environments).toEqual([]);
  });

  test("PATCH moves an environment to another declared node pool, clears it, and refuses an undeclared one", async () => {
    const { id } = (await create({ name: "public" })).json();

    const moved = await patch(id, { placement: "untrusted-docker" });
    expect(moved.statusCode).toBe(200);
    expect(moved.json().placement).toBe("untrusted-docker");

    const refused = await patch(id, { placement: "elsewhere" });
    expect(refused.statusCode).toBe(400);

    // A save that leaves the node pool out keeps it.
    const renamed = await patch(id, { name: "public-issues" });
    expect(renamed.json().placement).toBe("untrusted-docker");

    const cleared = await patch(id, { placement: null });
    expect(cleared.statusCode).toBe(200);
    expect(cleared.json().placement).toBeNull();
  });

  test("an environment keeps a node pool the deployment stopped declaring until it is changed", async () => {
    const { id } = (
      await create({ name: "public", placement: "untrusted" })
    ).json();
    // The operator removes the placement from the deployment's values.
    config.orchestrator.kubernetes.nodePlacements = [];

    const sameName = await patch(id, {
      description: "Agents that read public issues",
      placement: "untrusted",
    });
    expect(sameName.statusCode).toBe(200);
    expect(sameName.json().placement).toBe("untrusted");

    expect((await patch(id, { placement: "other" })).statusCode).toBe(400);
  });

  test("changing the node pool restarts the environment's MCP servers; saving the same one does not", async ({
    makeMcpServer,
  }) => {
    const { id } = (
      await create({ name: "public", placement: "untrusted" })
    ).json();
    const catalog = await InternalMcpCatalogModel.create(
      {
        name: "issue-reader",
        serverType: "local",
        multitenant: false,
        environmentId: id,
        localConfig: { command: "node", arguments: ["server.js"] },
        scope: "org",
      },
      { organizationId },
    );
    const server = await makeMcpServer({ catalogId: catalog.id });

    await patch(id, { placement: "untrusted" });
    expect(mcpServerRuntimeManager.restartServer).not.toHaveBeenCalled();

    await patch(id, { placement: "untrusted-docker" });
    expect(mcpServerRuntimeManager.restartServer).toHaveBeenCalledWith(
      server.id,
    );
  });
});
