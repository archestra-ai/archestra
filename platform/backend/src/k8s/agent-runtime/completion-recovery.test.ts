import { EventEmitter } from "node:events";
import { Exec, KubeConfig } from "@kubernetes/client-node";
import { HttpResponse, http } from "msw";
import { vi } from "vitest";
import type WebSocket from "ws";
import { A2AManager } from "@/agents/a2a/a2a-manager";
import { a2aTaskRunService } from "@/agents/a2a/a2a-task-run-service";
import config from "@/config";
import logger from "@/logging";
import {
  A2AArtifactModel,
  A2AContextModel,
  A2ATaskModel,
  AgentRunModel,
} from "@/models";
import type { AgentRunLaunchSpec } from "@/services/agent-runtime/backends";
import { afterEach, test as base, beforeEach, expect } from "@/test";
import { useMswServer } from "@/test/msw";
import type { AgentRunRecord } from "@/types";
import manager from "./manager";
import { MEMORY_EVENTS_SEPARATOR } from "./memory-kill";
import {
  AGENT_RUNTIME_CREDENTIALS_TASK_ANNOTATION,
  AGENT_RUNTIME_TASK_LABEL,
} from "./naming";
import { agentSandboxApi } from "./sandbox-api";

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

vi.mock("@/logging");
// The singleton caches clients: keep this fake cluster out of shared workers.
vi.mock("@/config", async () =>
  (await import("@/test/mocks/config")).configModuleMock({
    orchestrator: {
      kubernetes: { kubeconfig: "", loadKubeconfigFromCurrentCluster: false },
    },
  }),
);

const podStartTimeoutSeconds = config.agentRuntime.podStartTimeoutSeconds;
const origin = "https://kubernetes.example.test";
const sandboxUrl = `${origin}/apis/agents.x-k8s.io/v1beta1/namespaces/test/sandboxes/:name`;
const podsUrl = `${origin}/api/v1/namespaces/test/pods`;
const server = useMswServer();
const test = base.extend<{ run: AgentRunRecord }>({
  run: async ({ makeOrganization, makeUser, makeAgent }, use) => {
    const organization = await makeOrganization();
    const user = await makeUser();
    const agent = await makeAgent({ organizationId: organization.id });
    const context = await A2AContextModel.create({
      actorKind: "user",
      actorId: user.id,
    });
    const task = await A2ATaskModel.create({
      contextId: context.id,
      agentId: agent.id,
      state: "TASK_STATE_WORKING",
    });
    await use(
      await AgentRunModel.create({
        taskId: task.id,
        agentId: agent.id,
        organizationId: organization.id,
        actorKind: "user",
        actorId: user.id,
        actorUserId: user.id,
        backend: "kubernetes",
        runtimeScope: "test",
        workloadName: "completion-test",
      }),
    );
  },
});

beforeEach(() => {
  vi.spyOn(agentSandboxApi, "isInstalled", "get").mockReturnValue(true);
  vi.spyOn(KubeConfig.prototype, "loadFromDefault").mockImplementation(
    function (this: KubeConfig) {
      this.loadFromOptions({
        clusters: [{ name: "test", server: origin }],
        users: [{ name: "test" }],
        contexts: [{ name: "test", cluster: "test", user: "test" }],
        currentContext: "test",
      });
    },
  );
  server.use(
    http.get(
      `${origin}/apis/extensions.agents.x-k8s.io/v1beta1/namespaces/test/sandboxclaims/:name`,
      () => new HttpResponse(null, { status: 404 }),
    ),
    http.get(sandboxUrl, () => HttpResponse.json({ status: {} })),
    http.get(podsUrl, () =>
      HttpResponse.json({
        items: [{ metadata: { name: "worker" }, status: { phase: "Running" } }],
      }),
    ),
  );
  completeExec();
});
afterEach(async () => {
  await a2aTaskRunService.failInFlightRuns();
  config.agentRuntime.podStartTimeoutSeconds = podStartTimeoutSeconds;
  vi.restoreAllMocks();
  vi.useRealTimers();
});

test("recovers a cold workspace that starts after five minutes within the configured timeout", async ({
  run,
}) => {
  config.agentRuntime.podStartTimeoutSeconds = 900;
  vi.useFakeTimers({ toFake: ["Date"] });
  let polls = 0;
  server.use(
    http.get(
      `${origin}/api/v1/namespaces/test/secrets/:name`,
      () => new HttpResponse(null, { status: 404 }),
    ),
    http.get(sandboxUrl, () =>
      HttpResponse.json({ metadata: { name: run.workloadName }, spec: {} }),
    ),
    http.patch(sandboxUrl, () => HttpResponse.json({})),
    http.get(podsUrl, () => {
      polls++;
      if (polls === 1) vi.setSystemTime(Date.now() + 6 * 60_000);
      return HttpResponse.json({
        items: [
          {
            metadata: { name: "worker" },
            status: { phase: polls === 1 ? "Pending" : "Running" },
          },
        ],
      });
    }),
  );
  const exec = completeExec("present");

  await expect(manager.recoverRun(run)).resolves.toBeUndefined();
  expect(polls).toBeGreaterThan(1);
  expect(exec).toHaveBeenCalledOnce();
});

test.for([
  { name: "the cluster accepts it", status: 200 },
  { name: "the cluster refuses it", status: 403 },
])(
  "prompts the Pod to load the turn's credentials before publishing the turn, and recovers when $name",
  async ({ status }, { run }) => {
    const prompts: unknown[] = [];
    server.use(
      http.get(
        `${origin}/api/v1/namespaces/test/secrets/:name`,
        () => new HttpResponse(null, { status: 404 }),
      ),
      http.get(sandboxUrl, () =>
        HttpResponse.json({ metadata: { name: run.workloadName }, spec: {} }),
      ),
      http.patch(sandboxUrl, () => HttpResponse.json({})),
      http.patch(`${podsUrl}/:name`, async ({ request, params }) => {
        prompts.push({ pod: params.name, body: await request.json() });
        return HttpResponse.json({}, { status });
      }),
    );
    const exec = completeExec("present");

    await expect(manager.recoverRun(run)).resolves.toBeUndefined();
    // A changed Pod makes the kubelet reload the mounted Secret at once.
    expect(prompts).toEqual([
      {
        pod: "worker",
        body: {
          metadata: {
            annotations: {
              [AGENT_RUNTIME_CREDENTIALS_TASK_ANNOTATION]: run.taskId,
            },
          },
        },
      },
    ]);
    expect(exec).toHaveBeenCalledOnce();
  },
);

