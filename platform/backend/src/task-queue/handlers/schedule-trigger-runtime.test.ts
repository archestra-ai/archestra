import { KubeConfig } from "@kubernetes/client-node";
import { HttpResponse, http } from "msw";
import { vi } from "vitest";
import { serviceAccountUserId } from "@/auth/service-account-user-id";
import config from "@/config";
import { agentSandboxApi } from "@/k8s/agent-runtime/sandbox-api";
import {
  A2ATaskModel,
  AgentRunModel,
  LlmProviderApiKeyModelLinkModel,
  ModelModel,
  ProjectModel,
  ScheduleTriggerModel,
  ScheduleTriggerRunModel,
} from "@/models";
import { kubernetesAgentRuntimeBackendDriver as backend } from "@/services/agent-runtime/backends/kubernetes";
import type { AgentRunCompletion } from "@/services/agent-runtime/backends/types";
import { afterEach, expect, test } from "@/test";
import { useMswServer } from "@/test/msw";
import { handleCheckDueScheduleTriggers } from "./check-due-schedule-triggers-handler";
import { handleScheduleTriggerRunExecution } from "./schedule-trigger-run-handler";

// The manager's own requests, as the cluster sees them: the built-in
// controller that serves these kinds has suites of its own.
vi.mock(
  "@/k8s/agent-runtime/builtin-sandbox-controller",
  async (importOriginal) => ({
    ...(await importOriginal<
      typeof import("@/k8s/agent-runtime/builtin-sandbox-controller")
    >()),
    withBuiltinSandboxes: (customObjectsApi: unknown) => customObjectsApi,
  }),
);

const server = useMswServer();
const clusterOrigin = "https://kubernetes.example.test";

afterEach(() => {
  vi.restoreAllMocks();
  agentSandboxApi.reset();
});

