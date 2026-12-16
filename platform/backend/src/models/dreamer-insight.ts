import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import {
  type DreamerOwnerFilter,
  type DreamerViewer,
  dreamerVisibility,
  insightPeopleCount,
  insightRepo,
  insightTeam,
  qualified,
} from "./dreamer-visibility";

class DreamerInsightModel {
  /**
   * The insights the viewer may see. With a run, those the run touched: it
   * made the insight, changed it last, or added an entry to it.
   */
  static async findAll(params: {
    viewer: DreamerViewer;
    runId?: string;
    owner?: DreamerOwnerFilter;
  }) {
    const table = schema.dreamerInsightsTable;
    return db
      .select(insightColumns())
      .from(table)
      .where(
        and(
          dreamerVisibility.insight(params.viewer),
          dreamerVisibility.insightOwner(params.viewer, params.owner),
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
   * with it, whatever their own scope. With a viewer, only those the viewer
   * may see on their own (the insights behind a personal proposal).
   */
  static async findByIds(params: {
    organizationId: string;
    ids: string[];
    viewer?: DreamerViewer;
  }) {
    if (params.ids.length === 0) return [];
    return db
      .select(insightColumns())
      .from(schema.dreamerInsightsTable)
      .where(
        and(
          inArray(schema.dreamerInsightsTable.id, params.ids),
          eq(schema.dreamerInsightsTable.organizationId, params.organizationId),
          params.viewer ? dreamerVisibility.insight(params.viewer) : undefined,
        ),
      )
      .orderBy(
        asc(schema.dreamerInsightsTable.createdAt),
        asc(schema.dreamerInsightsTable.id),
      );
  }

  /**
   * What the insights list shows of each insight, as the viewer may see it:
   * its tasks, problems and sessions among the entries the viewer may see
   * (as on the insight's page), the proposals made from it that the viewer
   * may see, the sessions the run that last changed it went through, and
   * the people all its entries come from. An insight with a `repo` is a team insight.
   */
  static async findCounts(params: {
    viewer: DreamerViewer;
    insights: Array<{ id: string; team: boolean }>;
  }): Promise<Map<string, InsightCounts>> {
    const { viewer, insights } = params;
    const counts = new Map<string, InsightCounts>(
      insights.map((insight) => [
        insight.id,
        {
          taskCount: 0,
          problemCount: 0,
          sessionsN: 0,
          sessionsM: null,
          proposalCount: 0,
          peopleCount: 0,
        },
      ]),
    );
    if (insights.length === 0) return counts;
    const ids = insights.map((insight) => insight.id);
    const teamIds = insights
      .filter((insight) => insight.team)
      .map((insight) => insight.id);

    const entries = schema.dreamerInsightEntriesTable;
    const records = schema.dreamerRecordsTable;
    const lessonInsights = schema.dreamerLessonInsightsTable;
    const proposalLessons = schema.dreamerProposalLessonsTable;
    const proposals = schema.dreamerProposalsTable;
    const insightsTable = schema.dreamerInsightsTable;
    // An entry counts while its record still has it: a record sent again may
    // name its entries differently, and the insight's page drops such refs.
    const isTask = sql`${records.tasks} @> jsonb_build_array(jsonb_build_object('id', ${entries.entryId}))`;
    const isProblem = sql`${records.problems} @> jsonb_build_array(jsonb_build_object('id', ${entries.entryId}))`;

    const [entryRows, proposalRows, runRows, peopleRows] = await Promise.all([
      db
        .select({
          insightId: entries.insightId,
          taskCount: sql<number>`count(*) filter (where ${isTask})`.mapWith(
            Number,
          ),
          problemCount:
            sql<number>`count(*) filter (where ${isProblem})`.mapWith(Number),
          sessionsN:
            sql<number>`count(distinct ${entries.recordId}) filter (where ${isTask} or ${isProblem})`.mapWith(
              Number,
            ),
        })
        .from(entries)
        .innerJoin(records, eq(records.id, entries.recordId))
        .where(
          and(
            inArray(entries.insightId, ids),
            eq(records.organizationId, viewer.organizationId),
            dreamerVisibility.entrySource(viewer, {
              team:
                teamIds.length === 0
                  ? false
                  : inArray(entries.insightId, teamIds),
            }),
          ),
        )
        .groupBy(entries.insightId),
      db
        .select({
          insightId: lessonInsights.insightId,
          proposalCount: sql<number>`count(distinct ${proposals.id})`.mapWith(
            Number,
          ),
        })
        .from(lessonInsights)
        .innerJoin(
          proposalLessons,
          eq(proposalLessons.lessonId, lessonInsights.lessonId),
        )
        .innerJoin(proposals, eq(proposals.id, proposalLessons.proposalId))
        .where(
          and(
            inArray(lessonInsights.insightId, ids),
            dreamerVisibility.proposal(viewer),
          ),
        )
        .groupBy(lessonInsights.insightId),
      db
        .select({
          insightId: insightsTable.id,
          sessionsM: sql<number | null>`max(${proposals.sessionsM})`,
        })
        .from(insightsTable)
        .innerJoin(proposals, eq(proposals.runId, insightsTable.updatedRunId))
        .where(inArray(insightsTable.id, ids))
        .groupBy(insightsTable.id),
      db
        .select({
          insightId: insightsTable.id,
          peopleCount: insightPeopleCount(),
        })
        .from(insightsTable)
        .where(inArray(insightsTable.id, ids)),
    ]);

    for (const row of entryRows) {
      const item = counts.get(row.insightId);
      if (!item) continue;
      item.taskCount = row.taskCount;
      item.problemCount = row.problemCount;
      item.sessionsN = row.sessionsN;
    }
    for (const row of proposalRows) {
      const item = counts.get(row.insightId);
      if (item) item.proposalCount = row.proposalCount;
    }
    for (const row of runRows) {
      const item = counts.get(row.insightId);
      if (item)
        item.sessionsM = row.sessionsM === null ? null : Number(row.sessionsM);
    }
    for (const row of peopleRows) {
      const item = counts.get(row.insightId);
      if (item) item.peopleCount = row.peopleCount;
    }
    return counts;
  }

  /**
   * The insight each entry of the record is in, among those the viewer may
   * see: the oldest one when it is in several.
   */
  static async findForRecordEntries(params: {
    viewer: DreamerViewer;
    recordId: string;
  }): Promise<Map<string, { id: string; what: string }>> {
    const entries = schema.dreamerInsightEntriesTable;
    const insights = schema.dreamerInsightsTable;
    const rows = await db
      .select({
        entryId: entries.entryId,
        id: insights.id,
        what: insights.what,
      })
      .from(entries)
      .innerJoin(insights, eq(insights.id, entries.insightId))
      .where(
        and(
          eq(entries.recordId, params.recordId),
          dreamerVisibility.insight(params.viewer),
        ),
      )
      .orderBy(asc(insights.createdAt), asc(insights.id));
    const byEntry = new Map<string, { id: string; what: string }>();
    for (const { entryId, ...insight } of rows) {
      if (!byEntry.has(entryId)) byEntry.set(entryId, insight);
    }
    return byEntry;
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

type InsightCounts = {
  taskCount: number;
  problemCount: number;
  sessionsN: number;
  sessionsM: number | null;
  proposalCount: number;
  peopleCount: number;
};

function insightColumns() {
  const table = schema.dreamerInsightsTable;
  return {
    id: table.id,
    what: table.what,
    /** The one repo its entries come from, if they all come from one. */
    repo: insightRepo(),
    team: insightTeam(),
    createdRunId: table.createdRunId,
    updatedRunId: table.updatedRunId,
    createdAt: table.createdAt,
    updatedAt: table.updatedAt,
  };
}