test("fails a pending workspace at the configured timeout without executing its turn", async ({
  run,
}) => {
  config.agentRuntime.podStartTimeoutSeconds = 60;
  vi.useFakeTimers({ toFake: ["Date"] });
  let polls = 0;
  server.use(
    http.get(
      `${origin}/api/v1/namespaces/test/secrets/:name`,
      () => new HttpResponse(null, { status: 404 }),
    ),
    http.get(sandboxUrl, () =>
      HttpResponse.json({ metadata: { name: run.workloadName }, spec: {} }),
    ),
    http.patch(sandboxUrl, () => HttpResponse.json({})),
    http.get(podsUrl, () => {
      polls++;
      vi.setSystemTime(Date.now() + 60_000);
      return HttpResponse.json({
        items: [{ metadata: { name: "worker" }, status: { phase: "Pending" } }],
      });
    }),
  );
  const exec = completeExec();

  await expect(manager.recoverRun(run)).rejects.toThrow(
    "The run could not be resumed within 60 seconds. Last observed startup step: Waiting for a node.",
  );
  expect(polls).toBe(1);
  expect(exec).not.toHaveBeenCalled();
});

// Another repository is a different Agent; a new tag of the same one moves
// the workspace instead (below).
test.for([
  ["registry.example/other-agent:2", false, "software image"],
  ["registry.example/agent:1", true, "access to the host system"],
  [
    "registry.example/other-agent:2",
    true,
    "software image and access to the host system",
  ],
] as const)(
  "refuses a changed image %s with privileged=%s before modifying the saved workspace",
  async ([image, privileged, changed], { run }) => {
    server.use(
      http.get(sandboxUrl, () =>
        HttpResponse.json({
          metadata: { name: run.workloadName },
          spec: {
            podTemplate: {
              spec: {
                containers: [
                  { name: "agent-runtime", image: "registry.example/agent:1" },
                ],
              },
            },
          },
        }),
      ),
    );
    const spec: AgentRunLaunchSpec = {
      taskId: run.taskId,
      agentRuntimeId: run.agentId,
      frozenName: run.workloadName,
      runtimeScope: run.runtimeScope,
      image,
      privileged,
      command: ["/bin/true"],
      resources: { cpuRequest: "100m", memoryRequest: "128Mi" },
      tier: null,
      warmTiers: [],
      egress: null,
      env: {},
      secretEnv: {},
      activeDeadlineSeconds: 600,
      workspaceStorageSize: "1Gi",
      nodeSelector: {},
      imagePullSecrets: [],
      inputFileCount: 0,
      effectiveNetworkPolicy: { source: "built_in", policy: null },
    };
    const exec = completeExec();
    for (let attempt = 0; attempt < 2; attempt++) {
      await expect(manager.continueRun({ session: run, spec })).rejects.toThrow(
        `This run cannot resume because these Agent settings changed: ${changed}. Start a new run from the Agent page to use the updated settings. Saved files are kept until their retention deadline.`,
      );
    }
    expect(exec).not.toHaveBeenCalled();
  },
);

test("moves the saved workspace to a new tag of its Agent's own image", async ({
  run,
}) => {
  let savedImage = "registry.example/agent:1";
  const patches: unknown[] = [];
  server.use(
    http.get(sandboxUrl, () =>
      HttpResponse.json({
        metadata: { name: run.workloadName },
        spec: {
          podTemplate: {
            spec: {
              containers: [{ name: "agent-runtime", image: savedImage }],
            },
          },
        },
      }),
    ),
    http.patch(sandboxUrl, async ({ request }) => {
      const body = (await request.json()) as {
        spec?: {
          podTemplate?: { spec?: { containers?: { image: string }[] } };
        };
      };
      patches.push(body);
      const moved = body.spec?.podTemplate?.spec?.containers?.[0]?.image;
      if (moved) savedImage = moved;
      return HttpResponse.json({});
    }),
    http.get(podsUrl, () => HttpResponse.json({ items: [] })),
  );
  const spec: AgentRunLaunchSpec = {
    taskId: run.taskId,
    agentRuntimeId: run.agentId,
    frozenName: run.workloadName,
    runtimeScope: run.runtimeScope,
    image: "registry.example/agent:2",
    privileged: false,
    command: ["/bin/true"],
    resources: { cpuRequest: "100m", memoryRequest: "128Mi" },
    tier: null,
    warmTiers: [],
    egress: null,
    env: {},
    secretEnv: {},
    activeDeadlineSeconds: 600,
    workspaceStorageSize: "1Gi",
    nodeSelector: {},
    imagePullSecrets: [],
    inputFileCount: 0,
    effectiveNetworkPolicy: { source: "built_in", policy: null },
  };
  completeExec();

  // The turn itself needs more of the cluster than this test serves; what
  // matters is that the workspace moved rather than the run being refused.
  const error = await manager.continueRun({ session: run, spec }).then(
    () => null,
    (e: unknown) => e,
  );
  expect(String((error as Error | null)?.message)).not.toContain(
    "This run cannot resume",
  );
  expect(patches.slice(0, 2)).toEqual([
    { spec: { operatingMode: "Suspended" } },
    {
      spec: {
        podTemplate: {
          spec: {
            containers: [
              { name: "agent-runtime", image: "registry.example/agent:2" },
            ],
          },
        },
      },
    },
  ]);
});

test.for([60, 900])(
  "keeps image migration's five-minute pod-removal budget with a %i-second startup timeout",
  async (timeout, { run }) => {
    config.agentRuntime.podStartTimeoutSeconds = timeout;
    vi.useFakeTimers({ toFake: ["Date"] });
    let polls = 0;
    const patches: unknown[] = [];
    const image = config.agentRuntime.catalogImages["claude-code"];
    server.use(
      http.get(sandboxUrl, () =>
        HttpResponse.json({
          metadata: { name: run.workloadName },
          spec: {
            podTemplate: {
              spec: {
                containers: [
                  {
                    name: "agent-runtime",
                    image: image.replace(/:[^/]+$/, ":previous"),
                  },
                ],
              },
            },
          },
        }),
      ),
      http.patch(sandboxUrl, async ({ request }) => {
        patches.push(await request.json());
        return HttpResponse.json({});
      }),
      http.get(podsUrl, () => {
        polls++;
        vi.setSystemTime(Date.now() + 60_000);
        return HttpResponse.json({
          items: [
            {
              metadata: {
                name: "worker",
                deletionTimestamp: new Date().toISOString(),
              },
              status: { phase: "Succeeded" },
            },
          ],
        });
      }),
    );
    const spec: AgentRunLaunchSpec = {
      taskId: run.taskId,
      agentRuntimeId: run.agentId,
      frozenName: run.workloadName,
      runtimeScope: run.runtimeScope,
      image,
      command: ["/bin/true"],
      privileged: false,
      resources: { cpuRequest: "100m", memoryRequest: "128Mi" },
      tier: null,
      warmTiers: [],
      egress: null,
      env: {},
      secretEnv: {},
      activeDeadlineSeconds: 600,
      workspaceStorageSize: "1Gi",
      nodeSelector: {},
      imagePullSecrets: [],
      inputFileCount: 0,
      effectiveNetworkPolicy: { source: "built_in", policy: null },
    };
    const exec = completeExec();

    await expect(manager.continueRun({ session: run, spec })).rejects.toThrow(
      "The Agent did not stop in time to update its software image",
    );
    expect(polls).toBe(5);
    expect(patches).toEqual([{ spec: { operatingMode: "Suspended" } }]);
    expect(exec).not.toHaveBeenCalled();
  },
);

