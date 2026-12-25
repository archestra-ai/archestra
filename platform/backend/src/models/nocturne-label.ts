import type {
  NocturneLabelTarget,
  NocturneLabelValue,
} from "@archestra/shared/nocturne";
import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import db, { schema, withDbTransaction } from "@/database";
import { canonicalRepoSql } from "./nocturne-canonical-repo";
import { lockNocturneOrganization, pieceRefsOf } from "./nocturne-evidence";
import { proposalCanonicalRepo, proposalPieces } from "./nocturne-visibility";

/** One label per item, shared by everyone: the last writer's stands. */
class NocturneLabelModel {
  /**
   * Set the item's label, replacing whoever set it before. The label keeps
   * what the item is as it is read now (its canonical repo and cited
   * pieces), so a dismissal still holds after the item is regrouped,
   * re-proposed under another name or deleted. Null when the item is gone.
   * It reads the item under the organization's run lock, which a retraction
   * holds until it commits: a label never keeps pieces a retraction took.
   */
  static async upsert(params: {
    organizationId: string;
    targetType: NocturneLabelTarget;
    targetId: string;
    label: NocturneLabelValue;
    feedback: string;
    userId: string;
  }) {
    const item = itemSnapshot(params);
    const written = await withDbTransaction(async (tx) => {
      await lockNocturneOrganization(tx, params.organizationId);
      return tx.execute(sql`
      insert into ${schema.nocturneLabelsTable} (organization_id, target_type,
        target_id, label, feedback, user_id, canonical_repo, pieces)
      select ${params.organizationId}, ${params.targetType},
        ${params.targetId}::uuid, ${params.label}, ${params.feedback},
        ${params.userId}, ${item.canonicalRepo}, ${item.pieces}
      ${item.from}
      on conflict (organization_id, target_type, target_id) do update set
        label = excluded.label, feedback = excluded.feedback,
        user_id = excluded.user_id, canonical_repo = excluded.canonical_repo,
        pieces = excluded.pieces,
        updated_at = now()
      returning id`);
    });
    if (written.rows.length === 0) return null;
    const [label] = await NocturneLabelModel.findForTargets({
      organizationId: params.organizationId,
      targetType: params.targetType,
      targetIds: [params.targetId],
    });
    return label;
  }

  /** Clear the item's label. False when it had none. */
  static async delete(params: {
    organizationId: string;
    targetType: NocturneLabelTarget;
    targetId: string;
  }): Promise<boolean> {
    const table = schema.nocturneLabelsTable;
    const deleted = await db
      .delete(table)
      .where(
        and(
          eq(table.organizationId, params.organizationId),
          eq(table.targetType, params.targetType),
          eq(table.targetId, params.targetId),
        ),
      )
      .returning({ id: table.id });
    return deleted.length > 0;
  }

  /** The labels of the items, with the name of who set each. */
  static async findForTargets(params: {
    organizationId: string;
    targetType: NocturneLabelTarget;
    targetIds: string[];
  }) {
    if (params.targetIds.length === 0) return [];
    const table = schema.nocturneLabelsTable;
    return db
      .select({
        targetType: table.targetType,
        targetId: table.targetId,
        label: table.label,
        feedback: table.feedback,
        userId: table.userId,
        userName: schema.usersTable.name,
        updatedAt: table.updatedAt,
      })
      .from(table)
      .leftJoin(schema.usersTable, eq(schema.usersTable.id, table.userId))
      .where(
        and(
          eq(table.organizationId, params.organizationId),
          eq(table.targetType, params.targetType),
          inArray(table.targetId, params.targetIds),
        ),
      );
  }
}

export default NocturneLabelModel;

// === internal ===

/**
 * The prompts the insight's entries of the record `r` come from, sorted;
 * null when one of them names none (`intentPromptsOf`).
 */
function insightPromptsOf(insightId: string): SQL {
  return sql`(
    select case when bool_and(n.named) then
      jsonb_agg(distinct h.hash order by h.hash) filter (where h.hash is not null) end
    from ${schema.nocturneInsightEntriesTable} pie
    join lateral jsonb_array_elements(r.tasks || r.problems) pe(e)
      on pe.e ->> 'id' = pie.entry_id
    cross join lateral (
      select case when jsonb_typeof(pe.e -> 'promptHashes') = 'array'
        then jsonb_array_length(pe.e -> 'promptHashes') > 0 else false end as named
    ) n
    left join lateral jsonb_array_elements_text(
      case when n.named then pe.e -> 'promptHashes' else '[]'::jsonb end
    ) h(hash) on true
    where pie.insight_id = ${insightId} and pie.record_id = r.id
  )`;
}

/**
 * The item's canonical repo and cited pieces as it is read now, over
 * `from`, which holds the item's row or none when it is gone. An insight's
 * pieces are its entries' records; a proposal's are its live citations.
 */
function itemSnapshot(params: {
  organizationId: string;
  targetType: NocturneLabelTarget;
  targetId: string;
}): { canonicalRepo: SQL; pieces: SQL; from: SQL } {
  const { organizationId, targetId } = params;
  switch (params.targetType) {
    case "proposal": {
      const proposals = schema.nocturneProposalsTable;
      return {
        canonicalRepo: proposalCanonicalRepo(),
        pieces: proposalPieces({ promptHashes: true, intentPrompts: true }),
        from: sql`from ${proposals}
          where ${proposals.id} = ${targetId}
            and ${proposals.organizationId} = ${organizationId}`,
      };
    }
    case "insight": {
      const insights = schema.nocturneInsightsTable;
      const records = sql`
        from ${schema.nocturneInsightEntriesTable} ie
        join ${schema.nocturneRecordsTable} r on r.id = ie.record_id
        where ie.insight_id = ${targetId}`;
      return {
        canonicalRepo: sql`(
          select case when count(distinct x.repo) = 1 and bool_and(x.repo is not null)
            then min(x.repo) end
          from (select ${canonicalRepoSql(sql`r.repo`)} as repo ${records}) x
        )`,
        pieces: pieceRefsOf({
          userId: sql`r.user_id`,
          pieceKey: sql`r.session_id`,
          promptHashes: sql`to_jsonb(r.prompt_hashes)`,
          intentPrompts: insightPromptsOf(targetId),
          from: records,
        }),
        from: sql`from ${insights}
          where ${insights.id} = ${targetId}
            and ${insights.organizationId} = ${organizationId}`,
      };
    }
  }
}
