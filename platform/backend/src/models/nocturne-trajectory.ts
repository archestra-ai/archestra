import type {
  NocturneCuratorHostResult,
  NocturneCuratorTurnInput,
  NocturneCuratorTurnOutput,
  NocturneCuratorTurnPurpose,
  NocturneLabelTarget,
  NocturneTrajectory,
  NocturneTrajectorySummary,
} from "@archestra/shared/nocturne";
import { and, asc, eq, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import type { NocturneCuratorKeptOutcome } from "@/types/nocturne";
import { uuidv7 } from "@/utils/uuid";
import {
  pieceRefsOf,
  purgeWithdrawnTrajectories,
  trajectoryWithdrawnSql,
} from "./nocturne-evidence";
import {
  type NocturneRunLease,
  NocturneLostClaim,
  nocturneTransaction,
  holdRun,
  holdRunTask,
} from "./nocturne-write";

/** A curator trajectory is kept this long, then swept. */
const NOCTURNE_TRAJECTORY_RETENTION_DAYS = 14;

/**
 * The curator's trajectories: a log for debugging, never read back by a run.
 * Withdrawals delete them (`purgeTrajectories` in `nocturne-evidence`), and
 * the sweep deletes them past retention.
 */
const NocturneTrajectoryModel = {
  /**
   * Open the scope's trajectory, or the one an earlier attempt opened, with
   * every piece its turns may quote as sources: those of `recordIds`, those
   * the `labels` (the rejected feedback its brief quotes) were given on, and
   * those the proposals of `proposalIds` (the landed ones it quotes) cite:
   * the last two may outlive their records. Sources only grow: an earlier
   * attempt's turns stay. Null when the run is no longer the lease's: a
   * retraction took its claim, so nothing may quote its records again.
   */
  async open(params: {
    lease: NocturneRunLease;
    scopeKey: string;
    recordIds: string[];
    labels: Array<{ targetType: NocturneLabelTarget; targetId: string }>;
    proposalIds: string[];
  }): Promise<string | null> {
    const { lease, labels } = params;
    try {
      return await nocturneTransaction(async (tx) => {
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
            union all
            select pc.e ->> 'userId', pc.e ->> 'pieceKey', pc.e -> 'promptHashes'
            from dreamer_proposals p
            cross join jsonb_array_elements(p.citations) pc(e)
            where p.id = any(${sql.param(params.proposalIds)}::uuid[])
              and p.organization_id = ${organizationId}
          ) src`,
        });
        const opened = await tx.execute<{ id: string }>(sql`
          insert into dreamer_curator_trajectories (run_id, organization_id, scope_key, sources)
          values (${lease.id}, ${organizationId}, ${params.scopeKey}, ${sources})
          on conflict (run_id, scope_key) do update set sources = (
            select coalesce(jsonb_agg(distinct s.e), '[]'::jsonb)
            from jsonb_array_elements(
              dreamer_curator_trajectories.sources || excluded.sources) s(e)),
            -- The scope runs again: how an earlier attempt ended no longer holds.
            outcome = null
          returning id`);
        return opened.rows[0].id;
      });
    } catch (error) {
      if (error instanceof NocturneLostClaim) return null;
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
    lane: string;
    purpose: NocturneCuratorTurnPurpose;
    input: NocturneCuratorTurnInput | null;
    output: NocturneCuratorTurnOutput;
  }): Promise<void> {
    await db.insert(schema.nocturneCuratorTurnsTable).values({
      id: uuidv7(),
      ...params,
    });
  },

  /**
   * Add the host's answer to the latest logged copy of the turn that made the call, once:
   * a replayed call is answered again with the same result. Nothing when no
   * logged turn made it.
   */
  async appendHostResult(params: {
    trajectoryId: string;
    ordinal: number;
    hostResult: NocturneCuratorHostResult;
  }): Promise<void> {
    const { callId } = params.hostResult;
    await db.execute(sql`
      update dreamer_curator_turns
      set host_results = host_results || jsonb_build_array(${JSON.stringify(params.hostResult)}::jsonb)
      where id = (
        select t.id from dreamer_curator_turns t
        where t.trajectory_id = ${params.trajectoryId}
          and t.ordinal = ${params.ordinal}
          and t.output -> 'toolCalls' @> jsonb_build_array(jsonb_build_object('id', ${callId}::text))
        order by t.id desc limit 1)
        and not host_results @> jsonb_build_array(jsonb_build_object('callId', ${callId}::text))`);
  },

  /** Record how the scope's agent ended. */
  async setOutcome(params: {
    trajectoryId: string;
    outcome: NocturneCuratorKeptOutcome;
  }): Promise<void> {
    await db
      .update(schema.nocturneCuratorTrajectoriesTable)
      .set({ outcome: params.outcome })
      .where(
        eq(schema.nocturneCuratorTrajectoriesTable.id, params.trajectoryId),
      );
  },

  /** The run's trajectories, by scope, with their turn counts and tokens. */
  async findForRun(params: {
    organizationId: string;
    runId: string;
  }): Promise<NocturneTrajectorySummary[]> {
    const trajectories = schema.nocturneCuratorTrajectoriesTable;
    const turns = schema.nocturneCuratorTurnsTable;
    const tokens = (field: "inputTokens" | "outputTokens") =>
      sql<number>`coalesce(sum((${turns.output} -> 'usage' ->> ${field})::bigint), 0)::int`;
    return db
      .select({
        id: trajectories.id,
        scopeKey: trajectories.scopeKey,
        outcome: trajectories.outcome,
        createdAt: trajectories.createdAt,
        turnCount: sql<number>`count(${turns.id})::int`,
        inputTokens: tokens("inputTokens"),
        outputTokens: tokens("outputTokens"),
      })
      .from(trajectories)
      .leftJoin(turns, eq(turns.trajectoryId, trajectories.id))
      .where(
        and(
          eq(trajectories.organizationId, params.organizationId),
          eq(trajectories.runId, params.runId),
          readable(),
        ),
      )
      .groupBy(trajectories.id)
      .orderBy(asc(trajectories.scopeKey));
  },

  /** One trajectory with its turns, in the order they were kept; null when none. */
  async findById(params: {
    organizationId: string;
    id: string;
  }): Promise<NocturneTrajectory | null> {
    const trajectories = schema.nocturneCuratorTrajectoriesTable;
    const turns = schema.nocturneCuratorTurnsTable;
    return db.transaction(
      async (tx) => {
        const [trajectory] = await tx
          .select({
            id: trajectories.id,
            runId: trajectories.runId,
            scopeKey: trajectories.scopeKey,
            outcome: trajectories.outcome,
            createdAt: trajectories.createdAt,
          })
          .from(trajectories)
          .where(
            and(
              eq(trajectories.organizationId, params.organizationId),
              eq(trajectories.id, params.id),
              readable(),
            ),
          );
        if (!trajectory) return null;
        const rows = await tx
          .select({
            id: turns.id,
            ordinal: turns.ordinal,
            lane: turns.lane,
            purpose: turns.purpose,
            input: turns.input,
            output: turns.output,
            hostResults: turns.hostResults,
            createdAt: turns.createdAt,
          })
          .from(turns)
          .where(eq(turns.trajectoryId, params.id))
          // Ids are time-ordered: a turn asked again after a restart comes
          // after the one it replaced.
          .orderBy(asc(turns.id));
        const tokens = (field: "inputTokens" | "outputTokens") =>
          rows.reduce(
            (sum, { output }) =>
              sum + ("usage" in output ? output.usage[field] : 0),
            0,
          );
        return {
          ...trajectory,
          turnCount: rows.length,
          inputTokens: tokens("inputTokens"),
          outputTokens: tokens("outputTokens"),
          turns: rows,
        };
      },
      // The summary and its turns from one snapshot.
      { isolationLevel: "repeatable read", accessMode: "read only" },
    );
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
      where created_at < now() - make_interval(days => ${NOCTURNE_TRAJECTORY_RETENTION_DAYS})
      returning id`);
    return expired.rows.length + (await purgeWithdrawnTrajectories(db));
  },
};

/**
 * A trajectory no withdrawal took yet: one an older version left for the
 * sweep is already unreadable.
 */
function readable() {
  const trajectories = schema.nocturneCuratorTrajectoriesTable;
  return sql`not ${trajectoryWithdrawnSql({
    organizationId: sql`${trajectories.organizationId}`,
    sources: sql`${trajectories.sources}`,
  })}`;
}

export default NocturneTrajectoryModel;
