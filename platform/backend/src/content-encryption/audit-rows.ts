import { encryptedChatSealedContent } from "@archestra/shared";
import { isContentEnvelope } from "@/utils/crypto";
import {
  decryptEncryptedChatValue,
  type EncryptedChatAuditContext,
  type EncryptedChatContentContext,
  encryptEncryptedChatValue,
} from "./encrypted-chat";
// oxlint-disable-next-line no-restricted-imports -- dual-licensed; server-key at-rest encryption is enterprise and is a no-op without it
import {
  decryptInteractionRow,
  decryptMcpToolCallRow,
  encryptInteractionInsert,
  encryptMcpToolCallInsert,
} from "./rows.ee";
import {
  restoreUnchangedProcessedRequest,
  storeUnchangedProcessedRequestAsMarker,
} from "./unchanged-processed-request";

/**
 * The single funnel deciding which key an audit row's content is written
 * under. Exactly one branch runs per row:
 *
 * - with an encrypted-chat audit context → the conversation's browser-held DEK,
 *   and the row is stamped with `encryptedChatConversationId` so readers know not
 *   to attempt a server-key decrypt and break-glass knows which escrow record
 *   opens it;
 * - without one → the at-rest server key (itself a no-op when content
 *   encryption is disabled, leaving plaintext).
 *
 * Callers MUST NOT pre-encrypt. Every insert path already runs through here,
 * so encrypting beforehand would produce a nested envelope.
 */

/** Encrypt an interaction insert's content columns, in place. */
export function encryptInteractionContent<T extends object>(
  values: T,
  audit: EncryptedChatAuditContext | null,
): T {
  // Encrypted-chat rows are read in the browser, which knows no marker.
  if (!audit) {
    return encryptInteractionInsert(
      storeUnchangedProcessedRequestAsMarker(values),
    );
  }
  return encryptUnderDek(values, INTERACTION_COLUMN_CONTEXTS, audit);
}

/** Encrypt an MCP tool-call insert's content columns, in place. */
export function encryptMcpToolCallContent<T extends object>(
  values: T,
  audit: EncryptedChatAuditContext | null,
): T {
  if (!audit) return encryptMcpToolCallInsert(values);
  return encryptUnderDek(values, MCP_TOOL_CALL_COLUMN_CONTEXTS, audit);
}

/**
 * Read-path counterpart for interaction rows: locked-safe.
 *
 * A row belonging to an encrypted chat is keyed to a browser the
 * server does not have, so its content columns are replaced with the locked
 * sentinel rather than decrypted — attempting a server-key decrypt on them
 * throws, and one such row would otherwise 500 an entire logs page. Ordinary
 * rows decrypt as before.
 *
 * Use this at EVERY read site. `restoreWrittenInteractionContent` is only for
 * the write path, which holds the conversation key.
 */
export function readInteractionRow<T extends object>(row: T): T {
  const lockedTo = lockedConversationId(row);
  if (lockedTo === null) {
    return restoreUnchangedProcessedRequest(decryptInteractionRow(row));
  }
  return applyLockedSentinel(row, INTERACTION_COLUMN_CONTEXTS, lockedTo);
}

/** Read-path counterpart for MCP tool-call rows: locked-safe. */
export function readMcpToolCallRow<T extends object>(row: T): T {
  const lockedTo = lockedConversationId(row);
  if (lockedTo === null) return decryptMcpToolCallRow(row);
  return applyLockedSentinel(row, MCP_TOOL_CALL_COLUMN_CONTEXTS, lockedTo);
}

/**
 * Decrypt the RETURNING row of an interaction write made under a known audit
 * context, in place. A column still holding the envelope this write produced
 * gets back the plaintext it was encrypted from, so the write path does not
 * decrypt what it just encrypted; any other column (a row an earlier write
 * stored) is decrypted. Only for the write path, which holds the conversation
 * key. Read paths that may encounter a row whose key they do NOT hold must use
 * the locked-row guards instead — decrypting without the right key throws by
 * design.
 */
export function restoreWrittenInteractionContent<T extends object>(
  row: T,
  params: {
    written: object;
    plaintext: object;
    audit: EncryptedChatAuditContext | null;
  },
): T {
  const target = row as Record<string, unknown>;
  const written = params.written as Record<string, unknown>;
  const plaintext = params.plaintext as Record<string, unknown>;
  const restored = INTERACTION_COLUMN_CONTEXTS.flatMap(([key]) =>
    key in target && sameEnvelope(target[key], written[key]) ? [key] : [],
  );
  for (const key of restored) target[key] = null;
  if (params.audit)
    decryptUnderDek(row, INTERACTION_COLUMN_CONTEXTS, params.audit);
  else decryptInteractionRow(row);
  for (const key of restored) target[key] = plaintext[key];
  return restoreUnchangedProcessedRequest(row);
}

