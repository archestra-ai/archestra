import config from "@/config";
import logger from "@/logging";
import * as metrics from "@/observability/metrics";
import { podSandboxBackend } from "./pod-backend";
import { SandboxRuntimeError } from "./sandbox-runtime-error";
import type { EnvironmentTarget, ReplayEntry, SecretEnvVar } from "./types";
import { validateArtifactRead, validateRun } from "./validation";

export type SandboxRuntimeStatus =
  | "disabled"
  | "initializing"
  | "ready"
  | "error"
  | "stopped";

export { SandboxRuntimeError };

interface SandboxLimits {
  outputBytesLimit: number;
  fileSizeLimitBytes: number;
  cpuSeconds: number;
  memoryBytes: number;
}

interface RunCommandParams extends SandboxLimits {
  command: string;
  cwd: string;
  timeoutSeconds: number;
  replayEntries?: ReplayEntry[];
  /**
   * Client-local directory every host-synced replay upload (`hostPath`) must
   * resolve under. Required whenever `replayEntries` carry a `hostPath`.
   */
  spoolRoot?: string;
  /** The environment the sandbox runs in: its namespace and egress policy. */
  environment?: EnvironmentTarget;
  /**
   * Environment variables only the live command sees: never written to the
   * sandbox's files, never part of its history. Names must be upper-case POSIX
   * identifiers and may not shadow the sandbox's own variables.
   */
  secretEnv?: SecretEnvVar[];
  /** Bytes written to the live command's standard input. */
  stdin?: string;
  /**
   * The id the command will be persisted under. Omit for a run that is never
   * part of a sandbox's history.
   */
  commandId?: string;
  /**
   * Names the sandbox this run continues. The pod backend keeps one pod per
   * key and applies only the replay entries it is missing; without a key the
   * run gets a pod of its own.
   */
  sandboxKey?: string;
}

interface RunCommandResult {
  stdout: string;
  stderr: string;
  exitCode: number;
  durationMs: number;
  timedOut: boolean;
  truncated: boolean;
}

interface ReadArtifactParams extends SandboxLimits {
  path: string;
  /**
   * cwd a replayed entry with no stored cwd should default to. mirrors the
   * sandbox's `defaultCwd` so artifact extraction replays land in the same
   * directory as the original run.
   */
  defaultCwd: string;
  replayEntries?: ReplayEntry[];
  /** See {@link RunCommandParams.spoolRoot}. */
  spoolRoot?: string;
  /**
   * The environment the sandbox runs in. A read that has to rebuild the
   * sandbox runs its history, so it must run under the same egress policy.
   */
  environment?: EnvironmentTarget;
  /** See {@link RunCommandParams.sandboxKey}. */
  sandboxKey?: string;
}

interface ReadArtifactResult {
  dataBase64: string;
  sizeBytes: number;
}

/**
 * Process-singleton sandbox runtime: every shell command (skill sandbox or
 * python script) flows through this service, which bounds how many run at once
 * and hands each to the pod backend.
 */
interface Waiter {
  resolve: () => void;
  reject: (err: SandboxRuntimeError) => void;
}

class SandboxRuntimeService {
  private status: SandboxRuntimeStatus = "disabled";
  private initPromise: Promise<void> | null = null;
  private lastInitAttemptAt = 0;
  private activeRuns = 0;
  private readonly waiters: Waiter[] = [];
  // consumers attached to the shared service. shutdown only fires when the
  // last consumer detaches, so one adapter can't tear down a runtime that
  // the other one still depends on.
  private readonly consumers = new Set<string>();

  get isEnabled(): boolean {
    return config.codeRuntime.enabled;
  }

  get isReady(): boolean {
    return this.status === "ready";
  }

  // Cached boot status for the /ready healthcheck. Never triggers init(): the
  // poller reads a frozen snapshot, so an `error` here is
  // terminal (nothing re-runs the 10s retry during a readiness poll).
  get bootStatus(): SandboxRuntimeStatus {
    return this.status;
  }

  async init(): Promise<void> {
    if (!config.codeRuntime.enabled) {
      this.setStatus("disabled");
      return;
    }
    if (this.status === "ready") return;
    // shutdown is terminal — drainWaiters has already rejected callers as
    // unreachable, so re-running doInit would silently revive a runtime no
    // consumer registered for and contradict the consumer reference-count.
    if (this.status === "stopped") return;
    if (this.initPromise) return this.initPromise;

    const now = Date.now();
    if (
      this.status === "error" &&
      now - this.lastInitAttemptAt < INIT_RETRY_COOLDOWN_MS
    ) {
      return;
    }

    this.initPromise = this.doInit().finally(() => {
      this.initPromise = null;
    });
    return this.initPromise;
  }

