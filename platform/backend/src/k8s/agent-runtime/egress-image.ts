import config from "@/config";
import type { AgentRunEgress } from "@/services/agent-runtime/backends/types";

/** The credential sidecar every new run Pod gets, and the platform address it forwards to. */
export function resolveAgentRunEgress(): AgentRunEgress {
  return {
    image: config.agentRuntime.egressImage,
    upstream: config.agentRuntime.platformBaseUrl.replace(/\/+$/, ""),
  };
}
