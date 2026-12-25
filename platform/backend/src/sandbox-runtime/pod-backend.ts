import { createHash, randomUUID } from "node:crypto";
import { promises as fs } from "node:fs";
import { Readable } from "node:stream";
import type * as k8s from "@kubernetes/client-node";
import { PatchStrategy, setHeaderOptions } from "@kubernetes/client-node";
import config from "@/config";
import {
  AgentRuntimeCommandFailedError,
  AgentRuntimeCommandTransportError,
  AgentRuntimeExecConnectionError,
  execAgentRuntimeCommand,
} from "@/k8s/agent-runtime/exec";
import {
  CODE_SANDBOX_POD_LABELS,
  sandboxTargetPodLabels,
  sandboxPolicyMarkerName,
} from "@/k8s/code-sandbox/network-policy";
import { sandboxScheduling } from "@/k8s/code-sandbox/scheduling";
import { resolveRuntimeOwnerReferences } from "@/k8s/mcp-server-runtime/runtime-owner";
import {
  createK8sClients,
  getK8sNamespace,
  isK8sConflictError,
  isK8sNotFoundError,
  loadKubeConfig,
} from "@/k8s/shared";
import logger from "@/logging";
import { reportPoolLookup, timePhase } from "@/observability/metrics/sandbox";
import type {
  EnvironmentTarget,
  ReplayEntry,
  SecretEnvVar,
} from "@/sandbox-runtime/types";
import {
  POD_BUSY_PY,
  POD_DRIVER_PY,
  POD_INIT_PY,
  SANDBOX_PYTHON,
} from "./pod-driver";
import { INLINE_LAYER_BYTES, PodSnapshotStore } from "./pod-snapshots";
import {
  createdAt,
  isAgedOut,
  isRunning,
  isUsable,
  MAX_POD_LIFETIME_SECONDS,
  spareMiss,
} from "./pod-state";
import { SandboxRuntimeError } from "./sandbox-runtime-error";

/**
 * The code sandbox on plain Kubernetes pods: no engine, no privileged
 * container, no volume. One unprivileged pod per sandbox holds its filesystem
 * for as long as the sandbox stays in use.
 *
 * Callers describe a sandbox as its whole replay log. A pod records which steps it has applied in a journal, so a call
 * sends only the steps the pod is missing: usually none. A pod that was
 * reclaimed, or whose journal the log no longer extends, is rebuilt by
 * replaying the log from the start, which is the only time history re-runs.
 *
 * A run with no `sandboxKey` gets a pod of its own that is deleted afterwards,
 * so it can neither see nor leave state.
 *
 * Starting a pod is the slow part, so each target keeps a warm pool: spare
 * pods that have run nothing. A new sandbox takes a spare by relabelling it,
 * and the pool is topped up behind it. A spare is held to its target's network
 * policy from the start and never returns to the pool once taken.
 */

interface SandboxLimits {
  outputBytesLimit: number;
  fileSizeLimitBytes: number;
  cpuSeconds: number;
  memoryBytes: number;
}

interface PodRunParams extends SandboxLimits {
  command: string;
  cwd: string;
  timeoutSeconds: number;
  replayEntries: ReplayEntry[];
  environment?: EnvironmentTarget;
  secretEnv?: SecretEnvVar[];
  stdin?: string;
  commandId?: string;
  /** Names the sandbox whose pod this run continues. Omit for a one-off run. */
  sandboxKey?: string;
}

interface PodArtifactParams extends SandboxLimits {
  path: string;
  defaultCwd: string;
  replayEntries: ReplayEntry[];
  environment?: EnvironmentTarget;
  sandboxKey?: string;
}

interface CommandExecution {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
  truncated: boolean;
}

/** The journal position a pod is in: how many steps, and the last one's hash. */
interface JournalState {
  count: number;
  head: string;
}

interface PlannedStep {
  hash: string;
  /** Seconds this step may take when it has to be applied. */
  budgetSeconds: number;
  /** Builds the step as the driver takes it; reads spooled upload bytes. */
  materialize: () => Promise<Record<string, unknown>>;
}

type DriverResponse = (
  | { status: "stale"; count: number; head: string }
  | { status: "error"; message: string }
  | { status: "artifact_not_found" }
  | { status: "artifact_too_large" }
  | {
      status: "ok";
      result?: SupervisorResult;
      artifact?: { dataBase64: string; sizeBytes: number };
    }
) & {
  /** Snapshot layers the pod holds that the store may not have yet. */
  layers?: Array<[string, number, string?]>;
  snapshotError?: string;
};

interface SupervisorResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  timedOut: boolean;
  stdoutTruncated: boolean;
  stderrTruncated: boolean;
  durationMs: number;
}

type K8sClients = ReturnType<typeof createK8sClients>;

const CONTAINER_NAME = "sandbox";
const POD_LABEL_SELECTOR = Object.entries(CODE_SANDBOX_POD_LABELS)
  .map(([key, value]) => `${key}=${value}`)
  .join(",");
/** `spare` until a sandbox takes the pod, then `claimed` for good. */
const STATE_LABEL = "archestra.io/sandbox-state";
/** The sandbox a claimed pod serves. */
const CLAIM_LABEL = "archestra.io/sandbox-claim";
const SKILL_SANDBOX_ROOT = "/skills";
const SKILL_SANDBOX_HOME = "/home/sandbox";
const VENV_DIR = `${SKILL_SANDBOX_HOME}/.venv`;
const TRUNCATION_MARKER = "\n...[output truncated]";
/** A claimed pod with no command for this long ends itself. */
const POD_READY_TIMEOUT_MS = 120_000;
/** When a claimed pod was last used, for evicting the idlest. */
const LAST_USED_ANNOTATION = "archestra.io/sandbox-last-used";
const SAFE_TO_EVICT_ANNOTATION =
  "cluster-autoscaler.kubernetes.io/safe-to-evict";
/** How often a pod's last-used time is written: a patch per command is waste. */
const LAST_USED_WRITE_INTERVAL_MS = 30_000;
/** How long past its idle limit a claimed pod may sit before it is removed. */
const ABANDONED_GRACE_MS = 10 * 60_000;
/** A pod idle this long may give its room to a sandbox that cannot start. */
const EVICTABLE_IDLE_MS = 60_000;
/** How often a pod that cannot be scheduled frees room, and how many times. */
const EVICT_INTERVAL_MS = 2_000;
const MAX_EVICTIONS_PER_START = 10;
const POLL_INTERVAL_MS = 150;
/** Wall-clock room around a step's own timeout for the exec round trip. */
const EXEC_OVERHEAD_SECONDS = 20;
/**
 * What a request may add to write its snapshot layer, which can be gigabytes:
 * a command that finished must not be reported failed for it.
 */
