import { AgentRuntimeCommandTransportError } from "@/k8s/agent-runtime/exec";
import { A2AContextModel, A2ATaskModel, AgentRunModel } from "@/models";
import { afterEach, beforeEach, describe, expect, test, vi } from "@/test";
import { ApiError } from "@/types";
import { kubernetesAgentRuntimeBackendDriver as backend } from "./backends/kubernetes";
import { resumeAgentRun } from "./pod-run";

// The cluster is the external boundary; the run, its task and settlement use
// the real database.
describe("re-adopting a run after a control plane restart", () => {
  beforeEach(() => {
    vi.spyOn(backend, "isEnabled", "get").mockReturnValue(true);
    vi.spyOn(backend, "waitUntilRunning").mockResolvedValue();
    vi.spyOn(backend, "streamOutput").mockImplementation(
      async ({ destination }) => {
        destination.end();
      },
    );
    vi.spyOn(backend, "stopRun").mockResolvedValue(undefined);
    vi.spyOn(backend, "releaseRun").mockResolvedValue();
    vi.spyOn(backend, "suspendWorkspace").mockResolvedValue();
    vi.spyOn(backend, "stageInputs").mockResolvedValue();
    vi.spyOn(backend, "waitForCompletion").mockResolvedValue({
      outcome: "succeeded",
    });
    vi.spyOn(backend, "snapshotOutput").mockImplementation(
      async ({ destination }) => {
        destination.end("The release is merged.\n");
      },
    );
  });

  afterEach(() => vi.restoreAllMocks());

  test.each(["recoverRun", "stageInputs"] as const)(
    "keeps the run when %s times out once",
    async (step) => {
      const session = await workingRun();
      const recover = vi.spyOn(backend, "recoverRun").mockResolvedValue();
      const failing = step === "recoverRun" ? recover : backend.stageInputs;
      vi.mocked(failing).mockRejectedValueOnce(
        new AgentRuntimeCommandTransportError(
          "Agent Runtime command timed out",
        ),
      );

      await resumeAgentRun({ session });

      expect(failing).toHaveBeenCalledTimes(2);
      expect(backend.waitForCompletion).toHaveBeenCalledOnce();
      expect(backend.stopRun).not.toHaveBeenCalled();
      expect((await A2ATaskModel.findById(session.taskId))?.state).toBe(
        "TASK_STATE_WORKING",
      );
    },
  );

  test("does not retry a refusal the platform raised", async () => {
    const session = await workingRun();
    // 502 is also what an overloaded API server answers.
    const recover = vi
      .spyOn(backend, "recoverRun")
      .mockRejectedValue(new ApiError(502, "The run was interrupted"));

    await expect(resumeAgentRun({ session })).rejects.toThrow(
      "The run was interrupted",
    );

    expect(recover).toHaveBeenCalledOnce();
    expect(backend.waitForCompletion).not.toHaveBeenCalled();
  });

  test("stops retrying when the run is canceled", async () => {
    const session = await workingRun();
    const cancel = new AbortController();
    const recover = vi
      .spyOn(backend, "recoverRun")
      .mockImplementation(async () => {
        cancel.abort();
        throw new AgentRuntimeCommandTransportError(
          "Agent Runtime command timed out",
        );
      });

    await expect(
      resumeAgentRun({ session, abortSignal: cancel.signal }),
    ).rejects.toThrow("Agent Runtime command timed out");

    expect(recover).toHaveBeenCalledOnce();
  });

  let workingRun: () => Promise<
    Awaited<ReturnType<typeof AgentRunModel.create>>
  >;
  beforeEach(async ({ makeAgent, makeUser }) => {
    const user = await makeUser();
    const agent = await makeAgent();
    workingRun = async () => {
      const context = await A2AContextModel.create({
        actorKind: "user",
        actorId: user.id,
      });
      const task = await A2ATaskModel.create({
        contextId: context.id,
        agentId: agent.id,
        state: "TASK_STATE_WORKING",
      });
      return AgentRunModel.create({
        organizationId: agent.organizationId,
        agentId: agent.id,
        taskId: task.id,
        actorKind: "user",
        actorId: user.id,
        actorUserId: user.id,
        backend: "kubernetes",
        runtimeScope: "local",
        workloadName: `readopt-${task.id}`,
      });
    };
  });
});
