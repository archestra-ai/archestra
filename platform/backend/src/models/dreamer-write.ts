import { and, eq, sql } from "drizzle-orm";
import { schema, type Transaction, withDbTransaction } from "@/database";
import type { TaskClaim } from "@/types";
import TaskModel from "./task";

/**
 * Let the transaction write dreamer evidence (records and the entry links of
 * insights and lessons). The migration that added the tombstones refuses
 * every other write but a cascade's (`dreamer_v2_writes_only`), so a pod of
 * an older version still running during a rolling deploy cannot write past
 * the tombstones and run fences. Every v2 writer calls this, once, inside its
 * transaction.
 */
export async function enableDreamerWrites(tx: Transaction): Promise<void> {
  await tx.execute(sql`select set_config('dreamer.v2', 'on', true)`);
}

/** `fn` in a transaction that may write dreamer evidence (`enableDreamerWrites`). */
export function dreamerTransaction<T>(
  fn: (tx: Transaction) => Promise<T>,
): Promise<T> {
  return withDbTransaction(async (tx) => {
    await enableDreamerWrites(tx);
    return fn(tx);
  });
}

/**
 * A worker's hold on a run: the run's claim, and the claim of the run's task
 * (absent only when the run is driven outside the task queue). Every write
 * a worker makes for a run checks both in its own transaction
 * (`holdRunTask`, then `holdRun`).
 */
export type DreamerRunLease = {
  id: string;
  claim: string;
  task?: TaskClaim;
};

/**
 * The worker no longer holds the run: its task was swept and taken by
 * another worker, or its claim went (a retraction scrubbed the run, another
 * worker took it). Nothing of the write that found out was kept. The worker
 * makes no further model call for the run; it may only take the run again
 * when the run is free and its task still its own (`DreamerRunModel.claim`).
 */
export class DreamerLostClaim extends Error {
  override name = "DreamerLostClaim";
  constructor() {
    super("The worker no longer holds the dreamer run");
  }
}

/**
 * The run's task row, locked while `task` (a lease's) still holds it; else
 * the claim is lost. First in every fenced transaction: no lock a worker
 * takes is ever held before it (see the lock order of `dreamerEvidence`).
 */
export async function holdRunTask(
  tx: Transaction,
  task: TaskClaim | undefined,
): Promise<void> {
  if (task && !(await TaskModel.lockHeld(tx, task))) {
    throw new DreamerLostClaim();
  }
}

/**
 * The lease's run row, locked while it is running under the lease's claim;
 * else the claim is lost. Taken where the lock order takes runs (after a
 * session's and the organization's locks).
 */
export async function holdRun(
  tx: Transaction,
  lease: DreamerRunLease,
): Promise<{ organizationId: string }> {
  const runs = schema.dreamerRunsTable;
  const [run] = await tx
    .select({ organizationId: runs.organizationId })
    .from(runs)
    .where(
      and(
        eq(runs.id, lease.id),
        eq(runs.status, "running"),
        eq(runs.claimToken, lease.claim),
      ),
    )
    .for("update");
  if (!run) throw new DreamerLostClaim();
  return run;
}
