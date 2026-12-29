import logger from "@/logging";
import NocturneApplyModel, {
  type NocturneApplyRow,
} from "@/models/nocturne-apply";
import { pullRequestStateOf } from "@/services/nocturne-pull-request-sink";
import type { NocturneSink } from "@/services/nocturne-sink";
import { mapWithConcurrency } from "@/utils/concurrency";

/**
 * The applies, with the ones whose pull request can still change checked on
 * its host by the Sink among `sinks` that made them. A merged one stays
 * merged. A check that fails keeps what is known.
 */
export async function checkApplies(
  rows: NocturneApplyRow[],
  sinks: readonly NocturneSink[],
): Promise<NocturneApplyRow[]> {
  const checkerOf = (row: NocturneApplyRow) =>
    sinks.find((sink) => sink.id === row.sink)?.check;
  const claimed = await NocturneApplyModel.claimChecks({
    ids: rows
      .filter(
        (row) =>
          row.state === "done" &&
          row.url !== null &&
          pullRequestStateOf(row.ref) !== "merged" &&
          checkerOf(row) !== undefined,
      )
      .map((row) => row.id),
    staleBefore: new Date(Date.now() - APPLY_CHECK_AFTER_MS),
  });
  const checked = new Map<string, NocturneApplyRow>();
  await mapWithConcurrency(claimed, APPLY_CHECK_CONCURRENCY, async (row) => {
    const check = checkerOf(row);
    if (!check || row.url === null) return;
    try {
      const result = await check({
        organizationId: row.organizationId,
        url: row.url,
        ref: row.ref,
      });
      checked.set(
        row.id,
        await NocturneApplyModel.update({
          id: row.id,
          state: "done",
          url: result.url,
          error: null,
          ref: result.ref,
        }),
      );
    } catch (error) {
      logger.warn(
        { err: error, applyId: row.id },
        "Could not check a nocturne apply",
      );
    }
  });
  return rows.map((row) => checked.get(row.id) ?? row);
}

// === internal ===

/** A pull request is checked again on its host after this long, when it is shown. */
const APPLY_CHECK_AFTER_MS = 30_000;

/** How many applies one request checks at once. */
const APPLY_CHECK_CONCURRENCY = 8;
