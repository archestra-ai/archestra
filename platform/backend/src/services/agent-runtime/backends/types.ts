import type { Readable, Writable } from "node:stream";
import type { AgentRunAttachPhase } from "@archestra/shared";
import type WebSocket from "ws";
import type {
  AgentRunInput,
  AgentRunRecord,
  AgentRunStartupProgress,
  AgentRuntimeBackend,
  AgentRuntimeResources,
  AgentRuntimeSteerMode,
  AgentRuntimeTier,
  EffectiveNetworkPolicy,
} from "@/types";
import type { A2ATaskFailure } from "@/types/a2a-task";
import type {
  AgentWorkspaceFileRequest,
  AgentWorkspaceFileResult,
} from "@/types/agent-workspace-file";
import type { RenewableCredential } from "@/types/renewable-credential";
import type { RuntimeSystemPromptParts } from "../runtime-tiers";

/**
 * Runtime-neutral description of one isolated Agent run.
 *
 * The control plane resolves identity, credentials, inference, tools, limits,
 * and network intent before crossing this boundary. A backend translates the
 * result into its own vocabulary: a Kubernetes Sandbox, or a harness that is
 * installed on a person's computer. A backend that cannot honour a field that
 * limits the run (its network policy, for one) refuses the launch.
 */
export type AgentRunLaunchSpec = {
  /** Organization and Environment identity for compatible warm capacity. */
  poolScope?: string;
  taskId: string;
  agentRuntimeId: string;
  frozenName: string;
  /** Backend placement scope (a namespace, a computer, a VM pool or a region). */
  runtimeScope: string;
  image: string;
  command: string[] | null;
  privileged: boolean;
  resources: AgentRuntimeResources | null;
  /** Tier the run asked for; null only for a run recorded before every run had one. */
  tier: AgentRuntimeTier | null;
  /**
   * Tiers whose warm pool may serve the run, the requested one first, each
   * with its container size and workspace volume in the run's organization.
   */
  warmTiers: Array<{
    tier: AgentRuntimeTier;
    resources: AgentRuntimeResources;
    workspaceStorageSize: string;
    /** The same volume size in GiB, which the run is told. */
    workspaceGiB: number;
  }>;
  env: Record<string, string>;
  secretEnv: Record<string, string>;
  /**
   * Names in `env` and `secretEnv` that the Agent itself brings: its own
   * environment and credentials. The rest describes the platform to a
   * maintained image, and means nothing to a harness outside one.
   */
  agentEnvKeys?: string[];
  /**
   * The system prompt in `secretEnv` around its volume sentence, so a run
   * served by another tier's pool is told that tier's volume. Holds the
   * Agent's instructions: as private as `secretEnv`.
   */
  systemPromptParts?: RuntimeSystemPromptParts;
  renewableCredentials?: Record<string, RenewableCredential>;
  activeDeadlineSeconds: number | null;
  /** Durable workspace PVC, including nested Docker storage for privileged runtimes. */
  workspaceStorageSize?: string;
  workspaceStorageClass?: string;
  /**
   * Steers the pod onto a dedicated node pool: applied verbatim as the pod's
   * nodeSelector, with one matching NoSchedule toleration per entry. Empty
   * means no steering.
   */
  nodeSelector: Record<string, string>;
  /**
   * Sandboxing RuntimeClass for this run (for example gVisor or Kata), as
   * resolveAgentRuntimeClassName decided it. Unset keeps the default runtime.
   */
  runtimeClassName?: string;
  imagePullSecrets: string[];
  effectiveNetworkPolicy: EffectiveNetworkPolicy;
  /** Number of durable input files the backend must stage before entrypoint. */
  inputFileCount: number;
  /**
   * True when the supervisor is retrying or failing over after a prior attempt
   * for the same task, so the backend must wait for the prior Sandbox deletion
   * rather than adopting it.
   */
  replacePriorAttempt?: boolean;
};

/**
 * How an Agent Runtime run is actually executed.
 *
 * The run path above this deliberately knows nothing about Kubernetes.
 * A session is a place that runs a command, produces a stream of output,
 * reaches an outcome, accepts an interjection and can be torn down — and a
 * pod, a VM and a person's own computer all satisfy that. Keeping the seam
 * here means adding a backend is a new file plus a registry entry, not a
 * change to the A2A task lifecycle.
 *
 * Every backend carries a run from launch to teardown. The optional members
 * are what only some places have: a terminal to attach to, files the platform
 * may read, credentials it can renew. A caller refuses, or leaves the feature
 * out, where a member is missing.
 *
 * Deliberately not on this interface: anything that names a Kubernetes object.
 * A backend owns how it schedules work and how it addresses what it scheduled.
 */