const SNAPSHOT_OVERHEAD_SECONDS = 180;
/** Skill mounts and uploads are file writes plus a bytecode compile. */
const FILE_STEP_BUDGET_SECONDS = 5;
const SWEEP_INTERVAL_MS = 5 * 60 * 1000;
const MAX_ATTEMPTS = 4;
/**
 * A claim record with no pod yet is its taker's, for this long: past it, the
 * taker is taken to have failed and another caller takes the pod instead.
 */
const CLAIM_RECORD_STALE_MS = 60_000;
/** How long a caller waits for another caller's pod for the same sandbox. */
const CLAIM_WAIT_MS = POD_READY_TIMEOUT_MS + CLAIM_RECORD_STALE_MS;
const CLAIM_RECORD_LABEL = "archestra.io/sandbox-claim-record";

/** @internal exported for tests, which run a second replica beside the shared one */
export class PodSandboxBackend {
  private clients: K8sClients | null = null;
  /** The journal state each pod was last seen in, to skip a round trip. */
  private readonly journals = new Map<string, JournalState>();
  /** Serializes this process's calls per pod; the pod's own lock covers other replicas. */
  private readonly podQueues = new Map<string, Promise<unknown>>();
  private readonly namespaces = new Set<string>();
  /** The pod each claim was last found on, to skip a list call. */
  private readonly podNames = new Map<string, string>();
  /** Targets whose warm pool this process keeps filled. */
  private readonly poolTargets = new Map<string, EnvironmentTarget>();
  private readonly refills = new Map<string, Promise<void>>();
  private readonly refillAgain = new Set<string>();
  /** When this process last wrote each pod's last-used time. */
  private readonly lastUsedWritten = new Map<string, number>();
  private sweepTimer: NodeJS.Timeout | null = null;
  /** @internal read by tests, to wait until a sandbox's snapshot is saved */
  readonly snapshots = new PodSnapshotStore(
    () => this.getClients(),
    CONTAINER_NAME,
  );

  /** The cluster answers; called once before the runtime reports itself ready. */
  async check(): Promise<void> {
    const namespace = getK8sNamespace();
    this.namespaces.add(namespace);
    try {
      await this.getClients().coreApi.listNamespacedPod({
        namespace,
        labelSelector: POD_LABEL_SELECTOR,
        limit: 1,
      });
    } catch (error) {
      throw unreachable("the Kubernetes API did not answer", error);
    }
    this.sweepTimer ??= setInterval(
      () => void this.sweep(),
      SWEEP_INTERVAL_MS,
    ).unref();
  }

  shutdown(): void {
    if (this.sweepTimer) clearInterval(this.sweepTimer);
    this.sweepTimer = null;
  }

  /**
   * Keeps spare pods ready for a target, so its first sandbox does not wait
   * for a pod to start. Call once the target's network policy is applied.
   */
  prewarm(target: EnvironmentTarget): void {
    this.namespaces.add(target.namespace);
    this.poolTargets.set(targetKey(target), target);
    this.scheduleRefill(target);
    void this.snapshots
      .ensure(target.namespace)
      .catch((error: unknown) =>
        logger.warn(
          { err: error, namespace: target.namespace },
          "[PodSandbox] the sandbox snapshot store could not be created",
        ),
      );
  }

  /** Stops refilling a target's warm pool; its pods are the caller's to end. */
  forget(target: EnvironmentTarget): void {
    this.poolTargets.delete(targetKey(target));
  }

  async run(params: PodRunParams): Promise<CommandExecution> {
    const target = requireTarget(params.environment);
    const steps = planSteps(params.replayEntries, params.cwd);
    const commandId = params.commandId ?? randomUUID();
    const live = {
      id: commandId,
      command: params.command,
      cwd: params.cwd,
      timeoutSeconds: params.timeoutSeconds,
      secretEnv: Object.fromEntries(
        (params.secretEnv ?? []).map(({ name, value }) => [name, value]),
      ),
      stdin: params.stdin ?? null,
    };
    const response = await this.execute({
      target,
      sandboxKey: params.sandboxKey,
      steps,
      limits: limitsOf(params),
      request: { live },
      requestBudgetSeconds: params.timeoutSeconds,
      appendedStepHash: commandHash(commandId, params.command),
    });
    if (!response.result) {
      throw new SandboxRuntimeError("the sandbox returned no command result");
    }
    const { result } = response;
    return {
      stdout: markTruncated(result.stdout, result.stdoutTruncated),
      stderr: markTruncated(result.stderr, result.stderrTruncated),
      exitCode: result.exitCode,
      durationMs: result.durationMs,
      timedOut: result.timedOut,
      truncated: result.stdoutTruncated || result.stderrTruncated,
    };
  }

  async readArtifact(
    params: PodArtifactParams,
  ): Promise<{ dataBase64: string; sizeBytes: number }> {
    const target = requireTarget(params.environment);
    const steps = planSteps(params.replayEntries, params.defaultCwd);
    const response = await this.execute({
      target,
      sandboxKey: params.sandboxKey,
      steps,
      limits: limitsOf(params),
      request: {
        artifact: { path: params.path, maxBytes: params.fileSizeLimitBytes },
      },
      requestBudgetSeconds: 30,
      // base64 of the largest artifact, plus the JSON around it.
      maxOutputBytes: Math.ceil(params.fileSizeLimitBytes * 1.4) + 4096,
      notFoundPath: params.path,
    });
    if (!response.artifact) {
      throw new SandboxRuntimeError("the sandbox returned no artifact");
    }
    return response.artifact;
  }

  // === private ===

  private async execute(params: {
    target: EnvironmentTarget;
    sandboxKey?: string;
    steps: PlannedStep[];
    limits: SandboxLimits;
    request: { live?: Record<string, unknown>; artifact?: unknown };
    requestBudgetSeconds: number;
    /** The live command's step hash; it joins the journal when it has run. */
    appendedStepHash?: string;
    maxOutputBytes?: number;
    notFoundPath?: string;
  }): Promise<Extract<DriverResponse, { status: "ok" }>> {
    const { target, sandboxKey } = params;
    const { namespace } = target;
    this.namespaces.add(namespace);
    this.poolTargets.set(targetKey(target), target);
    if (!sandboxKey) {
      const claim = `run-${randomUUID().slice(0, 13)}`;
      try {
        return await this.executeForClaim({
          ...params,
          claim,
          isNew: true,
          snapshot: false,
        });
      } finally {
        const podName = this.podNames.get(`${namespace}/${claim}`);
        this.podNames.delete(`${namespace}/${claim}`);
        if (podName) void this.deletePod(namespace, podName).catch(() => {});
      }
    }
    const claim = sandboxClaim(target, sandboxKey);
    return this.enqueue(`${namespace}/${claim}`, () =>
      this.executeForClaim({ ...params, claim, isNew: false, snapshot: true }),
    );
  }

