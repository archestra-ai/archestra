import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import {
  type DreamerViewer,
  dreamerVisibility,
  insightTeamRepo,
  qualified,
} from "./dreamer-visibility";

class DreamerInsightModel {
  /**
   * The insights the viewer may see. With a run, those the run touched: it
   * made the insight, changed it last, or added an entry to it.
   */
  static async findAll(params: { viewer: DreamerViewer; runId?: string }) {
    const table = schema.dreamerInsightsTable;
    return db
      .select(insightColumns())
      .from(table)
      .where(
        and(
          dreamerVisibility.insight(params.viewer),
          params.runId === undefined
            ? undefined
            : or(
                eq(table.createdRunId, params.runId),
                eq(table.updatedRunId, params.runId),
                sql`exists (
                  select 1 from ${schema.dreamerInsightEntriesTable} rie
                  where rie.insight_id = ${qualified(table.id)}
                    and rie.added_run_id = ${params.runId}
                )`,
              ),
        ),
      )
      .orderBy(asc(table.createdAt), asc(table.id));
  }

  /** The insight, when the viewer may see it. */
  static async findById(params: { viewer: DreamerViewer; id: string }) {
    const [insight] = await db
      .select(insightColumns())
      .from(schema.dreamerInsightsTable)
      .where(
        and(
          eq(schema.dreamerInsightsTable.id, params.id),
          dreamerVisibility.insight(params.viewer),
        ),
      )
      .limit(1);
    return insight ?? null;
  }

  /**
   * Insights of a lesson or proposal the viewer already may see: they come
   * with it, whatever their own scope.
   */
  static async findByIds(params: { organizationId: string; ids: string[] }) {
    if (params.ids.length === 0) return [];
    return db
      .select(insightColumns())
      .from(schema.dreamerInsightsTable)
      .where(
        and(
          inArray(schema.dreamerInsightsTable.id, params.ids),
          eq(schema.dreamerInsightsTable.organizationId, params.organizationId),
        ),
      )
      .orderBy(
        asc(schema.dreamerInsightsTable.createdAt),
        asc(schema.dreamerInsightsTable.id),
      );
  }

  /** Which entries of which records the insights group. */
  static async findEntryRefs(insightIds: string[]) {
    if (insightIds.length === 0) return [];
    const table = schema.dreamerInsightEntriesTable;
    return db
      .select({
        insightId: table.insightId,
        recordId: table.recordId,
        entryId: table.entryId,
      })
      .from(table)
      .where(inArray(table.insightId, insightIds))
      .orderBy(asc(table.createdAt), asc(table.recordId), asc(table.entryId));
  }

  /**
   * Every insight of the organization with its entries, the oldest first,
   * for the dreamer job, which adds to them.
   */
  static async findForJob(organizationId: string) {
    const table = schema.dreamerInsightsTable;
    const insights = await db
      .select({ id: table.id, what: table.what })
      .from(table)
      .where(eq(table.organizationId, organizationId))
      .orderBy(asc(table.createdAt), asc(table.id));
    const refs = await DreamerInsightModel.findEntryRefs(
      insights.map((insight) => insight.id),
    );
    return insights.map((insight) => ({
      ...insight,
      entries: refs
        .filter((ref) => ref.insightId === insight.id)
        .map(({ recordId, entryId }) => ({ recordId, entryId })),
    }));
  }
}

export default DreamerInsightModel;

// === internal ===

function insightColumns() {
  const table = schema.dreamerInsightsTable;
  return {
    id: table.id,
    what: table.what,
    /** Set for a team insight: the one repo its entries come from. */
    repo: insightTeamRepo(),
    createdRunId: table.createdRunId,
    updatedRunId: table.updatedRunId,
    createdAt: table.createdAt,
    updatedAt: table.updatedAt,
  };
}
