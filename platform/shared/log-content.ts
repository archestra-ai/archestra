import { z } from "zod";
import {
  MCP_EXECUTED_AS_META_KEY,
  McpExecutedAsSchema,
} from "./mcp-executed-as";
import { McpToolErrorTypeSchema } from "./mcp-tool-error";

/**
 * How much the logs record about each LLM request, MCP tool call and guardrail
 * consult. Set deployment-wide by `ARCHESTRA_LOGS_CONTENT_MODE`.
 *
 * - `full`: prompts, responses, tool arguments and results are stored and shown
 *   on the Logs pages.
 * - `metadata_only`: that content is never written. Who, when, which model or
 *   tool, token usage, cost and the outcome (success or error) still are, so
 *   usage accounting, cost limits and the audit trail keep working.
 */
export const LogContentModeSchema = z.enum(["full", "metadata_only"]);

export type LogContentMode = z.infer<typeof LogContentModeSchema>;

/**
 * The `__redacted` value written in place of content the Log Content mode
 * kept out of storage. It shares the `__redacted` key with the encrypted-chat
 * fallback because both mean the same thing to a reader — this content was
 * never stored and cannot be recovered — so every read path that already
 * recognizes that shape keeps working.
 */
export const LOG_CONTENT_POLICY_REDACTED_VALUE = "log_content_policy";

/**
 * The marker stored in place of withheld content. It keeps only the outcome a
 * Logs page shows as a status badge, never any text: an error message or tool
 * result can quote the content the setting withholds.
 */
export const LogContentNotStoredSchema = z
  .object({
    __redacted: z.literal(LOG_CONTENT_POLICY_REDACTED_VALUE),
    /** The LLM request or tool call failed. */
    isError: z.boolean().optional(),
    /** Archestra's own category for a failed tool call (e.g. `cancelled`). */
    errorType: McpToolErrorTypeSchema.optional(),
    /**
     * Which identity a tool call ran as — who, never what. Under the same key
     * `extractMcpExecutedAs` reads, so the "Called as" displays need no change.
     */
    [MCP_EXECUTED_AS_META_KEY]: McpExecutedAsSchema.optional(),
  })
  // Named so the OpenAPI spec and generated client reference it once instead
  // of inlining it into every interaction request/response union arm.
  .meta({ id: "LogContentNotStored" });

export type LogContentNotStored = z.infer<typeof LogContentNotStoredSchema>;

export function logContentNotStored(
  outcome: Omit<LogContentNotStored, "__redacted"> = {},
): LogContentNotStored {
  return { __redacted: LOG_CONTENT_POLICY_REDACTED_VALUE, ...outcome };
}

export function isLogContentNotStored(
  value: unknown,
): value is LogContentNotStored {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { __redacted?: unknown }).__redacted ===
      LOG_CONTENT_POLICY_REDACTED_VALUE
  );
}

/**
 * The `__redacted` value of content the log archive moved to the
 * organization's blob storage. Unlike the other markers the content still
 * exists: `__archive` says where, and the detail endpoints load it back.
 * Everything else (lists, aggregates, the session view) reads the row as
 * metadata only, which is why it shares the `__redacted` key.
 */
export const LOG_ARCHIVE_REDACTED_VALUE = "log_archive";

/** Where an archived row's content lives. */
export const LogArchivePointerSchema = z.object({
  /** The organization the row belongs to, which owns the blob provider. */
  organizationId: z.string(),
  /** The organization's blob provider the content was written to. */
  blobProviderId: z.string(),
  /** The object's full key in that provider (its prefix included). */
  key: z.string(),
});

export type LogArchivePointer = z.infer<typeof LogArchivePointerSchema>;

/**
 * The marker stored in place of archived content. It carries the same
 * outcome fields as {@link LogContentNotStoredSchema}, so a Logs list shows
 * the status of an archived call exactly as it did before.
 */
export const LogArchivedSchema = LogContentNotStoredSchema.omit({
  __redacted: true,
})
  .extend({
    __redacted: z.literal(LOG_ARCHIVE_REDACTED_VALUE),
    __archive: LogArchivePointerSchema,
    /**
     * Set only in API responses, never stored: why the content was not loaded.
     * The blob provider holding it was deleted, or the file itself is gone
     * from the bucket (deleted, or expired by a lifecycle rule): both for
     * good. Or, on a list of logs, the bucket couldn't be read just then;
     * opening the log tries again.
     */
    unavailable: z
      .enum(["provider_deleted", "object_missing", "read_failed"])
      .optional(),
  })
  .meta({ id: "LogArchived" });

export type LogArchived = z.infer<typeof LogArchivedSchema>;

export function logArchived(
  pointer: LogArchivePointer,
  outcome: Omit<LogContentNotStored, "__redacted"> = {},
): LogArchived {
  return {
    __redacted: LOG_ARCHIVE_REDACTED_VALUE,
    __archive: pointer,
    ...outcome,
  };
}

/**
 * The marker exactly as the archive writes it, and nothing else. Its fields
 * can also appear in content a client wrote (a tool call's arguments, an LLM
 * request body), so a value that has any other field, such as a request's
 * `messages`, is content, not a marker. A media call's response marker also
 * keeps the call's `__mediaUsage`.
 */
const StoredLogArchivedSchema = LogArchivedSchema.extend({
  __mediaUsage: z.unknown().optional(),
}).strict();

export function isLogArchived(value: unknown): value is LogArchived {
  return (
    typeof value === "object" &&
    value !== null &&
    (value as { __redacted?: unknown }).__redacted ===
      LOG_ARCHIVE_REDACTED_VALUE &&
    StoredLogArchivedSchema.safeParse(value).success
  );
}

/**
 * A marker that stands in for a log row's content and keeps its outcome
 * (`isError`, `errorType`): content never stored, or moved to the archive.
 */
export function isLogContentMarker(
  value: unknown,
): value is LogContentNotStored | LogArchived {
  return isLogContentNotStored(value) || isLogArchived(value);
}