  private async executeForClaim(params: {
    target: EnvironmentTarget;
    /** Names the sandbox on its pod's label; a pod serves one claim for life. */
    claim: string;
    /** The claim was just minted, so no pod can hold it yet. */
    isNew: boolean;
    /** Keep the sandbox's files in snapshot layers, and build new pods from them. */
    snapshot: boolean;
    steps: PlannedStep[];
    limits: SandboxLimits;
    request: { live?: Record<string, unknown>; artifact?: unknown };
    requestBudgetSeconds: number;
    /** The live command's step hash; it joins the journal when it has run. */
    appendedStepHash?: string;
    maxOutputBytes?: number;
    notFoundPath?: string;
  }): Promise<Extract<DriverResponse, { status: "ok" }>> {
    const { target, claim, steps } = params;
    const { namespace } = target;
    const chain = chainHashes(steps);
    const expected: JournalState = {
      count: steps.length,
      head: chain.at(-1) ?? "",
    };
    // The journal holds chain hashes, so the live command's entry commits to
    // the log it ran on top of.
    const appended: JournalState | null = params.appendedStepHash
      ? {
          count: steps.length + 1,
          head: chainHash(expected.head, params.appendedStepHash),
        }
      : null;
    const liveRequest = params.request.live
      ? { live: { ...params.request.live, hash: appended?.head } }
      : {};

    let restoreFailed = false;
    for (let attempt = 0; attempt < MAX_ATTEMPTS; attempt++) {
      let acquired: { podName: string; fresh: boolean };
      try {
        acquired = await this.acquirePod(
          target,
          claim,
          params.isNew && attempt === 0,
        );
      } catch (error) {
        // The pod went away before it started (evicted, its node lost):
        // nothing ran on it, so another pod takes over.
        if (!(error instanceof PodGoneError)) throw error;
        this.podNames.delete(`${namespace}/${claim}`);
        continue;
      }
      const { podName, fresh } = acquired;
      const cacheKey = `${namespace}/${podName}`;
      // A new pod has applied nothing. For one this process has not seen, assume
      // the usual case, that it is up to date: when wrong, the pod says where it is.
      let state = fresh
        ? { count: 0, head: "" }
        : (this.journals.get(cacheKey) ?? expected);
      // An empty pod for a sandbox with history starts from its snapshot, so
      // only what ran after the last saved layer runs again. A pod another
      // replica took is empty too until one of them restores it.
      if (
        state.count === 0 &&
        params.snapshot &&
        steps.length > 0 &&
        !restoreFailed
      ) {
        try {
          const restored = await this.snapshots.restore({
            namespace,
            claim,
            podName,
            chain,
          });
          if (restored === "applied-elsewhere") {
            // Another request restored it or ran on it first: the pod says
            // where it is.
            this.journals.delete(cacheKey);
            state = expected;
          } else if (restored) {
            state = restored;
          }
        } catch (error) {
          // Its files may be half written: a new pod replays the log instead.
          restoreFailed = true;
          logger.warn(
            { err: error, namespace, claim },
            "[PodSandbox] a sandbox snapshot could not be restored; its commands run again",
          );
          await this.discardPod(namespace, claim, podName);
          continue;
        }
      }
      if (!extends_(chain, state)) {
        // The pod holds steps this log does not, so its files are another
        // history's. A new pod replays the log from the start.
        await this.discardPod(namespace, claim, podName);
        continue;
      }
      const applied = state.count;
      const pending = steps.slice(applied);
      const budgetSeconds =
        pending.reduce((sum, step) => sum + step.budgetSeconds, 0) +
        params.requestBudgetSeconds +
        EXEC_OVERHEAD_SECONDS +
        (params.snapshot ? SNAPSHOT_OVERHEAD_SECONDS : 0);
      const request = {
        base: state,
        limits: params.limits,
        idleTtlSeconds: config.codeRuntime.idleTimeoutMinutes * 60,
        ...(params.snapshot
          ? {
              snapshot: {
                maxLayerBytes: config.codeRuntime.snapshots.maxLayerBytes,
                maxPendingBytes: 2 * config.codeRuntime.snapshots.maxLayerBytes,
                inlineBytes: INLINE_LAYER_BYTES,
                uploaded: this.snapshots.takeStored(namespace, podName),
              },
            }
          : {}),
        steps: await Promise.all(
          pending.map(async (step, index) => ({
            ...(await step.materialize()),
            hash: chain[applied + index],
          })),
        ),
        ...params.request,
        ...liveRequest,
      };

      let response: DriverResponse;
      try {
        response = await timePhase("exec", () =>
          this.exec({
            namespace,
            podName,
            request,
            timeoutMs: budgetSeconds * 1000,
            maxOutputBytes: params.maxOutputBytes,
          }),
        );
      } catch (error) {
        this.journals.delete(cacheKey);
        if (error instanceof AgentRuntimeExecConnectionError) {
          // The pod went away between the check and the exec (idle exit, node
          // loss). Nothing ran, so starting over on a new pod is safe.
          await this.discardPod(namespace, claim, podName);
          continue;
        }
        if (
          (error instanceof AgentRuntimeCommandTransportError ||
            error instanceof AgentRuntimeCommandFailedError) &&
          (await this.isGone(namespace, podName))
        ) {
          // The pod was deleted under the request (evicted, its node lost).
          // What ran on it went with it, so the log replays on a new pod.
          await this.discardPod(namespace, claim, podName);
          continue;
        }
        if (error instanceof AgentRuntimeCommandTransportError) {
          // The driver may still be running. Steps it finishes are journaled,
          // so the next call resumes after them, not from the start.
          throw unreachable("the sandbox pod stopped answering", error);
        }
        throw unreachable("the sandbox pod could not run the request", error);
      }

      if (response.snapshotError) {
        logger.warn(
          { namespace, claim, error: response.snapshotError },
          "[PodSandbox] a sandbox snapshot could not be taken",
        );
      }
      if (params.snapshot && response.layers?.length) {
        this.snapshots.upload({
          namespace,
          claim,
          podName,
          layers: response.layers,
        });
      }

      switch (response.status) {
        case "stale":
          this.journals.set(cacheKey, {
            count: response.count,
            head: response.head,
          });
          continue;
        case "error":
          this.journals.delete(cacheKey);
          throw new SandboxRuntimeError(
            `the sandbox could not apply the request: ${response.message}`,
          );
        case "artifact_not_found":
          this.journals.set(cacheKey, expected);
          throw new SandboxRuntimeError(
            `failed to read artifact: ${params.notFoundPath} was not found`,
            "ARCHESTRA_ARTIFACT_NOT_FOUND",
          );
        case "artifact_too_large":
          this.journals.set(cacheKey, expected);
          throw new SandboxRuntimeError(
            `failed to read artifact: ${params.notFoundPath} is too large`,
            "ARCHESTRA_ARTIFACT_TOO_LARGE",
          );
        case "ok":
          this.journals.set(cacheKey, appended ?? expected);
          this.markUsed(namespace, podName);
          return response;
      }
    }
    throw unreachable("the sandbox pod kept changing under the request");
  }

