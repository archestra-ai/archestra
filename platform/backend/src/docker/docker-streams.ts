import type { Readable, Writable } from "node:stream";
import type {
  ExecSession,
  ExecStatus,
  StdioTarget,
} from "@/k8s/mcp-server-runtime/workload";
import { type DockerClient, DockerFrameReader } from "./docker-client";

/** Attaches to one container for MCP over stdio. */
export function createDockerStdioTarget({
  client,
  containerId,
  name,
}: {
  client: DockerClient;
  containerId: string;
  name: string;
}): StdioTarget {
  return {
    name: `container ${name}`,
    async open({ stdin, stdout }) {
      const { socket, head } = await client.attach(containerId);
      const frames = new DockerFrameReader((channel, payload) => {
        // The engine sends to every attached client at the pace of the
        // slowest, so the output is read even when nobody wants it yet.
        if (channel === STDOUT && !stdout.destroyed) stdout.write(payload);
      });
      if (head.length > 0) frames.append(head);
      socket.on("data", (chunk: Buffer) => frames.append(chunk));
      // Ending the pipe would end the server's own stdin.
      stdin.pipe(socket, { end: false });
      return {
        close: () => socket.destroy(),
        on: (event: "close" | "error", listener: (error: Error) => void) =>
          socket.on(event, listener),
      };
    },
  };
}

/** Runs a shell in a container, in a terminal. */
export async function createDockerExecSession({
  client,
  containerId,
  name,
  stdin,
  stdout,
}: {
  client: DockerClient;
  containerId: string;
  name: string;
  stdin: Readable;
  stdout: Writable;
}): Promise<ExecSession> {
  const execId = await client.createExec(containerId, ["/bin/sh"]);
  const { socket, head } = await client.startExec(execId);
  if (head.length > 0) stdout.write(head);
  socket.pipe(stdout, { end: false });
  stdin.pipe(socket);
  return {
    targetName: name,
    resize: (size) => {
      // A session that just ended cannot be resized, and need not be.
      client.resizeExec(execId, size).catch(() => {});
    },
    close: () => socket.destroy(),
    onClose: (listener) => {
      socket.once("close", () => {
        readExecStatus(client, execId).then(listener, () =>
          listener(undefined),
        );
      });
    },
    onError: (listener) => {
      socket.on("error", listener);
    },
  };
}

// =============================================================================
// Internal helpers
// =============================================================================

const STDOUT = 1;

async function readExecStatus(
  client: DockerClient,
  execId: string,
): Promise<ExecStatus | undefined> {
  const { ExitCode } = await client.inspectExec(execId);
  if (ExitCode === null) return undefined;
  return {
    failed: ExitCode !== 0,
    message:
      ExitCode === 0 ? undefined : `The shell exited with code ${ExitCode}`,
  };
}