for (const endpoint of [sandboxUrl, podsUrl]) {
  test.for([429, 500, 502, 503, 504])(
    `recovers HTTP %i from ${endpoint} without losing the result`,
    async (status, { run }) => {
      let requests = 0;
      server.use(
        http.get(endpoint, () => {
          requests++;
          if (requests <= 3)
            return HttpResponse.json(
              { message: "temporarily unavailable" },
              { status },
            );
          return endpoint === sandboxUrl
            ? HttpResponse.json({ status: {} })
            : HttpResponse.json({
                items: [
                  {
                    metadata: { name: "worker" },
                    status: { phase: "Running" },
                  },
                ],
              });
        }),
      );
      await expect(
        manager.waitForCompletion({ session: run, pollIntervalMs: 1 }),
      ).resolves.toEqual({ outcome: "succeeded" });
      expect(requests).toBe(4);
    },
  );

  test(`recovers a real request timeout from ${endpoint}`, async ({ run }) => {
    // Keep the production HTTP client and AbortSignal; shorten only the clock.
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(50));
    let requests = 0;
    server.use(
      http.get(endpoint, async ({ request }) => {
        requests++;
        if (requests === 1) {
          await new Promise<void>((resolve) =>
            request.signal.addEventListener("abort", () => resolve(), {
              once: true,
            }),
          );
        }
        return endpoint === sandboxUrl
          ? HttpResponse.json({ status: {} })
          : HttpResponse.json({
              items: [
                { metadata: { name: "worker" }, status: { phase: "Running" } },
              ],
            });
      }),
    );
    await expect(
      manager.waitForCompletion({ session: run, pollIntervalMs: 1 }),
    ).resolves.toEqual({ outcome: "succeeded" });
    expect(requests).toBe(2);
  });
}

test.for(["disconnect", "timeout", "ECONNRESET", "ETIMEDOUT"])(
  "recovers a result-read %s",
  async (failure, { run }) => {
    let attempts = 0;
    const success = completeExec();
    const original = success.getMockImplementation();
    if (!original) throw new Error("Missing exec boundary");
    if (failure === "timeout") {
      const timer = setTimeout;
      vi.spyOn(globalThis, "setTimeout").mockImplementation(((
        fn: (...args: unknown[]) => void,
        ms?: number,
        ...rest: unknown[]
      ) => timer(fn, ms === 30_000 ? 10 : ms, ...rest)) as typeof setTimeout);
    }
    success.mockImplementation(async (...args) => {
      attempts++;
      if (attempts > 1) return original(...args);
      if (failure === "ECONNRESET" || failure === "ETIMEDOUT")
        throw Object.assign(new Error("connection lost"), { code: failure });
      const connection = socket();
      if (failure === "disconnect")
        setTimeout(() => connection.emit("close"), 0);
      return connection;
    });
    await expect(
      manager.waitForCompletion({ session: run, pollIntervalMs: 1 }),
    ).resolves.toEqual({ outcome: "succeeded" });
    expect(attempts).toBe(2);
  },
);

test("keeps monitoring a sustained outage with capped backoff and cancels during the wait", async ({
  run,
}) => {
  vi.useFakeTimers();
  const controller = new AbortController();
  let requests = 0;
  server.use(
    http.get(sandboxUrl, () => {
      requests++;
      return new HttpResponse(null, { status: 503 });
    }),
  );
  const result = manager.waitForCompletion({
    session: run,
    abortSignal: controller.signal,
  });
  let settled = false;
  void result.then(() => {
    settled = true;
  });
  // Drive more failures than a conventional retry budget. A monitoring outage
  // must never become permission to stop an independently running worker.
  for (let i = 0; i < 12; i++) await vi.advanceTimersByTimeAsync(30_000);
  expect(settled).toBe(false);
  expect(requests).toBeGreaterThanOrEqual(12);
  expect(requests).toBeLessThanOrEqual(16);
  controller.abort();
  await expect(result).resolves.toEqual({ outcome: "aborted" });
  const count = requests;
  await vi.advanceTimersByTimeAsync(60_000);
  expect(requests).toBe(count);
});

test.for([0, 7])(
  "still returns the worker's actual exit status %i after an outage",
  async (exitCode, { run }) => {
    server.use(
      http.get(sandboxUrl, () => new HttpResponse(null, { status: 503 }), {
        once: true,
      }),
    );
    completeExec(String(exitCode));
    await expect(
      manager.waitForCompletion({ session: run, pollIntervalMs: 1 }),
    ).resolves.toEqual(
      exitCode === 0
        ? { outcome: "succeeded" }
        : {
            outcome: "failed",
            reason: "The Agent Runtime turn exited with status 7",
            failure: { code: "turn.exit_status", retriable: false },
          },
    );
  },
);

test("propagates a custom image failure without a platform code registry", async ({
  run,
}) => {
  completeExec(
    `42\n${JSON.stringify({ version: 1, code: "custom_indexer.dataset_missing", message: "The selected dataset is unavailable. Choose an existing dataset." })}`,
  );
  await expect(manager.waitForCompletion({ session: run })).resolves.toEqual({
    outcome: "failed",
    reason:
      "The selected dataset is unavailable. Choose an existing dataset. (Runtime exit status 42.)",
    failure: { code: "image.custom_indexer.dataset_missing", retriable: false },
  });
});

test("does not expose malformed failure payloads", async ({ run }) => {
  completeExec("78\nsynthetic-secret-and-private-diagnostics");
  await expect(manager.waitForCompletion({ session: run })).resolves.toEqual({
    outcome: "failed",
    reason: "The Agent Runtime turn exited with status 78",
    failure: { code: "turn.exit_status", retriable: false },
  });
});

