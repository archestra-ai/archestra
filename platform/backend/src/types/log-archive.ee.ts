// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { z } from "zod";

export const LogArchiveRunStatusSchema = z.enum(["success", "failed"]);
export type LogArchiveRunStatus = z.infer<typeof LogArchiveRunStatusSchema>;

/**
 * The shortest archive age (`ARCHESTRA_LOG_ARCHIVE_AFTER_DAYS`): auto-routing
 * learns from the opening prompts of the last 35 days of sessions, which must
 * still be in the database.
 */
export const LOG_ARCHIVE_MIN_DAYS = 35;

export const UpdateLogArchiveSettingsRequestSchema = z.object({
  blobProviderId: z
    .uuid()
    .nullable()
    .describe(
      "The blob provider old log content moves to. Null stops archiving; content already archived stays readable.",
    ),
});

export const LogArchiveStatusSchema = z
  .object({
    blobProviderId: z
      .uuid()
      .nullable()
      .describe("The blob provider old log content moves to."),
    afterDays: z
      .number()
      .int()
      .describe(
        "Content of LLM and MCP logs older than this many days moves to the blob provider. Set for the whole deployment by ARCHESTRA_LOG_ARCHIVE_AFTER_DAYS; 0 means the archive is off.",
      ),
    lastRunAt: z
      .date()
      .nullable()
      .describe("When the archive last ran for this organization."),
    lastRunStatus: LogArchiveRunStatusSchema.nullable(),
    lastRunError: z
      .string()
      .nullable()
      .describe("Why the last run failed, as the blob provider reported it."),
    archived: z
      .object({
        interactions: z.number().int(),
        mcpToolCalls: z.number().int(),
      })
      .describe("Rows whose content the archive has moved, across providers."),
  })
  .meta({ id: "LogArchiveStatus" });

export type LogArchiveStatus = z.infer<typeof LogArchiveStatusSchema>;

/**
 * A snapshot of the row's metadata when it was archived, in plain text
 * (only the content is encrypted), so the bucket can be queried on its own:
 * which agent and model, tokens and cost, without the database. People and
 * agents appear only as Archestra's internal IDs, never as a name or other
 * identifier a client sent: no external agent ID, and no session ID taken
 * from OpenAI's `user` field, which names the caller's end user.
 */
export const ArchivedInteractionMetadataSchema = z.object({
  organizationId: z.string(),
  agentId: z.string().nullable(),
  userId: z.string().nullable(),
  serviceAccountId: z.string().nullable(),
  runId: z.string().nullable(),
  sessionId: z.string().nullable(),
  sessionSource: z.string().nullable(),
  source: z.string().nullable(),
  /** The proxy route, e.g. `anthropic:messages`. */
  provider: z.string(),
  model: z.string().nullable(),
  durationMs: z.number().nullable(),
  inputTokens: z.number().nullable(),
  outputTokens: z.number().nullable(),
  cacheReadTokens: z.number().nullable(),
  cacheWriteTokens: z.number().nullable(),
  /** In dollars, as text, to keep the column's precision. */
  cost: z.string().nullable(),
  failed: z.boolean().nullable(),
  /** The previous request of the same Claude session, if any. */
  parentId: z.string().nullable(),
});

export const ArchivedMcpToolCallMetadataSchema = z.object({
  organizationId: z.string(),
  agentId: z.string().nullable(),
  userId: z.string().nullable(),
  serviceAccountId: z.string().nullable(),
  runId: z.string().nullable(),
  sessionId: z.string().nullable(),
  source: z.string().nullable(),
  mcpServerName: z.string(),
  method: z.string(),
  toolName: z.string().nullable(),
  isError: z.boolean().nullable(),
  durationMs: z.number().nullable(),
  /** The LLM tool call this call answered, when it came through the proxy. */
  llmToolCallId: z.string().nullable(),
});

export type ArchivedInteractionMetadata = z.infer<
  typeof ArchivedInteractionMetadataSchema
>;
export type ArchivedMcpToolCallMetadata = z.infer<
  typeof ArchivedMcpToolCallMetadataSchema
>;
