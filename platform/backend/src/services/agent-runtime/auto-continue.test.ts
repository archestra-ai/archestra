import { vi } from "vitest";
import config from "@/config";
import { AgentRunModel, AgentWorkspaceModel } from "@/models";
import { ResourcePermissions } from "@/services/resource-permissions";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import type { AgentRunRecord } from "@/types";
import type { AgentWorkspace } from "@/types/agent-workspace";
import {
  AUTO_CONTINUE_MESSAGE,
  continueInterruptedTurn,
  INTERRUPTION_WINDOW_MS,
  MAX_INTERRUPTED_TURNS,
} from "./auto-continue";
import { tagAgentRunFailure } from "./run-failure";
import { startDetachedAgentTask } from "./start-task";

vi.mock("./start-task", () => ({
  startDetachedAgentTask: vi.fn(),
}));

const RUN = {
  taskId: "11111111-1111-4111-8111-111111111111",
  workloadName: "agent-run-test-11111111",
  agentId: "22222222-2222-4222-8222-222222222222",
  organizationId: "org-1",
  actorKind: "user",
  actorId: "user-1",
  projectId: "33333333-3333-4333-8333-333333333333",
  completionTarget: null,
} as unknown as AgentRunRecord;

const IDLE_WORKSPACE = {
  state: "idle",
  activeTaskId: null,
  expiresAt: new Date(Date.now() + 60 * 60 * 1000),
} as unknown as AgentWorkspace;

const interrupted = () =>
  tagAgentRunFailure(new Error("pod replaced"), "turn.interrupted");

describe("continueInterruptedTurn", () => {
  const enabled = config.agentRuntime.autoContinueInterruptedTurns;
  let countFailedTurns: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    config.agentRuntime.autoContinueInterruptedTurns = true;
    vi.spyOn(AgentRunModel, "findByTaskId").mockResolvedValue(RUN);
    vi.spyOn(AgentWorkspaceModel, "findByWorkloadName").mockResolvedValue(
      IDLE_WORKSPACE,
    );
    countFailedTurns = vi
      .spyOn(AgentRunModel, "countFailedTurns")
      .mockResolvedValue(1);
    vi.spyOn(ResourcePermissions, "allows").mockResolvedValue(true);
    vi.mocked(startDetachedAgentTask).mockResolvedValue({
      id: "continuation-task",
    } as Awaited<ReturnType<typeof startDetachedAgentTask>>);
  });

  afterEach(() => {
    config.agentRuntime.autoContinueInterruptedTurns = enabled;
    vi.mocked(startDetachedAgentTask).mockReset();
  });

  test("continues a lost turn in its workspace, as the same actor", async () => {
    await expect(
      continueInterruptedTurn({ taskId: RUN.taskId, failure: interrupted() }),
    ).resolves.toBe("continuation-task");
    expect(startDetachedAgentTask).toHaveBeenCalledWith({
      actor: { kind: "user", id: "user-1", organizationId: "org-1" },
      agentId: RUN.agentId,
      message: AUTO_CONTINUE_MESSAGE,
      systemParams: {
        resumeFromTaskId: RUN.taskId,
        completionTarget: undefined,
        projectId: RUN.projectId,
      },
    });
    const since = countFailedTurns.mock.calls[0][0].since as Date;
    expect(Date.now() - since.getTime()).toBeGreaterThanOrEqual(
      INTERRUPTION_WINDOW_MS - 1000,
    );
  });

  test("an evicted pod is continued too", async () => {
    await expect(
      continueInterruptedTurn({
        taskId: RUN.taskId,
        failure: tagAgentRunFailure(new Error("evicted"), "pod.evicted"),
      }),
    ).resolves.toBe("continuation-task");
  });

  const workspaceWith = (changes: Partial<AgentWorkspace>) => () => {
    vi.spyOn(AgentWorkspaceModel, "findByWorkloadName").mockResolvedValue({
      ...IDLE_WORKSPACE,
      ...changes,
    } as AgentWorkspace);
  };
  const skipped: Array<{
    when: string;
    arrange: () => void;
    failure?: () => Error;
  }> = [
    {
      when: "the flag is off",
      arrange: () => {
        config.agentRuntime.autoContinueInterruptedTurns = false;
      },
    },
    {
      when: "the turn failed on its own",
      arrange: () => {},
      failure: () =>
        tagAgentRunFailure(new Error("exit 1"), "turn.exit_status"),
    },
    {
      when: "the workspace already took another turn",
      arrange: workspaceWith({ activeTaskId: "another-task" }),
    },
    {
      when: "the workspace is being deleted",
      arrange: workspaceWith({ state: "deleting" }),
    },
    {
      when: "the workspace is about to expire",
      arrange: workspaceWith({ expiresAt: new Date(Date.now() + 60_000) }),
    },
    {
      when: "its turns keep being interrupted",
      arrange: () => {
        countFailedTurns.mockResolvedValue(MAX_INTERRUPTED_TURNS + 1);
      },
    },
    {
      when: "the actor may no longer use the Agent",
      arrange: () => {
        vi.spyOn(ResourcePermissions, "allows").mockResolvedValue(false);
      },
    },
  ];

  test.for(skipped)(
    "does not continue when $when",
    async ({ arrange, failure }) => {
      arrange();
      await expect(
        continueInterruptedTurn({
          taskId: RUN.taskId,
          failure: failure?.() ?? interrupted(),
        }),
      ).resolves.toBeNull();
      expect(startDetachedAgentTask).not.toHaveBeenCalled();
    },
  );

  test("does not continue a canceled run", async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(
      continueInterruptedTurn({
        taskId: RUN.taskId,
        failure: interrupted(),
        abortSignal: controller.signal,
      }),
    ).resolves.toBeNull();
    expect(startDetachedAgentTask).not.toHaveBeenCalled();
  });

  test("a continuation that cannot start leaves the failed turn as it was", async () => {
    vi.mocked(startDetachedAgentTask).mockRejectedValue(new Error("busy"));
    await expect(
      continueInterruptedTurn({ taskId: RUN.taskId, failure: interrupted() }),
    ).resolves.toBeNull();
  });
});