test("a successful exit ignores an optional failure envelope", async ({
  run,
}) => {
  completeExec(
    `0\n${JSON.stringify({ version: 1, code: "custom_error", message: "Earlier error" })}`,
  );
  await expect(manager.waitForCompletion({ session: run })).resolves.toEqual({
    outcome: "succeeded",
  });
});

test("still fails when the sandbox was deleted", async ({ run }) => {
  server.use(
    http.get(sandboxUrl, () => new HttpResponse(null, { status: 404 })),
  );
  await expect(
    manager.waitForCompletion({ session: run, pollIntervalMs: 1 }),
  ).resolves.toEqual({
    outcome: "failed",
    reason: "The Agent Sandbox no longer exists",
    failure: { code: "run.workspace_missing", retriable: false },
  });
});

test.for(["Finished", "SandboxExpired"])(
  "still fails on confirmed sandbox %s",
  async (condition, { run }) => {
    server.use(
      http.get(sandboxUrl, () =>
        HttpResponse.json({
          status: {
            conditions: [
              {
                type: condition,
                reason: condition,
                status: "True",
                message: "Workspace ended",
              },
            ],
          },
        }),
      ),
    );
    completeExec("");
    await expect(
      manager.waitForCompletion({ session: run, pollIntervalMs: 1 }),
    ).resolves.toEqual({
      outcome: "failed",
      reason: "Workspace ended",
      failure: {
        code:
          condition === "SandboxExpired"
            ? "run.deadline_exceeded"
            : "pod.failed",
        retriable: false,
      },
    });
  },
);

const POD_SUCCEEDED_SANDBOX = {
  status: {
    conditions: [
      {
        type: "Finished",
        status: "True",
        reason: "PodSucceeded",
        message: "Pod completed successfully",
      },
    ],
  },
};

test("a pod that exited cleanly under a turn and is gone is an interrupted turn, not a failed pod", async ({
  run,
}) => {
  server.use(
    http.get(sandboxUrl, () => HttpResponse.json(POD_SUCCEEDED_SANDBOX)),
    http.get(podsUrl, () => HttpResponse.json({ items: [] })),
  );
  const exec = completeExec();
  const completion = await manager.waitForCompletion({
    session: run,
    pollIntervalMs: 1,
  });
  expect(completion.outcome).toBe("failed");
  expect(completion.failure).toEqual({
    code: "turn.interrupted",
    retriable: true,
  });
  expect(completion.reason).toContain(
    "The run's pod stopped before the turn finished.",
  );
  expect(completion.reason).toContain("Spot VM preemption");
  expect(completion.reason).not.toContain("Pod completed successfully");
  expect(exec).not.toHaveBeenCalled();
});

test("a pod the kubelet stopped for a node shutdown is reported as evicted", async ({
  run,
}) => {
  server.use(
    http.get(sandboxUrl, () => HttpResponse.json(POD_SUCCEEDED_SANDBOX)),
    http.get(podsUrl, () =>
      HttpResponse.json({
        items: [
          {
            metadata: { name: "worker" },
            status: {
              phase: "Succeeded",
              reason: "Terminated",
              message:
                "Pod was terminated in response to imminent node shutdown.",
              conditions: [
                {
                  type: "DisruptionTarget",
                  status: "True",
                  reason: "TerminationByKubelet",
                  message:
                    "Pod was terminated in response to imminent node shutdown.",
                },
              ],
              containerStatuses: [
                {
                  name: "agent-runtime",
                  state: { terminated: { exitCode: 0, reason: "Completed" } },
                },
              ],
            },
          },
        ],
      }),
    ),
  );
  const exec = completeExec();
  const completion = await manager.waitForCompletion({
    session: run,
    pollIntervalMs: 1,
  });
  expect(completion.outcome).toBe("failed");
  expect(completion.failure).toEqual({ code: "pod.evicted", retriable: true });
  expect(completion.reason).toContain("test/worker");
  expect(completion.reason).toContain("TerminationByKubelet");
  expect(completion.reason).toContain("imminent node shutdown");
  expect(completion.reason).not.toContain("Pod completed successfully");
  expect(exec).not.toHaveBeenCalled();
});

test.for([
  {
    name: "container memory termination",
    spec: {
      containers: [
        { name: "agent-runtime", resources: { limits: { memory: "8Gi" } } },
      ],
    },
    status: {
      phase: "Failed",
      containerStatuses: [
        {
          name: "agent-runtime",
          state: {
            terminated: {
              exitCode: 137,
              signal: 9,
              reason: "OOMKilled",
              message: "Container exceeded its memory limit",
            },
          },
        },
      ],
    },
    details: [
      "agent-runtime",
      "OOMKilled",
      "exit code 137",
      "signal 9",
      "memory limit 8Gi",
      "Container exceeded its memory limit",
    ],
    failure: { code: "pod.oom_killed", retriable: false },
  },
  {
    name: "node eviction",
    status: {
      phase: "Failed",
      reason: "Evicted",
      message: "The node was low on resource: ephemeral-storage.",
    },
    details: ["Evicted", "The node was low on resource: ephemeral-storage."],
    failure: { code: "pod.evicted", retriable: true },
  },
  {
    name: "workspace initialization failure",
    status: {
      phase: "Failed",
      initContainerStatuses: [
        {
          name: "initialize-workspace",
          state: {
            terminated: {
              exitCode: 1,
              reason: "Error",
              message: "Could not initialize the workspace volume",
            },
          },
        },
      ],
    },
    details: [
      "initialize-workspace",
      "exit code 1",
      "Could not initialize the workspace volume",
    ],
    failure: { code: "pod.failed", retriable: false },
  },
  {
    name: "missing termination diagnostics",
    status: { phase: "Failed" },
    details: ["Kubernetes reported no additional failure details"],
    failure: { code: "pod.failed", retriable: false },
  },
  {
    name: "pod disruption",
    status: {
      phase: "Failed",
      conditions: [
        {
          type: "DisruptionTarget",
          status: "True",
          reason: "TerminationByKubelet",
          message: "Kubelet is terminating the pod.",
        },
      ],
      containerStatuses: [
        {
          name: "completed-helper",
          state: { terminated: { exitCode: 0, reason: "Completed" } },
        },
      ],
    },
    details: ["TerminationByKubelet", "Kubelet is terminating the pod."],
    failure: { code: "pod.evicted", retriable: true },
  },
])(
  "preserves Kubernetes diagnostics for $name instead of a generic Sandbox summary",
  async ({ spec, status, details, failure }, { run }) => {
    server.use(
      http.get(sandboxUrl, () =>
        HttpResponse.json({
          status: {
            conditions: [
              {
                type: "Finished",
                status: "True",
                reason: "PodFailed",
                message: "Pod failed",
              },
            ],
          },
        }),
      ),
      http.get(podsUrl, () =>
        HttpResponse.json({
          items: [
            { metadata: { name: "worker", namespace: "test" }, spec, status },
          ],
        }),
      ),
    );
    const exec = completeExec();
    const completion = await manager.waitForCompletion({ session: run });
    expect(completion.outcome).toBe("failed");
    expect(completion.reason).toContain("test/worker");
    for (const detail of details) expect(completion.reason).toContain(detail);
    expect(completion.failure).toEqual(failure);
    expect(completion.reason).not.toContain("exit code 0");
    expect(exec).not.toHaveBeenCalled();
  },
);

