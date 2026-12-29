import type { Attach } from "@kubernetes/client-node";
import type { StdioTarget } from "@/k8s/mcp-server-runtime/workload";
import { ContainerStdioTransport } from "./container-stdio-transport";

interface K8sAttachTarget {
  k8sAttach: Attach;
  namespace: string;
  podName: string;
  containerName: string;
}

/** The stdio transport over a Kubernetes attach to one pod. */
export class K8sAttachTransport extends ContainerStdioTransport {
  constructor({
    startTimeoutMs,
    maxMessageBytes,
    ...target
  }: K8sAttachTarget & { startTimeoutMs: number; maxMessageBytes: number }) {
    super({ target: k8sStdioTarget(target), startTimeoutMs, maxMessageBytes });
  }
}

// =============================================================================
// Internal helpers
// =============================================================================

function k8sStdioTarget({
  k8sAttach,
  namespace,
  podName,
  containerName,
}: K8sAttachTarget): StdioTarget {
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
