import { execFileSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import * as k8s from "@kubernetes/client-node";
import { afterAll, beforeAll, describe, expect, test } from "vitest";
import { isK8sConflictError, isK8sNotFoundError } from "@/k8s/shared";
import {
  resetBuiltinSandboxController,
  withBuiltinSandboxes,
} from "./builtin-sandbox-controller";

// Runs one set of scenarios against the upstream Agent Sandbox controller and
// against the built-in one, so a difference between them fails on one side.
// Opt in on a disposable Kind cluster that has the upstream controller:
// ARCHESTRA_TEST_BUILTIN_SANDBOX_CONTEXT=kind-archestra KUBECONFIG=$HOME/.kube/config \
//   pnpm --dir backend exec vitest run src/k8s/agent-runtime/builtin-sandbox-controller.cluster.test.ts
const context = process.env.ARCHESTRA_TEST_BUILTIN_SANDBOX_CONTEXT;

const SANDBOX = {
  group: "agents.x-k8s.io",
  version: "v1beta1",
  plural: "sandboxes",
};
const EXTENSIONS = { group: "extensions.agents.x-k8s.io", version: "v1beta1" };
const CLAIM = { ...EXTENSIONS, plural: "sandboxclaims" };
const TEMPLATE = { ...EXTENSIONS, plural: "sandboxtemplates" };
const POOL = { ...EXTENSIONS, plural: "sandboxwarmpools" };
const MERGE = k8s.setHeaderOptions(
  "Content-Type",
  k8s.PatchStrategy.MergePatch,
);

// oxlint-disable-next-line typescript/no-explicit-any -- custom objects are untyped
type Any = any;

// Each scenario builds on the one before it.
const ORDERED = { shuffle: false };

describe.skipIf(!context)("sandbox controllers behave alike", ORDERED, () => {
  const kubeConfig = new k8s.KubeConfig();
  let core: k8s.CoreV1Api;
  let upstream: k8s.CustomObjectsApi;

  beforeAll(() => {
    if (!context?.startsWith("kind-")) {
      throw new Error("Use a disposable Kind cluster");
    }
    kubeConfig.loadFromDefault();
    kubeConfig.setCurrentContext(context);
    core = kubeConfig.makeApiClient(k8s.CoreV1Api);
    upstream = kubeConfig.makeApiClient(k8s.CustomObjectsApi);
  });

  afterAll(() => resetBuiltinSandboxController());

  for (const flavor of ["upstream", "builtin"] as const)
    describe(flavor, ORDERED, () => {
      const namespace = `sbx-conf-${flavor}-${randomUUID().slice(0, 6)}`;
      let api: k8s.CustomObjectsApi;
      const kubectl = (args: string[]) =>
        execFileSync("kubectl", ["--context", context ?? "", ...args], {
          encoding: "utf8",
          timeout: 60_000,
        });
      const exec = (pod: string, command: string) =>
        kubectl([
          "exec",
          "-n",
          namespace,
          pod,
          "--",
          "sh",
          "-c",
          command,
        ]).trim();
      const getPod = (name: string) =>
        core
          .readNamespacedPod({ name, namespace })
          .catch((error: unknown) =>
            isK8sNotFoundError(error) ? null : Promise.reject(error),
          );
      const hasVolume = (name: string) =>
        core
          .readNamespacedPersistentVolumeClaim({ name, namespace })
          .then((claim) => !claim.metadata?.deletionTimestamp)
          .catch((error: unknown) =>
            isK8sNotFoundError(error) ? false : Promise.reject(error),
          );
      const get = (coordinates: Any, name: string): Promise<Any> =>
        api.getNamespacedCustomObject({ ...coordinates, namespace, name });
      const find = (coordinates: Any, name: string): Promise<Any | null> =>
        get(coordinates, name).catch((error: unknown) =>
          isK8sNotFoundError(error) ? null : Promise.reject(error),
        );
      const create = (coordinates: Any, body: Any) =>
        api.createNamespacedCustomObject({ ...coordinates, namespace, body });
      const patch = (coordinates: Any, name: string, body: Any) =>
        api.patchNamespacedCustomObject(
          { ...coordinates, namespace, name, body },
          MERGE,
        );
      const remove = (coordinates: Any, name: string) =>
        api.deleteNamespacedCustomObject({
          ...coordinates,
          namespace,
          name,
          propagationPolicy: "Foreground",
        });
      const running = async (name: string) => {
        const pod = await getPod(name);
        return pod?.status?.phase === "Running" &&
          !pod.metadata?.deletionTimestamp
          ? pod
          : null;
      };
      const condition = async (name: string, type: string) => {
        const sandbox = await get(SANDBOX, name);
        return sandbox.status?.conditions?.find(
          (entry: Any) => entry.type === type,
        );
      };
      const podTemplate = (
        command: string,
        labels: Record<string, string>,
      ) => ({
        metadata: { labels },
        spec: {
          restartPolicy: "Never",
          terminationGracePeriodSeconds: 1,
          containers: [
            {
              name: "main",
              image: "busybox:1.36",
              command: ["sh", "-c", command],
              volumeMounts: [{ name: "workspace", mountPath: "/ws" }],
              readinessProbe: {
                exec: { command: ["true"] },
                periodSeconds: 1,
              },
            },
          ],
        },
      });
      const volumeClaimTemplates = [
        {
          metadata: { name: "workspace" },
          spec: {
            accessModes: ["ReadWriteOnce"],
            resources: { requests: { storage: "64Mi" } },
          },
        },
      ];
      const sandboxBody = (name: string, command = "sleep 3600") => ({
        apiVersion: "agents.x-k8s.io/v1beta1",
        kind: "Sandbox",
        metadata: { name, namespace, labels: { "conf/top": "yes" } },
        spec: {
          operatingMode: "Running",
          service: true,
          shutdownPolicy: "Retain",
          volumeClaimTemplates,
          podTemplate: podTemplate(command, { "conf/pod": name }),
        },
      });

      beforeAll(() => {
        kubectl(["create", "namespace", namespace]);
        api =
          flavor === "builtin"
            ? withBuiltinSandboxes(upstream, core)
            : upstream;
      });

      afterAll(() => {
        kubectl(["delete", "namespace", namespace, "--wait=false"]);
      });

      test("a sandbox is a pod of the same name with its own volume and address", async () => {
        await create(SANDBOX, sandboxBody("box"));
        await until(() => running("box"));
        const pod = (await getPod("box")) as k8s.V1Pod;
        expect(pod.metadata?.labels).toMatchObject({ "conf/pod": "box" });
        expect(
          pod.spec?.volumes?.find((volume) => volume.name === "workspace")
            ?.persistentVolumeClaim?.claimName,
        ).toBe("workspace-box");
        const service = await core.readNamespacedService({
          name: "box",
          namespace,
        });
        expect(service.spec?.clusterIP).toBe("None");
        await until(
          async () => (await condition("box", "Ready"))?.status === "True",
        );
        const sandbox = await get(SANDBOX, "box");
        expect(sandbox.metadata.uid).toBeTruthy();
        // What upstream reports about where the sandbox runs.
        expect(sandbox.status).toMatchObject({
          serviceFQDN: `box.${namespace}.svc.cluster.local`,
          podIPs: [pod.status?.podIP],
          nodeName: pod.spec?.nodeName,
        });
        const selected = await core.listNamespacedPod({
          namespace,
          labelSelector: sandbox.status.selector,
        });
        expect(selected.items.map((item) => item.metadata?.name)).toEqual([
          "box",
        ]);
        expect(sandbox.metadata.labels).toMatchObject({ "conf/top": "yes" });
        // Recovery checks the volume belongs to the sandbox by this uid.
        const volume = await core.readNamespacedPersistentVolumeClaim({
          name: "workspace-box",
          namespace,
        });
        expect(
          volume.metadata?.ownerReferences?.map((owner) => owner.uid),
        ).toContain(sandbox.metadata.uid);
        exec("box", "echo kept > /ws/file");
      }, 180_000);

      test("creating a name twice conflicts and a missing name is not found", async () => {
        await expect(create(SANDBOX, sandboxBody("box"))).rejects.toSatisfy(
          isK8sConflictError,
        );
        await expect(get(SANDBOX, "absent")).rejects.toSatisfy(
          isK8sNotFoundError,
        );
        await expect(get(CLAIM, "absent")).rejects.toSatisfy(
          isK8sNotFoundError,
        );
      }, 60_000);

      test("suspending removes the pod and keeps the files; resuming brings them back", async () => {
        await patch(SANDBOX, "box", { spec: { operatingMode: "Suspended" } });
        await until(async () => (await getPod("box")) === null);
        expect(await hasVolume("workspace-box")).toBe(true);
        expect(await condition("box", "Ready")).toMatchObject({
          status: "False",
          reason: "SandboxSuspended",
        });
        await patch(SANDBOX, "box", { spec: { operatingMode: "Running" } });
        await until(() => running("box"));
        expect(exec("box", "cat /ws/file")).toBe("kept");
      }, 180_000);

      test("a pod that disappears is started again on the same files", async () => {
        const before = (await getPod("box"))?.metadata?.uid;
        kubectl(["delete", "pod", "box", "-n", namespace, "--grace-period=0"]);
        await until(async () => {
          const pod = await running("box");
          return pod && pod.metadata?.uid !== before ? pod : null;
        });
        expect(exec("box", "cat /ws/file")).toBe("kept");
      }, 180_000);

      test("a restarted controller still looks after its sandboxes", async () => {
        // The built-in controller lives in the platform: a new process starts
        // with no memory of which namespaces it was serving.
        if (flavor === "builtin") {
          resetBuiltinSandboxController();
          api = withBuiltinSandboxes(upstream, core);
        }
        const before = (await getPod("box"))?.metadata?.uid;
        kubectl(["delete", "pod", "box", "-n", namespace, "--grace-period=0"]);
        // Only the cluster is looked at: nothing calls the controller here.
        await until(async () => {
          const pod = await running("box");
          return pod && pod.metadata?.uid !== before ? pod : null;
        });
        expect(exec("box", "cat /ws/file")).toBe("kept");
      }, 180_000);

      test("the pod template can change while suspended", async () => {
        await patch(SANDBOX, "box", { spec: { operatingMode: "Suspended" } });
        await until(async () => (await getPod("box")) === null);
        const sandbox = await get(SANDBOX, "box");
        const containers = sandbox.spec.podTemplate.spec.containers.map(
          (container: Any) => ({ ...container, image: "busybox:1.37" }),
        );
        await patch(SANDBOX, "box", {
          spec: { podTemplate: { spec: { containers } } },
        });
        await patch(SANDBOX, "box", { spec: { operatingMode: "Running" } });
        await until(() => running("box"));
        const pod = (await getPod("box")) as k8s.V1Pod;
        expect(pod.spec?.containers[0].image).toBe("busybox:1.37");
        expect(pod.metadata?.labels).toMatchObject({ "conf/pod": "box" });
        expect(exec("box", "cat /ws/file")).toBe("kept");
      }, 180_000);

      test("a pod that exits is the outcome, not something to restart", async () => {
        await create(SANDBOX, sandboxBody("exits", "sleep 3; exit 3"));
        await until(
          async () => (await getPod("exits"))?.status?.phase === "Failed",
        );
        const failed = (await getPod("exits"))?.metadata?.uid;
        await until(
          async () => (await condition("exits", "Finished"))?.status === "True",
        );
        await sleep(6_000);
        const pod = await getPod("exits");
        expect(pod?.metadata?.uid).toBe(failed);
        expect(pod?.status?.phase).toBe("Failed");
      }, 180_000);

      test("past its shutdown time a sandbox loses its pod and keeps its files", async () => {
        await patch(SANDBOX, "box", {
          spec: { shutdownTime: new Date(Date.now() + 4_000).toISOString() },
        });
        await until(async () => (await getPod("box")) === null);
        expect(await hasVolume("workspace-box")).toBe(true);
        await until(async () =>
          (await get(SANDBOX, "box")).status?.conditions?.some(
            (entry: Any) => entry.reason === "SandboxExpired",
          ),
        );
        const sandbox = await get(SANDBOX, "box");
        expect(Date.parse(sandbox.spec.shutdownTime)).toBeLessThan(Date.now());
      }, 180_000);

      test("deleting a sandbox removes its pod and its files", async () => {
        await remove(SANDBOX, "exits");
        await remove(SANDBOX, "box");
        await until(async () => (await find(SANDBOX, "box")) === null);
        await until(async () => (await find(SANDBOX, "exits")) === null);
        expect(await getPod("exits")).toBeNull();
        await until(async () => !(await hasVolume("workspace-box")));
        await until(async () => !(await hasVolume("workspace-exits")));
      }, 180_000);

      test("a warm pool keeps ready spares and lists by label", async () => {
        const metadata = {
          name: "pool",
          namespace,
          labels: { "conf/purpose": "warm" },
        };
        await create(TEMPLATE, {
          apiVersion: "extensions.agents.x-k8s.io/v1beta1",
          kind: "SandboxTemplate",
          metadata,
          spec: {
            service: true,
            networkPolicyManagement: "Unmanaged",
            volumeClaimTemplates,
            podTemplate: podTemplate("sleep 3600", {
              "conf/warm-pool": "pool",
            }),
          },
        });
        await create(POOL, {
          apiVersion: "extensions.agents.x-k8s.io/v1beta1",
          kind: "SandboxWarmPool",
          metadata,
          spec: {
            replicas: 1,
            sandboxTemplateRef: { name: "pool" },
            updateStrategy: { type: "Recreate" },
          },
        });
        await until(
          async () => (await get(POOL, "pool")).status?.readyReplicas === 1,
        );
        const listed = (await api.listNamespacedCustomObject({
          ...POOL,
          namespace,
          labelSelector: "conf/purpose=warm",
        })) as Any;
        expect(listed.items.map((item: Any) => item.metadata.name)).toEqual([
          "pool",
        ]);
        const none = (await api.listNamespacedCustomObject({
          ...POOL,
          namespace,
          labelSelector: "conf/purpose=other",
        })) as Any;
        expect(none.items).toEqual([]);
        const spares = await core.listNamespacedPod({
          namespace,
          labelSelector: "conf/warm-pool=pool",
        });
        expect(spares.items).toHaveLength(1);
        expect(spares.items[0].metadata?.name).toMatch(/^pool-/);
        // The pool's selector picks out its spares.
        const pool = await get(POOL, "pool");
        expect(pool.status).toMatchObject({ replicas: 1, readyReplicas: 1 });
        const selected = await core.listNamespacedPod({
          namespace,
          labelSelector: pool.status.selector,
        });
        expect(selected.items.map((item) => item.metadata?.name)).toEqual([
          spares.items[0].metadata?.name,
        ]);
      }, 180_000);

      test("a claim takes the ready spare, labels its pod, and the pool refills", async () => {
        const spare = (
          await core.listNamespacedPod({
            namespace,
            labelSelector: "conf/warm-pool=pool",
          })
        ).items[0];
        exec(spare.metadata?.name as string, "echo warm > /ws/marker");
        await create(CLAIM, {
          apiVersion: "extensions.agents.x-k8s.io/v1beta1",
          kind: "SandboxClaim",
          metadata: {
            name: "run",
            namespace,
            labels: { "conf/purpose": "run" },
          },
          spec: {
            warmPoolRef: { name: "pool" },
            additionalPodMetadata: {
              labels: { "archestra.io/workspace": "run" },
            },
            lifecycle: { shutdownPolicy: "Retain" },
          },
        });
        const claim = await until(async () => {
          const current = await get(CLAIM, "run");
          return current.status?.sandbox?.name ? current : null;
        });
        const sandboxName: string = claim.status.sandbox.name;
        expect(sandboxName).toBe(spare.metadata?.name);
        // The run is addressed by the claim's name and served by the spare.
        expect(await find(SANDBOX, "run")).toBeNull();
        const sandbox = await get(SANDBOX, sandboxName);
        expect(sandbox.metadata.ownerReferences).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              kind: "SandboxClaim",
              uid: claim.metadata.uid,
            }),
          ]),
        );
        await until(async () => {
          const pod = await getPod(sandboxName);
          return pod?.metadata?.labels?.["archestra.io/workspace"] === "run";
        });
        // The same pod, not a new one: what the spare held is still there.
        expect((await getPod(sandboxName))?.metadata?.uid).toBe(
          spare.metadata?.uid,
        );
        expect(exec(sandboxName, "cat /ws/marker")).toBe("warm");
        // The claim reports where its sandbox is, and that it is ready.
        const reported = await get(CLAIM, "run");
        expect(reported.status.sandbox).toMatchObject({
          name: sandboxName,
          serviceFQDN: `${sandboxName}.${namespace}.svc.cluster.local`,
          podIPs: [(await getPod(sandboxName))?.status?.podIP],
        });
        expect(reported.status.conditions).toEqual([
          expect.objectContaining({ type: "Ready", status: "True" }),
        ]);
        await until(
          async () => (await get(POOL, "pool")).status?.readyReplicas === 1,
        );
        // A claimed pod has left its pool: the selector no longer finds it.
        const members = await core.listNamespacedPod({
          namespace,
          labelSelector: (await get(POOL, "pool")).status.selector,
        });
        expect(members.items.map((item) => item.metadata?.name)).not.toContain(
          sandboxName,
        );
        const spares = await core.listNamespacedPod({
          namespace,
          labelSelector: "conf/warm-pool=pool,!archestra.io/workspace",
        });
        expect(spares.items).toHaveLength(1);
        expect(spares.items[0].metadata?.name).not.toBe(sandboxName);
      }, 180_000);

      test("a claimed sandbox keeps its labels and files across a suspension", async () => {
        const sandboxName: string = (await get(CLAIM, "run")).status.sandbox
          .name;
        await patch(SANDBOX, sandboxName, {
          spec: { operatingMode: "Suspended" },
        });
        await until(async () => (await getPod(sandboxName)) === null);
        await patch(SANDBOX, sandboxName, {
          spec: { operatingMode: "Running" },
        });
        await until(() => running(sandboxName));
        const pod = (await getPod(sandboxName)) as k8s.V1Pod;
        expect(pod.metadata?.labels).toMatchObject({
          "archestra.io/workspace": "run",
        });
        expect(exec(sandboxName, "cat /ws/marker")).toBe("warm");
      }, 180_000);

      test("a claim on a pool with no spare starts its own sandbox", async () => {
        await patch(POOL, "pool", { spec: { replicas: 0 } });
        await until(
          async () =>
            (
              await core.listNamespacedPod({
                namespace,
                labelSelector: "conf/warm-pool=pool,!archestra.io/workspace",
              })
            ).items.length === 0,
        );
        await create(CLAIM, {
          apiVersion: "extensions.agents.x-k8s.io/v1beta1",
          kind: "SandboxClaim",
          metadata: { name: "cold", namespace },
          spec: {
            warmPoolRef: { name: "pool" },
            additionalPodMetadata: {
              labels: { "archestra.io/workspace": "cold" },
            },
          },
        });
        const claim = await until(async () => {
          const current = await get(CLAIM, "cold");
          return current.status?.sandbox?.name ? current : null;
        });
        expect(claim.status.sandbox.name).toBe("cold");
        await until(() => running("cold"));
        expect((await getPod("cold"))?.metadata?.labels).toMatchObject({
          "archestra.io/workspace": "cold",
          "conf/warm-pool": "pool",
        });
      }, 180_000);

      test("a claim past its shutdown time loses its sandbox and its files", async () => {
        await patch(CLAIM, "cold", {
          spec: {
            lifecycle: {
              shutdownPolicy: "Retain",
              shutdownTime: new Date(Date.now() + 4_000).toISOString(),
            },
          },
        });
        await until(async () => (await find(SANDBOX, "cold")) === null);
        await until(async () => !(await hasVolume("workspace-cold")));
        const claim = await until(async () => {
          const current = await get(CLAIM, "cold");
          return current.status?.conditions?.some(
            (entry: Any) => entry.reason === "ClaimExpired",
          )
            ? current
            : null;
        });
        expect(claim.status.sandbox?.name).toBeUndefined();
      }, 180_000);

      test("deleting a claim or a pool removes the sandboxes it owns", async () => {
        const sandboxName: string = (await get(CLAIM, "run")).status.sandbox
          .name;
        await remove(CLAIM, "run");
        await until(async () => (await find(CLAIM, "run")) === null);
        expect(await find(SANDBOX, sandboxName)).toBeNull();
        expect(await getPod(sandboxName)).toBeNull();
        await until(async () => !(await hasVolume(`workspace-${sandboxName}`)));

        await patch(POOL, "pool", { spec: { replicas: 1 } });
        await until(
          async () => (await get(POOL, "pool")).status?.readyReplicas === 1,
        );
        await remove(POOL, "pool");
        await until(async () => (await find(POOL, "pool")) === null);
        await until(
          async () =>
            (
              await core.listNamespacedPod({
                namespace,
                labelSelector: "conf/warm-pool=pool",
              })
            ).items.length === 0,
        );
        await remove(TEMPLATE, "pool");
        await remove(CLAIM, "cold");
      }, 180_000);
    });
});

async function until<T>(
  probe: () => Promise<T | null | undefined | false>,
  timeoutMs = 120_000,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (true) {
    const value = await probe();
    if (value) return value;
    if (Date.now() >= deadline) throw new Error("Timed out waiting");
    await sleep(250);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
