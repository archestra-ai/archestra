import type pino from "pino";
import { KbDocumentModel } from "@/models";
import type { Connector, ConnectorCredentials } from "@/types";
import { extractErrorMessage } from "./connectors/base-connector";

/**
 * Listing a whole source costs API quota on every run, so connectors that sync
 * every few minutes still check for deletions only this often.
 */
const CHECK_INTERVAL_MS = 24 * 60 * 60 * 1000;

/**
 * Remove the connector's documents whose source item no longer exists, for
 * connectors that implement `listUpstream`. An incremental sync asks only for
 * changes, and most sources do not report a deletion as one.
 *
 * Call after a sync that read everything it had to. Returns when the check was
 * last done, for the next checkpoint. A listing that fails or is empty removes
 * nothing: an outage or a lost permission looks the same as deleted items.
 */
export async function removeDeletedDocuments(params: {
  connector: Connector;
  connectorId: string;
  config: Record<string, unknown>;
  credentials: ConnectorCredentials;
  /** Null on a first sync, which has nothing old to remove. */
  checkpoint: Record<string, unknown> | null;
  /** Whether this run may still write; checked before each deletion. */
  isRunActive: () => Promise<boolean>;
  log: pino.Logger;
}): Promise<string | undefined> {
  const { connector, connectorId, checkpoint, log } = params;
  const lastCheckedAt = lastDeletionCheck(checkpoint);
  if (!connector.listUpstream) return lastCheckedAt;
  const now = new Date().toISOString();
  if (!checkpoint) return now;
  if (
    lastCheckedAt &&
    Date.now() - Date.parse(lastCheckedAt) < CHECK_INTERVAL_MS
  ) {
    return lastCheckedAt;
  }

  try {
    let removed = 0;
    for await (const listing of connector.listUpstream({
      config: params.config,
      credentials: params.credentials,
    })) {
      const { metadataFilter, sourceIds, confirmDeleted } = listing;
      const missing = await KbDocumentModel.findMissingFromMetadataScope({
        connectorId,
        metadataFilter,
        seenSourceIds: sourceIds,
      });
      if (missing.length === 0) continue;
      if (sourceIds.length === 0 && !confirmDeleted) {
        log.warn(
          { scope: metadataFilter, indexed: missing.length },
          "The source listed no items; keeping the indexed documents",
        );
        continue;
      }
      const deleted = confirmDeleted
        ? await confirmDeleted(missing)
        : missing.map((document) => document.sourceId);
      if (deleted.length === 0) continue;
      if (!(await params.isRunActive())) return lastCheckedAt;
      removed += await KbDocumentModel.deleteByConnectorAndSources({
        connectorId,
        targets: deleted.map((sourceId) => ({ sourceId })),
      });
    }
    if (removed > 0) {
      log.info({ removed }, "Removed documents that no longer exist upstream");
    }
    return now;
  } catch (error) {
    log.warn(
      { error: extractErrorMessage(error) },
      "Could not list the source to find deleted items; will try again on the next sync",
    );
    return lastCheckedAt;
  }
}

/** Kept in the connector's checkpoint, next to the fields the connector owns. */
export function lastDeletionCheck(
  checkpoint: Record<string, unknown> | null,
): string | undefined {
  const value = checkpoint?.deletionsCheckedAt;
  return typeof value === "string" ? value : undefined;
}
