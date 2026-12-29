import type { Readable, Writable } from "node:stream";
import type { ClusterLeaseGuard } from "@/models";
import type { EffectiveNetworkPolicy } from "@/types";
import type { K8sDeploymentStatusSummary } from "./schemas";

/**
 * One local MCP server as the runtime runs it: a Kubernetes Deployment today.
 * Installs of a shared catalog item each hold their own object for the same
 * physical workload.
 */
export interface McpWorkload {
  readonly statusSummary: K8sDeploymentStatusSummary;
  /** Shown to users next to the logs. */
  readonly containerName: string;
  /** Another process recreated the workload, so this object is out of date. */
  readonly wasReplacedByAnotherProcess: boolean;

  /** Applies from the next start or policy update. */
  setEffectiveNetworkPolicy(policy: EffectiveNetworkPolicy): void;
  /** The next start pulls the image even when a copy is present. */
  requestFreshImagePull(): void;
  stopDeployment(options?: StopWorkloadOptions): Promise<void>;
  /** Removes the workload and everything created for it. */
  removeDeployment(options?: {
    runFencedMutation?: ClusterLeaseGuard["runFencedMutation"];
    uidPrecondition?: boolean;
  }): Promise<void>;
  waitForDeploymentReady(
    maxAttempts?: number,
    intervalMs?: number,
  ): Promise<void>;
  /** Updates `statusSummary` from the runtime. */
  refreshState(): Promise<void>;

  usesStreamableHttp(): Promise<boolean>;
  /** Finds the address of a server another process started. */
  resolveHttpEndpoint(): Promise<void>;
  getHttpEndpointUrl(): string | undefined;
  /** Undefined while nothing is running to attach to. */
  getStdioTarget(): Promise<StdioTarget | undefined>;

  hasRunningPod(): Promise<boolean>;
  getRecentLogs(lines: number): Promise<string>;
  streamLogs(
    responseStream: NodeJS.WritableStream,
    lines: number,
    abortSignal?: AbortSignal,
  ): Promise<void>;
  /** Runs an interactive shell in the container. */
  execIntoContainer(
    stdin: Readable,
    stdout: Writable,
    stderr: Writable,
  ): Promise<ExecSession>;
  readRunningImage(): Promise<RunningMcpImage | null>;
  /** Registry auth documents of the named pull secrets. */
  readImagePullSecretConfigs(names: readonly string[]): Promise<string[]>;
}

export interface StopWorkloadOptions {
  /** Stop only the instance seen now, never one created meanwhile. */
  uidPrecondition?: boolean;
  /** Return only once the old process is gone. */
  awaitDeletion?: boolean;
  assertOwned?: ClusterLeaseGuard["assertOwned"];
  runFencedMutation?: ClusterLeaseGuard["runFencedMutation"];
}

/**
 * The image a workload is serving right now, as its runtime reports it: the
 * configured reference, the digest it resolved to, and the pull settings.
 */
export type RunningMcpImage = {
  image: string;
  /** `sha256:…` the container runtime resolved the reference to. */
  digest: string;
  pullPolicy: string | undefined;
  pullSecretNames: string[];
};

/** A live attach to a container's stdin and stdout. */
export interface StdioStream {
  /** Detaches. The server keeps running. */
  close(): void;
  on(event: "close", listener: () => void): unknown;
  on(event: "error", listener: (error: Error) => void): unknown;
}

/**
 * One running instance of an MCP server and how to attach to it. The runtime
 * decides how the bytes travel; the transport owns everything above them.
 */
export interface StdioTarget {
  /** Names the instance in errors and logs, such as "pod mcp-github-abc". */
  name: string;
  open(io: { stdin: Readable; stdout: Writable }): Promise<StdioStream>;
}

/** How an interactive command inside a container ended. */
export interface ExecStatus {
  failed: boolean;
  /** The runtime's own words, such as a shell missing from the image. */
  message?: string;
  /** A short code, shown when there is no message. */
  reason?: string;
}

/** An interactive command running inside an MCP server's container. */
export interface ExecSession {
  /** The pod or container it runs in. */
  targetName: string;
  resize(size: { cols: number; rows: number }): void;
  /** Ends the session. Does nothing once it has ended. */
  close(): void;
  /** The status is missing when the runtime never reported one. */
  onClose(listener: (status: ExecStatus | undefined) => void): void;
  onError(listener: (error: unknown) => void): void;
}
