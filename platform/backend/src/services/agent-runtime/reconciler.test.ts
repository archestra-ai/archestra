import { afterEach, describe, expect, test, vi } from "vitest";
import { agentSandboxApi } from "@/k8s/agent-runtime/sandbox-api";
import { AgentRunModel, AgentWorkspaceModel } from "@/models";
import type { AgentWorkspace } from "@/types/agent-workspace";
import { resolveAgentRuntimeBackendDriver } from "./backends";
import { computerAgentRuntimeBackendDriver } from "./backends/computer";
import { agentRunReconciler } from "./reconciler";

vi.mock("./backends", async (importOriginal) => {
  const actual = await importOriginal<typeof import("./backends")>();
  return {
    ...actual,
    resolveAgentRuntimeBackendDriver: vi.fn(
      actual.resolveAgentRuntimeBackendDriver,
    ),
  };
});

describe("AgentRunReconciler", () => {
  afterEach(() => vi.restoreAllMocks());

  test("idles until the cluster serves the Agent Sandbox API", async () => {
    vi.spyOn(agentSandboxApi, "isInstalled", "get").mockReturnValue(false);
    vi.spyOn(
      computerAgentRuntimeBackendDriver,
      "isEnabled",
      "get",
    ).mockReturnValue(false);
    const reapSpy = vi
      .spyOn(AgentWorkspaceModel, "listForReaping")
      .mockResolvedValue([]);
    const listOpenSpy = vi
      .spyOn(AgentRunModel, "listOpen")
      .mockResolvedValue([]);

    await agentRunReconciler.reconcile();

    expect(reapSpy).not.toHaveBeenCalled();
    expect(listOpenSpy).not.toHaveBeenCalled();
  });

  test("coalesces overlapping reconciliation ticks", async () => {
    vi.spyOn(agentSandboxApi, "isInstalled", "get").mockReturnValue(true);
    vi.spyOn(AgentWorkspaceModel, "listForReaping").mockResolvedValue([]);
    let releaseListOpen: ((sessions: never[]) => void) | undefined;
    const listOpen = new Promise<never[]>((resolve) => {
      releaseListOpen = resolve;
    });
    const listOpenSpy = vi
      .spyOn(AgentRunModel, "listOpen")
      .mockReturnValue(listOpen);
    const pendingSpy = vi
      .spyOn(AgentRunModel, "listPendingCompletionNotifications")
      .mockResolvedValue([]);

    const first = agentRunReconciler.reconcile();
    const overlapping = agentRunReconciler.reconcile();

    await overlapping;
    await expect.poll(() => listOpenSpy.mock.calls.length).toBe(1);
    expect(pendingSpy).not.toHaveBeenCalled();

    releaseListOpen?.([]);
    await first;
    expect(pendingSpy).toHaveBeenCalledOnce();
  });

  describe("a workspace being suspended", () => {
    const workspace = {
      id: "workspace-1",
      backend: "kubernetes",
      state: "suspending",
      expiresAt: new Date(Date.now() + 60 * 60_000),
      lastActivityAt: new Date(0),
      lastTaskId: "task-1",
    } as unknown as AgentWorkspace;

    function reconcileWith(suspendError: unknown) {
      vi.spyOn(agentSandboxApi, "isInstalled", "get").mockReturnValue(true);
      vi.spyOn(AgentWorkspaceModel, "listForReaping").mockResolvedValue([
        workspace,
      ]);
      vi.spyOn(AgentRunModel, "findByTaskId").mockResolvedValue(null);
      vi.spyOn(AgentRunModel, "listOpen").mockResolvedValue([]);
      vi.spyOn(
        AgentRunModel,
        "listRetainedForCredentialRefresh",
      ).mockResolvedValue([]);
      vi.spyOn(
        AgentRunModel,
        "listPendingCompletionNotifications",
      ).mockResolvedValue([]);
      const transition = vi
        .spyOn(AgentWorkspaceModel, "transition")
        .mockResolvedValue(true);
      vi.mocked(resolveAgentRuntimeBackendDriver).mockReturnValue({
        suspendWorkspace: vi.fn().mockRejectedValue(suspendError),
      } as never);
      return { transition, done: agentRunReconciler.reconcile() };
    }

    test("is deleted when its sandbox no longer exists", async () => {
      const { transition, done } = reconcileWith({ statusCode: 404 });
      await done;
      expect(transition).toHaveBeenCalledWith({
        id: "workspace-1",
        from: "suspending",
        to: "deleting",
      });
    });

    test("stays suspending for a retry on any other error", async () => {
      const { transition, done } = reconcileWith(new Error("API timeout"));
      await done;
      expect(transition).not.toHaveBeenCalled();
    });
  });
});
