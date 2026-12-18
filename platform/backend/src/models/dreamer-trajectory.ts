import { sql } from "drizzle-orm";
import db, { schema } from "@/database";
import type {
  DreamerCuratorTurnInput,
  DreamerCuratorTurnOutput,
  DreamerCuratorTurnPurpose,
  DreamerLabelTarget,
} from "@/types/dreamer";
import { uuidv7 } from "@/utils/uuid";
import { pieceRefsOf, purgeWithdrawnTrajectories } from "./dreamer-evidence";
import {
  type DreamerRunLease,
  DreamerLostClaim,
  dreamerTransaction,
  holdRun,
  holdRunTask,
} from "./dreamer-write";

/** A curator trajectory is kept this long, then swept. */
export const DREAMER_TRAJECTORY_RETENTION_DAYS = 14;

/**
 * The curator's trajectories: a log for debugging, never read back by a run.
 * Withdrawals delete them (`purgeTrajectories` in `dreamer-evidence`), and
 * the sweep deletes them past retention.
 */
const DreamerTrajectoryModel = {
  /**
   * Open the scope's trajectory, or the one an earlier attempt opened, with
   * every piece its turns may quote as sources: those of `recordIds`, and
   * those the `labels` (the rejected feedback its brief quotes) were given
   * on, which may outlive their records. Sources only grow: an earlier
   * attempt's turns stay. Null when the run is no longer the lease's: a
   * retraction took its claim, so nothing may quote its records again.
   */
  async open(params: {
    lease: DreamerRunLease;
    scopeKey: string;
    recordIds: string[];
    labels: Array<{ targetType: DreamerLabelTarget; targetId: string }>;
  }): Promise<string | null> {
    const { lease, labels } = params;
    try {
      return await dreamerTransaction(async (tx) => {
        // The run's lock orders this after any retraction that scrubbed it,
        // and before one that would then find this trajectory to purge.
        await holdRunTask(tx, lease.task);
        const { organizationId } = await holdRun(tx, lease);
        const sources = pieceRefsOf({
          userId: sql`src.user_id`,
          pieceKey: sql`src.piece_key`,
          promptHashes: sql`src.prompt_hashes`,
          from: sql`from (
            select rec.user_id, rec.session_id as piece_key,
              to_jsonb(rec.prompt_hashes) as prompt_hashes
            from dreamer_records rec
            where rec.id = any(${sql.param(params.recordIds)}::uuid[])
            union all
            select lp.e ->> 'userId', lp.e ->> 'pieceKey', lp.e -> 'promptHashes'
            from dreamer_labels l
            join unnest(
              ${sql.param(labels.map((label) => label.targetType))}::text[],
              ${sql.param(labels.map((label) => label.targetId))}::uuid[]
            ) q(target_type, target_id)
              on l.target_type = q.target_type and l.target_id = q.target_id
            cross join jsonb_array_elements(case when jsonb_typeof(l.pieces) = 'array'
              then l.pieces else '[]'::jsonb end) lp(e)
            where l.organization_id = ${organizationId}
          ) src`,
        });
        const opened = await tx.execute<{ id: string }>(sql`
          insert into dreamer_curator_trajectories (run_id, organization_id, scope_key, sources)
          values (${lease.id}, ${organizationId}, ${params.scopeKey}, ${sources})
          on conflict (run_id, scope_key) do update set sources = (
            select coalesce(jsonb_agg(distinct s.e), '[]'::jsonb)
            from jsonb_array_elements(
              dreamer_curator_trajectories.sources || excluded.sources) s(e))
          returning id`);
        return opened.rows[0].id;
      });
    } catch (error) {
      if (error instanceof DreamerLostClaim) return null;
      throw error;
    }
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

  /**
   * Delete the trajectories past retention, and, as a backstop for a
   * withdrawal that did not purge (one an older version handled), those
   * whose sources a tombstone or a deleted person withdraws. Returns how
   * many it deleted.
   */
  async sweep(): Promise<number> {
    const expired = await db.execute(sql`
      delete from dreamer_curator_trajectories
      where created_at < now() - make_interval(days => ${DREAMER_TRAJECTORY_RETENTION_DAYS})
      returning id`);
    return expired.rows.length + (await purgeWithdrawnTrajectories(db));
  },
};

export default DreamerTrajectoryModel;
