import { spawnSync } from "node:child_process";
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
import { withBuiltinSandboxes } from "./builtin-sandbox-controller";
import manager from "./manager";
import { agentSandboxApi } from "./sandbox-api";
import { agentWarmPoolManager } from "./warm-pool";

// The manager's whole run lifecycle against a real cluster, with warm
// capacity, under the controller ARCHESTRA_TEST_SANDBOX_CONTROLLER names
// ("builtin" unless it says "upstream"). Opt in on a disposable Kind cluster:
// ARCHESTRA_TEST_SANDBOX_MANAGER_CONTEXT=kind-archestra \
//   pnpm --dir backend exec vitest run src/k8s/agent-runtime/builtin-sandbox-manager.cluster.test.ts
const clusterContext = process.env.ARCHESTRA_TEST_SANDBOX_MANAGER_CONTEXT;
const controller =
  process.env.ARCHESTRA_TEST_SANDBOX_CONTROLLER === "upstream"
    ? "upstream"
    : "builtin";
const image =
  process.env.ARCHESTRA_TEST_AGENT_IMAGE ??
  "ghcr.io/archestra-ai/agent-codex:latest";
const kubeconfigPath = `${process.env.HOME}/.kube/config`;
const SANDBOX_KINDS: Record<string, { group: string; plural: string }> = {
  sandboxes: { group: "agents.x-k8s.io", plural: "sandboxes" },
  sandboxclaims: {
    group: "extensions.agents.x-k8s.io",
    plural: "sandboxclaims",
  },
  sandboxtemplates: {
    group: "extensions.agents.x-k8s.io",
    plural: "sandboxtemplates",
  },
  sandboxwarmpools: {
    group: "extensions.agents.x-k8s.io",
    plural: "sandboxwarmpools",
  },
};

