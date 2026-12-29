import type { Readable, Writable } from "node:stream";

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
  /** The runtime's own reason, such as a shell missing from the image. */
  message?: string;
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
