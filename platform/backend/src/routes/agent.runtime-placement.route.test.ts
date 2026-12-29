import { vi } from "vitest";
import config from "@/config";
import mcpServerRuntimeManager from "@/k8s/mcp-server-runtime/manager";
import AgentModel from "@/models/agent";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { useRouteTestApp } from "@/test/route-test-app";
import routes from "./agent";

vi.mock("@/observability");

describe("an agent's own namespace and node pool", () => {
  const ctx = useRouteTestApp(routes);
  const previous = {
    nodePlacements: config.orchestrator.kubernetes.nodePlacements,
    environmentNamespaces: config.orchestrator.kubernetes.environmentNamespaces,
  };

  beforeEach(() => {
    config.orchestrator.kubernetes.nodePlacements = [
      {
        name: "untrusted",
        nodeSelector: { pool: "untrusted" },
        allowPrivileged: false,
      },
    ];
    config.orchestrator.kubernetes.environmentNamespaces = ["untrusted-runs"];
    // The cluster is the boundary: whether the platform can deploy into a
    // namespace is its answer, and CI has no cluster to ask.
    vi.spyOn(mcpServerRuntimeManager, "isEnabled", "get").mockReturnValue(true);
    vi.spyOn(mcpServerRuntimeManager, "validateNamespace").mockResolvedValue();
  });

  afterEach(() => {
    Object.assign(config.orchestrator.kubernetes, previous);
    vi.restoreAllMocks();
  });

  const create = (payload: Record<string, unknown>) =>
    ctx.app.inject({
      method: "POST",
      url: "/api/agents",
      payload: { agentType: "agent", name: "Issue fixer", ...payload },
    });
  const update = (id: string, payload: Record<string, unknown>) =>
    ctx.app.inject({ method: "PUT", url: `/api/agents/${id}`, payload });

  test("an administrator sets, changes and clears them", async ({
    makeMember,
  }) => {
    await makeMember(ctx.user.id, ctx.organizationId, { role: "admin" });
    const created = await create({
      runtimeNamespace: "untrusted-runs",
      runtimePlacement: "untrusted",
    });
    expect(created.statusCode, created.body).toBe(200);
    expect(created.json()).toMatchObject({
      runtimeNamespace: "untrusted-runs",
      runtimePlacement: "untrusted",
    });
    expect(mcpServerRuntimeManager.validateNamespace).toHaveBeenCalledWith(
      "untrusted-runs",
    );

    const cleared = await update(created.json().id, { runtimePlacement: null });
    expect(cleared.statusCode, cleared.body).toBe(200);
    expect(await AgentModel.findById(created.json().id)).toMatchObject({
      runtimeNamespace: "untrusted-runs",
      runtimePlacement: null,
    });
  });

  test("refuses a node pool or namespace the deployment does not list", async ({
    makeMember,
  }) => {
    await makeMember(ctx.user.id, ctx.organizationId, { role: "admin" });
    for (const payload of [
      { runtimePlacement: "elsewhere" },
      { runtimeNamespace: "kube-system" },
    ]) {
      const response = await create(payload);
      expect(response.statusCode, JSON.stringify(payload)).toBe(400);
    }
  });

  test("needs permission to update environments, but not to save an agent that leaves them as they are", async ({
    makeMember,
    makeCustomRole,
    makeAgent,
  }) => {
    const role = await makeCustomRole(ctx.organizationId, {
      permission: { agent: ["read", "create", "update"] },
    });
    await makeMember(ctx.user.id, ctx.organizationId, { role: role.role });

    const refused = await create({ runtimePlacement: "untrusted" });
    expect(refused.statusCode, refused.body).toBe(403);

    // One an administrator placed, on a pool the operator has since removed.
    const placed = await makeAgent({
      agentType: "agent",
      organizationId: ctx.organizationId,
      authorId: ctx.user.id,
      runtimePlacement: "retired",
    });
    const renamed = await update(placed.id, {
      name: "Renamed",
      runtimePlacement: "retired",
    });
    expect(renamed.statusCode, renamed.body).toBe(200);
    const moved = await update(placed.id, { runtimePlacement: null });
    expect(moved.statusCode, moved.body).toBe(403);
    expect(await AgentModel.findById(placed.id)).toMatchObject({
      name: "Renamed",
      runtimePlacement: "retired",
    });
  });
});
