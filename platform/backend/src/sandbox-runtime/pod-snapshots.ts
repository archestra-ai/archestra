import { PassThrough, Readable } from "node:stream";
import type * as k8s from "@kubernetes/client-node";
import config from "@/config";
import {
  execAgentRuntimeCommand,
  streamAgentRuntimeCommand,
} from "@/k8s/agent-runtime/exec";
import { sandboxScheduling } from "@/k8s/dagger-environment-runtime/scheduling";
import { resolveRuntimeOwnerReferences } from "@/k8s/mcp-server-runtime/runtime-owner";
import {
  type createK8sClients,
  isK8sConflictError,
  isK8sNotFoundError,
} from "@/k8s/shared";
import logger from "@/logging";
import {
  POD_EMIT_LAYERS_PY,
  POD_RESTORE_PY,
  SANDBOX_PYTHON,
} from "./pod-driver";
import { parseLayer, restorePlan } from "./pod-layers";

/**
 * Where pod sandboxes keep their snapshot layers: one unprivileged pod per
 * namespace with a disk of its own, as a Dagger engine keeps its cache. A
 * layer is what one request changed in a sandbox; the platform copies each
 * from the sandbox's pod into the store as soon as the request ends, and a new
 * pod for the sandbox is built from them, so a sandbox that loses its pod
 * (idle exit, eviction, a lost node) comes back without running anything
 * again.
 *
 * Bytes travel over exec, sandbox to platform to store: the store needs no
 * network, no credentials, and no address a sandbox could reach.
 */

type K8sClients = ReturnType<typeof createK8sClients>;

const STORE_NAME = "code-sandbox-snapshots";
const STORE_POD = `${STORE_NAME}-0`;
const STORE_CONTAINER = "store";
const STORE_LABELS = {
  "app.kubernetes.io/name": STORE_NAME,
  "app.kubernetes.io/managed-by": "archestra",
};
const DATA_DIR = "/data";
const CLAIM_NAME = /^[0-9a-f]{32}$/;
/** Throughput a transfer is given time for, beyond a fixed allowance. */
const TRANSFER_BYTES_PER_SECOND = 5 * 1024 * 1024;
const TRANSFER_BASE_MS = 60_000;
/** How long a restore waits for a store that is starting. */
const RESTORE_STORE_WAIT_MS = 30_000;
/** How long an upload waits for a store that is starting, e.g. a new one. */
const UPLOAD_STORE_WAIT_MS = 5 * 60_000;
const POLL_INTERVAL_MS = 500;
/**
 * How long small layers wait to share one write with others. A pod lost
 * within it runs those commands again.
 */
const BATCH_DELAY_MS = 200;
const BATCH_MAX_BYTES = 8 * 1024 * 1024;
/** Layers up to this size come back with the driver's reply. */
export const INLINE_LAYER_BYTES = 512 * 1024;

/**
 * PID 1 of the store. It keeps the pod open and keeps the disk from filling:
 * a sandbox's layers go once it has not been used for the retention period,
 * and the least recently used go first when the disk is nearly full.
 */
const STORE_INIT_PY = `
import os, re, shutil, signal, sys, time
DATA = "${DATA_DIR}"
RETENTION = float(os.environ["RETENTION_SECONDS"])
signal.signal(signal.SIGTERM, lambda *_: sys.exit(0))
def sandboxes():
    found = []
    for name in os.listdir(DATA):
        # Only sandboxes' directories: a volume may hold others (lost+found).
        if not re.fullmatch(r"[0-9a-f]{32}", name):
            continue
        path = DATA + "/" + name
        try:
            if os.path.isdir(path) and not os.path.islink(path):
                found.append((os.stat(path).st_mtime, path))
        except OSError:
            pass
    return sorted(found)
while True:
    try:
        now = time.time()
        for used, path in sandboxes():
            if now - used > RETENTION:
                shutil.rmtree(path, ignore_errors=True)
        for used, path in sandboxes():
            disk = shutil.disk_usage(DATA)
            if disk.used <= 0.85 * disk.total:
                break
            shutil.rmtree(path, ignore_errors=True)
        for _, path in sandboxes():
            try:
                for name in os.listdir(path):
                    temp = path + "/" + name
                    if name.startswith(".") and now - os.stat(temp).st_mtime > 3600:
                        os.unlink(temp)
            except OSError:
                pass
    except OSError:
        pass
    time.sleep(60)
`;