  private async exec(params: {
    namespace: string;
    podName: string;
    request: unknown;
    timeoutMs: number;
    maxOutputBytes?: number;
  }): Promise<DriverResponse> {
    const body = Buffer.from(JSON.stringify(params.request), "utf8");
    const framed = Buffer.concat([Buffer.from(`${body.length}\n`), body]);
    const stdout = await execAgentRuntimeCommand({
      exec: this.getClients().exec,
      namespace: params.namespace,
      podName: params.podName,
      container: CONTAINER_NAME,
      command: [SANDBOX_PYTHON, "-I", "-S", "-c", POD_DRIVER_PY],
      stdin: Readable.from([framed]),
      timeoutMs: params.timeoutMs,
      maxOutputBytes: params.maxOutputBytes,
    });
    try {
      return JSON.parse(stdout.trim()) as DriverResponse;
    } catch {
      throw new SandboxRuntimeError("the sandbox returned an unreadable reply");
    }
  }

  /**
   * The running pod that serves a claim. `fresh` is true when the pod has
   * applied nothing yet: a spare taken from the warm pool, or a new pod when
   * the pool had none ready.
   */
  private async acquirePod(
    target: EnvironmentTarget,
    claim: string,
    isNew: boolean,
  ): Promise<{ podName: string; fresh: boolean }> {
    const { namespace } = target;
    const claimKey = `${namespace}/${claim}`;
    if (!isNew) {
      const existing = await this.findClaimedPod(namespace, claim);
      if (existing) {
        const podName = existing.metadata?.name as string;
        this.podNames.set(claimKey, podName);
        if (!isRunning(existing)) {
          await this.waitUntilRunning(namespace, podName);
        }
        return { podName, fresh: false };
      }
      this.podNames.delete(claimKey);
      const taken = await this.takePodOnce(target, claim);
      this.podNames.set(claimKey, taken.podName);
      return taken;
    }
    const podName = await this.takePod(target, claim);
    this.podNames.set(claimKey, podName);
    return { podName, fresh: true };
  }

  private async takePod(
    target: EnvironmentTarget,
    claim: string,
  ): Promise<string> {
    const podName =
      (await this.claimSpare(target, claim)) ??
      (await this.createPod(target, claim));
    this.scheduleRefill(target);
    return podName;
  }

  /**
   * Takes a pod for a sandbox that has none, once across replicas. Creating
   * the sandbox's claim record is the lock: the caller that creates it takes
   * the pod, and the others wait for that pod and use it. The record names
   * its pod and is deleted with it, so a sandbox whose pod is lost gets a new
   * one the same way.
   */
  private async takePodOnce(
    target: EnvironmentTarget,
    claim: string,
  ): Promise<{ podName: string; fresh: boolean }> {
    const { namespace } = target;
    const deadline = Date.now() + CLAIM_WAIT_MS;
    while (Date.now() < deadline) {
      if (await this.createClaimRecord(namespace, claim)) {
        try {
          const podName = await this.takePod(target, claim);
          await this.recordClaimPod(namespace, claim, podName);
          return { podName, fresh: true };
        } catch (error) {
          await this.deleteClaimRecord(namespace, claim);
          throw error;
        }
      }
      const existing = await this.findClaimedPod(namespace, claim);
      if (existing) {
        const podName = existing.metadata?.name as string;
        if (!isRunning(existing)) {
          await this.waitUntilRunning(namespace, podName);
        }
        return { podName, fresh: false };
      }
      const record = await this.readClaimRecord(namespace, claim);
      if (!record) continue;
      const age = Date.now() - createdAt(record);
      if (record.data?.pod || age > CLAIM_RECORD_STALE_MS) {
        // Its pod is gone, or its taker never got one.
        await this.deleteClaimRecord(
          namespace,
          claim,
          record.metadata?.resourceVersion,
        );
        continue;
      }
      await sleep(POLL_INTERVAL_MS);
    }
    throw unreachable(
      "another request is still starting this sandbox's pod",
      new Error("timed out waiting for the sandbox's claim"),
    );
  }

  private async createClaimRecord(
    namespace: string,
    claim: string,
  ): Promise<boolean> {
    try {
      await this.getClients().coreApi.createNamespacedConfigMap({
        namespace,
        body: {
          metadata: {
            name: claimRecordName(claim),
            labels: {
              "app.kubernetes.io/managed-by": "archestra",
              [CLAIM_RECORD_LABEL]: "true",
            },
          },
        },
      });
      return true;
    } catch (error) {
      if (isK8sConflictError(error)) return false;
      throw unreachable("the sandbox's claim could not be written", error);
    }
  }

  private async readClaimRecord(
    namespace: string,
    claim: string,
  ): Promise<k8s.V1ConfigMap | null> {
    try {
      return await this.getClients().coreApi.readNamespacedConfigMap({
        name: claimRecordName(claim),
        namespace,
      });
    } catch (error) {
      if (isK8sNotFoundError(error)) return null;
      throw unreachable("the sandbox's claim could not be read", error);
    }
  }

