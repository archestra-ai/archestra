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
 * never empty content: reading again later may work. A deleted provider is
 * not an error: that content is gone for good, so the row comes back with its
 * markers flagged `unavailable` and the page shows the rest of the log.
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
): Promise<void> {
  const archived = rows.filter((row) => isLogArchived(row.request));
  await inBatches(archived, async (row) => {
    const pointer = (row.request as LogArchived).__archive;
    const object = await readArchivedObject({
      kind: "interaction",
      id: row.id,
      pointer,
    });
    if (!object) {
      row.request = markProviderDeleted(row.request);
      if ("response" in row) row.response = markProviderDeleted(row.response);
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
  if (!object) {
    const toolCall = row.toolCall as { arguments?: unknown } | null;
    if (toolCall && isLogArchived(toolCall.arguments)) {
      row.toolCall = {
        ...toolCall,
        arguments: markProviderDeleted(toolCall.arguments),
      };
    }
    row.toolResult = markProviderDeleted(row.toolResult);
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
  const args = (row.toolCall as { arguments?: unknown } | null)?.arguments;
  if (isLogArchived(args)) return args.__archive;
  if (isLogArchived(row.toolResult)) return row.toolResult.__archive;
  return null;
}

/** An archive marker, flagged as unreadable for good; anything else as is. */
function markProviderDeleted(value: unknown): unknown {
  return isLogArchived(value)
    ? { ...value, unavailable: "provider_deleted" }
    : value;
}

/** The archived object, or null when its blob provider was deleted. */
async function readArchivedObject<K extends LogArchiveKind>(params: {
  kind: K;
  id: string;
  pointer: LogArchivePointer;
}) {
  let provider: BlobProvider;
  try {
    provider = await blobProviderService.resolve({
      id: params.pointer.blobProviderId,
      organizationId: params.pointer.organizationId,
    });
  } catch (error) {
    if (error instanceof ApiError && error.statusCode === 404) return null;
    throw error;
  }
  let body: Buffer;
  try {
    body = await provider.get(params.pointer.key);
  } catch (error) {
    throw new ApiError(
      502,
      `Couldn't load this log's archived content: ${provider.describeError(error)}`,
    );
  }
  return decodeArchivedObject({ body, ...params });
}