/** Decrypt an MCP tool-call row written under a known audit context. */
export function decryptMcpToolCallContent<T extends object>(
  row: T,
  audit: EncryptedChatAuditContext | null,
): T {
  if (!audit) return decryptMcpToolCallRow(row);
  return decryptUnderDek(row, MCP_TOOL_CALL_COLUMN_CONTEXTS, audit);
}

// === Internal ===

/**
 * camelCase (drizzle) and snake_case (raw SQL) spellings of each encrypted
 * column, mapped to its AAD context. Mirrors the at-rest layer's table so a
 * column's AAD reads identically under either key.
 */
const INTERACTION_COLUMN_CONTEXTS: Array<
  [string, EncryptedChatContentContext]
> = [
  ["sessionPreview", "interactions.session_preview"],
  ["session_preview", "interactions.session_preview"],
  ["request", "interactions.request"],
  ["processedRequest", "interactions.processed_request"],
  ["processed_request", "interactions.processed_request"],
  ["response", "interactions.response"],
];

const MCP_TOOL_CALL_COLUMN_CONTEXTS: Array<
  [string, EncryptedChatContentContext]
> = [
  ["toolCall", "mcp_tool_calls.tool_call"],
  ["tool_call", "mcp_tool_calls.tool_call"],
  ["toolResult", "mcp_tool_calls.tool_result"],
  ["tool_result", "mcp_tool_calls.tool_result"],
];

function encryptUnderDek<T extends object>(
  values: T,
  columns: Array<[string, EncryptedChatContentContext]>,
  audit: EncryptedChatAuditContext,
): T {
  const target = values as Record<string, unknown>;
  for (const [key, context] of columns) {
    if (key in target && target[key] !== null && target[key] !== undefined) {
      target[key] = encryptEncryptedChatValue(target[key], {
        ...audit,
        context,
      });
    }
  }
  // Stamped by the funnel, never by callers: a row carrying the discriminator
  // without DEK ciphertext (or vice versa) is unreadable, so the two must be
  // set together in one place — and in one INSERT, never insert-then-update.
  target.encryptedChatConversationId = audit.conversationId;
  return values;
}

/**
 * The conversation this row's content is keyed to, or null when it is not an
 * encrypted-chat row. Accepts both spellings because raw-SQL reads return
 * snake_case while Drizzle selects return camelCase — a read site that fed the
 * wrong one in would silently fall through to a server-key decrypt and throw,
 * so both are checked here rather than at each call site.
 */
function lockedConversationId(row: object): string | null {
  const target = row as Record<string, unknown>;
  const value =
    target.encryptedChatConversationId ?? target.encrypted_chat_conversation_id;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function applyLockedSentinel<T extends object>(
  row: T,
  columns: Array<[string, EncryptedChatContentContext]>,
  conversationId: string,
): T {
  const target = row as Record<string, unknown>;
  for (const [key] of columns) {
    // Only columns actually selected, and only ones holding an envelope: a
    // null column stays null, and the fail-closed redaction marker keeps its
    // own meaning ("never stored") rather than being relabelled recoverable.
    if (key in target && isContentEnvelope(target[key])) {
      target[key] = encryptedChatSealedContent(conversationId);
    }
  }
  return row;
}

function decryptUnderDek<T extends object>(
  row: T,
  columns: Array<[string, EncryptedChatContentContext]>,
  audit: EncryptedChatAuditContext,
): T {
  const target = row as Record<string, unknown>;
  for (const [key, context] of columns) {
    if (key in target) {
      target[key] = decryptEncryptedChatValue(target[key], {
        ...audit,
        context,
      });
    }
  }
  return row;
}

/** Envelopes carry a random IV, so equal ciphertext means this write stored it. */
function sameEnvelope(stored: unknown, written: unknown): boolean {
  return (
    typeof stored === "object" &&
    stored !== null &&
    "__encrypted" in stored &&
    typeof stored.__encrypted === "string" &&
    typeof written === "object" &&
    written !== null &&
    "__encrypted" in written &&
    stored.__encrypted === written.__encrypted
  );
}
