import { createHash } from "node:crypto";
import type { ConnectorSyncBatch } from "@/types";

/**
 * Overlap applied to every incremental lower bound. The committed cursor is
 * this server's clock at the start of a pass, so the buffer absorbs clock skew
 * against the source and items whose update lands while the pass starts.
 */
const INCREMENTAL_SAFETY_BUFFER_MS = 5 * 60 * 1000;

/**
 * Checkpoint fields of a connector whose sync walks several independent
 * groups (for example issues, pull requests and files of every repository)
 * under one shared `lastSyncedAt`.
 *
 * `lastSyncedAt` is committed only when a whole pass finishes: every item
 * updated before it has been ingested in every group. While a pass runs, the
 * `pass*` fields record how far it got, so a run that stops early (time budget,
 * crash) is continued instead of either skipping groups it never reached or
 * starting over.
 */
export interface GroupedPassCheckpoint {
  lastSyncedAt?: string;
  /** When the in-flight pass began; becomes `lastSyncedAt` once it finishes. */
  passStartedAt?: string;
  /** Number of groups, in order, the in-flight pass has fully ingested. */
  passGroupsCompleted?: number;
  /** Identifies the group list `passGroupsCompleted` counts into. */
  passGroupsFingerprint?: string;
  /** Lower bound to resume the first unfinished group from, when it is ordered by update time. */
  passGroupUpdatedAfter?: string;
}

/** A batch from one group; the pass supplies the checkpoint and `hasMore`. */
export type GroupedPassBatch = Omit<
  ConnectorSyncBatch,
  "checkpoint" | "hasMore"
> & {
  /**
   * Update time of the last item in this batch, for a group listed in
   * ascending update order. A resumed pass restarts the group from here.
   */
  lastItemUpdatedAt?: string | Date | null;
};

/**
 * Runs one incremental pass over `groups` and yields batches whose checkpoint
 * never regresses and never claims work that has not happened yet.
 *
 * Every group is queried from the same lower bound, the committed cursor. The
 * cursor moves only in the closing batch, to the time the pass began; before
 * that, progress is recorded as a count of finished groups (plus a resume
 * point inside the current one). The count is tied to a fingerprint of the
 * group keys, so a group list that changed between runs restarts the pass
 * rather than skipping groups the count no longer describes.
 */
export async function* runGroupedPass<
  TType extends string,
  TGroup extends { key: string },
  TInFlight extends object = Record<never, never>,
  TClosing extends object = Record<never, never>,
>(params: {
  type: TType;
  checkpoint: GroupedPassCheckpoint;
  groups: TGroup[];
  syncGroup: (
    group: TGroup,
    cursor: { updatedAfter: string | undefined },
  ) => AsyncGenerator<GroupedPassBatch>;
  /** Failures and skips recorded outside any group batch, sent with the closing batch. */
  flush: () => Pick<ConnectorSyncBatch, "failures" | "skipped">;
  /** Connector-specific fields carried by every checkpoint while the pass runs. */
  inFlightExtra?: TInFlight;
  /** Connector-specific fields committed with the closing checkpoint. */
  closingExtra?: TClosing;
}): AsyncGenerator<
  Omit<ConnectorSyncBatch, "checkpoint"> & {
    checkpoint: GroupedPassCheckpoint & {
      type: TType;
    } & Partial<TInFlight> &
      Partial<TClosing>;
  }
> {
  const { type, checkpoint, groups } = params;
  type PassCheckpoint = GroupedPassCheckpoint & {
    type: TType;
  } & Partial<TInFlight> &
    Partial<TClosing>;

  // A resumed pass keeps the time it began: the cursor may only move past
  // work that actually finished.
  const passStartedAt = checkpoint.passStartedAt ?? new Date().toISOString();
  const fingerprint = fingerprintGroups(groups);
  const resuming = checkpoint.passGroupsFingerprint === fingerprint;
  const resumeAfter = resuming ? (checkpoint.passGroupsCompleted ?? 0) : 0;
  const committedFrom = checkpoint.lastSyncedAt
    ? subtractSafetyBuffer(checkpoint.lastSyncedAt)
    : undefined;

  let completed = resumeAfter;
  let groupUpdatedAfter = resuming
    ? checkpoint.passGroupUpdatedAfter
    : undefined;

  const inFlightCheckpoint = (): PassCheckpoint =>
    ({
      ...params.inFlightExtra,
      type,
      ...(checkpoint.lastSyncedAt
        ? { lastSyncedAt: checkpoint.lastSyncedAt }
        : {}),
      passStartedAt,
      passGroupsCompleted: completed,
      passGroupsFingerprint: fingerprint,
      ...(groupUpdatedAfter
        ? { passGroupUpdatedAfter: groupUpdatedAfter }
        : {}),
    }) as PassCheckpoint;

  for (const [index, group] of groups.entries()) {
    if (index < resumeAfter) continue;

    const resumeFrom =
      index === resumeAfter && groupUpdatedAfter
        ? subtractSafetyBuffer(groupUpdatedAfter)
        : undefined;
    const inner = params.syncGroup(group, {
      updatedAfter: laterOf(committedFrom, resumeFrom),
    });

    // Peek one batch ahead so the LAST batch of a group is the one that
    // records it as finished; marking it earlier would let an interruption
    // skip work that never happened.
    let current = await inner.next();
    while (!current.done) {
      const { lastItemUpdatedAt, ...batch } = current.value;
      const next = await inner.next();
      if (next.done) {
        completed = index + 1;
        groupUpdatedAfter = undefined;
      } else if (lastItemUpdatedAt) {
        groupUpdatedAfter = new Date(String(lastItemUpdatedAt)).toISOString();
      }
      yield {
        ...batch,
        checkpoint: inFlightCheckpoint(),
        // Always true: the closing batch below follows the last group, and a
        // batch claiming to be the end would let the run's time budget finish
        // the pass early.
        hasMore: true,
      };
      current = next;
    }

    // A group that yielded nothing is finished too; the next yield records it.
    completed = index + 1;
    groupUpdatedAfter = undefined;
  }

  yield {
    documents: [],
    ...params.flush(),
    checkpoint: {
      ...params.closingExtra,
      type,
      lastSyncedAt: passStartedAt,
    } as PassCheckpoint,
    hasMore: false,
  };
}

function fingerprintGroups(groups: { key: string }[]): string {
  return createHash("sha256")
    .update(groups.map((group) => group.key).join("\n"))
    .digest("base64url")
    .slice(0, 22);
}

function subtractSafetyBuffer(isoDate: string): string {
  return new Date(
    new Date(isoDate).getTime() - INCREMENTAL_SAFETY_BUFFER_MS,
  ).toISOString();
}

function laterOf(
  a: string | undefined,
  b: string | undefined,
): string | undefined {
  if (!a) return b;
  if (!b) return a;
  return new Date(a).getTime() >= new Date(b).getTime() ? a : b;
}
