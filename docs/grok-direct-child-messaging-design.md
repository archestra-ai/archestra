# Grok Direct Messaging

Manual preview checks for Grok guardrails live in [`grok-guardrails-manual-verification.md`](./grok-guardrails-manual-verification.md).

## Native Contract

The managed launcher enables `GROK_ACTIVE_AGENT_MESSAGES` only in its protected child process. Native `send_subagent_message` accepts an exact subagent UUID, text, and `steer`, `queue`, or `interject` delivery. An accepted receipt means delivery was accepted, not that the child has consumed the message or returned a result.

Grok accepts parent-to-child and eligible sibling-to-sibling messages (including waking a completed child) within its native permissions, quotas, and child tool catalog. Children cannot message the root, and upstream supports one delegation level only.

## Guardrails Boundaries

`adapters/grok-relay.ts` supplies Grok framing to the shared peer-message implementation in `plugin.ts`, reusing the same runtime send, admission, and held-message reads as Claude Code and Codex.

When Grok discovers only part of the remedy pair, a control attempt is replaced once per user turn by a native search for its missing companion; both controls still require verified catalog evidence and gateway-identity checks before use.

- **Argument & identity validation:** validate the complete native argument shape (reject unknown fields, conflicting delivery options, invalid Unicode, oversized messages, nested framing, prefix IDs, and `use_tool` dispatch). Normalize policy identity to `host/archestra/SendMessage` and resolve recipients only through persisted caller lineage (refuse foreign families, unknown children, self messages, and unenforced children).
- **Immutable identity & operation persistence:** retain verified native IDs in an immutable identity index and persist one send per released tool-call operation (exact replay reuses it; altered bytes fail).
- **Versioned envelope & admission:** carry a versioned envelope with a sender hint, exact body, and runtime message ID (authority comes from persisted lineage and runtime sender/recipient/digest checks, never the hint). Admit incoming message turns before provider inference, reject malformed/duplicate/nested framing, and preserve the indication that messages are agent-authored rather than human approval.
- **Delivery receipts:** accept only recognized native receipt forms (bare UUID for active messaging; `parent-agent-message-<UUID>` for waking a completed child) and withhold unknown or augmented receipts without automatic resend.

## Labels and History

The runtime captures the sender's label at send time and compares it with the recipient's live label. If the recipient cannot read the message directly, it receives a held-message notice and uses `list_peer_messages` / `read_peer_message` through the standard remedy flow. Peer reads preserve their captured body and label rather than passing through general tool-output sanitizers.

A normal child reply does not end its guarded trajectory, so messaging preserves the child's original actor and return contract; a child closed via a no-return terminal cannot be reopened by a message.

Outgoing native tool-call history is restored to plain text before model inference so the model does not copy host framing into new calls; new calls containing reserved framing are refused. Because direct admission removes a message from the unread inbox, history replay validates an explicit message proof against the retained runtime row (checking sender, recipient, digest, expiry, status, and live label).

## Verification

Automated coverage spans adapter framing/spoofing tests, real-ledger proxy and peer tests (parent/sibling routing, replay, altered proof, held bodies, sanitizers), and official CLI delivery checks. Live manual presentation checks remain in [`grok-guardrails-manual-verification.md`](./grok-guardrails-manual-verification.md).
