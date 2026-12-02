/**
 * Says in plain words why a connection could not be made, for a message a
 * person reads. Null when the error is not a connection failure (the server
 * answered, or something else went wrong).
 *
 * Node's `fetch` reports every failed connection as `TypeError: fetch failed`
 * and keeps the reason on `error.cause`. The wrapper text means nothing to the
 * person who typed the address, so user-facing messages use this instead of
 * `error.message`.
 */
export function describeConnectionFailure(error: unknown): string | null {
  const signals = collectSignals(error);
  for (const [pattern, description] of CAUSES) {
    if (signals.some((signal) => pattern.test(signal))) return description;
  }
  return signals.some((signal) => /\bfetch failed\b/i.test(signal))
    ? "the server did not answer"
    : null;
}

// ===
// Internal helpers
// ===

/**
 * The codes, names and messages along the `cause` chain. undici nests the
 * system error one or two levels down (an `AggregateError` for a host with
 * several addresses), so every level is read.
 */
function collectSignals(error: unknown): string[] {
  const signals: string[] = [];
  const seen = new Set<unknown>();
  const visit = (value: unknown) => {
    if (value === null || value === undefined || seen.has(value)) return;
    seen.add(value);
    if (typeof value === "string") {
      signals.push(value);
      return;
    }
    if (typeof value !== "object") return;
    const { code, name, message, cause, errors } = value as {
      code?: unknown;
      name?: unknown;
      message?: unknown;
      cause?: unknown;
      errors?: unknown;
    };
    for (const signal of [code, name, message]) {
      if (typeof signal === "string" && signal) signals.push(signal);
    }
    if (Array.isArray(errors)) errors.forEach(visit);
    visit(cause);
  };
  visit(error);
  return signals;
}

/** Most specific first: a refused connection also carries "fetch failed". */
const CAUSES: [RegExp, string][] = [
  [/\bECONNREFUSED\b/, "nothing answered at that address"],
  [/\b(ENOTFOUND|EAI_AGAIN)\b/, "the host name could not be found"],
  [
    /\b(ETIMEDOUT|UND_ERR_CONNECT_TIMEOUT|UND_ERR_HEADERS_TIMEOUT|TimeoutError|AbortError)\b/,
    "the server did not answer in time",
  ],
  [
    /\b(EHOSTUNREACH|ENETUNREACH)\b/,
    "the server cannot be reached from this network",
  ],
  [
    /\b(CERT_[A-Z_]+|[A-Z_]*SELF_SIGNED[A-Z_]*|UNABLE_TO_VERIFY_LEAF_SIGNATURE|UNABLE_TO_GET_ISSUER_CERT[A-Z_]*|ERR_TLS_[A-Z_]+)\b/,
    "its TLS certificate could not be verified",
  ],
  [/\b(ECONNRESET|EPIPE|UND_ERR_SOCKET)\b/, "the server closed the connection"],
];
