/**
 * `ApiError.internalCode` on the 503 the MCP gateway answers when its
 * authentication capacity is full. That is deliberate load shedding: the
 * response carries `Retry-After` and clients retry, so error tracking drops it
 * the way it drops a draining server's refusal. A burst still shows as 503s in
 * the HTTP metrics and request logs.
 */
export const MCP_GATEWAY_AUTHENTICATION_BUSY_INTERNAL_CODE =
  "mcp_gateway_authentication_busy";