/** Lists one sandbox's layers as JSON, and marks the sandbox as used. */
const STORE_LIST_PY = `
import json, os, re, sys
claim = sys.argv[1]
if not re.fullmatch(r"[0-9a-f]{32}", claim):
    raise SystemExit("bad sandbox")
path = "${DATA_DIR}/" + claim
layers = []
if os.path.isdir(path):
    os.utime(path)
    for name in os.listdir(path):
        if not name.startswith("."):
            layers.append([name, os.path.getsize(path + "/" + name)])
print(json.dumps(layers))
`;

/**
 * Takes layers as `<sandbox> <name> <size>` lines, each followed by its bytes,
 * then `end`: from a sandbox's emit program, or a batch of small ones from
 * many sandboxes. Each is stored under a temporary name and renamed once
 * complete, so a cut transfer leaves nothing a restore could read.
 */
const STORE_PUT_PY = `
import os, re, sys
# A transfer from one sandbox's pod names that sandbox: the pod writes the
# frames, and may not write another sandbox's layers.
only = sys.argv[1] if len(sys.argv) > 1 else None
stdin = sys.stdin.buffer
stored = 0
while True:
    line = stdin.readline().decode().strip()
    if line == "end":
        break
    claim, name, size = line.split(" ")
    if not re.fullmatch(r"[0-9a-f]{32}", claim) or (only is not None and claim != only):
        raise SystemExit("bad sandbox")
    if not re.fullmatch(r"[0-9]+-[0-9a-f]{64}-[0-9]+[.]layer", name):
        raise SystemExit("bad layer name")
    path = "${DATA_DIR}/" + claim
    os.makedirs(path, exist_ok=True)
    left = int(size)
    temp = "%s/.%s.%d" % (path, name, os.getpid())
    with open(temp, "wb") as fp:
        while left:
            chunk = stdin.read(min(left, 1 << 20))
            if not chunk:
                raise SystemExit("a layer ended early")
            fp.write(chunk)
            left -= len(chunk)
        fp.flush()
        os.fsync(fp.fileno())
    os.replace(temp, path + "/" + name)
    os.utime(path)
    stored += 1
print(stored)
`;

/** Writes the named layers as the restore program reads them. */
const STORE_GET_PY = String.raw`
import json, os, re, shutil, sys
claim = sys.argv[1]
if not re.fullmatch(r"[0-9a-f]{32}", claim):
    raise SystemExit("bad sandbox")
path = "${DATA_DIR}/" + claim
stdin = sys.stdin.buffer
names = json.loads(stdin.read(int(stdin.readline())))
out = sys.stdout.buffer
for name in names:
    if not re.fullmatch(r"[0-9]+-[0-9a-f]{64}-[0-9]+[.]layer", name):
        raise SystemExit("bad layer name")
    with open(path + "/" + name, "rb") as fp:
        out.write(("%s %d\n" % (name, os.fstat(fp.fileno()).st_size)).encode())
        shutil.copyfileobj(fp, out, 1 << 20)
out.write(b"end\n")
out.flush()
os.utime(path)
`;

interface QueuedLayer {
  claim: string;
  name: string;
  bytes: Buffer;
  /** The pod that holds it, which may delete it once it is stored. */
  podKey: string;
}

export class PodSnapshotStore {
  private readonly ensured = new Map<string, Promise<void>>();
  /** Layers on their way to the store, so two calls do not send one twice. */
  private readonly inFlight = new Set<string>();
  /** Layers each pod may delete: the store has them. */
  private readonly stored = new Map<string, Set<string>>();
  private readonly uploads = new Set<Promise<void>>();
  /** Small layers waiting for their namespace's next batch. */
  private readonly batches = new Map<string, QueuedLayer[]>();
  private readonly flushTimers = new Set<string>();

  constructor(
    private readonly clients: () => K8sClients,
    private readonly sandboxContainer: string,
  ) {}

  /** Creates the namespace's store if it has none; safe to call often. */
  ensure(namespace: string): Promise<void> {
    let pending = this.ensured.get(namespace);
    if (!pending) {
      pending = this.create(namespace).catch((error: unknown) => {
        this.ensured.delete(namespace);
        throw error;
      });
      this.ensured.set(namespace, pending);
    }
    return pending;
  }

  /** The layers a pod may delete, once: the store holds them. */
  takeStored(namespace: string, podName: string): string[] {
    const key = `${namespace}/${podName}`;
    const names = [...(this.stored.get(key) ?? [])];
    this.stored.delete(key);
    return names;
  }

  forgetPod(namespace: string, podName: string): void {
    this.stored.delete(`${namespace}/${podName}`);
  }