  /** Names the record's pod and makes the pod its owner, so it goes with it. */
  private async recordClaimPod(
    namespace: string,
    claim: string,
    podName: string,
  ): Promise<void> {
    const { coreApi } = this.getClients();
    try {
      const pod = await coreApi.readNamespacedPod({ name: podName, namespace });
      await coreApi.patchNamespacedConfigMap(
        {
          name: claimRecordName(claim),
          namespace,
          body: {
            metadata: {
              ownerReferences: [
                {
                  apiVersion: "v1",
                  kind: "Pod",
                  name: podName,
                  uid: pod.metadata?.uid as string,
                },
              ],
            },
            data: { pod: podName },
          },
        },
        setHeaderOptions("Content-Type", PatchStrategy.MergePatch),
      );
    } catch (error) {
      if (isK8sNotFoundError(error)) throw new PodGoneError();
      throw unreachable("the sandbox's claim could not be written", error);
    }
  }

  private async deleteClaimRecord(
    namespace: string,
    claim: string,
    resourceVersion?: string,
  ): Promise<void> {
    try {
      await this.getClients().coreApi.deleteNamespacedConfigMap({
        name: claimRecordName(claim),
        namespace,
        body: resourceVersion ? { preconditions: { resourceVersion } } : {},
      });
    } catch (error) {
      // Gone already, or changed by another caller, which then owns it.
      if (isK8sNotFoundError(error) || isK8sConflictError(error)) return;
      logger.warn(
        { err: error, namespace, claim },
        "[PodSandbox] could not delete a sandbox's claim record",
      );
    }
  }

  private async findClaimedPod(
    namespace: string,
    claim: string,
  ): Promise<k8s.V1Pod | null> {
    const { coreApi } = this.getClients();
    const cached = this.podNames.get(`${namespace}/${claim}`);
    try {
      if (cached) {
        const pod = await coreApi
          .readNamespacedPod({ name: cached, namespace })
          .catch((error: unknown) => {
            if (isK8sNotFoundError(error)) return null;
            throw error;
          });
        if (pod && isUsable(pod)) return pod;
      }
      // Another replica may hold the pod, or this one restarted since.
      const claimed = await coreApi.listNamespacedPod({
        namespace,
        labelSelector: `${POD_LABEL_SELECTOR},${CLAIM_LABEL}=${claim}`,
      });
      // Two replicas can each start a pod for a claim; all then use the oldest.
      return (
        claimed.items
          .filter(isUsable)
          .sort((a, b) => createdAt(a) - createdAt(b))[0] ?? null
      );
    } catch (error) {
      throw unreachable("the sandbox pod could not be read", error);
    }
  }

  /**
   * Takes a running spare for a claim. The patch tests the label it replaces,
   * so of two callers reaching for one spare, exactly one gets it.
   */
  private async claimSpare(
    target: EnvironmentTarget,
    claim: string,
  ): Promise<string | null> {
    if (config.codeRuntime.warmPoolSize <= 0) return null;
    return timePhase("spare_lookup", () => this.lookUpSpare(target, claim));
  }

  private async lookUpSpare(
    target: EnvironmentTarget,
    claim: string,
  ): Promise<string | null> {
    const { coreApi } = this.getClients();
    const { namespace } = target;
    let spares: k8s.V1Pod[];
    try {
      spares = (
        await coreApi.listNamespacedPod({
          namespace,
          labelSelector: spareSelector(target),
        })
      ).items;
    } catch {
      reportPoolLookup("error");
      return null;
    }
    for (const spare of spares) {
      const name = spare.metadata?.name;
      if (!name || !isRunning(spare) || isAgedOut(spare)) continue;
      try {
        await coreApi.patchNamespacedPod(
          {
            name,
            namespace,
            body: [
              { op: "test", path: labelPath(STATE_LABEL), value: "spare" },
              { op: "replace", path: labelPath(STATE_LABEL), value: "claimed" },
              { op: "add", path: labelPath(CLAIM_LABEL), value: claim },
            ],
          },
          setHeaderOptions("Content-Type", PatchStrategy.JsonPatch),
        );
        // A spare that waited long is not idle now that a sandbox has it.
        this.markUsed(namespace, name, true);
        reportPoolLookup("hit");
        return name;
      } catch {
        // Taken by another caller, or gone; try the next one.
      }
    }
    reportPoolLookup(spareMiss(spares));
    return null;
  }

  /** Creates a pod: a spare when `claim` is null, else one already claimed. */
  private async createPod(
    target: EnvironmentTarget,
    claim: string | null,
  ): Promise<string> {
    const { namespace } = target;
    const podName = `code-sandbox-${randomUUID().slice(0, 13)}`;
    const create = async () => {
      await this.assertPolicyApplied(target);
      try {
        await this.getClients().coreApi.createNamespacedPod({
          namespace,
          body: await this.buildPod(target, podName, claim),
        });
      } catch (error) {
        throw unreachable("the sandbox pod could not be created", error);
      }
    };
    // Only a claimed pod is created on demand; a refill's spare is not timed.
    await (claim ? timePhase("create", create) : create());
    // A spare becomes usable in the background; a claimed pod is needed now.
    if (claim) {
      try {
        await this.waitUntilRunning(namespace, podName);
      } catch (error) {
        // Nobody will use it: left, it would hold its room until it aged out.
        await this.deletePod(namespace, podName).catch(() => {});
        throw error;
      }
    }
    return podName;
  }

  private async discardPod(
    namespace: string,
    claim: string,
    podName: string,
  ): Promise<void> {
    this.podNames.delete(`${namespace}/${claim}`);
    await this.deletePod(namespace, podName);
  }

  /** Tops the target's warm pool up without holding the caller. */
  private scheduleRefill(target: EnvironmentTarget): void {
    const size = config.codeRuntime.warmPoolSize;
    if (size <= 0) return;
    const key = targetKey(target);
    if (this.refills.has(key)) {
      // A spare taken while a refill counts would be missed; count again after.
      this.refillAgain.add(key);
      return;
    }
    const task = this.refill(target, size)
      .catch((error: unknown) =>
        logger.debug(
          { err: error, namespace: target.namespace },
          "[PodSandbox] warm pool refill failed",
        ),
      )
      .finally(() => {
        this.refills.delete(key);
        if (this.refillAgain.delete(key)) this.scheduleRefill(target);
      });
    this.refills.set(key, task);
  }

