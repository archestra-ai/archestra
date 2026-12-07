import { spawnSync } from "node:child_process";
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
import { resetBuiltinSandboxController } from "./builtin-sandbox-controller";
import manager from "./manager";
import { agentSandboxApi } from "./sandbox-api";
import { agentWarmPoolManager } from "./warm-pool";

// An install that has run on the upstream controller turns pod sandboxes on.
// The workspaces it already has stay the upstream controller's and keep
// working; new ones are the platform's. Opt in on a disposable Kind cluster
// that has the upstream controller:
// ARCHESTRA_TEST_SANDBOX_SWITCH_CONTEXT=kind-archestra \
//   ARCHESTRA_TEST_AGENT_IMAGE=ghcr.io/archestra-ai/agent-codex:<tag> \
//   pnpm --dir backend exec vitest run src/k8s/agent-runtime/builtin-sandbox-switch.cluster.test.ts
const clusterContext = process.env.ARCHESTRA_TEST_SANDBOX_SWITCH_CONTEXT;
const image =
  process.env.ARCHESTRA_TEST_AGENT_IMAGE ??
  "ghcr.io/archestra-ai/agent-codex:latest";

const { testNamespace } = vi.hoisted(() => ({
  testNamespace: `sbx-switch-${process.pid}`,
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
  "workspaces made on the upstream controller keep working after the switch",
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
    config.orchestrator.kubernetes.kubeconfig = `${process.env.HOME}/.kube/config`;
    config.agentRuntime.sandboxController = "upstream";
    vi.spyOn(agentSandboxApi, "isInstalled", "get").mockReturnValue(true);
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
    const context = await A2AContextModel.create({
      actorKind: "user",
      actorId: user.id,
    });
    const tiers = await organizationAgentRuntimeTiers(org.id);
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
        effectiveNetworkPolicy: { source: "built_in", policy: null },
        taskId: task.id,
        frozenName: workloadName,
        tier: "S",
        warmTiers: [],
        env: { ARCHESTRA_AGENT_RUNTIME_TASK_ID: task.id },
        command: ["/bin/sh", "-c", command],
      };
      return { session, spec };
    }
    // oxlint-disable-next-line typescript/no-explicit-any -- untyped cluster objects
    function objects(kind: string, selector?: string): any[] {
      return JSON.parse(
        kubectl([
          "-n",
          namespace,
          "get",
          kind,
          ...(selector ? ["-l", selector] : []),
          "-o",
          "json",
        ]),
      ).items.filter(
        (item: { metadata: { deletionTimestamp?: string } }) =>
          !item.metadata.deletionTimestamp,
      );
    }
    function podFor(name: string) {
      return objects("pods").find(
        (pod: { metadata: { labels?: Record<string, string> } }) =>
          pod.metadata.labels?.["archestra.io/agent-workspace"] === name,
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
    const builtinObjects = (kind: string) =>
      objects("configmaps", `archestra.io/builtin-sandbox-kind=${kind}`);

    try {
      // Before: an upstream warm pool, and a workspace made from it.
      await makeRun("true");
      await agentWarmPoolManager.reconcile();
      await until(() =>
        objects("sandboxwarmpools.extensions.agents.x-k8s.io").some(
          (pool) => pool.status?.readyReplicas === 1,
        ),
      );
      const old = await makeRun("printf 'old\\n' >> /home/node/result");
      await manager.launch(old.spec);
      await turnDone(old.session.workloadName, old.session.taskId);
      expect(
        objects("sandboxclaims.extensions.agents.x-k8s.io").map(
          (claim) => claim.metadata.name,
        ),
      ).toContain(old.session.workloadName);

      // The switch, as a restarted platform with the flag on sees it.
      config.agentRuntime.sandboxController = "builtin";
      forgetClients();

      // The upstream pool gives way to the platform's own.
      await agentWarmPoolManager.reconcile();
      await until(
        () =>
          objects("sandboxwarmpools.extensions.agents.x-k8s.io").length === 0 &&
          builtinObjects("sandboxwarmpools").length === 1,
      );

      // The old workspace: suspend, resume and a second turn all work.
      await manager.suspendWorkspace(old.session);
      await until(() => !podFor(old.session.workloadName));
      await manager.resumeWorkspace(old.session);
      expect(exec(old.session.workloadName, "cat /home/node/result")).toBe(
        "old",
      );
      const oldNext = await makeRun(
        `test "$ARCHESTRA_AGENT_RUNTIME_CONTINUE" = 1; printf 'again\\n' >> /home/node/result`,
        old.session.workloadName,
      );
      await manager.continueRun(oldNext);
      await turnDone(oldNext.session.workloadName, oldNext.session.taskId);
      expect(exec(old.session.workloadName, "cat /home/node/result")).toBe(
        "old\nagain",
      );
      // What it owns is tied to the upstream Sandbox, so nothing it needs was
      // collected as an orphan.
      for (const owned of [
        ...objects("secrets"),
        ...objects("networkpolicies"),
      ]) {
        for (const owner of owned.metadata.ownerReferences ?? []) {
          expect(owner.kind).not.toBe("ConfigMap");
        }
      }

      // A new workspace is the platform's.
      const fresh = await makeRun("printf 'new\\n' >> /home/node/result");
      await manager.launch(fresh.spec);
      await turnDone(fresh.session.workloadName, fresh.session.taskId);
      expect(
        builtinObjects("sandboxclaims").map(
          (claim) => JSON.parse(claim.data.object).metadata.name,
        ),
      ).toContain(fresh.session.workloadName);
      expect(exec(fresh.session.workloadName, "cat /home/node/result")).toBe(
        "new",
      );

      // Both go away, each from where it lives.
      config.agentRuntime.warmPoolSize = 0;
      await manager.deleteWorkspace(oldNext.session);
      await manager.deleteWorkspace(fresh.session);
      await until(async () => {
        await agentWarmPoolManager.reconcile();
        return (
          objects("pods").length === 0 &&
          objects("persistentvolumeclaims").length === 0 &&
          objects("sandboxes.agents.x-k8s.io").length === 0 &&
          objects("sandboxclaims.extensions.agents.x-k8s.io").length === 0 &&
          objects("configmaps", "archestra.io/builtin-sandbox-kind").length ===
            0
        );
      }, 300_000);
    } finally {
      resetBuiltinSandboxController();
      kubectl(["delete", "namespace", namespace, "--wait=false"]);
    }
  },
  1_800_000,
);

// Clients are made once per process, as the switch's restart makes them anew.
function forgetClients() {
  for (const holder of [manager, agentWarmPoolManager]) {
    (holder as unknown as { clients?: unknown }).clients = undefined;
  }
}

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
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  throw new Error(`Timed out: ${String(lastError)}`);
}