export interface AgentRuntimeBackendDriver {
  /** Stable identifier stored on the Agent Runtime configuration. */
  readonly name: AgentRuntimeBackendName;

  /** Whether this deployment can actually run work on this backend. */
  readonly isEnabled: boolean;

  /**
   * Select the backend-owned placement scope for a new run.
   * Existing Environment/organization scopes are hints; an adapter may map
   * them to a namespace, VM pool, region, sandbox tier, or another target.
   * `run` names the turn to place, for a backend whose places belong to
   * people; without it the answer is the deployment's default scope.
   * Throws when the run has nowhere to go.
   */
  resolveRuntimeScope(params: {
    environmentScope?: string | null;
    organizationScope?: string | null;
    run?: AgentRunPlacement;
  }): string;

  /**
   * What differs in this scope from the container a maintained image runs in.
   * Without it, the run is told about that container.
   */
  describeRuntimeScope?(runtimeScope: string): AgentRunSurroundings;

  /** Throw an actionable error when the backend's infrastructure is missing. */
  assertReady(): Promise<void>;

  /** Schedule the workload. Returns once accepted, not once running. */
  launch(spec: AgentRunLaunchSpec): Promise<void>;

  /** Run another turn in the retained workspace with freshly resolved credentials. */
  continueRun(params: {
    session: AgentRunRecord;
    spec: AgentRunLaunchSpec;
  }): Promise<void>;
  /** Recover a durable, unstarted continuation after its launcher disappeared. */
  recoverRun(session: AgentRunRecord): Promise<void>;
  /** Refresh renewable files without replaying the running command. */
  /** Returns personal credentials whose owner should be asked to connect again. */
  refreshCredentials?(
    session: AgentRunRecord,
  ): Promise<Array<{ key: string; credentialId: string }>>;
  /** Stop only this turn, keeping the workspace available for continuation. */
  stopRun(session: AgentRunRecord): Promise<"suspended" | undefined>;
  /** Revoke turn-scoped access; a successful live CLI may retain it until workspace cleanup. */
  releaseRun(
    session: AgentRunRecord,
    options?: { retainInteractiveSession?: boolean },
  ): Promise<void>;
  /** True only for the original, still-running interactive CLI. */
  hasRetainedTerminal(
    session: Pick<AgentRunRecord, "taskId" | "runtimeScope" | "workloadName">,
  ): Promise<boolean>;
  /** Stable connection hints; commands require the caller's own cluster access. */
  getWorkspaceConnection(
    session: Pick<AgentRunRecord, "workloadName" | "runtimeScope" | "taskId">,
  ): Promise<{
    hostname: string;
    shellCommand: string;
  } | null>;
  /**
   * The next three reach into the workspace for its owner. A backend has all
   * of them or none; `resolveWorkspaceFilesDriver` narrows to one that has.
   */
  accessWorkspaceFile?(params: {
    session: AgentRunRecord;
    request: AgentWorkspaceFileRequest;
  }): Promise<AgentWorkspaceFileResult>;
  /** Run one transfer control operation, such as stat, snapshot or finalize.
   *
   * Replies are small JSON, so they are collected. Upload bodies arrive through
   * stdin and are never held in memory.
   */
  runWorkspaceTransferCommand?(params: {
    session: AgentRunRecord;
    args: string[];
    stdin?: Readable;
    timeoutMs: number;
  }): Promise<unknown>;
  /** Stream a snapshot's bytes from an offset. Length -1 reads to the end. */
  readWorkspaceTransferRange?(params: {
    session: AgentRunRecord;
    transferId: string;
    offset: number;
    length: number;
    timeoutMs: number;
  }): Promise<{ stdout: Readable; completed: Promise<void> }>;
  /** Remove compute while preserving the workspace's durable volumes. */
  suspendWorkspace(
    session: Pick<AgentRunRecord, "id" | "runtimeScope" | "workloadName">,
  ): Promise<void>;
  /** Wake compute without launching another Agent turn. */
  resumeWorkspace(session: AgentRunRecord): Promise<void>;
  /** Last observed deliberate development activity; process output does not count. */
  getLastWorkspaceActivity(session: AgentRunRecord): Promise<Date | null>;
  deleteWorkspace(
    session: Pick<AgentRunRecord, "id" | "runtimeScope" | "workloadName">,
  ): Promise<void>;

  /** Materialize durable task inputs before the Agent command is released. */
  stageInputs(params: {
    session: AgentRunRecord;
    inputs: AgentRunInput[];
  }): Promise<void>;

  /**
   * Resolve once the session is doing work, or throw if it never gets there.
   * A session that has already finished counts as started: a fast task must
   * not be mistaken for one that failed to schedule.
   */
  waitUntilRunning(params: {
    session: AgentRunRecord;
    abortSignal?: AbortSignal;
  }): Promise<void>;

