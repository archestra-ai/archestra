// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import {
  isEncryptedChatUnavailableContent,
  type LogArchivePointer,
  isLogArchived,
  logArchived,
} from "@archestra/shared";
import { DrizzleQueryError } from "drizzle-orm/errors";
import type { BlobProvider } from "@/blob-providers/blob-provider";
import { describeBlobProviderError } from "@/blob-providers/blob-provider";
import config from "@/config";
import {
  readInteractionRow,
  readMcpToolCallRow,
} from "@/content-encryption/audit-rows";
import {
  encryptInteractionInsert,
  encryptMcpToolCallInsert,
} from "@/content-encryption/rows.ee";
import { enterpriseTier } from "@/enterprise-tier";
import { toolResultOutcome } from "@/log-content";
import logger from "@/logging";
import InteractionModel from "@/models/interaction";
import InteractionDeltaManager from "@/models/interaction-delta-manager";
import LogArchiveModel, {
  type ArchivableInteractionRow,
  type LogArchiveCandidate,
  type LogArchiveCursor,
  type LogArchiveRow,
} from "@/models/log-archive.ee";
import { blobProviderService } from "@/services/blob-provider";
import type { CommonToolCall } from "@/types";
import { InteractionErrorResponseSchema } from "@/types/interaction";
import { encodeArchivedObject, logArchiveObjectKey } from "./content.ee";
import { sizedGroups } from "./sized-groups.ee";

/**
 * Enterprise log archive: moves the content of old LLM and MCP logs out of
 * Postgres into the organization's blob provider.
 *
 * Each row's content (an LLM request, its processed request and response; a
 * tool call's arguments and result) is written as one gzipped JSON object.
 * Only once the provider has accepted the write is the row's content replaced
 * by a small marker pointing at the object. The row itself stays, with its
 * model, tokens, cost, timing and attribution, so usage, cost limits and the
 * Logs lists keep working; opening one row loads its content back
 * (log-archive/hydrate.ee.ts).
 *
 * Rows are visited oldest first from a per-organization cursor, a bounded
 * batch per run. A crash between the write and the clear leaves an object
 * nothing points at, which the next attempt overwrites.
 */

/** Rows of each table visited per organization per run. */
const LOG_ARCHIVE_BATCH_SIZE = 1000;
/** How long one run keeps taking batches of a table before it stops. */
const TABLE_TIME_PER_RUN_MS = 2 * 60 * 1000;
/** Reads of a row that keeps changing under the archive before it is left. */
const CLEAR_ATTEMPTS = 3;

/**
 * Archive every organization that picked a blob provider, when the
 * deployment set an archive age. Never throws.
 */
export async function runLogArchive(params?: {
  batchSize?: number;
}): Promise<void> {
  const afterDays = config.logArchive.afterDays;
  if (afterDays === 0 || !enterpriseTier.isCoreActive()) return;
  for (const settings of await LogArchiveModel.findWithProvider()) {
    try {
      await archiveOrganization(settings, afterDays, params?.batchSize);
    } catch (error) {
      logger.error(
        { err: error, organizationId: settings.organizationId },
        "Log archive run failed",
      );
      await LogArchiveModel.finishRun({
        organizationId: settings.organizationId,
        status: "failed",
        error: describeRunError(error),
      });
    }
  }
}

// === internal ===

/**
 * A failed run's error as Settings shows it, the reason first. A failed
 * query's own message is the whole SQL statement; the database's reason
 * (a statement timeout, say) is its cause.
 */
function describeRunError(error: unknown): string {
  if (error instanceof DrizzleQueryError && error.cause instanceof Error) {
    return `${error.cause.message}\n\n${error.message}`;
  }
  return describeBlobProviderError(error);
}

type ArchiveContext = {
  organizationId: string;
  blobProviderId: string;
  afterDays: number;
  provider: BlobProvider;
};

