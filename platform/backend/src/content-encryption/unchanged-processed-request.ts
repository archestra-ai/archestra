import { isDeepStrictEqual } from "node:util";

/**
 * `processed_request` is the request as the proxy forwarded it, after its own
 * changes. Many requests go through unchanged, and a second copy of a request
 * that runs to megabytes is most of what such a row stores. An unchanged one
 * is stored as {@link SAME_AS_REQUEST} instead, and every read puts the
 * request back.
 *
 * NULL keeps its meaning: the request was never forwarded.
 *
 * Both functions run in the content funnel (./audit-rows): the write path
 * before encryption, the read paths after decryption. They compare and
 * restore the values as stored, after delta encoding, so a marker always
 * stands for exactly the stored request beside it.
 */

/** Stored in `processed_request` in place of a copy of `request`. */
const SAME_AS_REQUEST = { __sameAsRequest: true } as const;

/**
 * Write path: replace a processed request identical to the row's request with
 * the marker, in place.
 */
export function storeUnchangedProcessedRequestAsMarker<T extends object>(
  row: T,
): T {
  const target = row as Record<string, unknown>;
  for (const [requestKey, processedKey] of COLUMN_PAIRS) {
    if (!(requestKey in target) || !(processedKey in target)) continue;
    const processed = target[processedKey];
    if (processed === null || processed === undefined) continue;
    if (
      processed === target[requestKey] ||
      isDeepStrictEqual(processed, target[requestKey])
    ) {
      target[processedKey] = SAME_AS_REQUEST;
    }
  }
  return row;
}

/**
 * Read path: put the request back where the marker stands, in place. Every
 * read of `processed_request` also selects `request`; one that did not would
 * get NULL rather than the marker.
 */
export function restoreUnchangedProcessedRequest<T extends object>(row: T): T {
  const target = row as Record<string, unknown>;
  for (const [requestKey, processedKey] of COLUMN_PAIRS) {
    if (!isSameAsRequest(target[processedKey])) continue;
    target[processedKey] = requestKey in target ? target[requestKey] : null;
  }
  return row;
}

// === Internal ===

/** camelCase (drizzle) and snake_case (raw SQL) spellings. */
const COLUMN_PAIRS = [
  ["request", "processedRequest"],
  ["request", "processed_request"],
] as const;

function isSameAsRequest(value: unknown): boolean {
  return (
    typeof value === "object" &&
    value !== null &&
    !Array.isArray(value) &&
    (value as Record<string, unknown>).__sameAsRequest === true &&
    Object.keys(value).length === 1
  );
}
