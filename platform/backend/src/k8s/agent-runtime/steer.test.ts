import type * as k8s from "@kubernetes/client-node";
import { describe, expect, test, vi } from "vitest";
import type { AgentRunRecord } from "@/types";
import manager from "./manager";

const session = {
  taskId: "task-1",
  runtimeScope: "archestra-agent-runtimes",
  workloadName: "agent-run-1",
} as unknown as AgentRunRecord;

function pod(phase: string): k8s.V1Pod {
  return { metadata: { name: "agent-run-1-pod" }, status: { phase } };
}

type ExecInPod = (params: {
  session: AgentRunRecord;
  podName: string;
  command: string[];
}) => Promise<void>;

function spyExec() {
  return vi
    .spyOn(manager as unknown as { execInPod: ExecInPod }, "execInPod")
    .mockResolvedValue(undefined);
}

describe("AgentRuntimeManager.steer", () => {
  test("waits for a pod that is still starting instead of refusing the message", async () => {
    vi.spyOn(manager, "findPod")
      .mockResolvedValueOnce(pod("Pending"))
      .mockResolvedValueOnce(pod("Pending"))
      .mockResolvedValue(pod("Running"));
    const exec = spyExec();

    await manager.steer({
      session,
      steerMode: "tmux_keys",
      message: "promote once it passes",
    });

    const commands = exec.mock.calls.map(([call]) => call.command.join(" "));
    expect(commands[0]).toContain("tmux has-session");
    expect(commands.at(-1)).toContain("promote once it passes");
  });

  test("refuses a run that has no pod at all without waiting", async () => {
    vi.spyOn(manager, "findPod").mockResolvedValue(null);
    const exec = spyExec();

    await expect(
      manager.steer({ session, steerMode: "tmux_keys", message: "hello" }),
    ).rejects.toThrow("This session has no running pod to steer");
    expect(exec).not.toHaveBeenCalled();
  });

  test("refuses a run whose pod finished while it waited", async () => {
    vi.spyOn(manager, "findPod")
      .mockResolvedValueOnce(pod("Pending"))
      .mockResolvedValue(pod("Succeeded"));
    const exec = spyExec();

    await expect(
      manager.steer({ session, steerMode: "pipe", message: "hello" }),
    ).rejects.toThrow("This session has no running pod to steer");
    expect(exec).not.toHaveBeenCalled();
  });
});