  /** Inspect the runtime's current startup wait without opening a terminal. */
  getStartupProgress(
    session: Pick<AgentRunRecord, "taskId" | "runtimeScope" | "workloadName">,
  ): Promise<AgentRunStartupProgress>;

  /** Follow the session's output. Resolves when the stream ends. */
  streamOutput(params: {
    session: AgentRunRecord;
    destination: Writable;
    lines?: number;
    abortSignal?: AbortSignal;
  }): Promise<void>;

  /**
   * Read the output currently retained by the backend without following it.
   * Resolves only after the complete snapshot has been written.
   */
  snapshotOutput(params: {
    session: AgentRunRecord;
    destination: Writable;
    lines?: number;
    abortSignal?: AbortSignal;
  }): Promise<void>;

  /** Interject into a live run using the runtime's delivery mode. */
  steer(params: {
    session: AgentRunRecord;
    steerMode: AgentRuntimeSteerMode;
    message: string;
  }): Promise<void>;

  /**
   * Attach an interactive terminal to the run. Missing where a run has none;
   * its output can still be followed.
   *
   * A backend that has to wait — for placement, for an image, for the agent's
   * session — reports those waits through `onProgress` rather than leaving the
   * caller to stare at an unresolved promise. Reporting is best-effort: a
   * backend that knows nothing about its own startup simply never calls it.
   */
  attach?(params: {
    session: AgentRunRecord;
    stdin: Readable;
    stdout: Writable;
    stderr: Writable;
    onStatus?: (status: AgentRunAttachStatus) => void;
    onProgress?: (progress: AgentRunAttachProgress) => void;
  }): Promise<AgentRunAttachment>;

  /**
   * Wait for the session to reach an outcome.
   *
   * `aborted` is returned rather than thrown, so the caller can tell a
   * cancellation apart from a failure without inspecting an error.
   */
  waitForCompletion(params: {
    session: AgentRunRecord;
    abortSignal?: AbortSignal;
  }): Promise<AgentRunCompletion>;

  /** Release everything the session holds. Safe to call more than once. */
  teardown(session: AgentRunRecord): Promise<void>;

  /** Serialize adoption/teardown for one run across control-plane replicas. */
  withSessionLease(
    session: AgentRunRecord,
    operation: () => Promise<void>,
  ): Promise<boolean>;
}

/** Mirrors `AgentRuntimeBackendSchema`; durable runs store exactly these. */
export type AgentRuntimeBackendName = AgentRuntimeBackend;

/** A driver that also reaches into the workspace. */
export type AgentRuntimeWorkspaceFilesDriver = AgentRuntimeBackendDriver &
  Required<
    Pick<
      AgentRuntimeBackendDriver,
      | "accessWorkspaceFile"
      | "runWorkspaceTransferCommand"
      | "readWorkspaceTransferRange"
    >
  >;

/** A turn that needs a place. */
export interface AgentRunPlacement {
  organizationId: string;
  actor: { kind: AgentRunRecord["actorKind"]; id: string };
  command: string[] | null;
  /** Scope of the run's earlier turns: its files and its session are there. */
  priorScope?: string;
}

export interface AgentRunSurroundings {
  /** Where the platform's proxy and gateway answer, as seen from there. */
  platformBaseUrl: string;
  /** Tells the Agent where it is and what survives between turns. */
  prompt: string;
  /** Where a turn's attached files are, by their persisted runtime path. */
  inputPath(runtimePath: string): string;
}

export interface AgentRunCompletion {
  outcome: "succeeded" | "failed" | "aborted";
  reason?: string;
  /** Classification of a failed outcome; see `run-failure.ts`. */
  failure?: A2ATaskFailure;
}

export interface AgentRunAttachStatus {
  outcome: "success" | "failure";
  message?: string;
}

/**
 * One step of an attach that has not completed yet.
 *
 * Runtime-neutral on purpose: "waiting for a node" and "pulling the image" are
 * true of a VM pool or a sandbox tier as much as of a pod, so the vocabulary
 * belongs to the interface rather than to Kubernetes.
 */
export interface AgentRunAttachProgress {
  phase: AgentRunAttachPhase;
  /** Short phrase naming the wait. */
  message: string;
  /** The runtime's own explanation, when it has one. */
  detail?: string | null;
  /** Backend-native resource identifier, once one exists. */
  resourceName?: string | null;
}

export interface AgentRunAttachment {
  /** Operator-facing diagnostic command, never needed for transport. */
  command: string;
  /** Backend-native resource identifier, useful for diagnostics only. */
  resourceName: string;
  socket: WebSocket;
}
