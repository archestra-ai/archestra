import type {
  DreamerLabelTarget,
  DreamerLabelValue,
  DreamerScope,
} from "@archestra/shared/dreamer";
import { and, eq, inArray, type SQL, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import { canonicalRepoSql } from "./dreamer-canonical-repo";
import { pieceRefsOf } from "./dreamer-evidence";
import {
  insightTeam,
  proposalCanonicalRepo,
  proposalPieces,
} from "./dreamer-visibility";

/** One label per item, shared by everyone: the last writer's stands. */
class DreamerLabelModel {
  /**
   * Set the item's label, replacing whoever set it before. The label keeps
   * what the item is as it is read now (its scope, canonical repo and cited
   * pieces), so a dismissal still holds after the item is regrouped,
   * re-proposed under another name or deleted.
   */
  static async upsert(params: {
    organizationId: string;
    targetType: DreamerLabelTarget;
    targetId: string;
    label: DreamerLabelValue;
    feedback: string;
    userId: string;
  }) {
    const table = schema.dreamerLabelsTable;
    const snapshot = itemSnapshot(params.targetType, params.targetId);
    await db
      .insert(table)
      .values({ ...params, ...snapshot })
      .onConflictDoUpdate({
        target: [table.organizationId, table.targetType, table.targetId],
        set: {
          label: params.label,
          feedback: params.feedback,
          userId: params.userId,
          scope: sql`excluded.scope`,
          canonicalRepo: sql`excluded.canonical_repo`,
          pieces: sql`excluded.pieces`,
          updatedAt: new Date(),
        },
      });
    const [label] = await DreamerLabelModel.findForTargets({
      organizationId: params.organizationId,
      targetType: params.targetType,
      targetIds: [params.targetId],
    });
    return label;
  }

  /** Clear the item's label. False when it had none. */
  static async delete(params: {
    organizationId: string;
    targetType: DreamerLabelTarget;
    targetId: string;
  }): Promise<boolean> {
    const table = schema.dreamerLabelsTable;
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
    targetType: DreamerLabelTarget;
    targetIds: string[];
  }) {
    if (params.targetIds.length === 0) return [];
    const table = schema.dreamerLabelsTable;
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

export default DreamerLabelModel;

// === internal ===

/**
 * The prompts the insight's entries of the record `r` come from, sorted;
 * null when one of them names none (`intentPromptsOf`).
 */
function insightPromptsOf(insightId: string): SQL {
  return sql`(
    select case when bool_and(n.named) then
      jsonb_agg(distinct h.hash order by h.hash) filter (where h.hash is not null) end
    from ${schema.dreamerInsightEntriesTable} pie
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
 * The item's scope, canonical repo and cited pieces as it is read now, as
 * subqueries of one statement with the label's write. An insight's pieces
 * are its entries' records; a proposal's are its live citations.
 */
function itemSnapshot(
  targetType: DreamerLabelTarget,
  targetId: string,
): { scope: SQL<DreamerScope>; canonicalRepo: SQL; pieces: SQL } {
  switch (targetType) {
    case "proposal": {
      const proposal = (column: SQL) => sql`(
        select ${column} from ${schema.dreamerProposalsTable}
        where ${schema.dreamerProposalsTable.id} = ${targetId}
      )`;
      return {
        scope: sql<DreamerScope>`${proposal(sql`${schema.dreamerProposalsTable.scope}`)}`,
        canonicalRepo: proposal(proposalCanonicalRepo()),
        pieces: proposal(
          proposalPieces({ promptHashes: true, intentPrompts: true }),
        ),
      };
    }
    case "insight": {
      const records = sql`
        from ${schema.dreamerInsightEntriesTable} ie
        join ${schema.dreamerRecordsTable} r on r.id = ie.record_id
        where ie.insight_id = ${targetId}`;
      return {
        scope: sql<DreamerScope>`(
          select case when ${insightTeam()} then 'team' else 'personal' end
          from ${schema.dreamerInsightsTable}
          where ${schema.dreamerInsightsTable.id} = ${targetId}
        )`,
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
      };
    }
  }
}