test("reports a failed pod before the Sandbox controller publishes its finished condition", async ({
  run,
}) => {
  server.use(
    http.get(podsUrl, () =>
      HttpResponse.json({
        items: [
          {
            metadata: { name: "worker" },
            status: {
              phase: "Failed",
              reason: "Evicted",
              message: "The node was low on resource: memory.",
            },
          },
        ],
      }),
    ),
  );
  const exec = completeExec();
  await expect(
    manager.waitForCompletion({ session: run }),
  ).resolves.toMatchObject({
    outcome: "failed",
    reason: expect.stringContaining("Evicted"),
  });
  expect(exec).not.toHaveBeenCalled();
});

test("keeps Sandbox expiry context alongside pod termination diagnostics", async ({
  run,
}) => {
  server.use(
    http.get(sandboxUrl, () =>
      HttpResponse.json({
        status: {
          conditions: [
            {
              type: "Finished",
              status: "True",
              reason: "SandboxExpired",
              message: "The saved files have reached their retention deadline.",
            },
          ],
        },
      }),
    ),
    http.get(podsUrl, () =>
      HttpResponse.json({
        items: [
          {
            metadata: { name: "worker" },
            status: {
              phase: "Failed",
              containerStatuses: [
                {
                  name: "agent-runtime",
                  state: {
                    terminated: { exitCode: 143, signal: 15, reason: "Error" },
                  },
                },
              ],
            },
          },
        ],
      }),
    ),
  );
  const completion = await manager.waitForCompletion({ session: run });
  expect(completion.reason).toContain("exit code 143");
  expect(completion.reason).toContain("SandboxExpired");
  expect(completion.reason).toContain(
    "The saved files have reached their retention deadline.",
  );
});

test("keeps a recorded successful turn ahead of a finished Sandbox condition", async ({
  run,
}) => {
  server.use(
    http.get(sandboxUrl, () =>
      HttpResponse.json({
        status: {
          conditions: [
            {
              type: "Finished",
              status: "True",
              reason: "PodFailed",
              message: "Pod failed",
            },
          ],
        },
      }),
    ),
  );
  completeExec("0");
  await expect(manager.waitForCompletion({ session: run })).resolves.toEqual({
    outcome: "succeeded",
  });
});

test("bounds and strips terminal control sequences from pod diagnostics without including the pod spec", async ({
  run,
}) => {
  server.use(
    http.get(podsUrl, () =>
      HttpResponse.json({
        items: [
          {
            metadata: { name: "worker" },
            spec: {
              containers: [
                {
                  name: "agent-runtime",
                  env: [{ name: "API_KEY", value: "synthetic-private-value" }],
                },
              ],
            },
            status: {
              phase: "Failed",
              reason: "Evicted",
              message: `\u001b[31m${"diagnostic ".repeat(600)}\u001b[0m\u0000`,
              containerStatuses: [
                {
                  name: "agent-runtime",
                  state: {
                    terminated: {
                      exitCode: 137,
                      reason: "OOMKilled",
                      message: "termination ".repeat(600),
                    },
                  },
                },
                {
                  name: "helper",
                  state: {
                    terminated: { exitCode: 1, message: "helper ".repeat(600) },
                  },
                },
              ],
            },
          },
        ],
      }),
    ),
  );
  const completion = await manager.waitForCompletion({ session: run });
  expect(completion.reason).toContain("OOMKilled");
  expect(completion.reason).toContain("truncated");
  expect(completion.reason?.length).toBeLessThanOrEqual(4096);
  expect(completion.reason).not.toContain("\u001b");
  expect(completion.reason).not.toContain("\u0000");
  expect(completion.reason).not.toContain("synthetic-private-value");
});

test("preserves failed-pod diagnostics while resuming a workspace, before executing a turn", async ({
  run,
}) => {
  server.use(
    http.get(
      `${origin}/api/v1/namespaces/test/secrets/:name`,
      () => new HttpResponse(null, { status: 404 }),
    ),
    http.get(sandboxUrl, () =>
      HttpResponse.json({ metadata: { name: run.workloadName }, spec: {} }),
    ),
    http.patch(sandboxUrl, () => HttpResponse.json({})),
    http.get(podsUrl, () =>
      HttpResponse.json({
        items: [
          {
            metadata: { name: "worker" },
            status: {
              phase: "Failed",
              reason: "Evicted",
              message: "The node was low on resource: memory.",
            },
          },
        ],
      }),
    ),
  );
  const exec = completeExec();
  await expect(manager.recoverRun(run)).rejects.toThrow("Evicted");
  expect(exec).not.toHaveBeenCalled();
});

test.for([401, 403, 422])(
  "does not hide permanent HTTP %i failures",
  async (status, { run }) => {
    let requests = 0;
    server.use(
      http.get(sandboxUrl, () => {
        requests++;
        return new HttpResponse(null, { status });
      }),
    );
    await expect(
      manager.waitForCompletion({ session: run, pollIntervalMs: 1 }),
    ).rejects.toMatchObject({ code: status });
    expect(requests).toBe(1);
  },
);

test("does not retry a command that actually failed", async ({ run }) => {
  vi.spyOn(Exec.prototype, "exec").mockImplementation(async (...args) => {
    args[8]?.({ status: "Failure" });
    return socket();
  });
  await expect(
    manager.waitForCompletion({ session: run, pollIntervalMs: 1 }),
  ).rejects.toThrow("Command in Agent Runtime pod failed");
});