  /**
   * Copies a pod's new layers to the store, in the background. Small ones came
   * with the driver's reply and join the namespace's next batch; others are
   * streamed from the pod.
   */
  upload(params: {
    namespace: string;
    claim: string;
    podName: string;
    layers: Array<[string, number, string?]>;
  }): void {
    const key = (name: string) => `${params.namespace}/${params.claim}/${name}`;
    const stored = this.stored.get(`${params.namespace}/${params.podName}`);
    const fresh = params.layers.filter(
      ([name, size, data]) =>
        // The reply comes from the sandbox: only names this store made, and
        // inline bytes of the size they claim, are taken.
        parseLayer(name, size) !== null &&
        (data === undefined || Buffer.byteLength(data, "base64") === size) &&
        !this.inFlight.has(key(name)) &&
        !stored?.has(name),
    );
    for (const [name] of fresh) this.inFlight.add(key(name));
    const streamed: Array<[string, number]> = [];
    for (const [name, size, data] of fresh) {
      if (data === undefined) {
        streamed.push([name, size]);
        continue;
      }
      this.enqueue(params.namespace, {
        claim: params.claim,
        name,
        bytes: Buffer.from(data, "base64"),
        podKey: `${params.namespace}/${params.podName}`,
      });
    }
    if (streamed.length === 0) return;
    this.track(
      this.copyToStore({ ...params, layers: streamed })
        .catch((error: unknown) =>
          logger.warn(
            { err: error, namespace: params.namespace, claim: params.claim },
            "[PodSandbox] could not save a sandbox snapshot; it is sent again after the next command",
          ),
        )
        .finally(() => {
          for (const [name] of streamed) this.inFlight.delete(key(name));
        }),
    );
  }

  private enqueue(namespace: string, layer: QueuedLayer): void {
    const queue = this.batches.get(namespace) ?? [];
    queue.push(layer);
    this.batches.set(namespace, queue);
    const queuedBytes = queue.reduce(
      (sum, entry) => sum + entry.bytes.length,
      0,
    );
    if (queuedBytes >= BATCH_MAX_BYTES) {
      this.track(this.flush(namespace));
    } else if (!this.flushTimers.has(namespace)) {
      this.flushTimers.add(namespace);
      this.track(
        sleep(BATCH_DELAY_MS).then(() => {
          this.flushTimers.delete(namespace);
          return this.flush(namespace);
        }),
      );
    }
  }

  /** Writes a namespace's queued small layers to its store in one exec. */
  private async flush(namespace: string): Promise<void> {
    const batch = this.batches.get(namespace) ?? [];
    this.batches.delete(namespace);
    if (batch.length === 0) return;
    try {
      await this.ensure(namespace);
      if (!(await this.waitForStore(namespace, UPLOAD_STORE_WAIT_MS))) {
        throw new Error("the sandbox snapshot store did not start");
      }
      const frames = batch.flatMap((layer) => [
        Buffer.from(`${layer.claim} ${layer.name} ${layer.bytes.length}\n`),
        layer.bytes,
      ]);
      await execAgentRuntimeCommand({
        exec: this.clients().exec,
        namespace,
        podName: STORE_POD,
        container: STORE_CONTAINER,
        command: [SANDBOX_PYTHON, "-I", "-S", "-c", STORE_PUT_PY],
        stdin: Readable.from([
          Buffer.concat([...frames, Buffer.from("end\n")]),
        ]),
        timeoutMs: TRANSFER_BASE_MS,
      });
      for (const layer of batch) this.markStored(layer.podKey, layer.name);
    } catch (error) {
      // Each pod still holds its layers and lists them again after its next
      // command, so they are sent again then.
      logger.warn(
        { err: error, namespace, layers: batch.length },
        "[PodSandbox] could not save sandbox snapshots; they are sent again after the next command",
      );
    } finally {
      for (const layer of batch) {
        this.inFlight.delete(`${namespace}/${layer.claim}/${layer.name}`);
      }
    }
  }

  private markStored(podKey: string, name: string): void {
    const stored = this.stored.get(podKey) ?? new Set<string>();
    stored.add(name);
    this.stored.set(podKey, stored);
  }

  private track(task: Promise<void>): void {
    const tracked: Promise<void> = task
      .catch(() => {})
      .finally(() => this.uploads.delete(tracked));
    this.uploads.add(tracked);
  }

  /** @internal for tests: resolves once every upload started so far is done. */
  async settled(): Promise<void> {
    while (this.uploads.size > 0) await Promise.all([...this.uploads]);
  }

