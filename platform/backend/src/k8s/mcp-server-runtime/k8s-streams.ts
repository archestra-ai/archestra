import type * as k8s from "@kubernetes/client-node";
import type { ExecSession, ExecStatus, StdioTarget } from "./workload";

/** Attaches to one pod for MCP over stdio. */
export function createK8sStdioTarget({
  k8sAttach,
  namespace,
  podName,
  containerName,
}: {
  k8sAttach: k8s.Attach;
  namespace: string;
  podName: string;
  containerName: string;
}): StdioTarget {
  return {
    name: `pod ${podName}`,
    open: ({ stdin, stdout }) =>
      k8sAttach.attach(
        namespace,
        podName,
        containerName,
        stdout,
        null, // stderr - not needed for JSON-RPC
        stdin,
        false /* tty */,
      ),
  };
}

/** Wraps a Kubernetes exec websocket. */
export function createK8sExecSession({
  k8sWs,
  podName,
  getStatus,
}: {
  k8sWs: K8sExecSocket;
  podName: string;
  getStatus: () => k8s.V1Status | undefined;
}): ExecSession {
  const isOpen = () => k8sWs.readyState <= 1;
  return {
    targetName: podName,
    resize: ({ cols, rows }) => {
      if (!isOpen()) return;
      const size = JSON.stringify({ Width: cols, Height: rows });
      const frame = Buffer.alloc(size.length + 1);
      frame[0] = 4; // SPDY channel 4 = resize
      frame.write(size, 1);
      k8sWs.send(frame);
    },
    close: () => {
      if (isOpen()) k8sWs.close();
    },
    onClose: (listener) => {
      k8sWs.on("close", () => listener(toExecStatus(getStatus())));
    },
    onError: (listener) => {
      k8sWs.on("error", listener);
    },
  };
}

// =============================================================================
// Internal helpers
// =============================================================================

interface K8sExecSocket {
  readyState: number;
  close(): void;
  send(data: Buffer): void;
  on(event: "close" | "error", listener: (error?: unknown) => void): unknown;
}

function toExecStatus(
  status: k8s.V1Status | undefined,
): ExecStatus | undefined {
  if (!status) return undefined;
  return {
    failed: status.status === "Failure",
    message: status.message,
    reason: status.reason,
  };
}
