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
