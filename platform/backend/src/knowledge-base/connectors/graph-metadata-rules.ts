import type { Client } from "@microsoft/microsoft-graph-client";
import { ResponseType } from "@microsoft/microsoft-graph-client";
import { MetadataRules } from "./metadata-rules";

/**
 * Where an incremental walk over several Microsoft Graph drives stands, with
 * the rules version each drive was last read with.
 */
export class GraphSyncProgress {
  private readonly passStartedAt = new Date().toISOString();
  private readonly finishedRules: Record<string, string>;
  private paused = false;

  constructor(
    private readonly lastSyncedAt: string | undefined,
    private readonly previousRules: Record<string, string> = {},
  ) {
    this.finishedRules = {};
  }

  /** Whether a drive's unchanged files must be read again to be relabelled. */
  rulesChanged(drive: string, rules: MetadataRules): boolean {
    if (rules.fingerprint) this.finishedRules[drive] = rules.fingerprint;
    return rules.fingerprint !== this.previousRules[drive];
  }

  /**
   * Leave a drive for a later run. The cursor is shared by all drives, so it
   * stays where it is and the changes this drive missed are found next time.
   */
  pause(drive: string): void {
    this.paused = true;
    const previous = this.previousRules[drive];
    if (previous) this.finishedRules[drive] = previous;
  }

  /**
   * Checkpoint fields for a batch. The run's result is committed only with its
   * last batch: an interrupted run walks everything again.
   */
  checkpoint(hasMore: boolean): {
    lastSyncedAt: string | undefined;
    metadataRules?: Record<string, string>;
  } {
    const metadataRules = hasMore ? this.previousRules : this.finishedRules;
    return {
      lastSyncedAt:
        hasMore || this.paused ? this.lastSyncedAt : this.passStartedAt,
      ...(Object.keys(metadataRules).length > 0 ? { metadataRules } : {}),
    };
  }
}

/** The rules file at the root of a drive (`/drives/<id>`, `/users/<id>/drive`). */
export async function findGraphRulesFile(
  client: Client,
  driveUrl: string,
): Promise<{ path: string; size?: number; id: string } | undefined> {
  let items: Array<{ id: string; name: string; size?: number }>;
  try {
    ({ value: items } = await client
      .api(`${driveUrl}/root:/.archestra:/children?$select=id,name,size`)
      .get());
  } catch (error) {
    if ((error as { statusCode?: number })?.statusCode === 404) {
      return undefined;
    }
    throw error;
  }
  return MetadataRules.findRulesFile(
    items.map(({ id, name, size }) => ({
      id,
      size,
      path: `.archestra/${name}`,
    })),
  );
}

export async function readGraphRulesFile(
  client: Client,
  driveUrl: string,
  itemId: string,
): Promise<string> {
  const bytes = (await client
    .api(`${driveUrl}/items/${itemId}/content`)
    .responseType(ResponseType.ARRAYBUFFER)
    .get()) as ArrayBuffer;
  return Buffer.from(bytes).toString("utf-8");
}

/** Path from the root of the drive, from a `/drives/<id>/root:/<folder>` parent. */
export function graphFilePath(item: {
  name: string;
  parentReference?: { path?: string | null } | null;
}): string {
  const parent = item.parentReference?.path ?? "";
  const encoded = parent.slice(parent.indexOf("root:") + "root:".length);
  const folder = parent.includes("root:") ? decodePath(encoded) : "";
  return [...folder.split("/").filter(Boolean), item.name].join("/");
}

function decodePath(path: string): string {
  try {
    return decodeURIComponent(path);
  } catch {
    // Not percent-encoded after all: a folder name with a literal `%`.
    return path;
  }
}