  private async refill(target: EnvironmentTarget, size: number): Promise<void> {
    const spares = await this.getClients().coreApi.listNamespacedPod({
      namespace: target.namespace,
      labelSelector: spareSelector(target),
    });
    const ready = spares.items.filter(
      (pod) => isUsable(pod) && !isAgedOut(pod),
    );
    for (let missing = size - ready.length; missing > 0; missing--) {
      await this.createPod(target, null);
    }
    // Replicas refilling at once each add theirs; the newest give way. Only
    // at the version read: one another caller took since is a sandbox's now.
    const surplus = ready
      .sort((a, b) => createdAt(b) - createdAt(a))
      .slice(0, Math.max(0, ready.length - size));
    for (const pod of surplus) {
      await this.getClients()
        .coreApi.deleteNamespacedPod({
          name: pod.metadata?.name as string,
          namespace: target.namespace,
          body: {
            preconditions: { resourceVersion: pod.metadata?.resourceVersion },
          },
        })
        .catch(() => {});
    }
  }

  /**
   * The engine manager writes this ConfigMap after it has applied a target's
   * egress policy. The pod also mounts it, so even a pod created in a race
   * with a teardown cannot start without it.
   */
  private async assertPolicyApplied(target: EnvironmentTarget): Promise<void> {
    try {
      await this.getClients().coreApi.readNamespacedConfigMap({
        name: sandboxPolicyMarkerName(target.environmentId),
        namespace: target.namespace,
      });
    } catch (error) {
      if (!isK8sNotFoundError(error)) {
        throw unreachable(
          "the sandbox network policy could not be read",
          error,
        );
      }
      throw unreachable(
        "the sandbox network policy for this environment is not applied yet",
      );
    }
  }

  private async buildPod(
    target: EnvironmentTarget,
    podName: string,
    claim: string | null,
  ): Promise<k8s.V1Pod> {
    const { rbacApi } = this.getClients();
    const ownerReferences = await resolveRuntimeOwnerReferences(
      rbacApi,
      target.namespace,
    ).catch(() => undefined);
    const memoryLimitBytes = Math.max(
      2 * config.skillsSandbox.memoryLimit,
      1024 * 1024 * 1024,
    );
    return {
      apiVersion: "v1",
      kind: "Pod",
      metadata: {
        name: podName,
        namespace: target.namespace,
        // The engine's labels: the target's egress policy and the namespace's
        // deny-ingress policy select them, so they govern this pod unchanged.
        labels: {
          ...sandboxTargetPodLabels(target.environmentId),
          "app.kubernetes.io/managed-by": "archestra",
          ...CODE_SANDBOX_POD_LABELS,
          [STATE_LABEL]: claim ? "claimed" : "spare",
          ...(claim ? { [CLAIM_LABEL]: claim } : {}),
        },
        // No controller backs the pod, so without this the cluster autoscaler
        // never drains its node. A sandbox survives eviction as it survives
        // node loss: its next request rebuilds it on a new pod.
        annotations: { [SAFE_TO_EVICT_ANNOTATION]: "true" },
        ownerReferences,
      },
      spec: {
        // Where the engines would land: the platform's pool, or the one an
        // operator names for them.
        ...(await sandboxScheduling()),
        restartPolicy: "Never",
        automountServiceAccountToken: false,
        enableServiceLinks: false,
        activeDeadlineSeconds: MAX_POD_LIFETIME_SECONDS,
        terminationGracePeriodSeconds: 1,
        // A cluster's network can lose packets while pods start and stop: kind's
        // agent drops the ones it holds when it rebuilds its rules. The default
        // waits 5 seconds before it repeats a lookup, longer than a battery's
        // script has to answer.
        dnsConfig: {
          options: [
            { name: "timeout", value: "1" },
            { name: "attempts", value: "5" },
          ],
        },
        securityContext: {
          runAsNonRoot: true,
          runAsUser: 1000,
          runAsGroup: 1000,
          seccompProfile: { type: "RuntimeDefault" },
        },
        containers: [
          {
            name: CONTAINER_NAME,
            image: config.codeRuntime.image,
            imagePullPolicy: "IfNotPresent",
            command: [SANDBOX_PYTHON, "-I", "-S", "-c", POD_INIT_PY],
            workingDir: SKILL_SANDBOX_HOME,
            env: [
              { name: "HOME", value: SKILL_SANDBOX_HOME },
              { name: "SKILL_SANDBOX_ROOT", value: SKILL_SANDBOX_ROOT },
              { name: "VIRTUAL_ENV", value: VENV_DIR },
              {
                name: "PATH",
                value: `${VENV_DIR}/bin:/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin`,
              },
            ],
            securityContext: {
              allowPrivilegeEscalation: false,
              capabilities: { drop: ["ALL"] },
            },
            resources: {
              requests: {
                cpu: config.codeRuntime.cpuRequest,
                memory: config.codeRuntime.memoryRequest,
              },
              // No CPU limit: a quota below the node's core
              // count throttles libraries that start a thread per core. Each
              // command's CPU time is capped by its own RLIMIT_CPU.
              limits: { memory: String(memoryLimitBytes) },
            },
            volumeMounts: [
              {
                name: "policy-marker",
                mountPath: "/etc/archestra-sandbox-policy",
                readOnly: true,
              },
            ],
          },
        ],
        volumes: [
          {
            name: "policy-marker",
            configMap: {
              name: sandboxPolicyMarkerName(target.environmentId),
              optional: false,
            },
          },
        ],
      },
    };
  }

  /** Timed for every run that waits, also on a pod another caller started. */
  private waitUntilRunning(namespace: string, podName: string): Promise<void> {
    return timePhase("running_wait", () =>
      this.pollUntilRunning(namespace, podName),
    );
  }

  private async pollUntilRunning(
    namespace: string,
    podName: string,
  ): Promise<void> {
    const { coreApi } = this.getClients();
    const deadline = Date.now() + POD_READY_TIMEOUT_MS;
    let evictions = 0;
    let lastEviction = 0;
    while (Date.now() < deadline) {
      let pod: k8s.V1Pod;
      try {
        pod = await coreApi.readNamespacedPod({ name: podName, namespace });
      } catch (error) {
        if (isK8sNotFoundError(error)) throw new PodGoneError();
        throw unreachable(
          "the sandbox pod could not be read while starting",
          error,
        );
      }
      if (isRunning(pod)) return;
      const waiting = pod.status?.containerStatuses?.[0]?.state?.waiting;
      if (
        waiting?.reason === "ErrImagePull" ||
        waiting?.reason === "ImagePullBackOff" ||
        waiting?.reason === "InvalidImageName"
      ) {
        await this.deletePod(namespace, podName).catch(() => {});
        throw new SandboxRuntimeError(
          `the sandbox image ${config.codeRuntime.image} could not be pulled: ${waiting.message ?? waiting.reason}`,
          "ARCHESTRA_SANDBOX_IMAGE_PULL_FAILED",
        );
      }
      if (!isUsable(pod)) {
        await this.deletePod(namespace, podName).catch(() => {});
        throw new PodGoneError();
      }
      // The cluster has no room: give it the idlest sandbox's. That sandbox
      // is rebuilt from its log if it is used again, as after its idle exit.
      if (
        isUnschedulable(pod) &&
        evictions < MAX_EVICTIONS_PER_START &&
        Date.now() - lastEviction >= EVICT_INTERVAL_MS
      ) {
        lastEviction = Date.now();
        if (await this.evictIdlest(namespace, podName)) evictions++;
      }
      await sleep(POLL_INTERVAL_MS);
    }
    await this.deletePod(namespace, podName).catch(() => {});
    throw unreachable("the sandbox pod did not start in time");
  }

