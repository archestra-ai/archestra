import { and, asc, eq, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import {
  type DreamerOwnerFilter,
  type DreamerViewer,
  dreamerVisibility,
  proposalPeopleCount,
  qualified,
} from "./dreamer-visibility";

class DreamerProposalModel {
  /**
   * The proposals of the run (or of every run) the viewer may see. With an
   * insight, those made from it: a lesson of theirs came from it.
   */
  static async findAll(params: {
    viewer: DreamerViewer;
    runId?: string;
    insightId?: string;
    owner?: DreamerOwnerFilter;
  }) {
    return db
      .select(proposalColumns())
      .from(schema.dreamerProposalsTable)
      .where(
        and(
          dreamerVisibility.proposal(params.viewer),
          dreamerVisibility.proposalOwner(params.viewer, params.owner),
          params.runId === undefined
            ? undefined
            : eq(schema.dreamerProposalsTable.runId, params.runId),
          params.insightId === undefined
            ? undefined
            : sql`exists (
                select 1 from ${schema.dreamerProposalLessonsTable} fpl
                join ${schema.dreamerLessonInsightsTable} fli on fli.lesson_id = fpl.lesson_id
                where fpl.proposal_id = ${qualified(schema.dreamerProposalsTable.id)}
                  and fli.insight_id = ${params.insightId}
              )`,
        ),
      )
      .orderBy(
        asc(schema.dreamerProposalsTable.createdAt),
        asc(schema.dreamerProposalsTable.id),
      );
  }

  /** The proposal, when the viewer may see it. */
  static async findById(params: { viewer: DreamerViewer; id: string }) {
    const [proposal] = await db
      .select(proposalColumns())
      .from(schema.dreamerProposalsTable)
      .where(
        and(
          eq(schema.dreamerProposalsTable.id, params.id),
          dreamerVisibility.proposal(params.viewer),
        ),
      )
      .limit(1);
    return proposal ?? null;
  }
}

export default DreamerProposalModel;

// === internal ===

function proposalColumns() {
  const table = schema.dreamerProposalsTable;
  return {
    id: table.id,
    runId: table.runId,
    changeKind: table.changeKind,
    scope: table.scope,
    repo: table.repo,
    target: table.target,
    body: table.body,
    sessionsN: table.sessionsN,
    sessionsM: table.sessionsM,
    peopleCount: proposalPeopleCount(),
    lessonIds: sql<string[]>`coalesce((
      select json_agg(pl.lesson_id order by pl.lesson_id)
      from ${schema.dreamerProposalLessonsTable} pl
      where pl.proposal_id = ${qualified(table.id)}
    ), '[]'::json)`,
  };
}