async function archiveOrganization(
  settings: LogArchiveRow,
  afterDays: number,
  batchSize = LOG_ARCHIVE_BATCH_SIZE,
): Promise<void> {
  const { organizationId, blobProviderId } = settings;
  if (!blobProviderId) return;

  let provider: BlobProvider;
  try {
    provider = await blobProviderService.resolve({
      id: blobProviderId,
      organizationId,
    });
  } catch (error) {
    await LogArchiveModel.finishRun({
      organizationId,
      status: "failed",
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  const context: ArchiveContext = {
    organizationId,
    blobProviderId,
    afterDays,
    provider,
  };

  const interactions = await archiveTable({
    context,
    table: "interactions",
    after: cursorOf(
      settings.interactionsCursorCreatedAt,
      settings.interactionsCursorId,
    ),
    batchSize,
    candidates: (after) =>
      LogArchiveModel.interactionCandidates({
        organizationId,
        afterDays,
        after,
        limit: batchSize,
      }),
    archive: (id) => archiveInteractionAndAncestors(context, id),
  });
  const mcpToolCalls =
    interactions.failure === null
      ? await archiveTable({
          context,
          table: "mcpToolCalls",
          after: cursorOf(
            settings.mcpToolCallsCursorCreatedAt,
            settings.mcpToolCallsCursorId,
          ),
          batchSize,
          candidates: (after) =>
            LogArchiveModel.mcpToolCallCandidates({
              organizationId,
              afterDays,
              after,
              limit: batchSize,
            }),
          archive: (id) => archiveMcpToolCall(context, id),
        })
      : { archived: 0, failure: null };

  await LogArchiveModel.addArchived({
    organizationId,
    blobProviderId,
    interactions: interactions.archived,
    mcpToolCalls: mcpToolCalls.archived,
  });
  const failure = interactions.failure ?? mcpToolCalls.failure;
  await LogArchiveModel.finishRun({
    organizationId,
    status: failure ? "failed" : "success",
    error: failure,
  });
  logger.info(
    {
      organizationId,
      interactions: interactions.archived,
      mcpToolCalls: mcpToolCalls.archived,
      failure,
    },
    "Log archive run finished",
  );
}

/**
 * Archive a table batch by batch, a few rows at a time, until it has caught
 * up or the run's time for this table is spent: one batch per run would cap
 * what an organization can archive per day, and a busy one would never catch
 * up. The cursor moves past a group of rows only when every row in it was
 * handled, so a provider failure stops the run and the next run retries from
 * the failed group.
 */
async function archiveTable(params: {
  context: ArchiveContext;
  table: "interactions" | "mcpToolCalls";
  after: LogArchiveCursor | null;
  batchSize: number;
  candidates: (
    after: LogArchiveCursor | null,
  ) => Promise<LogArchiveCandidate[]>;
  archive: (id: string) => Promise<number>;
}): Promise<{ archived: number; failure: string | null }> {
  const deadline = Date.now() + TABLE_TIME_PER_RUN_MS;
  let after = params.after;
  let archived = 0;
  for (;;) {
    const rows = await params.candidates(after);
    for (const group of sizedGroups(rows)) {
      const results = await Promise.allSettled(
        group.map((row) => params.archive(row.id)),
      );
      for (const result of results) {
        if (result.status === "fulfilled") archived += result.value;
      }
      const failed = results.find((result) => result.status === "rejected");
      if (failed) {
        return {
          archived,
          failure: params.context.provider.describeError(failed.reason),
        };
      }
      const last = group[group.length - 1];
      after = { createdAt: last.createdAt, id: last.id };
      await LogArchiveModel.saveCursor({
        organizationId: params.context.organizationId,
        table: params.table,
        cursor: after,
      });
    }
    if (rows.length < params.batchSize || Date.now() >= deadline) {
      return { archived, failure: null };
    }
  }
}

/**
 * Archive an interaction, then each ancestor it was the last live delta
 * child of. Delta chains are archived leaf first: a row's stored request is
 * only the messages new since its parent, so a parent's content stays while
 * any child still in Postgres is rebuilt from it. Parents are older than
 * their children, so the cursor has already passed them; archiving the last
 * child is what frees them. Returns how many rows were archived.
 */
async function archiveInteractionAndAncestors(
  context: ArchiveContext,
  id: string,
): Promise<number> {
  let archived = 0;
  let next: string | null = id;
  while (next) {
    const row = await archiveInteractionWithRetry(context, next);
    if (!row) break;
    archived += 1;
    next = row.parentId;
  }
  return archived;
}

/**
 * Archive one interaction and return it, or null when it stays. The cursor
 * never comes back to a row it passed, so a row that is only briefly in the
 * way is dealt with here rather than skipped: one still without a session
 * preview gets it first (the session list reads it from the content), and
 * one that changed between the read and the clear (a content key rotation
 * sweep, a late cost update) is read again.
 */
async function archiveInteractionWithRetry(
  context: ArchiveContext,
  id: string,
): Promise<ArchivableInteractionRow | null> {
  for (let attempt = 0; attempt < CLEAR_ATTEMPTS; attempt += 1) {
    const read = () =>
      LogArchiveModel.findInteraction({
        organizationId: context.organizationId,
        id,
        afterDays: context.afterDays,
      });
    let row = await read();
    if (row?.needsPreview) {
      await InteractionModel.fillSessionPreviews([row.id]);
      row = await read();
    }
    if (!row) return null;
    const outcome = await archiveInteraction(context, row);
    if (outcome === "archived") return row;
    if (outcome === "stays") return null;
  }
  logger.warn(
    { organizationId: context.organizationId, interactionId: id },
    "Log archive left an interaction that kept changing while it was archived",
  );
  return null;
}

/**
 * Write one interaction's content and clear it. "changed" when the row was
 * written to between the read and the clear, so it should be read again.
 */
async function archiveInteraction(
  context: ArchiveContext,
  row: ArchivableInteractionRow,
): Promise<"archived" | "stays" | "changed"> {
  if (
    !row.due ||
    row.hasLiveChild ||
    // Keyed to a browser the server doesn't have: nothing to move.
    row.encryptedChatConversationId !== null
  ) {
    return "stays";
  }
  const content = readInteractionRow({
    request: row.request,
    processedRequest: row.processedRequest,
    response: row.response,
  });
  if (
    isEncryptedChatUnavailableContent(content.request) ||
    isEncryptedChatUnavailableContent(content.response)
  ) {
    // Already archived, or never stored.
    return "stays";
  }

  // The object holds the full request, so reading it back needs no chain. An
  // archived ancestor that can't be read right now fails the run, to retry.
  const full = await InteractionDeltaManager.reconstructRow(
    {
      id: row.id,
      threadId: row.threadId,
      request: content.request,
      processedRequest: content.processedRequest,
    },
    "throw",
  );
  if (isLogArchived(full.request)) {
    // An ancestor's content is gone for good (its provider deleted, its file
    // expired). The row keeps the part of the conversation it holds itself.
    logger.warn(
      { interactionId: row.id },
      "Left a log in the database: content it builds on is no longer available",
    );
    return "stays";
  }
  // Never compressed: BigQuery's views decrypt archived objects and read only
  // `v1:` envelopes.
  const stored = encryptInteractionInsert({
    request: full.request,
    processedRequest: full.processedRequest ?? null,
    response: content.response,
  });
  const { key } = await context.provider.put({
    key: logArchiveObjectKey({
      kind: "interaction",
      id: row.id,
      createdAt: row.createdAt,
    }),
    body: encodeArchivedObject({
      v: 1,
      kind: "interaction",
      id: row.id,
      createdAt: row.createdAt,
      metadata: { organizationId: context.organizationId, ...row.metadata },
      ...stored,
    }),
    contentType: "application/gzip",
  });

  const pointer = pointerFor(context, key);
  const markers = encryptInteractionInsert({
    request: logArchived(pointer),
    response: {
      ...logArchived(pointer, {
        isError: InteractionErrorResponseSchema.safeParse(content.response)
          .success,
      }),
      // Cost limits and the cost backfill read a media call's usage here.
      ...mediaUsageOf(row.response),
    },
  });
  const cleared = await LogArchiveModel.clearInteraction({
    id: row.id,
    xmin: row.xmin,
    request: markers.request,
    response: markers.response,
    writtenTo: context,
  });
  return cleared ? "archived" : "changed";
}

/**
 * Archive one tool call; returns 1 when archived. Like interactions, a row
 * that changed between the read and the clear is read again.
 */
async function archiveMcpToolCall(
  context: ArchiveContext,
  id: string,
): Promise<number> {
  for (let attempt = 0; attempt < CLEAR_ATTEMPTS; attempt += 1) {
    const outcome = await archiveMcpToolCallOnce(context, id);
    if (outcome === "archived") return 1;
    if (outcome === "stays") return 0;
  }
  logger.warn(
    { organizationId: context.organizationId, mcpToolCallId: id },
    "Log archive left a tool call that kept changing while it was archived",
  );
  return 0;
}

async function archiveMcpToolCallOnce(
  context: ArchiveContext,
  id: string,
): Promise<"archived" | "stays" | "changed"> {
  const row = await LogArchiveModel.findMcpToolCall(id);
  if (!row || row.encryptedChatConversationId !== null) return "stays";
  const content = readMcpToolCallRow({
    toolCall: row.toolCall,
    toolResult: row.toolResult,
  });
  const toolCall = content.toolCall as CommonToolCall | null;
  // Already archived or never stored. Arguments alone don't say so: they are
  // whatever the caller sent, so a marker there settles it only when there
  // is no result beside it to move.
  if (
    (toolCall === null && content.toolResult === null) ||
    isEncryptedChatUnavailableContent(toolCall) ||
    isEncryptedChatUnavailableContent(content.toolResult) ||
    (content.toolResult === null &&
      isEncryptedChatUnavailableContent(toolCall?.arguments))
  ) {
    return "stays";
  }

  const outcome =
    content.toolResult === null || content.toolResult === undefined
      ? null
      : toolResultOutcome(content.toolResult);
  // Never compressed, as for interactions: BigQuery reads `v1:` only.
  const stored = encryptMcpToolCallInsert({
    toolCall: content.toolCall,
    toolResult: content.toolResult,
  });
  const { key } = await context.provider.put({
    key: logArchiveObjectKey({
      kind: "mcp_tool_call",
      id: row.id,
      createdAt: row.createdAt,
    }),
    body: encodeArchivedObject({
      v: 1,
      kind: "mcp_tool_call",
      id: row.id,
      createdAt: row.createdAt,
      metadata: {
        organizationId: context.organizationId,
        ...row.metadata,
        toolName: toolCall?.name ?? null,
        isError: outcome?.isError ?? null,
      },
      ...stored,
    }),
    contentType: "application/gzip",
  });

  const pointer = pointerFor(context, key);
  // The tool's name stays, as in metadata-only mode: which tool ran is audit
  // metadata; what it was given and returned is content.
  const markers = encryptMcpToolCallInsert({
    toolCall: toolCall
      ? {
          id: toolCall.id,
          name: toolCall.name,
          arguments: logArchived(pointer),
        }
      : null,
    toolResult: outcome ? logArchived(pointer, outcome) : null,
  });
  const cleared = await LogArchiveModel.clearMcpToolCall({
    id: row.id,
    xmin: row.xmin,
    toolCall: markers.toolCall,
    toolResult: markers.toolResult,
    toolName: toolCall?.name ?? null,
    isError: outcome?.isError ?? null,
    writtenTo: context,
  });
  return cleared ? "archived" : "changed";
}

function pointerFor(context: ArchiveContext, key: string): LogArchivePointer {
  return {
    organizationId: context.organizationId,
    blobProviderId: context.blobProviderId,
    key,
  };
}

/** A media call's plaintext `__mediaUsage`, as the stored response carries it. */
function mediaUsageOf(response: unknown): { __mediaUsage?: unknown } {
  if (
    typeof response === "object" &&
    response !== null &&
    "__mediaUsage" in response
  ) {
    return {
      __mediaUsage: (response as { __mediaUsage: unknown }).__mediaUsage,
    };
  }
  return {};
}

function cursorOf(
  createdAt: string | null,
  id: string | null,
): LogArchiveCursor | null {
  return createdAt && id ? { createdAt, id } : null;
}