  /**
   * Builds a fresh pod's files from the store, as far along the sandbox's log
   * as its layers reach. Returns the journal position the pod is then in, or
   * null when there is nothing to restore, or "applied-elsewhere" when the pod
   * already has a journal (another request restored it or ran on it first).
   * Throws when a restore started and failed: the pod's files are then partly
   * written, and it must be replaced.
   */
  async restore(params: {
    namespace: string;
    claim: string;
    podName: string;
    chain: string[];
  }): Promise<{ count: number; head: string } | "applied-elsewhere" | null> {
    const { namespace, claim, podName, chain } = params;
    if (!CLAIM_NAME.test(claim)) return null;
    if (!(await this.waitForStore(namespace, RESTORE_STORE_WAIT_MS))) {
      return null;
    }
    const listed = JSON.parse(
      await execAgentRuntimeCommand({
        exec: this.clients().exec,
        namespace,
        podName: STORE_POD,
        container: STORE_CONTAINER,
        command: [SANDBOX_PYTHON, "-I", "-S", "-c", STORE_LIST_PY, claim],
        timeoutMs: 30_000,
        maxOutputBytes: 16 * 1024 * 1024,
      }),
    ) as Array<[string, number]>;
    const plan = restorePlan(
      listed.flatMap(([name, size]) => parseLayer(name, size) ?? []),
      chain,
    );
    const last = plan.at(-1);
    if (!last) return null;
    const bytes = plan.reduce((sum, layer) => sum + layer.size, 0);
    const timeoutMs =
      TRANSFER_BASE_MS + (bytes / TRANSFER_BYTES_PER_SECOND) * 1000;
    const journal = chain.slice(0, last.count);
    const input = new PassThrough();
    input.write(framed(JSON.stringify({ journal })));
    const source = streamAgentRuntimeCommand({
      exec: this.clients().exec,
      namespace,
      podName: STORE_POD,
      container: STORE_CONTAINER,
      command: [SANDBOX_PYTHON, "-I", "-S", "-c", STORE_GET_PY, claim],
      stdin: Readable.from([framed(JSON.stringify(plan.map((l) => l.name)))]),
      timeoutMs,
    });
    // A cut source ends the transfer; its error is the one `completed` reports.
    source.stdout.on("error", (error) => input.destroy(error));
    input.on("error", () => {});
    source.stdout.pipe(input);
    const [reply] = await Promise.all([
      execAgentRuntimeCommand({
        exec: this.clients().exec,
        namespace,
        podName,
        container: this.sandboxContainer,
        command: [SANDBOX_PYTHON, "-I", "-S", "-c", POD_RESTORE_PY],
        stdin: input,
        timeoutMs,
        maxOutputBytes: 64 * 1024,
      }),
      source.completed,
    ]);
    const response = JSON.parse(reply.trim()) as {
      status: string;
      message?: string;
    };
    if (response.status === "stale") return "applied-elsewhere";
    if (response.status !== "ok") {
      throw new Error(
        `the sandbox snapshot could not be applied: ${response.message ?? response.status}`,
      );
    }
    logger.info(
      { namespace, claim, layers: plan.length, bytes, count: last.count },
      "[PodSandbox] restored a sandbox from its snapshot",
    );
    return { count: last.count, head: last.head };
  }

  private async copyToStore(params: {
    namespace: string;
    claim: string;
    podName: string;
    layers: Array<[string, number]>;
  }): Promise<void> {
    const { namespace, claim, podName, layers } = params;
    if (!CLAIM_NAME.test(claim)) return;
    await this.ensure(namespace);
    if (!(await this.waitForStore(namespace, UPLOAD_STORE_WAIT_MS))) {
      throw new Error("the sandbox snapshot store did not start");
    }
    const bytes = layers.reduce((sum, [, size]) => sum + size, 0);
    const timeoutMs =
      TRANSFER_BASE_MS + (bytes / TRANSFER_BYTES_PER_SECOND) * 1000;
    const source = streamAgentRuntimeCommand({
      exec: this.clients().exec,
      namespace,
      podName,
      container: this.sandboxContainer,
      command: [SANDBOX_PYTHON, "-I", "-S", "-c", POD_EMIT_LAYERS_PY],
      stdin: Readable.from([
        framed(JSON.stringify({ claim, names: layers.map(([n]) => n) })),
      ]),
      timeoutMs,
    });
    const input = new PassThrough();
    // A cut source ends the transfer; its error is the one `completed` reports.
    source.stdout.on("error", (error) => input.destroy(error));
    input.on("error", () => {});
    source.stdout.pipe(input);
    await Promise.all([
      execAgentRuntimeCommand({
        exec: this.clients().exec,
        namespace,
        podName: STORE_POD,
        container: STORE_CONTAINER,
        command: [SANDBOX_PYTHON, "-I", "-S", "-c", STORE_PUT_PY, claim],
        stdin: input,
        timeoutMs,
      }),
      source.completed,
    ]);
    for (const [name] of layers)
      this.markStored(`${namespace}/${podName}`, name);
  }