  /** Whether a pod is deleted, being deleted, or no longer running. */
  private async isGone(namespace: string, podName: string): Promise<boolean> {
    try {
      const pod = await this.getClients().coreApi.readNamespacedPod({
        name: podName,
        namespace,
      });
      return Boolean(pod.metadata?.deletionTimestamp) || !isRunning(pod);
    } catch (error) {
      return isK8sNotFoundError(error);
    }
  }

  /** Records that a pod was used, at most every LAST_USED_WRITE_INTERVAL_MS. */
  private markUsed(namespace: string, podName: string, force = false): void {
    const key = `${namespace}/${podName}`;
    const now = Date.now();
    if (
      !force &&
      now - (this.lastUsedWritten.get(key) ?? 0) < LAST_USED_WRITE_INTERVAL_MS
    ) {
      return;
    }
    this.lastUsedWritten.set(key, now);
    void this.getClients()
      .coreApi.patchNamespacedPod(
        {
          name: podName,
          namespace,
          body: {
            metadata: {
              annotations: { [LAST_USED_ANNOTATION]: String(now) },
            },
          },
        },
        setHeaderOptions("Content-Type", PatchStrategy.MergePatch),
      )
      .catch(() => {});
  }

  /**
   * Whether a request is running in a pod now, by any replica: its driver
   * holds the pod's lock for as long as it runs, restore included.
   */
  private async isBusy(namespace: string, podName: string): Promise<boolean> {
    try {
      const reply = await execAgentRuntimeCommand({
        exec: this.getClients().exec,
        namespace,
        podName,
        container: CONTAINER_NAME,
        command: [SANDBOX_PYTHON, "-I", "-S", "-c", POD_BUSY_PY],
        stdin: Readable.from([]),
        timeoutMs: 10_000,
        maxOutputBytes: 1024,
      });
      return reply.trim() !== "free";
    } catch {
      // Unknown is taken as busy: evicting a pod mid-command loses its work.
      return true;
    }
  }

  /** Deletes the claimed pod idle longest, if any is idle long enough. */
  private async evictIdlest(
    namespace: string,
    exceptPod: string,
  ): Promise<boolean> {
    const { coreApi } = this.getClients();
    const pods = await coreApi
      .listNamespacedPod({
        namespace,
        labelSelector: `${POD_LABEL_SELECTOR},${STATE_LABEL}=claimed`,
      })
      .catch(() => null);
    const now = Date.now();
    const candidates = (pods?.items ?? [])
      .filter((pod) => pod.metadata?.name !== exceptPod && isRunning(pod))
      .map((pod) => ({
        name: pod.metadata?.name as string,
        idleMs:
          now -
          Number(
            pod.metadata?.annotations?.[LAST_USED_ANNOTATION] ??
              new Date(pod.metadata?.creationTimestamp ?? now).getTime(),
          ),
      }))
      .filter((pod) => pod.idleMs >= EVICTABLE_IDLE_MS)
      .sort((a, b) => b.idleMs - a.idleMs);
    let idlest: (typeof candidates)[number] | undefined;
    for (const candidate of candidates) {
      if (!(await this.isBusy(namespace, candidate.name))) {
        idlest = candidate;
        break;
      }
    }
    if (!idlest) return false;
    logger.info(
      {
        namespace,
        pod: idlest.name,
        idleSeconds: Math.round(idlest.idleMs / 1000),
      },
      "[PodSandbox] no room for a sandbox; evicting the idlest one",
    );
    await this.deletePod(namespace, idlest.name).catch(() => {});
    return true;
  }

  private async deletePod(namespace: string, podName: string): Promise<void> {
    this.journals.delete(`${namespace}/${podName}`);
    this.lastUsedWritten.delete(`${namespace}/${podName}`);
    this.snapshots.forgetPod(namespace, podName);
    try {
      await this.getClients().coreApi.deleteNamespacedPod({
        name: podName,
        namespace,
        gracePeriodSeconds: 0,
      });
    } catch (error) {
      if (isK8sNotFoundError(error)) return;
      throw unreachable("the sandbox pod could not be deleted", error);
    }
  }

  /**
   * Removes pods that ended themselves and spares too old to hand out, then
   * tops the warm pools up. A pod serving a sandbox is never touched.
   */
  private async sweep(): Promise<void> {
    const { coreApi } = this.getClients();
    for (const namespace of this.namespaces) {
      try {
        const pods = await coreApi.listNamespacedPod({
          namespace,
          labelSelector: POD_LABEL_SELECTOR,
        });
        for (const pod of pods.items) {
          const name = pod.metadata?.name;
          const agedSpare =
            pod.metadata?.labels?.[STATE_LABEL] === "spare" && isAgedOut(pod);
          if (
            !name ||
            (isUsable(pod) && !agedSpare && !isAbandoned(pod, Date.now()))
          ) {
            continue;
          }
          await coreApi
            .deleteNamespacedPod({ name, namespace })
            .catch(() => {});
        }
      } catch (error) {
        logger.debug(
          { err: error, namespace },
          "[PodSandbox] sweep of finished sandbox pods failed",
        );
      }
    }
    for (const target of this.poolTargets.values()) this.scheduleRefill(target);
  }

  private enqueue<T>(key: string, task: () => Promise<T>): Promise<T> {
    const previous = this.podQueues.get(key) ?? Promise.resolve();
    const next = previous.then(task, task);
    const settled = next.catch(() => {});
    this.podQueues.set(key, settled);
    void settled.then(() => {
      if (this.podQueues.get(key) === settled) this.podQueues.delete(key);
    });
    return next;
  }