const { testNamespace } = vi.hoisted(() => ({
  testNamespace: `sbx-manager-${process.pid}`,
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
  `runs, suspends, continues and removes workspaces on the ${controller} controller`,
  async ({ makeOrganization, makeUser, makeAgent }) => {
    const namespace = testNamespace;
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
    const custom = kubeConfig.makeApiClient(k8s.CustomObjectsApi);
    const sandboxApi =
      controller === "builtin" ? withBuiltinSandboxes(custom, core) : custom;
    vi.spyOn(agentSandboxApi, "isInstalled", "get").mockReturnValue(true);
    const org = await makeOrganization({
      defaultEnvironmentNamespace: namespace,
      // Small enough for three workspaces on a one-node cluster.
      agentRuntimeTiers: {
        tiers: [
          {
            name: "S",
            cpuRequest: 0.1,
            cpuLimit: null,
            memoryRequestMiB: 128,
            memoryLimitMiB: null,
            warmSpares: 1,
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
    // A second definition with the same configuration must not allocate another pool.
    await makeAgent({ organizationId: org.id, runtime });
    const context = await A2AContextModel.create({
      actorKind: "user",
      actorId: user.id,
    });
    // What a launch resolves for the tier, so a run matches the pool kept for it.
    const tiers = await organizationAgentRuntimeTiers(org.id);
    const specBase = {
      poolScope: `${org.id}:default`,
      agentRuntimeId: agent.id,
      runtimeScope: namespace,
      image: runtime.image,
      privileged: false,
      resources: resolveRunResources("S", tiers),
      secretEnv: { TEST_PRIVATE_VALUE: "isolated-test-value" },
      activeDeadlineSeconds: 600,
      workspaceStorageSize: resolveRunWorkspaceStorageSize("S", tiers),
      nodeSelector: {},
      imagePullSecrets: [],
      inputFileCount: 0,
      effectiveNetworkPolicy: { source: "built_in" as const, policy: null },
    };
    async function makeRun(name?: string) {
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
        command: [
          "/bin/sh",
          "-c",
          'printf "%s\\n" "$TEST_PRIVATE_VALUE" >> /home/node/result; echo WARM_OK',
        ],
      };
      return { session, spec };
    }
    // oxlint-disable-next-line typescript/no-explicit-any -- untyped cluster objects
    async function objects(kind: string): Promise<any[]> {
      const sandboxKind = SANDBOX_KINDS[kind];
      if (!sandboxKind) return clusterObjects(kind);
      const listed = (await sandboxApi.listNamespacedCustomObject({
        ...sandboxKind,
        version: "v1beta1",
        namespace,
      })) as { items: { metadata: { name: string } }[] };
      // A list carries no status under either controller's contract here.
      return Promise.all(
        listed.items.map((item) =>
          sandboxApi.getNamespacedCustomObject({
            ...sandboxKind,
            version: "v1beta1",
            namespace,
            name: item.metadata.name,
          }),
        ),
      );
    }
    // oxlint-disable-next-line typescript/no-explicit-any -- untyped cluster objects
    function clusterObjects(kind: string): any[] {
      return JSON.parse(kubectl(["-n", namespace, "get", kind, "-o", "json"]))
        .items;
    }
    function podFor(name: string) {
      return clusterObjects("pods").find(
        (pod: { metadata: { labels?: Record<string, string> } }) =>
          pod.metadata.labels?.["archestra.io/agent-workspace"] === name,
      );
    }
    function exec(name: string, command: string) {
      return kubectl([
        "-n",
        namespace,
        "exec",
        podFor(name).metadata.name,
        "-c",
        "agent-runtime",
        "--",
        "/bin/sh",
        "-c",
        command,
      ]).trim();
    }
    try {
      // Only Agents with a recent run receive warm capacity.
      await makeRun();
      await agentWarmPoolManager.reconcile();
      await until(
        async () =>
          (await objects("sandboxwarmpools"))[0]?.status?.readyReplicas === 1,
      );
      expect(await objects("sandboxwarmpools")).toHaveLength(1);
      const warmPod = clusterObjects("pods")[0];
      expect(JSON.stringify(warmPod.spec)).not.toContain("TEST_PRIVATE_VALUE");
      expect(JSON.stringify(warmPod.spec)).not.toContain(agent.id);
      const first = await makeRun();
      const second = await makeRun();
      first.spec.renewableCredentials = {
        TEST_RENEWABLE: {
          credentialId: "test-binding",
          value: "projected-value",
          expiresAt: Date.now() + 60 * 60_000,
        },
      };
      const start = Date.now();
      await Promise.all([
        manager.launch(first.spec),
        manager.launch(second.spec),
      ]);
      const elapsed = Date.now() - start;
      for (const run of [first, second])
        await until(
          () =>
            exec(
              run.session.workloadName,
              `cat /var/run/archestra/turns/${run.session.taskId}.exit`,
            ) === "0",
        );
      for (const run of [first, second]) {
        expect(
          await manager.waitForCompletion({ session: run.session }),
        ).toEqual({ outcome: "succeeded" });
      }
      const firstPod = podFor(first.session.workloadName);
      const secondPod = podFor(second.session.workloadName);
      expect(firstPod.metadata.uid).not.toBe(secondPod.metadata.uid);
      expect([firstPod.metadata.uid, secondPod.metadata.uid]).toContain(
        warmPod.metadata.uid,
      );
      expect(exec(first.session.workloadName, "cat /home/node/result")).toBe(
        "isolated-test-value",
      );
      expect(exec(second.session.workloadName, "cat /home/node/result")).toBe(
        "isolated-test-value",
      );
      await until(
        async () =>
          (await objects("sandboxwarmpools"))[0]?.status?.readyReplicas === 1,
      );
      expect(await objects("sandboxclaims")).toHaveLength(2);
      const connection = await manager.getWorkspaceConnection(first.session);
      expect(connection?.shellCommand).toContain(firstPod.metadata.name);
      expect(
        JSON.parse(
          exec(
            first.session.workloadName,
            "cat /var/run/archestra/credentials/current.json",
          ),
        ).credentials.TEST_RENEWABLE.value,
      ).toBe("projected-value");
      exec(
        first.session.workloadName,
        "rm /var/run/archestra/credentials/current.json",
      );
      await manager.refreshCredentials(first.session);
      expect(
        JSON.parse(
          exec(
            first.session.workloadName,
            "cat /var/run/archestra/credentials/current.json",
          ),
        ).credentials.TEST_RENEWABLE.value,
      ).toBe("projected-value");
      await manager.releaseRun(first.session);
      expect(
        JSON.parse(
          exec(
            first.session.workloadName,
            "cat /var/run/archestra/credentials/current.json",
          ),
        ),
      ).toEqual({});
      config.agentRuntime.warmPoolSize = 0;
      await agentWarmPoolManager.reconcile();
      expect((await objects("sandboxwarmpools"))[0].spec.replicas).toBe(0);
      await until(() => clusterObjects("persistentvolumeclaims").length === 2);
      await manager.suspendWorkspace(first.session);
      await until(() => !podFor(first.session.workloadName));
      await manager.resumeWorkspace(first.session);
      expect(exec(first.session.workloadName, "cat /home/node/result")).toBe(
        "isolated-test-value",
      );
      const next = await makeRun(first.session.workloadName);
      next.spec.command = [
        "/bin/sh",
        "-c",
        'test "$ARCHESTRA_AGENT_RUNTIME_CONTINUE" = 1; printf continued >> /home/node/result',
      ];
      next.spec.secretEnv = {};
      await manager.continueRun(next);
      await until(
        () =>
          exec(
            next.session.workloadName,
            `cat /var/run/archestra/turns/${next.session.taskId}.exit`,
          ) === "0",
      );
      await manager.recoverRun(next.session);
      expect(exec(next.session.workloadName, "cat /home/node/result")).toBe(
        "isolated-test-value\ncontinued",
      );
      await manager.deleteWorkspace(first.session);
      await manager.deleteWorkspace(second.session);
      await until(
        async () =>
          (await objects("sandboxclaims")).length === 0 &&
          clusterObjects("persistentvolumeclaims").length === 0,
      );
      await agentWarmPoolManager.reconcile();
      expect(await objects("sandboxwarmpools")).toHaveLength(0);
      expect(await objects("sandboxtemplates")).toHaveLength(0);
      // Nothing of the run is left behind.
      await until(() => clusterObjects("pods").length === 0);
      process.stdout.write(
        `${controller}: warm allocation plus concurrent cold fallback ${elapsed}ms.\n`,
      );
    } finally {
      kubectl(["delete", "namespace", namespace, "--wait=false"]);
    }
  },
  900_000,
);

function kubectl(args: string[]) {
  const result = spawnSync(
    "kubectl",
    [`--context=${clusterContext}`, ...args],
    { encoding: "utf8", timeout: 15_000 },
  );
  if (result.status !== 0)
    throw new Error(result.stderr || String(result.error));
  return result.stdout;
}
async function until(check: () => boolean | Promise<boolean>) {
  // Long enough for a first pull of the image.
  const deadline = Date.now() + 600_000;
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      if (await check()) return;
    } catch (error) {
      lastError = error;
    }
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error(`Timed out: ${String(lastError)}`);
}