test.for(["success", "worker-failure", "cancel"] as const)(
  "re-adopted lifecycle preserves work through a timeout and settles %s correctly",
  async (outcome, { run }) => {
    // Exercise the real lifecycle without waiting for the production 5s poll.
    const timer = setTimeout;
    vi.spyOn(globalThis, "setTimeout").mockImplementation(((
      fn: (...args: unknown[]) => void,
      ms?: number,
      ...rest: unknown[]
    ) => timer(fn, ms === 5_000 ? 1 : ms, ...rest)) as typeof setTimeout);
    const timeout = AbortSignal.timeout.bind(AbortSignal);
    vi.spyOn(AbortSignal, "timeout").mockImplementation(() => timeout(100));
    const lifecycle = new A2AManager({ taskMode: "full" });
    const commands: string[] = [];
    let observations = 0;
    let recovering = true;
    let suspended = false;
    server.use(
      http.patch(sandboxUrl, async ({ request }) => {
        const body = (await request.json()) as {
          spec?: { operatingMode?: string };
        };
        if (body.spec?.operatingMode === "Suspended") suspended = true;
        return HttpResponse.json({});
      }),
      http.get(
        `${origin}/api/v1/namespaces/test/secrets/:name`,
        () => new HttpResponse(null, { status: 404 }),
      ),
      http.delete(
        `${origin}/api/v1/namespaces/test/secrets/:name`,
        () => new HttpResponse(null, { status: 404 }),
      ),
      http.get(sandboxUrl, async ({ request }) => {
        if (recovering) {
          recovering = false;
          return HttpResponse.json({
            metadata: { labels: { [AGENT_RUNTIME_TASK_LABEL]: run.taskId } },
            spec: {},
          });
        }
        observations++;
        if (observations === 1) {
          await new Promise<void>((resolve) =>
            request.signal.addEventListener("abort", () => resolve(), {
              once: true,
            }),
          );
        } else if (observations === 3) {
          // The follower reads the Sandbox once more to suspend a run that
          // failed or was cancelled; this is not another lifecycle poll.
          return HttpResponse.json({
            metadata: { name: run.workloadName },
            spec: {},
          });
        } else {
          expect((await A2ATaskModel.findById(run.taskId))?.state).toBe(
            "TASK_STATE_WORKING",
          );
          expect(
            (await AgentRunModel.findByTaskId(run.taskId))?.endedAt,
          ).toBeNull();
          expect(commands.some((command) => command.includes(".cancel"))).toBe(
            false,
          );
          if (outcome === "cancel") {
            await lifecycle.cancelTask({
              actor: {
                kind: "user",
                id: run.actorId,
                organizationId: run.organizationId,
              },
              agentId: run.agentId,
              request: { id: run.taskId },
            });
            return new HttpResponse(null, { status: 503 });
          }
        }
        return HttpResponse.json({ status: {} });
      }),
    );
    vi.spyOn(Exec.prototype, "exec").mockImplementation(async (...args) => {
      const command = (args[3] as string[]).join(" ");
      commands.push(command);
      if (command.includes("read-turn-result"))
        args[4]?.write(outcome === "worker-failure" ? "7" : "0");
      else if (command.includes(".log"))
        args[4]?.write("===ARCHESTRA-FINAL-ANSWER===\nRecovered answer");
      args[8]?.({ status: "Success" });
      return socket();
    });
    const adoption = lifecycle.adoptAgentRun({
      taskId: run.taskId,
      session: run,
    });
    if (outcome === "worker-failure")
      await expect(adoption).rejects.toThrow("turn exited with status 7");
    else await adoption;
    expect(observations).toBe(outcome === "success" ? 2 : 3);
    expect(suspended).toBe(outcome !== "success");
    expect((await A2ATaskModel.findById(run.taskId))?.state).toBe(
      outcome === "success"
        ? "TASK_STATE_COMPLETED"
        : outcome === "cancel"
          ? "TASK_STATE_CANCELED"
          : "TASK_STATE_FAILED",
    );
    if (outcome === "success") {
      expect(await A2AArtifactModel.findByTaskId(run.taskId)).toEqual([
        expect.objectContaining({
          name: "agent-response",
          parts: [{ text: "Recovered answer" }],
        }),
      ]);
      expect(commands.some((command) => command.includes(".cancel"))).toBe(
        false,
      );
    } else {
      expect(commands.some((command) => command.includes(".cancel"))).toBe(
        true,
      );
    }
    expect(
      (await AgentRunModel.findByTaskId(run.taskId))?.endedAt,
    ).toBeInstanceOf(Date);
  },
);

test("cancellation wins over a successful in-flight result read", async ({
  run,
}) => {
  const controller = new AbortController();
  vi.spyOn(Exec.prototype, "exec").mockImplementation(async (...args) => {
    controller.abort();
    args[4]?.write("0");
    args[8]?.({ status: "Success" });
    return socket();
  });
  await expect(
    manager.waitForCompletion({ session: run, abortSignal: controller.signal }),
  ).resolves.toEqual({ outcome: "aborted" });
});

test.for([403, 503])(
  "persists a readable HTTP %i connection failure when a recovered run ends",
  async (status, { run }) => {
    server.use(
      http.get(
        `${origin}/api/v1/namespaces/test/secrets/:name`,
        () => new HttpResponse(null, { status: 404 }),
      ),
      http.delete(
        `${origin}/api/v1/namespaces/test/secrets/:name`,
        () => new HttpResponse(null, { status: 404 }),
      ),
      http.get(sandboxUrl, () =>
        HttpResponse.json({
          metadata: { labels: { [AGENT_RUNTIME_TASK_LABEL]: run.taskId } },
          spec: {},
          status: {},
        }),
      ),
    );
    let observations = 0;
    vi.spyOn(Exec.prototype, "exec").mockImplementation(async (...args) => {
      if ((args[3] as string[]).join(" ").includes("read-turn-result")) {
        observations++;
        // The real SDK handshake shape is covered by exec-handshake.unit.test.
        throw {
          message: `Unexpected server response: ${status}`,
          target: { authorization: "synthetic-private-token" },
        };
      }
      args[8]?.({ status: "Success" });
      return socket();
    });
    const lifecycle = new A2AManager({ taskMode: "full" });
    const reason = `Agent Runtime exec connection failed (HTTP ${status})`;
    await expect(
      lifecycle.adoptAgentRun({ taskId: run.taskId, session: run }),
    ).rejects.toThrow(reason);
    expect(await A2ATaskModel.findById(run.taskId)).toMatchObject({
      state: "TASK_STATE_FAILED",
      statusReason: reason,
    });
    expect(observations).toBe(1);
    expect(
      (await AgentRunModel.findByTaskId(run.taskId))?.endedAt,
    ).toBeInstanceOf(Date);
  },
);

