// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import {
  isLogArchived,
  type LogArchived,
  type LogArchivePointer,
} from "@archestra/shared";
import type { BlobProvider } from "@/blob-providers/blob-provider";
import {
  decryptInteractionRow,
  decryptMcpToolCallRow,
} from "@/content-encryption/rows.ee";
import logger from "@/logging";
import LogArchiveModel from "@/models/log-archive.ee";
import { blobProviderService } from "@/services/blob-provider";
import { ApiError } from "@/types";
import { decodeArchivedObject, type LogArchiveKind } from "./content.ee";

/**
 * Read path of the log archive: put an archived row's content back from its
 * blob provider, for the endpoints that show one log in full. Called after
 * the row's access check and its decryption, on rows whose content columns
 * may hold the archive marker; other rows pass through unchanged.
 *
 * A provider that can't be read is an error (502, with its own explanation),
 * never empty content: reading again later may work. A deleted provider or a
 * file gone from the bucket (a lifecycle rule) is not an error: that content
 * is gone for good, so the row comes back with its markers flagged
 * `unavailable` and the page shows the rest of the log.
 */

/**
 * Put archived content back into interaction rows, in place: list paths hand
 * the same row objects on after decryption. A few objects are read at once.
 */
export async function loadArchivedInteractionContent(
  rows: Array<{
    id: string;
    request: unknown;
    processedRequest?: unknown;
    response?: unknown;
  }>,
  options: { readErrors: "throw" | "flag" },
): Promise<void> {
  const archived = rows.filter((row) => isLogArchived(row.request));
  await inBatches(archived, async (row) => {
    const pointer = (row.request as LogArchived).__archive;
    let object:
      | Awaited<ReturnType<typeof readArchivedObject<"interaction">>>
      | { unavailable: "read_failed" };
    try {
      object = await readArchivedObject({
        kind: "interaction",
        id: row.id,
        pointer,
      });
    } catch (error) {
      // One log page or chain holds many rows: a bucket that can't be read
      // right now leaves those rows marked instead of failing them all.
      if (options.readErrors === "throw") throw error;
      logger.warn(
        { err: error, interactionId: row.id },
        "Couldn't load an archived log's content",
      );
      object = { unavailable: "read_failed" };
    }
    if (!object) return;
    if ("unavailable" in object) {
      row.request = markUnavailable(row.request, object.unavailable);
      if ("response" in row) {
        row.response = markUnavailable(row.response, object.unavailable);
      }
      return;
    }
    Object.assign(
      row,
      decryptInteractionRow({
        request: object.request,
        processedRequest: object.processedRequest,
        // A list may not have selected the response; leave it out then.
        ...("response" in row ? { response: object.response } : {}),
      }),
    );
  });
}

/** Put a tool call's archived content back, in place, if it was archived. */
export async function loadArchivedMcpToolCallContent(row: {
  id: string;
  toolCall: unknown;
  toolResult: unknown;
}): Promise<void> {
  const pointer = toolCallPointer(row);
  if (!pointer) return;
  const object = await readArchivedObject({
    kind: "mcp_tool_call",
    id: row.id,
    pointer,
  });
  if (!object) return;
  if ("unavailable" in object) {
    const toolCall = row.toolCall as { arguments?: unknown } | null;
    if (toolCall && isLogArchived(toolCall.arguments)) {
      row.toolCall = {
        ...toolCall,
        arguments: markUnavailable(toolCall.arguments, object.unavailable),
      };
    }
    row.toolResult = markUnavailable(row.toolResult, object.unavailable);
    return;
  }
  Object.assign(
    row,
    decryptMcpToolCallRow({
      toolCall: object.toolCall,
      toolResult: object.toolResult,
    }),
  );
}

// === internal ===

/** Objects read at once from one list page. */
const CONCURRENCY = 8;

async function inBatches<T>(
  items: T[],
  run: (item: T) => Promise<void>,
): Promise<void> {
  for (let start = 0; start < items.length; start += CONCURRENCY) {
    await Promise.all(items.slice(start, start + CONCURRENCY).map(run));
  }
}

function toolCallPointer(row: {
  toolCall: unknown;
  toolResult: unknown;
}): LogArchivePointer | null {
  // The result first: the archive replaces it whenever there is one, while
  // the arguments are whatever the caller sent. A marker a caller put in the
  // arguments must not make a real result look archived.
  if (isLogArchived(row.toolResult)) return row.toolResult.__archive;
  if (row.toolResult !== null && row.toolResult !== undefined) return null;
  const args = (row.toolCall as { arguments?: unknown } | null)?.arguments;
  return isLogArchived(args) ? args.__archive : null;
}

type Unavailable = Exclude<
  NonNullable<LogArchived["unavailable"]>,
  "read_failed"
>;

/** An archive marker, flagged as unreadable; anything else as is. */
function markUnavailable(
  value: unknown,
  unavailable: NonNullable<LogArchived["unavailable"]>,
): unknown {
  return isLogArchived(value) ? { ...value, unavailable } : value;
}

/**
 * The archived object, or why it is gone for good. Null when the pointer
 * names another organization than the row's: it was written by a client (a
 * tool call's arguments are whatever the caller sent), not by the archive,
 * so it is content like any other and no provider is touched.
 */
async function readArchivedObject<K extends LogArchiveKind>(params: {
  kind: K;
  id: string;
  pointer: LogArchivePointer;
}): Promise<
  | ReturnType<typeof decodeArchivedObject<K>>
  | { unavailable: Unavailable }
  | null
> {
  const owned = await LogArchiveModel.rowBelongsToOrganization({
    kind: params.kind,
    id: params.id,
    organizationId: params.pointer.organizationId,
  });
  if (!owned) {
    logger.warn(
      { kind: params.kind, id: params.id },
      "Ignored a log archive pointer that names another organization",
    );
    return null;
  }
  let provider: BlobProvider;
  try {
    provider = await blobProviderService.resolve({
      id: params.pointer.blobProviderId,
      organizationId: params.pointer.organizationId,
    });
  } catch (error) {
    if (error instanceof ApiError && error.statusCode === 404) {
      return { unavailable: "provider_deleted" };
    }
    throw error;
  }
  let body: Buffer;
  try {
    body = await provider.get(params.pointer.key);
  } catch (error) {
    if (provider.isObjectMissing(error))
      return { unavailable: "object_missing" };
    throw new ApiError(
      502,
      `Couldn't load this log's archived content: ${provider.describeError(error)}`,
    );
  }
  return decodeArchivedObject({ body, ...params });
}
