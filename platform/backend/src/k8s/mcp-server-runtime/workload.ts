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
