import { type SQL, sql } from "drizzle-orm";
import type { Transaction } from "@/database";
import type db from "@/database";
import { canonicalRepoSql } from "@/services/dreamer-canonical-repo";

/** How many rows each step of a reconcile changed; all zero when there was nothing to do. */
export type DreamerEvidenceReconcile = {
  tombstonedDeleted: number;
  tombstonedSkipped: number;
  recordsRetracted: number;
  proposalsSnapshotted: number;
  labelsBackfilled: number;
};

/**
 * Brings the organization's evidence (all organizations' without one) in line
 * with the tombstones before a run reads it. Idempotent: a second call changes
 * nothing. The migration that added the tombstones ran the same steps once.
 *
 * 1. A piece the miner state has a record for but `dreamer_records` has not
 *    was deleted by its owner: tombstone it.
 * 2. A piece the Miner skipped as private: tombstone it.
 * 3. Delete every record of a tombstoned piece (one recreated by a v1 upload,
 *    or a skipped piece's earlier record); its links cascade.
 * 4. Snapshot the citations of every proposal that has none yet, from its
 *    lessons' entries and insights; `[]` when no record is left. A legacy
 *    citation has no content hash.
 * 5. Give every insight label the pieces its insight cites.
 */
export async function reconcileDreamerEvidence(
  executor: Transaction | typeof db,
  organizationId?: string,
): Promise<DreamerEvidenceReconcile> {
  const inOrg = (column: SQL): SQL =>
    organizationId === undefined
      ? sql`true`
      : sql`${column} = ${organizationId}`;

  const tombstone = (reason: "deleted" | "skipped", piece: SQL) =>
    executor.execute(sql`
      insert into dreamer_tombstones (organization_id, user_id, piece_key, reason)
      select distinct cs.organization_id, cs.user_id, piece.key, ${reason}
      from coding_sessions cs
      cross join lateral jsonb_each(
        case when jsonb_typeof(cs.miner_state -> 'pieces') = 'object'
          then cs.miner_state -> 'pieces' else '{}'::jsonb end
      ) as piece
      where ${inOrg(sql`cs.organization_id`)} and ${piece}
      on conflict do nothing
      returning 1`);

  const deleted = await tombstone(
    "deleted",
    sql`jsonb_typeof(piece.value -> 'record') = 'object'
      and not exists (
        select 1 from dreamer_records r
        where r.organization_id = cs.organization_id
          and r.user_id = cs.user_id
          and r.session_id = piece.key
      )`,
  );
  const skipped = await tombstone(
    "skipped",
    sql`jsonb_typeof(piece.value -> 'skipped') = 'string'`,
  );

  const retracted = await executor.execute(sql`
    delete from dreamer_records r
    using dreamer_tombstones t
    where t.organization_id = r.organization_id
      and t.user_id = r.user_id
      and t.piece_key = r.session_id
      and ${inOrg(sql`r.organization_id`)}
    returning 1`);

  const snapshotted = await executor.execute(sql`
    update dreamer_proposals p
    set citations = coalesce((
      select jsonb_agg(jsonb_build_object(
        'pieceKey', r.session_id,
        'userId', r.user_id,
        'canonicalRepo', ${canonicalRepoSql(sql`r.repo`)},
        'day', r.day::text,
        'contentHash', null::text
      ) order by r.user_id, r.session_id)
      from dreamer_records r
      where r.id in (
        select le.record_id from dreamer_proposal_lessons pl
        join dreamer_lesson_entries le on le.lesson_id = pl.lesson_id
        where pl.proposal_id = p.id
        union
        select ie.record_id from dreamer_proposal_lessons pl
        join dreamer_lesson_insights li on li.lesson_id = pl.lesson_id
        join dreamer_insight_entries ie on ie.insight_id = li.insight_id
        where pl.proposal_id = p.id
      )
    ), '[]'::jsonb)
    where p.citations is null and ${inOrg(sql`p.organization_id`)}
    returning 1`);

  const labeled = await executor.execute(sql`
    update dreamer_labels l
    set piece_keys = coalesce((
      select jsonb_agg(distinct r.session_id order by r.session_id)
      from dreamer_insight_entries ie
      join dreamer_records r on r.id = ie.record_id
      where ie.insight_id = l.target_id
    ), '[]'::jsonb)
    where l.target_type = 'insight' and l.piece_keys is null
      and ${inOrg(sql`l.organization_id`)}
    returning 1`);

  return {
    tombstonedDeleted: deleted.rows.length,
    tombstonedSkipped: skipped.rows.length,
    recordsRetracted: retracted.rows.length,
    proposalsSnapshotted: snapshotted.rows.length,
    labelsBackfilled: labeled.rows.length,
  };
}
