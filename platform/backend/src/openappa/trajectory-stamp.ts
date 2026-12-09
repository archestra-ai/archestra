/**
 * A trajectory stamp replaces the provider's tool-call ID with one that also
 * names the source session. The session is read under the request's caller
 * scope, so a stamp can only name a session of that caller.
 *
 * Clients return this ID in conversation history across resumes, forks, and
 * compactions. The proxy reads the stamp to determine provenance and opens
 * new sessions as forks of the source session (see `lineage.ts`). The proxy
 * restores original provider IDs before policy evaluation and provider dispatch.
 *
 * Layout: `appat2`, then base64url(`<session id>\0<provider call id>`).
 * Stamps minted earlier read `appat1`, the same payload, and a 22-character
 * tag that is no longer checked. Characters match provider allowances
 * (`[A-Za-z0-9_-]`). Models that truncate IDs receive no stamps.
 */
export type TrajectoryStamp = {
  /** The client's own id of the session that made the call, unscoped. */
  sessionId: string;
  /** The provider's id for the call. */
  callId: string;
};

export function stampToolCallId(params: {
  callId: string;
  sessionId: string;
}): string {
  const payload = Buffer.from(
    `${params.sessionId}\u0000${params.callId}`,
    "utf8",
  ).toString("base64url");
  return `${STAMP_PREFIX}${payload}`;
}

/** Parses a tool-call ID into a trajectory stamp. Returns undefined if not a stamp. */
export function parseTrajectoryStamp(id: string): TrajectoryStamp | undefined {
  const payload = id.startsWith(STAMP_PREFIX)
    ? id.slice(STAMP_PREFIX.length)
    : id.startsWith(TAGGED_STAMP_PREFIX) &&
        id.length > TAGGED_STAMP_PREFIX.length + LEGACY_TAG_LENGTH
      ? id.slice(TAGGED_STAMP_PREFIX.length, -LEGACY_TAG_LENGTH)
      : undefined;
  // The id past its prefix, tag included, is in the alphabet providers accept.
  if (
    payload === undefined ||
    !BASE64URL.test(id.slice(STAMP_FAMILY.length + 1))
  )
    return undefined;
  const decoded = Buffer.from(payload, "base64url").toString("utf8");
  // One encoding per payload: a lenient decode would let two spellings of an
  // id stand for the same stamp.
  if (Buffer.from(decoded, "utf8").toString("base64url") !== payload)
    return undefined;
  const separator = decoded.indexOf("\u0000");
  if (separator <= 0 || separator === decoded.length - 1) return undefined;
  return {
    sessionId: decoded.slice(0, separator),
    callId: decoded.slice(separator + 1),
  };
}

/** A tool-call id as the provider gave it: without a trajectory stamp. */
export function withoutTrajectoryStamp(id: string): string {
  return parseTrajectoryStamp(id)?.callId ?? id;
}

/**
 * Returns the unique session IDs the supplied stamps name, ordered from oldest
 * to most recent call.
 */
export function stampedSessions(stamps: readonly TrajectoryStamp[]): string[] {
  const sessions = new Set<string>();
  // Walk back from the newest history item to keep each session's last use.
  for (let index = stamps.length - 1; index >= 0; index--)
    sessions.add(stamps[index].sessionId);
  return [...sessions].reverse();
}

/**
 * Puts the provider's call id back for every trajectory stamp standing in free
 * text. Clients copy stamped ids into messages: Claude Code names a background
 * agent's spawn call in its `<\task-notification>`. Like id restoration, this
 * reads a stamp without verifying its tag: unverified or not, a stamp never
 * reaches the provider. Text without a stamp comes back as the same string.
 */
export function restoreTrajectoryStampText(text: string): string {
  if (!text.includes(STAMP_FAMILY)) return text;
  return text.replace(STAMP_IN_TEXT, (token) => {
    const callId = parseTrajectoryStamp(token)?.callId;
    if (callId === undefined) return token;
    return callId;
  });
}

/** Whether a raw body could carry a trajectory stamp at all. */
export function mayHoldTrajectoryStamp(raw: Buffer): boolean {
  return raw.includes(STAMP_FAMILY);
}

// === Internal helpers ===

const STAMP_FAMILY = "appat";
const STAMP_PREFIX = "appat2";
/** Minted before the tag was dropped; ids in history still carry it. */
const TAGGED_STAMP_PREFIX = "appat1";
const LEGACY_TAG_LENGTH = 22;
const BASE64URL = /^[A-Za-z0-9_-]+$/;
/** A stamp standing alone in text: no id character on either side of it. */
const STAMP_IN_TEXT = new RegExp(
  `(?<![A-Za-z0-9_-])${STAMP_FAMILY}[12][A-Za-z0-9_-]+(?![A-Za-z0-9_-])`,
  "g",
);