// Exercise the scheduler, task lifecycle, launch-spec construction and real DB.
// Only the external container driver and model-provider network are replaced.
test.for([
  ["succeeded", "user"],
  ["failed", "user"],
  // A service account owns the project and the schedule, and the run is its.
  ["succeeded", "serviceAccount"],
] as const)(
  "scheduled runtime launches once and records %s only after the workload settles (run as a %s)",
  async (
    [outcome, actorKind],
    {
      makeOrganization,
      makeServiceAccount,
      makeAdmin,
      makeMember,
      makeSecret,
      makeLlmProviderApiKey,
      makeInternalAgent,
      makeScheduleTrigger,
      makeScheduleTriggerRun,
    },
  ) => {
    // A dedicated worker has not warmed the web process's capability cache.
    // Exercise real discovery/admission; only the external cluster is replaced.
    vi.restoreAllMocks();
    agentSandboxApi.reset();
    vi.spyOn(KubeConfig.prototype, "loadFromDefault").mockImplementation(
      function (this: KubeConfig) {
        this.loadFromOptions({
          clusters: [{ name: "test", server: clusterOrigin }],
          users: [{ name: "test" }],
          contexts: [{ name: "test", cluster: "test", user: "test" }],
          currentContext: "test",
        });
      },
    );
    serveController(true);
    config.agentRuntime.platformBaseUrl = "https://platform.example.test";
    vi.spyOn(backend, "resolveRuntimeScope").mockReturnValue("test-runtime");
    const launch = vi.spyOn(backend, "launch").mockResolvedValue();
    vi.spyOn(backend, "stageInputs").mockResolvedValue();
    vi.spyOn(backend, "waitUntilRunning").mockResolvedValue();
    vi.spyOn(backend, "streamOutput").mockImplementation(
      async ({ destination }) => {
        destination.end("Dependency review complete.\n");
      },
    );
    vi.spyOn(backend, "snapshotOutput").mockImplementation(
      async ({ destination }) => {
        destination.end("Dependency review complete.\n");
      },
    );
    vi.spyOn(backend, "releaseRun").mockResolvedValue();
    vi.spyOn(backend, "stopRun").mockResolvedValue(undefined);
    let finish!: (result: AgentRunCompletion) => void;
    const completion = new Promise<AgentRunCompletion>((resolve) => {
      finish = resolve;
    });
    vi.spyOn(backend, "waitForCompletion").mockReturnValue(completion);
    vi.stubGlobal(
      "fetch",
      vi.fn(async () => new Response("model unavailable", { status: 400 })),
    );

    const org = await makeOrganization();
    const actor = await makeAdmin();
    await makeMember(actor.id, org.id, { role: "admin" });
    const secret = await makeSecret({
      secret: { apiKey: "test-provider-key" },
    });
    const key = await makeLlmProviderApiKey(org.id, secret.id, {
      provider: "openai",
    });
    const model = await ModelModel.create({
      externalId: "openai/test-runtime-model",
      provider: "openai",
      modelId: "test-runtime-model",
      inputModalities: ["text"],
      outputModalities: ["text"],
      supportsToolCalling: true,
      lastSyncedAt: new Date(),
    });
    await LlmProviderApiKeyModelLinkModel.linkModelsToApiKey(key.id, [
      model.id,
    ]);
    const agent = await makeInternalAgent({
      organizationId: org.id,
      authorId: actor.id,
      modelId: model.id,
      llmApiKeyId: key.id,
      runtime: {
        image: "example.test/dependency-worker:1",
        command: ["dependency-worker"],
        inferenceProtocol: "openai_responses",
        backend: "kubernetes",
        steerMode: "pipe",
        privileged: false,
        environment: null,
        credentials: null,
        ttlHours: null,
        idleTimeoutMinutes: null,
      },
    });
    const serviceAccount =
      actorKind === "serviceAccount"
        ? await makeServiceAccount(org.id, { role: "admin" })
        : null;
    const scheduleActorId = serviceAccount
      ? serviceAccountUserId(serviceAccount.id)
      : actor.id;
    const project = await ProjectModel.create({
      organizationId: org.id,
      userId: scheduleActorId,
      name: "Dependency maintenance",
    });
    expect(project.userId).toBe(scheduleActorId);
    const trigger = await makeScheduleTrigger({
      organizationId: org.id,
      agentId: agent.id,
      actorUserId: scheduleActorId,
      projectId: project.id,
      enabled: false,
    });
    const run = await makeScheduleTriggerRun(trigger.id);

    await Promise.all([
      handleScheduleTriggerRunExecution({ runId: run.id }),
      handleScheduleTriggerRunExecution({ runId: run.id }),
    ]);
    const launched = await ScheduleTriggerRunModel.findById(run.id);
    expect(launched).toMatchObject({
      status: "running",
      error: null,
      completedAt: null,
      chatConversationId: null,
    });
    expect(launched?.runtimeTaskId).toEqual(expect.any(String));
    const taskId = launched?.runtimeTaskId as string;
    await expect.poll(() => launch.mock.calls.length).toBe(1);
    expect(launch.mock.calls[0][0]).toMatchObject({
      image: agent.runtime?.image,
    });
    expect(launch.mock.calls[0][0].env.ARCHESTRA_AGENT_RUNTIME_MODE).toBe(
      "one_shot",
    );
    expect(trigger.actorUserId).toBe(scheduleActorId);
    expect(await AgentRunModel.findByTaskId(taskId)).toMatchObject({
      actorKind,
      actorId: serviceAccount?.id ?? actor.id,
      actorUserId: serviceAccount ? null : actor.id,
      projectId: project.id,
    });

    await handleScheduleTriggerRunExecution({ runId: run.id });
    await handleCheckDueScheduleTriggers();
    expect(launch).toHaveBeenCalledTimes(1);
    expect((await ScheduleTriggerRunModel.findById(run.id))?.status).toBe(
      "running",
    );

    // The launch queue has returned, but another due tick must still see work.
    await ScheduleTriggerModel.update(trigger.id, {
      enabled: true,
      lastExecutedAt: new Date(Date.now() - 120_000),
    });
    await handleCheckDueScheduleTriggers();
    const overlapping = await ScheduleTriggerRunModel.listByTrigger({
      organizationId: org.id,
      triggerId: trigger.id,
    });
    expect(
      overlapping.find((candidate) => candidate.id !== run.id),
    ).toMatchObject({
      status: "failed",
      error: expect.stringContaining(
        `Skipped: run ${run.id} was still in progress`,
      ),
      blockedBy: {
        runId: run.id,
        runtimeTaskId: taskId,
        phase: "running",
        maximumDurationSeconds: config.agentRuntime.defaultTtlHours * 3600,
        deadline: expect.any(String),
      },
    });
    await ScheduleTriggerModel.update(trigger.id, { enabled: false });

    finish({
      outcome,
      reason: outcome === "failed" ? "Container exited with code 1" : undefined,
    });
    await expect
      .poll(async () => (await A2ATaskModel.findById(taskId))?.state)
      .toBe(
        outcome === "succeeded" ? "TASK_STATE_COMPLETED" : "TASK_STATE_FAILED",
      );
    // A later scheduler instance uses only durable state, even for disabled triggers.
    await handleCheckDueScheduleTriggers();
    const settled = await ScheduleTriggerRunModel.findById(run.id);
    expect(settled?.status).toBe(
      outcome === "succeeded" ? "success" : "failed",
    );
    expect(settled?.completedAt).toBeInstanceOf(Date);
    if (outcome === "failed")
      expect(settled?.error).toContain("Container exited with code 1");
    await handleCheckDueScheduleTriggers();
    expect(
      (await ScheduleTriggerRunModel.findById(run.id))?.completedAt,
    ).toEqual(settled?.completedAt);

    // Runtime configuration must never silently fall back to foreground
    // execution when Agent Runtime becomes unavailable.
    agentSandboxApi.reset();
    serveController(false);
    const disabled = await makeScheduleTriggerRun(trigger.id);
    await handleScheduleTriggerRunExecution({ runId: disabled.id });
    expect(await ScheduleTriggerRunModel.findById(disabled.id)).toMatchObject({
      status: "failed",
      error: expect.stringContaining("no Kubernetes cluster"),
      runtimeTaskId: null,
    });
  },
);

function serveController(installed: boolean) {
  for (const [group, resources] of [
    ["agents.x-k8s.io", ["sandboxes"]],
    [
      "extensions.agents.x-k8s.io",
      ["sandboxclaims", "sandboxtemplates", "sandboxwarmpools"],
    ],
  ] as const) {
    server.use(
      http.get(`${clusterOrigin}/apis/${group}/v1beta1`, () =>
        installed
          ? HttpResponse.json({
              kind: "APIResourceList",
              groupVersion: `${group}/v1beta1`,
              resources: resources.map((name) => ({ name })),
            })
          : new HttpResponse("404 page not found\n", { status: 404 }),
      ),
    );
  }
}
