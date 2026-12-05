import { spawnSync } from "node:child_process";
import { writeFileSync } from "node:fs";
import * as k8s from "@kubernetes/client-node";
import { vi } from "vitest";
import config from "@/config";
import { A2AContextModel, A2ATaskModel, AgentRunModel } from "@/models";
import type { AgentRunLaunchSpec } from "@/services/agent-runtime/backends";
import {
  organizationAgentRuntimeTiers,
  resolveRunResources,
  resolveRunWorkspaceStorageSize,
} from "@/services/agent-runtime/runtime-tiers";
import { expect, test } from "@/test";
import {
  resetBuiltinSandboxController,
  startBuiltinSandboxControllerReplica,
} from "./builtin-sandbox-controller";
import manager from "./manager";
import { agentSandboxApi } from "./sandbox-api";
import { agentWarmPoolManager } from "./warm-pool";

// Many runs at once through the real manager, with the cluster failing under
// them, on the controller ARCHESTRA_TEST_SANDBOX_CONTROLLER names ("builtin"
// unless it says "upstream"). The same phases run on each, so their numbers
// compare. Opt in on a disposable Kind cluster:
// ARCHESTRA_TEST_SANDBOX_STRESS_CONTEXT=kind-archestra \
//   ARCHESTRA_TEST_AGENT_IMAGE=ghcr.io/archestra-ai/agent-codex:<tag> \
//   pnpm --dir backend exec vitest run src/k8s/agent-runtime/builtin-sandbox-stress.cluster.test.ts
const clusterContext = process.env.ARCHESTRA_TEST_SANDBOX_STRESS_CONTEXT;
const controller =
  process.env.ARCHESTRA_TEST_SANDBOX_CONTROLLER === "upstream"
    ? "upstream"
    : "builtin";
const image =
  process.env.ARCHESTRA_TEST_AGENT_IMAGE ??
  "ghcr.io/archestra-ai/agent-codex:latest";
const RUNS = Number(process.env.ARCHESTRA_TEST_SANDBOX_STRESS_RUNS ?? 20);
const REPORT = process.env.ARCHESTRA_TEST_SANDBOX_STRESS_REPORT;
const kubeconfigPath = `${process.env.HOME}/.kube/config`;

const { testNamespace } = vi.hoisted(() => ({
  testNamespace: `sbx-stress-${process.pid}`,
}));
vi.mock("@/config", async () =>
  (await import("@/test/mocks/config")).configModuleMock({
    orchestrator: {
      kubernetes: {
        namespace: testNamespace,
        kubeconfig: `${process.env.HOME}/.kube/config`,
        loadKubeconfigFromCurrentCluster: false,
      },
    },
  }),
);

