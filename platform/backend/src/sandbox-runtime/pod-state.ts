import type * as k8s from "@kubernetes/client-node";
import type { SparePoolLookup } from "@/observability/metrics/sandbox";

/** Ends every pod, also one whose init process was kept from exiting. */
export const MAX_POD_LIFETIME_SECONDS = 24 * 60 * 60;
/** A spare this old is replaced: a sandbox on it would be cut short. */
const MAX_SPARE_AGE_MS = (MAX_POD_LIFETIME_SECONDS / 2) * 1000;

export function createdAt(object: { metadata?: k8s.V1ObjectMeta }): number {
  return new Date(object.metadata?.creationTimestamp ?? 0).getTime();
}

export function isAgedOut(pod: k8s.V1Pod): boolean {
  return Date.now() - createdAt(pod) > MAX_SPARE_AGE_MS;
}

export function isRunning(pod: k8s.V1Pod): boolean {
  return (
    pod.status?.phase === "Running" &&
    !pod.metadata?.deletionTimestamp &&
    pod.status.containerStatuses?.[0]?.state?.running !== undefined
  );
}

/** A pod that is running or still starting, as opposed to one that ended. */
export function isUsable(pod: k8s.V1Pod): boolean {
  const phase = pod.status?.phase;
  return (
    !pod.metadata?.deletionTimestamp &&
    (phase === "Running" || phase === "Pending")
  );
}

/**
 * Why a lookup that saw these spares claimed none. Refill counts a pending
 * spare as stocked, so a pool can be full while nothing in it can be claimed.
 */
export function spareMiss(
  spares: k8s.V1Pod[],
): Exclude<SparePoolLookup, "hit" | "error"> {
  const fresh = spares.filter((pod) => !isAgedOut(pod));
  if (fresh.some((pod) => pod.metadata?.name && isRunning(pod)))
    return "contended";
  if (fresh.some(isUsable)) return "starting";
  return spares.length > 0 ? "aged" : "empty";
}
