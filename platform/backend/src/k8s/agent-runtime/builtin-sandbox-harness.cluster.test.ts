import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  AGENT_CATALOG_IDS,
  AGENT_CATALOG_IMAGE_REGISTRY,
} from "@archestra/shared";
import * as k8s from "@kubernetes/client-node";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { isK8sNotFoundError } from "@/k8s/shared";
import {
  resetBuiltinSandboxController,
  withBuiltinSandboxes,
} from "./builtin-sandbox-controller";
import { buildAgentRuntimeSandbox } from "./manifests";

// Runs a workspace of every maintained Agent image, built by the same code a
// real run uses, under the upstream Agent Sandbox controller and under the
// built-in one: first turn, suspension, a later turn, expiry and deletion.
// Opt in on a disposable Kind cluster that has the upstream controller. The
// images are several GB each and are pulled from the public registry:
// ARCHESTRA_TEST_BUILTIN_SANDBOX_HARNESS_CONTEXT=kind-archestra KUBECONFIG=$HOME/.kube/config \
//   pnpm --dir backend exec vitest run src/k8s/agent-runtime/builtin-sandbox-harness.cluster.test.ts
const context = process.env.ARCHESTRA_TEST_BUILTIN_SANDBOX_HARNESS_CONTEXT;
const imageTag = process.env.ARCHESTRA_TEST_AGENT_IMAGE_TAG ?? "latest";

const SANDBOX = {
  group: "agents.x-k8s.io",
  version: "v1beta1",
  plural: "sandboxes",
};
const MERGE = k8s.setHeaderOptions(
  "Content-Type",
  k8s.PatchStrategy.MergePatch,
);
const PULL_TIMEOUT_MS = 20 * 60_000;

// oxlint-disable-next-line typescript/no-explicit-any -- custom objects are untyped
type Any = any;

