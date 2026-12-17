import { and, eq, inArray, lt, or, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import type { DreamerApplyState, DreamerSinkId } from "@/types/dreamer";

type ApplyRow = typeof schema.dreamerAppliesTable.$inferSelect;

/** Each proposal's apply by a Sink: one row per proposal. */
class DreamerApplyModel {
  /**
   * Take the proposal for an apply: a new row, or the row of a failed apply,
   * or of one that stopped inside its Sink (running, with no link, not
   * touched since `staleBefore`). Null when another apply holds it: it is
   * running or done, and a second click must not apply it twice.
   */
  static async claim(params: {
    organizationId: string;
    proposalId: string;
    sink: DreamerSinkId;
    userId: string;
    staleBefore: Date;
  }): Promise<ApplyRow | null> {
    const table = schema.dreamerAppliesTable;
    const [row] = await db
      .insert(table)
      .values({
        organizationId: params.organizationId,
        proposalId: params.proposalId,
        sink: params.sink,
        state: "running",
        userId: params.userId,
      })
      .onConflictDoUpdate({
        target: table.proposalId,
        set: {
          sink: params.sink,
          state: "running",
          url: null,
          error: null,
          ref: null,
          userId: params.userId,
          updatedAt: new Date(),
        },
        setWhere: or(
          eq(table.state, "failed"),
          and(
            eq(table.state, "running"),
            sql`${table.url} is null`,
            lt(table.updatedAt, params.staleBefore),
          ),
        ),
      })
      .returning();
    return row ?? null;
  }

  /** Save where the apply is, as its Sink said. */
  static async update(params: {
    id: string;
    state: DreamerApplyState;
    url: string | null;
    error: string | null;
    ref: Record<string, unknown> | null;
  }): Promise<ApplyRow> {
    const { id, ...fields } = params;
    const table = schema.dreamerAppliesTable;
    const [row] = await db
      .update(table)
      .set({ ...fields, updatedAt: new Date() })
      .where(eq(table.id, id))
      .returning();
    return row;
  }

  static async findForProposal(params: {
    organizationId: string;
    proposalId: string;
  }): Promise<ApplyRow | null> {
    const [row] = await DreamerApplyModel.findForProposals({
      organizationId: params.organizationId,
      proposalIds: [params.proposalId],
    });
    return row ?? null;
  }

  static async findForProposals(params: {
    organizationId: string;
    proposalIds: string[];
  }): Promise<ApplyRow[]> {
    if (params.proposalIds.length === 0) return [];
    const table = schema.dreamerAppliesTable;
    return db
      .select()
      .from(table)
      .where(
        and(
          eq(table.organizationId, params.organizationId),
          inArray(table.proposalId, params.proposalIds),
        ),
      );
  }
}

export default DreamerApplyModel;

export type { ApplyRow as DreamerApplyRow };