  /** Whether the namespace's store is running, waiting up to `timeoutMs`. */
  private async waitForStore(
    namespace: string,
    timeoutMs: number,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutMs;
    for (;;) {
      let pod: k8s.V1Pod | null = null;
      try {
        pod = await this.clients().coreApi.readNamespacedPod({
          name: STORE_POD,
          namespace,
        });
      } catch (error) {
        if (!isK8sNotFoundError(error)) throw error;
      }
      if (
        pod?.status?.phase === "Running" &&
        !pod.metadata?.deletionTimestamp &&
        pod.status.containerStatuses?.[0]?.ready
      ) {
        return true;
      }
      // A namespace that never had one has no layers to wait for.
      if (!pod && !this.ensured.has(namespace)) return false;
      if (Date.now() >= deadline) return false;
      await new Promise((resolve) => setTimeout(resolve, POLL_INTERVAL_MS));
    }
  }

  private async create(namespace: string): Promise<void> {
    const { appsApi, networkingApi, rbacApi } = this.clients();
    const ownerReferences = await resolveRuntimeOwnerReferences(
      rbacApi,
      namespace,
    ).catch(() => undefined);
    const settings = config.daggerRuntime.pod.snapshots;
    // The store needs no network: everything reaches it over exec.
    await networkingApi
      .createNamespacedNetworkPolicy({
        namespace,
        body: {
          metadata: {
            name: STORE_NAME,
            namespace,
            labels: STORE_LABELS,
            ownerReferences,
          },
          spec: {
            podSelector: { matchLabels: STORE_LABELS },
            policyTypes: ["Ingress", "Egress"],
          },
        },
      })
      .catch(ignoreConflict);
    await appsApi
      .createNamespacedStatefulSet({
        namespace,
        body: {
          metadata: {
            name: STORE_NAME,
            namespace,
            labels: STORE_LABELS,
            ownerReferences,
          },
          spec: {
            replicas: 1,
            serviceName: STORE_NAME,
            selector: { matchLabels: STORE_LABELS },
            template: {
              metadata: { labels: STORE_LABELS },
              spec: {
                ...(await sandboxScheduling()),
                automountServiceAccountToken: false,
                enableServiceLinks: false,
                terminationGracePeriodSeconds: 5,
                securityContext: {
                  runAsNonRoot: true,
                  runAsUser: 1000,
                  runAsGroup: 1000,
                  fsGroup: 1000,
                  seccompProfile: { type: "RuntimeDefault" },
                },
                containers: [
                  {
                    name: STORE_CONTAINER,
                    image: config.daggerRuntime.pod.image,
                    imagePullPolicy: "IfNotPresent",
                    command: [SANDBOX_PYTHON, "-I", "-S", "-c", STORE_INIT_PY],
                    env: [
                      {
                        name: "RETENTION_SECONDS",
                        value: String(settings.retentionDays * 24 * 60 * 60),
                      },
                    ],
                    securityContext: {
                      allowPrivilegeEscalation: false,
                      capabilities: { drop: ["ALL"] },
                    },
                    resources: {
                      requests: { cpu: "50m", memory: "128Mi" },
                      limits: { memory: "1Gi" },
                    },
                    readinessProbe: {
                      exec: { command: ["test", "-w", DATA_DIR] },
                      periodSeconds: 5,
                    },
                    volumeMounts: [{ name: "data", mountPath: DATA_DIR }],
                  },
                ],
              },
            },
            volumeClaimTemplates: [
              {
                metadata: { name: "data", labels: STORE_LABELS },
                spec: {
                  accessModes: ["ReadWriteOnce"],
                  ...(settings.storageClass
                    ? { storageClassName: settings.storageClass }
                    : {}),
                  resources: { requests: { storage: settings.storageSize } },
                },
              },
            ],
          },
        },
      })
      .catch(ignoreConflict);
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function framed(json: string): Buffer {
  const body = Buffer.from(json, "utf8");
  return Buffer.concat([Buffer.from(`${body.length}\n`), body]);
}

function ignoreConflict(error: unknown): void {
  if (!isK8sConflictError(error)) throw error;
}
