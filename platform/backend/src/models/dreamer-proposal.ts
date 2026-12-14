import { and, asc, eq, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import {
  type DreamerViewer,
  dreamerVisibility,
  qualified,
} from "./dreamer-visibility";

class DreamerProposalModel {
  /** The proposals of the run (or of every run) the viewer may see. */
  static async findAll(params: { viewer: DreamerViewer; runId?: string }) {
    return db
      .select(proposalColumns())
      .from(schema.dreamerProposalsTable)
      .where(
        and(
          dreamerVisibility.proposal(params.viewer),
          params.runId === undefined
            ? undefined
            : eq(schema.dreamerProposalsTable.runId, params.runId),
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
    lessonIds: sql<string[]>`coalesce((
      select json_agg(pl.lesson_id order by pl.lesson_id)
      from ${schema.dreamerProposalLessonsTable} pl
      where pl.proposal_id = ${qualified(table.id)}
    ), '[]'::json)`,
  };
}
