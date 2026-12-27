import type { ConnectorSyncBatch } from "@/types";

export interface FolderTraversalAdapter {
  listDirectSubfolders(parentId: string): Promise<string[]>;
}

/**
 * Source ids found while walking one drive, for removing the documents of
 * files that are gone. A folder that could not be listed is skipped by
 * {@link traverseFolders}, so the walk then says nothing about what is missing.
 */
export class DriveListing {
  private readonly seenSourceIds: string[] = [];
  private complete = true;

  constructor(private readonly metadataFilter: Record<string, string>) {}

  /** The adapter, noting any folder whose children could not be listed. */
  watch(adapter: FolderTraversalAdapter): FolderTraversalAdapter {
    return {
      listDirectSubfolders: async (parentId) => {
        try {
          return await adapter.listDirectSubfolders(parentId);
        } catch (error) {
          this.complete = false;
          throw error;
        }
      },
    };
  }

  add(sourceId: string): void {
    this.seenSourceIds.push(sourceId);
  }

  /** Call once the last folder is listed; undefined after a partial walk. */
  reconcileScopes(): ConnectorSyncBatch["reconcileScopes"] {
    if (!this.complete) return undefined;
    return [
      {
        metadataFilter: this.metadataFilter,
        seenSourceIds: this.seenSourceIds,
        listedUpstream: true,
      },
    ];
  }
}

interface FolderTraversalOptions {
  rootFolderId: string;
  recursive?: boolean;
  maxDepth?: number;
}

const DEFAULT_MAX_DEPTH = 50;

export async function* traverseFolders(
  adapter: FolderTraversalAdapter,
  options: FolderTraversalOptions,
  log?: {
    debug: (obj: object, msg: string) => void;
    warn: (obj: object, msg: string) => void;
  },
): AsyncGenerator<string> {
  const {
    rootFolderId,
    recursive = true,
    maxDepth = DEFAULT_MAX_DEPTH,
  } = options;

  const queue: Array<[string, number]> = [[rootFolderId, 0]];

  while (queue.length > 0) {
    const entry = queue.shift();
    if (!entry) break;
    const [currentFolderId, depth] = entry;

    yield currentFolderId;

    if (!recursive) continue;

    if (depth >= maxDepth) {
      log?.debug(
        { folderId: currentFolderId, depth, maxDepth },
        "Max depth reached, not descending further",
      );
      continue;
    }

    try {
      const childFolders = await adapter.listDirectSubfolders(currentFolderId);
      for (const childId of childFolders) {
        queue.push([childId, depth + 1]);
      }
    } catch (error) {
      const message = error instanceof Error ? error.message : String(error);
      log?.warn(
        { folderId: currentFolderId, depth, error: message },
        "Failed to list subfolders, skipping branch",
      );
    }
  }
}
