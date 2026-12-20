/**
 * `ApiError.internalCode` on the 503 the battery helper route answers when
 * every helper consult slot is taken and none freed up within the wait. That
 * is deliberate load shedding: the runtime retries a 5xx and tells the agent
 * to retry later, so error tracking drops it. A burst still shows as 503s in
 * the HTTP metrics and request logs, and in the helper slot wait histogram.
 */
export const OPENAPPA_HELPER_BUSY_INTERNAL_CODE = "openappa_helper_busy";