test("an already canceled monitor makes no requests", async ({ run }) => {
  const exec = completeExec();
  let requests = 0;
  server.use(
    http.get(sandboxUrl, () => {
      requests++;
      return HttpResponse.json({ status: {} });
    }),
  );
  await expect(
    manager.waitForCompletion({
      session: run,
      abortSignal: AbortSignal.abort(),
    }),
  ).resolves.toEqual({ outcome: "aborted" });
  expect(requests).toBe(0);
  expect(exec).not.toHaveBeenCalled();
});

function socket(): WebSocket {
  return Object.assign(new EventEmitter(), {
    terminate: vi.fn(),
  }) as unknown as WebSocket;
}

function completeExec(output = "0") {
  return vi
    .spyOn(Exec.prototype, "exec")
    .mockImplementation(async (...args) => {
      args[4]?.write(output);
      args[8]?.({ status: "Success" });
      return socket();
    });
}

const RATE_LIMIT_ENVELOPE = JSON.stringify({
  version: 1,
  code: "claude_rate_limit",
  message: "Claude Code reached a rate limit.",
});
const PANE_EXITED_ENVELOPE = JSON.stringify({
  version: 1,
  code: "runtime.pane_exited",
  message: "The agent process exited before it reported a result.",
});

test.for([
  { name: "a memory kill inside the running pod", killed: true, exit: null },
  {
    name: "the node's OOM killer inside the running pod",
    killed: true,
    exit: null,
    nodeOom: true,
  },
  {
    name: "a failed command without a memory kill",
    killed: false,
    exit: null,
  },
  {
    name: "a failed command after the memory warden stopped a command",
    killed: false,
    exit: null,
    warden: true,
  },
  {
    name: "a turn that ends non-zero after a memory kill",
    killed: true,
    exit: "7",
  },
  {
    name: "a turn whose image reported its own failure after a memory kill",
    killed: true,
    exit: `7\n${RATE_LIMIT_ENVELOPE}`,
  },
  {
    name: "a pane that exited after a memory kill",
    killed: true,
    exit: `75\n${PANE_EXITED_ENVELOPE}`,
  },
  {
    name: "a workspace that finished while the pod runs, after a memory kill",
    killed: true,
    finished: true,
  },
  {
    name: "a container without the counters",
    killed: false,
    exit: "7",
    counters: false,
    polls: 5,
  },
])(
  "$name: a turn that fails is checked against the cgroup's memory counters",
  async (
    {
      killed,
      exit = null,
      finished = false,
      counters = true,
      polls = 2,
      nodeOom = false,
      warden = false,
    },
    { run },
  ) => {
    let turnReads = 0;
    let memoryReads = 0;
    if (finished) {
      // The workspace finishes after the turn was first seen running.
      let sandboxReads = 0;
      server.use(
        http.get(sandboxUrl, () =>
          HttpResponse.json({
            status:
              ++sandboxReads < polls
                ? {}
                : {
                    conditions: [
                      {
                        type: "Finished",
                        status: "True",
                        reason: "PodFailed",
                        message: "Pod failed",
                      },
                    ],
                  },
          }),
        ),
      );
    }
    useRunningTierPod();
    // The counters when the turn was first seen running, then after the
    // failure: the kernel killed the run's tsc, shell and tmux server while
    // PID 1 and the pod lived on.
    // A warden stop (a command the agent survives) shows only in warden_stop.
    const counters_ = (kills: number, stops = 0) =>
      counters
        ? `low 0\nhigh 0\nmax 1203\noom ${nodeOom ? 0 : kills}\noom_kill ${kills}\noom_group_kill 0\npeak ${kills && !nodeOom ? 8 * GIB : nodeOom ? 3 * GIB : 2 * GIB}\nlimit ${8 * GIB}\nwarden_stop ${stops}\n`
        : `peak \nlimit \n`;
    vi.spyOn(Exec.prototype, "exec").mockImplementation(async (...args) => {
      const command = (args[3] as string[]).join(" ");
      if (command.includes("read-memory-events")) {
        memoryReads++;
        args[4]?.write(counters_(killed ? 1 : 0, warden ? 1 : 0));
        args[8]?.({ status: "Success" });
      } else if (command.includes("read-turn-result")) {
        // No result until the last poll. Then either the turn has ended with
        // the given status, or the poll's own shell is killed.
        turnReads++;
        const kills = turnReads < polls || !killed ? 0 : 1;
        const stops = warden && turnReads > 1 ? 1 : 0;
        if (turnReads < polls || finished) {
          args[4]?.write(
            `\n${MEMORY_EVENTS_SEPARATOR}\n${counters_(kills, stops)}`,
          );
          args[8]?.({ status: "Success" });
        } else if (exit !== null) {
          // The counters are read after the result: the kill that ended the
          // turn is in the same output.
          args[4]?.write(
            `${exit}\n\n${MEMORY_EVENTS_SEPARATOR}\n${counters_(kills)}`,
          );
          args[8]?.({ status: "Success" });
        } else {
          args[8]?.({
            status: "Failure",
            message: "command terminated with non-zero exit code",
          });
        }
      } else {
        args[8]?.({ status: "Success" });
      }
      return socket();
    });
    const completion = manager.waitForCompletion({
      session: run,
      pollIntervalMs: 1,
    });
    const described =
      "The run ran out of memory. The agent-runtime container reached its memory limit of 8 GiB at tier S (peak usage 8 GiB), and the kernel killed a process of the run. Start the run again at a larger tier, or have the agent run memory-heavy commands, such as type checks, test suites and builds, one at a time and with fewer workers.";
    if (!counters) {
      await expect(completion).resolves.toEqual({
        outcome: "failed",
        reason: "The Agent Runtime turn exited with status 7",
        failure: { code: "turn.exit_status", retriable: false },
      });
      // The counters come with each poll: no command of their own.
      expect(memoryReads).toBe(0);
      expect(turnReads).toBe(polls);
      return;
    }
    if (finished) {
      const result = await completion;
      expect(result).toMatchObject({
        outcome: "failed",
        failure: { code: "pod.oom_killed", retriable: false },
      });
      expect(result.reason).toContain(described);
      expect(result.reason).toContain("Pod failed");
      // The poll that saw the workspace finish carried the counters.
      expect(memoryReads).toBe(0);
      return;
    }
    if (killed && exit?.includes("claude_rate_limit")) {
      // The image's own diagnosis stands; the kill is noted after it.
      const result = await completion;
      expect(result).toMatchObject({
        outcome: "failed",
        failure: { code: "image.claude_rate_limit", retriable: true },
      });
      expect(result.reason).toContain("Claude Code reached a rate limit.");
      expect(result.reason?.endsWith(described)).toBe(true);
    } else if (killed && exit !== null) {
      const result = await completion;
      expect(result).toMatchObject({
        outcome: "failed",
        failure: { code: "pod.oom_killed", retriable: false },
      });
      // The kill comes first; the exit it led to is kept after it.
      expect(result.reason).toContain(described);
      expect(result.reason).toContain(`status ${exit.split("\n")[0]}`);
    } else if (killed && nodeOom) {
      // The cgroup never hit its own limit: the node ran out of memory, so the
      // size was not the cause and the run is not pod.oom_killed.
      await expect(completion).resolves.toEqual({
        outcome: "failed",
        reason:
          "The kernel killed a process of the run because the node ran out of memory; the agent-runtime container did not reach its 8 GiB limit at tier S (peak usage 3 GiB). Start the run again.",
        failure: { code: "turn.process_exited", retriable: false },
      });
    } else if (killed) {
      await expect(completion).resolves.toEqual({
        outcome: "failed",
        reason: described,
        failure: { code: "pod.oom_killed", retriable: false },
      });
    } else {
      await expect(completion).rejects.toThrow(
        "Command in Agent Runtime pod failed",
      );
    }
    // A poll that ended the turn carried its own counters; a poll whose command
    // failed is followed by one read of them.
    expect(memoryReads).toBe(exit === null ? 1 : 0);
    expect(turnReads).toBe(polls);
  },
);