  private getClients(): K8sClients {
    if (!this.clients) {
      const { kubeConfig } = loadKubeConfig();
      this.clients = createK8sClients(kubeConfig, getK8sNamespace());
    }
    return this.clients;
  }
}

export const podSandboxBackend = new PodSandboxBackend();

// === Internal helpers

function requireTarget(
  target: EnvironmentTarget | undefined,
): EnvironmentTarget {
  if (!target) {
    throw new SandboxRuntimeError(
      "the pod sandbox needs Kubernetes to be configured",
      "ARCHESTRA_ENGINE_UNREACHABLE",
    );
  }
  return target;
}

/** A label value naming a sandbox within its target. */
function sandboxClaim(target: EnvironmentTarget, sandboxKey: string): string {
  return sha256(`${target.environmentId}\0${sandboxKey}`).slice(0, 32);
}

function targetKey(target: EnvironmentTarget): string {
  return `${target.namespace}/${target.environmentId}`;
}

function spareSelector(target: EnvironmentTarget): string {
  return Object.entries({
    ...sandboxTargetPodLabels(target.environmentId),
    ...CODE_SANDBOX_POD_LABELS,
    [STATE_LABEL]: "spare",
  })
    .map(([key, value]) => `${key}=${value}`)
    .join(",");
}

/** JSON Pointer to a label: `/` in the key is written `~1`. */
function labelPath(label: string): string {
  return `/metadata/labels/${label.replaceAll("~", "~0").replaceAll("/", "~1")}`;
}

function planSteps(entries: ReplayEntry[], defaultCwd: string): PlannedStep[] {
  return entries.map((entry): PlannedStep => {
    if (entry.kind === "command" && entry.command) {
      const { id, command, cwd, timeoutSeconds } = entry.command;
      const hash = commandHash(id, command);
      return {
        hash,
        budgetSeconds: timeoutSeconds,
        materialize: async () => ({
          kind: "command",
          id,
          command,
          cwd: cwd ?? defaultCwd,
          timeoutSeconds,
        }),
      };
    }
    if (entry.kind === "file" && entry.file) {
      const { path, encoding, content, hostPath } = entry.file;
      // A spooled upload is named by its immutable row id, so its path stands
      // for its bytes.
      const hash = sha256(
        hostPath
          ? `file\0${path}\0host\0${hostPath}`
          : `file\0${path}\0${encoding}\0${content}`,
      );
      return {
        hash,
        budgetSeconds: FILE_STEP_BUDGET_SECONDS,
        materialize: async () => ({
          kind: "file",
          path,
          encoding: hostPath ? "base64" : encoding,
          content: hostPath
            ? (await fs.readFile(hostPath)).toString("base64")
            : content,
        }),
      };
    }
    if (entry.kind === "skill_mount" && entry.skillMount) {
      const { skillName, files } = entry.skillMount;
      const digest = createHash("sha256").update(`mount\0${skillName}`);
      for (const file of files) {
        digest.update(`\0${file.path}\0${file.encoding}\0${file.content}`);
      }
      const hash = digest.digest("hex");
      return {
        hash,
        budgetSeconds: FILE_STEP_BUDGET_SECONDS,
        materialize: async () => ({
          kind: "skill_mount",
          root: `${SKILL_SANDBOX_ROOT}/${skillName}`,
          files: files.map(({ path, encoding, content }) => ({
            path,
            encoding,
            content,
          })),
        }),
      };
    }
    throw new SandboxRuntimeError(
      `unknown replay entry kind: ${entry.kind}`,
      "ARCHESTRA_INVALID_INPUT",
    );
  });
}

/**
 * A command's identity is its id, which the caller mints once per run: a later
 * replay names the same step whatever directory it defaults to.
 */
function commandHash(id: string, command: string): string {
  return sha256(`command\0${id}\0${command}`);
}

/** Each entry commits to every step before it, so one hash names a whole prefix. */
function chainHashes(steps: PlannedStep[]): string[] {
  const chain: string[] = [];
  let previous = "";
  for (const step of steps) {
    previous = chainHash(previous, step.hash);
    chain.push(previous);
  }
  return chain;
}

function chainHash(previous: string, stepHash: string): string {
  return sha256(`${previous}\0${stepHash}`);
}

/** Whether a pod in `state` has applied exactly a prefix of the chain. */
function extends_(chain: string[], state: JournalState): boolean {
  if (state.count === 0) return state.head === "";
  return state.count <= chain.length && chain[state.count - 1] === state.head;
}

function limitsOf(limits: SandboxLimits): SandboxLimits {
  const { outputBytesLimit, fileSizeLimitBytes, cpuSeconds, memoryBytes } =
    limits;
  return { outputBytesLimit, fileSizeLimitBytes, cpuSeconds, memoryBytes };
}

function isUnschedulable(pod: k8s.V1Pod): boolean {
  return Boolean(
    pod.status?.conditions?.some(
      (condition) =>
        condition.type === "PodScheduled" &&
        condition.status === "False" &&
        condition.reason === "Unschedulable",
    ),
  );
}

function claimRecordName(claim: string): string {
  return `code-sandbox-claim-${claim}`;
}

/**
 * A claimed pod nothing has used for well past the idle limit. The pod ends
 * itself once idle, but only after its first request has told it the limit:
 * this catches one whose first request never reached it.
 */
function isAbandoned(pod: k8s.V1Pod, now: number): boolean {
  if (pod.metadata?.labels?.[STATE_LABEL] !== "claimed") return false;
  const lastUsed = Number(
    pod.metadata?.annotations?.[LAST_USED_ANNOTATION] ?? createdAt(pod),
  );
  const idleLimitMs = config.codeRuntime.idleTimeoutMinutes * 60_000;
  return now - lastUsed > idleLimitMs + ABANDONED_GRACE_MS;
}

function markTruncated(value: string, truncated: boolean): string {
  return truncated ? `${value}${TRUNCATION_MARKER}` : value;
}

/** A pod stopped or was deleted before it started; another can take over. */
class PodGoneError extends Error {
  constructor() {
    super("the sandbox pod went away while starting");
  }
}

function unreachable(message: string, cause?: unknown): SandboxRuntimeError {
  if (cause) logger.warn({ err: cause }, `[PodSandbox] ${message}`);
  return new SandboxRuntimeError(message, "ARCHESTRA_ENGINE_UNREACHABLE");
}

function sha256(value: string): string {
  return createHash("sha256").update(value).digest("hex");
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