  async runCommand(params: RunCommandParams): Promise<RunCommandResult> {
    await this.ensureReady();
    const replayEntries = params.replayEntries ?? [];
    validateRun({ ...params, replayEntries });
    await metrics.sandbox.timePhase("admission", () => this.acquire());
    try {
      return await podSandboxBackend.run({ ...params, replayEntries });
    } catch (error) {
      throw this.normalizeError(error);
    } finally {
      this.release();
    }
  }

  async readArtifact(params: ReadArtifactParams): Promise<ReadArtifactResult> {
    await this.ensureReady();
    const replayEntries = params.replayEntries ?? [];
    validateArtifactRead({ ...params, replayEntries });
    await metrics.sandbox.timePhase("admission", () => this.acquire());
    try {
      return await podSandboxBackend.readArtifact({
        ...params,
        replayEntries,
      });
    } catch (error) {
      throw this.normalizeError(error);
    } finally {
      this.release();
    }
  }

  /** attach a consumer (adapter) to the shared runtime. */
  async attach(consumerId: string): Promise<void> {
    this.consumers.add(consumerId);
    await this.init();
  }

  /** detach a consumer. only shuts down the runtime when the last one leaves. */
  async detach(consumerId: string): Promise<void> {
    this.consumers.delete(consumerId);
    if (this.consumers.size === 0) {
      await this.shutdown();
    }
  }

  async shutdown(): Promise<void> {
    if (this.status === "disabled") return;
    this.setStatus("stopped");
    podSandboxBackend.shutdown();
    this.drainWaiters(
      new SandboxRuntimeError(
        "the sandbox runtime is shutting down",
        "ARCHESTRA_ENGINE_UNREACHABLE",
      ),
    );
  }

  // === private ===

  /**
   * Single seam for every status transition. Mirrors the gauge to the new
   * status (1 for current, 0 for others) so the engine `error` window is
   * graphable. Purely additive — no change to transition logic.
   */
  private setStatus(next: SandboxRuntimeStatus): void {
    this.status = next;
    metrics.sandbox.reportRuntimeStatus({ status: next });
  }

  private async ensureReady(): Promise<void> {
    if (!config.codeRuntime.enabled) {
      throw new SandboxRuntimeError(
        "the sandbox runtime is not enabled",
        "ARCHESTRA_INVALID_INPUT",
      );
    }
    await this.init();
    switch (this.status) {
      case "stopped":
        throw new SandboxRuntimeError(
          "the sandbox runtime has been stopped",
          "ARCHESTRA_ENGINE_UNREACHABLE",
        );
      case "ready":
        return;
      default:
        throw new SandboxRuntimeError(
          "the sandbox runtime is not available (the Kubernetes API is unreachable)",
          "ARCHESTRA_ENGINE_UNREACHABLE",
        );
    }
  }

  private async doInit(): Promise<void> {
    if (!config.codeRuntime.enabled) {
      this.setStatus("disabled");
      return;
    }
    this.lastInitAttemptAt = Date.now();
    this.setStatus("initializing");

    try {
      await podSandboxBackend.check();
      if ((this.status as SandboxRuntimeStatus) === "stopped") return;
      this.setStatus("ready");
      logger.debug("[SandboxRuntime] ready — sandboxes run as pods");
    } catch (error) {
      if ((this.status as SandboxRuntimeStatus) !== "stopped") {
        this.setStatus("error");
      }
      logger.error(
        { err: error },
        "[SandboxRuntime] the Kubernetes API is unreachable — sandbox execution unavailable",
      );
      throw error;
    }
  }

  private async acquire(): Promise<void> {
    if (this.activeRuns < config.codeRuntime.maxConcurrent) {
      this.activeRuns++;
      return;
    }
    if (this.waiters.length >= config.codeRuntime.maxQueueLength) {
      throw new SandboxRuntimeError(
        "the sandbox runtime is at capacity — too many runs are already queued",
        "ARCHESTRA_ENGINE_UNREACHABLE",
      );
    }
    await new Promise<void>((resolve, reject) =>
      this.waiters.push({ resolve, reject }),
    );
  }

  private release(): void {
    const next = this.waiters.shift();
    if (next) {
      next.resolve();
    } else {
      this.activeRuns--;
    }
  }

  private drainWaiters(err: SandboxRuntimeError): void {
    while (this.waiters.length > 0) {
      const w = this.waiters.shift();
      w?.reject(err);
    }
  }

  private normalizeError(error: unknown): SandboxRuntimeError {
    if (error instanceof SandboxRuntimeError) return error;
    // A failure the backend did not name is this call's, not an outage:
    // surface it and leave the runtime's status alone.
    metrics.sandbox.reportRuntimeError({ code: "internal" });
    logger.warn({ err: error }, "[SandboxRuntime] execution failed");
    return new SandboxRuntimeError(
      error instanceof Error && error.message
        ? error.message
        : "the sandbox runtime call failed",
      "ARCHESTRA_INTERNAL",
    );
  }
}

export const sandboxRuntimeService = new SandboxRuntimeService();

const INIT_RETRY_COOLDOWN_MS = 10_000;