test.for(["the command fails in the pod", "the kubelet refuses the exec"])(
  "a container the kernel killed as a whole is reported from its pod's status, not as an unknown failure: %s",
  async (shape, { run }) => {
    // memory.oom.group: the kernel kills every process in the container, PID 1
    // included. The poll's command fails, nothing can be read from the
    // container, and the kubelet reports the exit a few polls later.
    let podReadsAfterKill: number | null = null;
    server.use(
      http.get(podsUrl, () => {
        if (podReadsAfterKill !== null) podReadsAfterKill++;
        const exited = podReadsAfterKill !== null && podReadsAfterKill > 2;
        return HttpResponse.json({
          items: [
            {
              ...tierPod(),
              status: exited
                ? {
                    phase: "Failed",
                    containerStatuses: [
                      {
                        name: "agent-runtime",
                        containerID: "containerd://first",
                        state: {
                          terminated: {
                            exitCode: 137,
                            reason: "OOMKilled",
                            finishedAt: "2026-11-01T12:50:30Z",
                          },
                        },
                      },
                    ],
                  }
                : tierPod().status,
            },
          ],
        });
      }),
    );
    let turnReads = 0;
    vi.spyOn(Exec.prototype, "exec").mockImplementation(async (...args) => {
      const command = (args[3] as string[]).join(" ");
      if (command.includes("read-turn-result") && ++turnReads === 1) {
        args[4]?.write(
          `\n${MEMORY_EVENTS_SEPARATOR}\noom 0\noom_kill 0\npeak ${2 * GIB}\nlimit ${8 * GIB}\n`,
        );
        args[8]?.({ status: "Success" });
        return socket();
      }
      // The container is gone: nothing runs in it any more.
      podReadsAfterKill ??= 0;
      if (shape === "the kubelet refuses the exec") {
        throw { message: "Unexpected server response: 500" };
      }
      args[8]?.({
        status: "Failure",
        message: "container is in CONTAINER_EXITED state",
      });
      return socket();
    });
    const result = await manager.waitForCompletion({
      session: run,
      pollIntervalMs: 1,
    });
    expect(result).toMatchObject({
      outcome: "failed",
      failure: { code: "pod.oom_killed", retriable: false },
    });
    expect(result.reason?.split("\n")[0]).toBe(
      "The run ran out of memory. The kernel killed every process in the agent-runtime container (OOMKilled, exit code 137) at 2026-11-01 12:50:30 UTC. It has a memory limit of 8 GiB at tier S. Start the run again at a larger tier, or have the agent run memory-heavy commands, such as type checks, test suites and builds, one at a time and with fewer workers.",
    );
    expect(result.reason).toContain(
      "Container agent-runtime: OOMKilled (exit code 137, memory limit 8Gi)",
    );
  },
);

test("a process killed for memory while the turn goes on is reported, and the turn is not failed for it", async ({
  run,
}) => {
  useRunningTierPod();
  const warn = vi.mocked(logger.warn);
  warn.mockClear();
  let turnReads = 0;
  vi.spyOn(Exec.prototype, "exec").mockImplementation(async (...args) => {
    const command = (args[3] as string[]).join(" ");
    if (command.includes("read-turn-result")) {
      turnReads++;
      // Single-process OOM kill: the agent's type check dies on the second
      // poll, the agent goes on and finishes its turn on the fourth.
      const kills = turnReads >= 2 ? 1 : 0;
      args[4]?.write(
        `${turnReads === 4 ? "0\n" : ""}\n${MEMORY_EVENTS_SEPARATOR}\noom ${kills}\noom_kill ${kills}\npeak ${(kills ? 8 : 2) * GIB}\nlimit ${8 * GIB}\n`,
      );
    }
    args[8]?.({ status: "Success" });
    return socket();
  });
  await expect(
    manager.waitForCompletion({ session: run, pollIntervalMs: 1 }),
  ).resolves.toEqual({ outcome: "succeeded" });
  const reports = warn.mock.calls.filter(
    ([, message]) =>
      message ===
      "The kernel killed a process of an Agent Runtime run for memory",
  );
  // Once, when it happened: later polls see the same count.
  expect(reports).toHaveLength(1);
  expect(reports[0]?.[0]).toMatchObject({
    taskId: run.taskId,
    podName: "worker",
    tier: "S",
    killed: 1,
    atLimit: true,
    memoryLimitBytes: 8 * GIB,
  });
});

const GIB = 1024 ** 3;

/** A running pod of tier S with an 8Gi limit, as the platform creates it. */
function tierPod() {
  return {
    metadata: { name: "worker" },
    spec: {
      containers: [
        {
          name: "agent-runtime",
          env: [{ name: "ARCHESTRA_AGENT_RUNTIME_TIER", value: "S" }],
          resources: { limits: { memory: "8Gi" } },
        },
      ],
    },
    status: {
      phase: "Running",
      containerStatuses: [
        {
          name: "agent-runtime",
          containerID: "containerd://first",
          state: { running: {} },
        },
      ],
    },
  };
}

function useRunningTierPod() {
  server.use(
    http.get(podsUrl, () => HttpResponse.json({ items: [tierPod()] })),
  );
}
