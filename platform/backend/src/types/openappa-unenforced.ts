/**
 * Why the runtime did not see a tool call's outcome: the model made the call
 * while Guardrails enforcement was off (`made`), or the call started a child
 * that ran or got a message while enforcement was off (`child`).
 */
export const EXEMPT_CALL_REASONS = ["made", "child"] as const;
export type ExemptCallReason = (typeof EXEMPT_CALL_REASONS)[number];

/**
 * Why OpenAPPA leaves a session alone: it started while Guardrails enforcement
 * was off (`enforcement_off`). A child of such a session carries the parent's
 * reason.
 */
export type UnenforcedSessionReason = "enforcement_off";
