import { lt, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import type {
  DreamerCuratorTurnInput,
  DreamerCuratorTurnOutput,
  DreamerCuratorTurnPurpose,
} from "@/types/dreamer";
import { uuidv7 } from "@/utils/uuid";
import { pieceRefsOf } from "./dreamer-evidence";
import { type DreamerRunLease, dreamerTransaction } from "./dreamer-write";

/** A finished run's curator trajectories are kept this long, then swept. */
export const DREAMER_TRAJECTORY_RETENTION_DAYS = 14;

/**
 * The curator's trajectories: a log for debugging, never read back by a run.
 * Withdrawals delete them (`purgeTrajectories` in `dreamer-evidence`), and
 * the sweep deletes them past retention.
 */
const DreamerTrajectoryModel = {
  /**
   * Open the scope's trajectory, or the one an earlier attempt opened, with
   * the pieces of `recordIds` as its sources. Null when the run is no longer
   * the lease's: a retraction took its claim, so nothing may quote its
   * records again.
   */
  async open(params: {
    lease: DreamerRunLease;
    scopeKey: string;
    recordIds: string[];
  }): Promise<string | null> {
    const { lease } = params;
    const sources = pieceRefsOf({
      userId: sql`rec.user_id`,
      pieceKey: sql`rec.session_id`,
      promptHashes: sql`to_jsonb(rec.prompt_hashes)`,
      from: sql`from dreamer_records rec
        where rec.id = any(${sql.param(params.recordIds)}::uuid[])`,
    });
    return dreamerTransaction(async (tx) => {
      // Shares the run's row: a retraction locks it before it scrubs the
      // run's claim and purges trajectories, so this either sees the claim
      // gone or opens a trajectory the purge then finds.
      const held = await tx.execute(sql`
        select 1 from dreamer_runs r
        where r.id = ${lease.id} and r.status = 'running' and r.claim_token = ${lease.claim}
        for share`);
      if (held.rows.length === 0) return null;
      const opened = await tx.execute<{ id: string }>(sql`
        insert into dreamer_curator_trajectories (run_id, organization_id, scope_key, sources)
        select r.id, r.organization_id, ${params.scopeKey}, ${sources}
        from dreamer_runs r where r.id = ${lease.id}
        on conflict (run_id, scope_key) do update set sources = excluded.sources
        returning id`);
      return opened.rows[0]?.id ?? null;
    });
  },

  /**
   * Append one turn. Throws when the trajectory is gone (a withdrawal took
   * it): the turn may quote what was withdrawn.
   */
  async appendTurn(params: {
    trajectoryId: string;
    ordinal: number;
    purpose: DreamerCuratorTurnPurpose;
    input: DreamerCuratorTurnInput | null;
    output: DreamerCuratorTurnOutput;
  }): Promise<void> {
    await db.insert(schema.dreamerCuratorTurnsTable).values({
      id: uuidv7(),
      ...params,
    });
  },

  /** Delete the trajectories opened before `before`; returns how many. */
  async deleteOlderThan(before: Date): Promise<number> {
    const deleted = await db
      .delete(schema.dreamerCuratorTrajectoriesTable)
      .where(lt(schema.dreamerCuratorTrajectoriesTable.createdAt, before))
      .returning({ id: schema.dreamerCuratorTrajectoriesTable.id });
    return deleted.length;
  },
};

export default DreamerTrajectoryModel;
