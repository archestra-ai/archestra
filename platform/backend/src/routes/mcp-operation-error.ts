import { ClusterLeaseHeldError } from "@/models";
import { ApiError } from "@/types";

/**
 * Error names thrown by the MCP client/runtime for a user's server being
 * unreachable, not ready, or failing to deploy. Matched by name so route
 * modules don't import the runtime's error classes.
 */
const MCP_RUNTIME_FAILURE_ERROR_NAMES = new Set([
  "McpServerNotReadyError",
  "McpServerConnectionTimeoutError",
  "McpServerUnreachableError",
  "McpServerDeploymentFailedError",
  "McpServerReadinessTimeoutError",
]);

/**
 * Map a failed install, restart or tool reload to the ApiError surfaced to
 * the caller. MCP-runtime failures (the user's server unreachable, its container
 * crashing) are upstream faults → 502; Kubernetes control-plane throttling is
 * transient → retryable 503 with a readable message (instead of the raw
 * "HTTP-Code: 429" client error); another replica still holding the
 * deployment's transition lease after the wait is a conflict → 409; anything
 * else stays a 500.
 */
export function toMcpOperationApiError(reason: unknown): ApiError {
  const message = reason instanceof Error ? reason.message : "Unknown error";
  if (reason instanceof ClusterLeaseHeldError) {
    return new ApiError(
      409,
      "Another change to this MCP server's deployment is still in progress. Retry when it finishes.",
    );
  }
  if (
    reason instanceof Error &&
    reason.name === "McpServerReadinessTimeoutError"
  ) {
    return new ApiError(
      502,
      "MCP server did not become ready. Check its deployment status and pod logs, then retry.",
    );
  }
  if (
    reason instanceof Error &&
    MCP_RUNTIME_FAILURE_ERROR_NAMES.has(reason.name)
  ) {
    return new ApiError(502, message);
  }
  if (isK8sApiThrottlingError(reason)) {
    return new ApiError(
      503,
      "The Kubernetes API is temporarily throttling requests. Please retry in a moment.",
    );
  }
  return new ApiError(500, message);
}

/**
 * The Kubernetes client reports API-server throttling as an ApiException with
 * `code: 429` and an "HTTP-Code: 429" message (e.g. while etcd/storage is
 * re-initializing during control-plane churn).
 */
function isK8sApiThrottlingError(reason: unknown): boolean {
  if (!(reason instanceof Error)) return false;
  const code = (reason as { code?: unknown }).code;
  return code === 429 || /^HTTP-Code: 429\b/.test(reason.message);
}