test.skipIf(!clusterContext?.startsWith("kind-"))(
  `${RUNS} runs at once, with failures, on the ${controller} controller`,
  async ({ makeOrganization, makeUser, makeAgent }) => {
    const namespace = testNamespace;
    const report: Record<string, unknown> = { controller, runs: RUNS };
    kubectl(["create", "namespace", namespace]);
    config.agentRuntime.warmPoolSize = 1;
    config.agentRuntime.warmPoolMaxPools = 1;
    config.agentRuntime.workspaceStorageSize = "1Gi";
    config.agentRuntime.workspaceStorageGiB = 1;
    config.agentRuntime.workspaceStorageClass = undefined;
    config.agentRuntime.nodeSelector = {};
    config.orchestrator.kubernetes.namespace = namespace;
    config.orchestrator.kubernetes.kubeconfig = kubeconfigPath;
    config.agentRuntime.sandboxController = controller;
    const kubeConfig = new k8s.KubeConfig();
    kubeConfig.loadFromFile(kubeconfigPath);
    kubeConfig.setCurrentContext(clusterContext ?? "");
    const core = kubeConfig.makeApiClient(k8s.CoreV1Api);
    vi.spyOn(agentSandboxApi, "isInstalled", "get").mockReturnValue(true);
    // Another platform replica reconciles the same objects the whole time.
    const stopReplica =
      controller === "builtin"
        ? startBuiltinSandboxControllerReplica(core)
        : () => {};
    const org = await makeOrganization({
      defaultEnvironmentNamespace: namespace,
      agentRuntimeTiers: {
        tiers: [
          {
            name: "S",
            cpuRequest: 0.1,
            cpuLimit: null,
            memoryRequestMiB: 128,
            memoryLimitMiB: null,
            warmSpares: 3,
            workspaceGiB: 1,
          },
        ],
        defaultTier: "S",
      },
    });
    const user = await makeUser();
    const runtime = {
      image,
      command: ["/bin/sh"],
      inferenceProtocol: "anthropic" as const,
      backend: "kubernetes" as const,
      steerMode: "tmux_keys" as const,
      privileged: false,
      resources: { cpuRequest: "100m", memoryRequest: "128Mi" },
      environment: null,
      credentials: null,
      ttlHours: 1,
      idleTimeoutMinutes: 5,
    };
    const agent = await makeAgent({ organizationId: org.id, runtime });
    const context = await A2AContextModel.create({
      actorKind: "user",
      actorId: user.id,
    });
    const tiers = await organizationAgentRuntimeTiers(org.id);
    const specBase = {
      poolScope: `${org.id}:default`,
      agentRuntimeId: agent.id,
      runtimeScope: namespace,
      image: runtime.image,
      privileged: false,
      resources: resolveRunResources("S", tiers),
      secretEnv: {},
      activeDeadlineSeconds: 1800,
      workspaceStorageSize: resolveRunWorkspaceStorageSize("S", tiers),
      nodeSelector: {},
      imagePullSecrets: [],
      inputFileCount: 0,
      effectiveNetworkPolicy: { source: "built_in" as const, policy: null },
    };
    async function makeRun(command: string, name?: string) {
      const task = await A2ATaskModel.create({
        contextId: context.id,
        agentId: agent.id,
        state: "TASK_STATE_WORKING",
      });
      const workloadName = name ?? `workspace-${task.id.slice(0, 8)}`;
      const session = await AgentRunModel.create({
        taskId: task.id,
        agentId: agent.id,
        organizationId: org.id,
        actorKind: "user",
        actorId: user.id,
        actorUserId: user.id,
        backend: "kubernetes",
        runtimeScope: namespace,
        workloadName,
      });
      const spec: AgentRunLaunchSpec = {
        ...specBase,
        taskId: task.id,
        frozenName: workloadName,
        tier: "S",
        warmTiers: [],
        env: { ARCHESTRA_AGENT_RUNTIME_TASK_ID: task.id },
        command: ["/bin/sh", "-c", command],
      };
      return { session, spec };
    }
    function pods(): Array<{
      metadata: {
        name: string;
        uid: string;
        labels?: Record<string, string>;
        deletionTimestamp?: string;
      };
      status?: { phase?: string };
    }> {
      return JSON.parse(kubectl(["-n", namespace, "get", "pods", "-o", "json"]))
        .items;
    }
    function podFor(name: string) {
      return pods().find(
        (pod) =>
          pod.metadata.labels?.["archestra.io/agent-workspace"] === name &&
          !pod.metadata.deletionTimestamp,
      );
    }
    function exec(name: string, command: string) {
      const pod = podFor(name);
      if (!pod) throw new Error(`no pod for ${name}`);
      return kubectl([
        "-n",
        namespace,
        "exec",
        pod.metadata.name,
        "-c",
        "agent-runtime",
        "--",
        "/bin/sh",
        "-c",
        command,
      ]).trim();
    }
    const turnDone = (name: string, taskId: string) =>
      until(() => {
        try {
          return (
            exec(name, `cat /var/run/archestra/turns/${taskId}.exit`) === "0"
          );
        } catch {
          return false;
        }
      });

    let passed = false;
    try {
      // Warm capacity for an Agent with a recent run.
      await makeRun("true");
      await agentWarmPoolManager.reconcile();
      const poolReady = await timed(() =>
        until(
          () =>
            pods().filter(
              (pod) =>
                pod.metadata.labels?.["archestra.io/warm-pool"] &&
                !pod.metadata.labels?.["archestra.io/agent-workspace"] &&
                pod.status?.phase === "Running",
            ).length >= 3,
        ),
      );
      report.warmPoolReadyMs = poolReady.ms;

      // 1. A launch storm. The built-in controller also restarts partway.
      const runs = await Promise.all(
        Array.from({ length: RUNS }, (_, index) =>
          makeRun(`printf 'first-${index}\\n' >> /home/node/result; echo DONE`),
        ),
      );
      const restart =
        controller === "builtin"
          ? sleep(3_000).then(() => resetBuiltinSandboxController())
          : Promise.resolve();
      const launched = await Promise.all(
        runs.map(async (run) => {
          const started = performance.now();
          await manager.launch(run.spec);
          await turnDone(run.session.workloadName, run.session.taskId);
          return performance.now() - started;
        }),
      );
      await restart;
      report.launchToFirstTurnMs = percentiles(launched);
      const outcomes = await Promise.all(
        runs.map((run) => manager.waitForCompletion({ session: run.session })),
      );
      expect(outcomes.every((outcome) => outcome.outcome === "succeeded")).toBe(
        true,
      );
      const warmReused = runs.filter(
        (run) =>
          podFor(run.session.workloadName)?.metadata.labels?.[
            "archestra.io/warm-pool"
          ],
      ).length;
      report.servedWarm = warmReused;
      for (const [index, run] of runs.entries()) {
        expect(exec(run.session.workloadName, "cat /home/node/result")).toBe(
          `first-${index}`,
        );
      }

      // 2. Every workspace pod is lost at once (a node going away).
      const before = new Map(
        runs.map((run) => [
          run.session.workloadName,
          podFor(run.session.workloadName)?.metadata.uid,
        ]),
      );
      kubectl([
        "-n",
        namespace,
        "delete",
        "pods",
        "-l",
        "archestra.io/agent-workspace",
        "--grace-period=0",
        "--wait=false",
      ]);
      const recovered = await timed(() =>
        until(() =>
          runs.every((run) => {
            const pod = podFor(run.session.workloadName);
            return (
              pod?.status?.phase === "Running" &&
              pod.metadata.uid !== before.get(run.session.workloadName)
            );
          }),
        ),
      );
      report.allPodsLostRecoveryMs = recovered.ms;
      for (const [index, run] of runs.entries()) {
        await until(() => {
          try {
            return (
              exec(run.session.workloadName, "cat /home/node/result") ===
              `first-${index}`
            );
          } catch {
            return false;
          }
        });
      }

      // 3. Suspend everything, then resume everything, all at once.
      const suspended = await timed(async () => {
        await Promise.all(
          runs.map((run) => manager.suspendWorkspace(run.session)),
        );
        await until(() => {
          const left = runs
            .map((run) => podFor(run.session.workloadName))
            .filter((pod) => pod !== undefined)
            .map(
              (pod) =>
                `${pod.metadata.name} ${pod.status?.phase} uid=${pod.metadata.uid}`,
            );
          if (left.length) throw new Error(`still running: ${left.join(", ")}`);
          return true;
        });
      });
      const resumed = await timed(() =>
        Promise.all(runs.map((run) => manager.resumeWorkspace(run.session))),
      );
      report.suspendAllMs = suspended.ms;
      report.resumeAllMs = resumed.ms;
      for (const [index, run] of runs.entries()) {
        expect(exec(run.session.workloadName, "cat /home/node/result")).toBe(
          `first-${index}`,
        );
      }

      // 4. A second turn on every workspace at once.
      const nexts = await Promise.all(
        runs.map((run, index) =>
          makeRun(
            `test "$ARCHESTRA_AGENT_RUNTIME_CONTINUE" = 1; printf 'second-${index}\\n' >> /home/node/result`,
            run.session.workloadName,
          ),
        ),
      );
      const continued = await timed(() =>
        Promise.all(
          nexts.map(async (next) => {
            await manager.continueRun(next);
            await turnDone(next.session.workloadName, next.session.taskId);
          }),
        ),
      );
      report.continueAllMs = continued.ms;
      for (const [index, next] of nexts.entries()) {
        expect(exec(next.session.workloadName, "cat /home/node/result")).toBe(
          `first-${index}\nsecond-${index}`,
        );
      }

      // 5. Remove everything at once; nothing may be left behind.
      config.agentRuntime.warmPoolSize = 0;
      const removed = await timed(async () => {
        await Promise.all(
          nexts.map((next) => manager.deleteWorkspace(next.session)),
        );
        await agentWarmPoolManager.reconcile();
        // The platform reconciles the warm pool on a timer; a pool whose
        // claims were still going away is deleted on a later pass.
        await until(async () => {
          const left = leftovers();
          if (!left) return true;
          await agentWarmPoolManager.reconcile();
          throw new Error(left);
        }, 300_000);
      });
      report.deleteAllMs = removed.ms;
      process.stdout.write(`STRESS ${JSON.stringify(report)}\n`);
      if (REPORT) writeFileSync(REPORT, JSON.stringify(report, null, 2));
      passed = true;
    } finally {
      stopReplica();
      resetBuiltinSandboxController();
      // KEEP=1 leaves a failed run's namespace for a look.
      if (passed || process.env.ARCHESTRA_TEST_SANDBOX_STRESS_KEEP !== "1") {
        kubectl(["delete", "namespace", namespace, "--wait=false"]);
      } else {
        process.stdout.write(`KEPT namespace ${namespace}\n`);
      }
    }

    // What is still in the namespace, or "" when nothing is.
    function leftovers() {
      const kinds = ["pods", "persistentvolumeclaims", "services"];
      if (controller === "builtin") kinds.push("configmaps");
      const left = kinds.flatMap((kind) =>
        JSON.parse(
          kubectl([
            "-n",
            namespace,
            "get",
            kind,
            ...(kind === "configmaps"
              ? ["-l", "archestra.io/builtin-sandbox-kind"]
              : []),
            "-o",
            "json",
          ]),
        ).items.map(
          (item: { metadata: { name: string; deletionTimestamp?: string } }) =>
            `${kind}/${item.metadata.name}${item.metadata.deletionTimestamp ? " (deleting)" : ""}`,
        ),
      );
      return left.join(", ");
    }
  },
  3_600_000,
);

function kubectl(args: string[]) {
  const result = spawnSync(
    "kubectl",
    [`--context=${clusterContext}`, ...args],
    { encoding: "utf8", timeout: 60_000 },
  );
  if (result.status !== 0)
    throw new Error(result.stderr || String(result.error));
  return result.stdout;
}

async function until(
  check: () => boolean | Promise<boolean>,
  timeoutMs = 600_000,
) {
  const deadline = Date.now() + timeoutMs;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (error) {
      lastError = error;
    }
    await sleep(500);
  }
  throw new Error(`Timed out: ${String(lastError)}`);
}

async function timed<T>(fn: () => Promise<T>) {
  const started = performance.now();
  const value = await fn();
  return { value, ms: Math.round(performance.now() - started) };
}

function percentiles(samples: number[]) {
  const sorted = [...samples].sort((a, b) => a - b);
  const at = (q: number) =>
    Math.round(
      sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))],
    );
  return { p50: at(0.5), p95: at(0.95), max: at(1) };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
