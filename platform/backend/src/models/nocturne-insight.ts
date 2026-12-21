import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import {
  type NocturneOwnerFilter,
  type NocturneViewer,
  nocturneVisibility,
  insightPeopleCount,
  insightRepo,
  insightTeam,
  qualified,
} from "./nocturne-visibility";

class NocturneInsightModel {
  /**
   * The insights the viewer may see. With a run, those the run touched: it
   * made the insight, changed it last, or added an entry to it.
   */
  static async findAll(params: {
    viewer: NocturneViewer;
    runId?: string;
    owner?: NocturneOwnerFilter;
  }) {
    const table = schema.nocturneInsightsTable;
    return db
      .select(insightColumns())
      .from(table)
      .where(
        and(
          nocturneVisibility.insight(params.viewer),
          nocturneVisibility.insightOwner(params.viewer, params.owner),
          params.runId === undefined
            ? undefined
            : or(
                eq(table.createdRunId, params.runId),
                eq(table.updatedRunId, params.runId),
                sql`exists (
                  select 1 from ${schema.nocturneInsightEntriesTable} rie
                  where rie.insight_id = ${qualified(table.id)}
                    and rie.added_run_id = ${params.runId}
                )`,
              ),
        ),
      )
      .orderBy(asc(table.createdAt), asc(table.id));
  }

  /** The insight, when the viewer may see it. */
  static async findById(params: { viewer: NocturneViewer; id: string }) {
    const [insight] = await db
      .select(insightColumns())
      .from(schema.nocturneInsightsTable)
      .where(
        and(
          eq(schema.nocturneInsightsTable.id, params.id),
          nocturneVisibility.insight(params.viewer),
        ),
      )
      .limit(1);
    return insight ?? null;
  }

  /** The insights of the organization with these ids. */
  static async findByIds(params: { organizationId: string; ids: string[] }) {
    if (params.ids.length === 0) return [];
    return db
      .select(insightColumns())
      .from(schema.nocturneInsightsTable)
      .where(
        and(
          inArray(schema.nocturneInsightsTable.id, params.ids),
          eq(
            schema.nocturneInsightsTable.organizationId,
            params.organizationId,
          ),
        ),
      )
      .orderBy(
        asc(schema.nocturneInsightsTable.createdAt),
        asc(schema.nocturneInsightsTable.id),
      );
  }

  /**
   * What the insights list shows of each insight: its tasks, problems and
   * sessions (as on the insight's page), the proposals made from it, the
   * sessions the run that last changed it went through, and the people its
   * entries come from.
   */
  static async findCounts(params: {
    viewer: NocturneViewer;
    ids: string[];
  }): Promise<Map<string, InsightCounts>> {
    const { viewer, ids } = params;
    const counts = new Map<string, InsightCounts>(
      ids.map((id) => [
        id,
        {
          taskCount: 0,
          problemCount: 0,
          sessions: 0,
          pieces: 0,
          corpusPieces: null,
          proposalCount: 0,
          peopleCount: 0,
        },
      ]),
    );
    if (ids.length === 0) return counts;

    const entries = schema.nocturneInsightEntriesTable;
    const records = schema.nocturneRecordsTable;
    const proposalInsights = schema.nocturneProposalInsightsTable;
    const proposals = schema.nocturneProposalsTable;
    const insightsTable = schema.nocturneInsightsTable;
    // An entry counts while its record still has it: a record sent again may
    // name its entries differently, and the insight's page drops such refs.
    const isTask = sql`${records.tasks} @> jsonb_build_array(jsonb_build_object('id', ${entries.entryId}))`;
    const isProblem = sql`${records.problems} @> jsonb_build_array(jsonb_build_object('id', ${entries.entryId}))`;
    // A piece's session, as the core's `evidence::base_session` reads it:
    // one trailing `-c<digits>` (a cut at a compaction) left out.
    const session = sql`(${records.userId}, regexp_replace(${records.sessionId}, '-c[0-9]+$', ''))`;

    const [entryRows, proposalRows, runRows, peopleRows] = await Promise.all([
      db
        .select({
          insightId: entries.insightId,
          taskCount: sql<number>`count(*) filter (where ${isTask})`.mapWith(
            Number,
          ),
          problemCount:
            sql<number>`count(*) filter (where ${isProblem})`.mapWith(Number),
          sessions:
            sql<number>`count(distinct ${session}) filter (where ${isTask} or ${isProblem})`.mapWith(
              Number,
            ),
          pieces:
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
          ),
        )
        .groupBy(entries.insightId),
      db
        .select({
          insightId: proposalInsights.insightId,
          proposalCount: sql<number>`count(distinct ${proposals.id})`.mapWith(
            Number,
          ),
        })
        .from(proposalInsights)
        .innerJoin(proposals, eq(proposals.id, proposalInsights.proposalId))
        .where(
          and(
            inArray(proposalInsights.insightId, ids),
            nocturneVisibility.proposal(viewer),
          ),
        )
        .groupBy(proposalInsights.insightId),
      db
        .select({
          insightId: insightsTable.id,
          corpusPieces: sql<number | null>`max(${proposals.sessionsM})`,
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
      item.sessions = row.sessions;
      item.pieces = row.pieces;
    }
    for (const row of proposalRows) {
      const item = counts.get(row.insightId);
      if (item) item.proposalCount = row.proposalCount;
    }
    for (const row of runRows) {
      const item = counts.get(row.insightId);
      if (item)
        item.corpusPieces =
          row.corpusPieces === null ? null : Number(row.corpusPieces);
    }
    for (const row of peopleRows) {
      const item = counts.get(row.insightId);
      if (item) item.peopleCount = row.peopleCount;
    }
    return counts;
  }

  /** The insight each entry of the record is in: the oldest when several. */
  static async findForRecordEntries(params: {
    viewer: NocturneViewer;
    recordId: string;
  }): Promise<Map<string, { id: string; what: string }>> {
    const entries = schema.nocturneInsightEntriesTable;
    const insights = schema.nocturneInsightsTable;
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
          nocturneVisibility.insight(params.viewer),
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
    const table = schema.nocturneInsightEntriesTable;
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
   * for the nocturne job, which adds to them.
   */
  static async findForJob(organizationId: string) {
    const table = schema.nocturneInsightsTable;
    const insights = await db
      .select({
        id: table.id,
        what: table.what,
        kind: table.kind,
        description: table.description,
        quotes: table.quotes,
      })
      .from(table)
      .where(eq(table.organizationId, organizationId))
      .orderBy(asc(table.createdAt), asc(table.id));
    const refs = await NocturneInsightModel.findEntryRefs(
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

export default NocturneInsightModel;

// === internal ===

type InsightCounts = {
  taskCount: number;
  problemCount: number;
  sessions: number;
  pieces: number;
  corpusPieces: number | null;
  proposalCount: number;
  peopleCount: number;
};

function insightColumns() {
  const table = schema.nocturneInsightsTable;
  return {
    id: table.id,
    what: table.what,
    kind: table.kind,
    description: table.description,
    quotes: table.quotes,
    noChange: table.noChange,
    /** The one repo its entries come from, if they all come from one. */
    repo: insightRepo(),
    team: insightTeam(),
    createdRunId: table.createdRunId,
    updatedRunId: table.updatedRunId,
    createdAt: table.createdAt,
    updatedAt: table.updatedAt,
  };
}