describe.skipIf(!context)("every Agent image under each controller", () => {
  const kubeConfig = new k8s.KubeConfig();
  let core: k8s.CoreV1Api;
  let upstream: k8s.CustomObjectsApi;
  const namespace = `sbx-harness-${randomUUID().slice(0, 6)}`;
  const kubectl = (args: string[]) =>
    execFileSync("kubectl", ["--context", context ?? "", ...args], {
      encoding: "utf8",
      timeout: 60_000,
    });

  beforeAll(() => {
    if (!context?.startsWith("kind-")) {
      throw new Error("Use a disposable Kind cluster");
    }
    kubeConfig.loadFromDefault();
    kubeConfig.setCurrentContext(context);
    core = kubeConfig.makeApiClient(k8s.CoreV1Api);
    upstream = kubeConfig.makeApiClient(k8s.CustomObjectsApi);
    kubectl(["create", "namespace", namespace]);
  });

  afterAll(() => {
    resetBuiltinSandboxController();
    if (context) kubectl(["delete", "namespace", namespace, "--wait=false"]);
  });

  const cases = AGENT_CATALOG_IDS.flatMap((harness) =>
    (["upstream", "builtin"] as const).map((flavor) => ({ harness, flavor })),
  );

  test.each(cases)(
    "$harness on the $flavor controller",
    async ({ harness, flavor }) => {
      const api =
        flavor === "builtin" ? withBuiltinSandboxes(upstream, core) : upstream;
      const taskId = randomUUID();
      const name = `${harness}-${flavor}-${taskId.slice(0, 6)}`.slice(0, 50);
      const launcher = `archestra-${harness}`;
      const image = `${AGENT_CATALOG_IMAGE_REGISTRY}/agent-${harness}:${imageTag}`;
      const manifest = buildAgentRuntimeSandbox({
        taskId,
        agentRuntimeId: randomUUID(),
        frozenName: name,
        namespace,
        image,
        // The image's own launcher needs a model to talk to. What is under
        // test is everything around it: the image starts, its launcher is
        // there, and the supervisor runs turns and keeps the workspace.
        command: [
          "/bin/sh",
          "-c",
          `command -v ${launcher} > /home/node/launcher; printf first >> /home/node/result; echo turn-finished`,
        ],
        privileged: false,
        tier: null,
        warmTiers: [],
        nodeSelector: {},
        resources: { cpuRequest: "100m", memoryRequest: "128Mi" },
        env: { ARCHESTRA_AGENT_RUNTIME_TASK_ID: taskId },
        secretEnv: {},
        activeDeadlineSeconds: 3600,
        workspaceStorageSize: "1Gi",
        imagePullSecrets: [],
        ownerReferences: undefined,
        effectiveNetworkPolicy: { source: "built_in", policy: null },
        inputFileCount: 0,
      });
      const pod = () =>
        core
          .listNamespacedPod({
            namespace,
            labelSelector: `archestra.io/agent-run-task-id=${taskId}`,
          })
          .then((pods) =>
            pods.items.find((item) => !item.metadata?.deletionTimestamp),
          );
      const exec = async (command: string) =>
        kubectl([
          "exec",
          "-n",
          namespace,
          (await pod())?.metadata?.name ?? "",
          "-c",
          "agent-runtime",
          "--",
          "/bin/sh",
          "-c",
          command,
        ]).trim();
      const turnExit = (turn: string) =>
        exec(`cat /var/run/archestra/turns/${turn}.exit`).catch(() => "");
      const sandbox = (): Promise<Any> =>
        api.getNamespacedCustomObject({ ...SANDBOX, namespace, name });
      const patch = (body: Any) =>
        api.patchNamespacedCustomObject(
          { ...SANDBOX, namespace, name, body },
          MERGE,
        );

      await core.createNamespacedSecret({
        namespace,
        body: {
          metadata: { name: `${name}-env` },
          stringData: {
            ARCHESTRA_AGENT_RUNTIME_RENEWABLE_CREDENTIALS: JSON.stringify({
              taskId,
              credentials: {},
            }),
          },
        },
      });
      try {
        await api.createNamespacedCustomObject({
          ...SANDBOX,
          namespace,
          body: manifest,
        });
        await until(async () => (await turnExit(taskId)) === "0", {
          timeoutMs: PULL_TIMEOUT_MS,
        });
        expect(await exec("cat /home/node/result")).toBe("first");
        expect(await exec("cat /home/node/launcher")).toContain(launcher);
        expect(
          await exec(`cat /var/run/archestra/turns/${taskId}.log`),
        ).toContain("turn-finished");
        expect(await exec("tmux has-session -t agent; echo attached")).toBe(
          "attached",
        );
        expect((await pod())?.metadata?.name).toBe(name);
        const firstPodUid = (await pod())?.metadata?.uid;

        await patch({ spec: { operatingMode: "Suspended" } });
        await until(async () => !(await pod()));
        await patch({ spec: { operatingMode: "Running" } });
        await until(async () => {
          const current = await pod();
          return (
            current?.status?.phase === "Running" &&
            current.metadata?.uid !== firstPodUid &&
            (await turnExit(taskId)) === "0"
          );
        });
        // The finished turn is not run again, and its files are still there.
        expect(await exec("cat /home/node/result")).toBe("first");
        await exec(
          "printf 'printf second >> /home/node/result\\n' > /var/run/archestra/turns/second.request",
        );
        await until(async () => (await turnExit("second")) === "0");
        expect(await exec("cat /home/node/result")).toBe("firstsecond");

        await patch({
          spec: { shutdownTime: new Date(Date.now() - 1000).toISOString() },
        });
        await until(
          async () =>
            !(await pod()) &&
            (await sandbox()).status?.conditions?.some(
              (condition: Any) => condition.reason === "SandboxExpired",
            ),
        );
        const volume = `workspace-${name}`;
        await core.readNamespacedPersistentVolumeClaim({
          name: volume,
          namespace,
        });
        await api.deleteNamespacedCustomObject({
          ...SANDBOX,
          namespace,
          name,
          propagationPolicy: "Foreground",
        });
        await until(() =>
          core
            .readNamespacedPersistentVolumeClaim({ name: volume, namespace })
            .then(() => false)
            .catch((error: unknown) =>
              isK8sNotFoundError(error) ? true : Promise.reject(error),
            ),
        );
      } catch (error) {
        // This disposable workspace holds no credentials or user content.
        const current = await pod().catch(() => undefined);
        const diagnostics = current?.metadata?.name
          ? kubectl(["describe", "pod", "-n", namespace, current.metadata.name])
              .split("\n")
              .slice(-25)
              .join("\n")
          : "No pod exists";
        throw new Error(`${String(error)}\n${diagnostics}`);
      }
    },
    PULL_TIMEOUT_MS + 5 * 60_000,
  );
});

async function until(
  probe: () => Promise<unknown>,
  options: { timeoutMs?: number } = {},
): Promise<void> {
  const deadline = Date.now() + (options.timeoutMs ?? 120_000);
  while (!(await probe())) {
    if (Date.now() >= deadline) throw new Error("Timed out waiting");
    await new Promise((resolve) => setTimeout(resolve, 1_000));
  }
}
