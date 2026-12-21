import type {
  NocturneApplyState,
  NocturneChangeKind,
  NocturneProposalBody,
  NocturneSinkId,
} from "@archestra/shared/nocturne";
import { and, eq, inArray, lt, or, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import type { NocturnePieceRef } from "@/types/nocturne";
import {
  proposalCanonicalRepo,
  proposalCitesOnly,
  proposalPieces,
  proposalRecordIds,
} from "./nocturne-visibility";

type ApplyRow = typeof schema.nocturneAppliesTable.$inferSelect;

/** Each proposal's apply by a Sink: one row per proposal. */
class NocturneApplyModel {
  /**
   * Take the proposal for an apply: a new row, or the row of a failed apply,
   * or of one that stopped inside its Sink (running, with no link, not
   * touched since `staleBefore`). When another apply holds it (running or
   * done: a second click must not apply it twice), that apply as it is now.
   */
  static async claimOrCurrent(params: {
    organizationId: string;
    proposalId: string;
    sink: NocturneSinkId;
    userId: string;
    staleBefore: Date;
  }): Promise<NocturneApplyClaim> {
    const table = schema.nocturneAppliesTable;
    const [claimed] = await db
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
    if (claimed) return { claimed: true, apply: claimed };
    const current = await NocturneApplyModel.findForProposal(params);
    if (!current) throw new Error(`No apply of proposal ${params.proposalId}`);
    return { claimed: false, apply: current };
  }

  /**
   * Ask for the undo of a done apply on the person's computer. Null when the
   * apply is not done there: none, still running, failed, or being undone.
   */
  static async requestUndo(params: {
    organizationId: string;
    proposalId: string;
    sink: NocturneSinkId;
  }): Promise<ApplyRow | null> {
    const table = schema.nocturneAppliesTable;
    const [row] = await db
      .update(table)
      .set({ state: "undoing", error: null, updatedAt: new Date() })
      .where(
        and(
          eq(table.organizationId, params.organizationId),
          eq(table.proposalId, params.proposalId),
          eq(table.sink, params.sink),
          eq(table.state, "done"),
        ),
      )
      .returning();
    return row ?? null;
  }

  /** The undo of the apply worked: the proposal is not applied anymore. */
  static async removeUndone(id: string): Promise<void> {
    const table = schema.nocturneAppliesTable;
    await db
      .delete(table)
      .where(and(eq(table.id, id), eq(table.state, "undoing")));
  }

  /**
   * Keep how the person's computer applied the proposal, in one write that
   * never replaces a done or undoing apply: two reports of one apply race,
   * and a late failure must not reopen an applied change. Such an apply is
   * returned as it is.
   */
  static async saveDeviceResult(params: {
    organizationId: string;
    proposalId: string;
    sink: NocturneSinkId;
    userId: string;
    result: { state: "done" } | { state: "failed"; error: string };
  }): Promise<ApplyRow> {
    const table = schema.nocturneAppliesTable;
    const fields = {
      sink: params.sink,
      state: params.result.state,
      url: null,
      error: params.result.state === "failed" ? params.result.error : null,
      // When the change landed: `updatedAt` moves on a failed undo too.
      ref:
        params.result.state === "done"
          ? { appliedAt: new Date().toISOString() }
          : null,
      userId: params.userId,
    };
    const [saved] = await db
      .insert(table)
      .values({
        ...fields,
        organizationId: params.organizationId,
        proposalId: params.proposalId,
      })
      .onConflictDoUpdate({
        target: table.proposalId,
        set: { ...fields, updatedAt: new Date() },
        setWhere: inArray(table.state, ["running", "failed"]),
      })
      .returning();
    if (saved) return saved;
    const current = await NocturneApplyModel.findForProposal(params);
    if (!current) throw new Error(`No apply of proposal ${params.proposalId}`);
    return current;
  }

  /**
   * Take the done applies among `ids` that were not touched since
   * `staleBefore`, to check where they are: each is taken once per interval,
   * by one request.
   */
  static async claimChecks(params: {
    ids: string[];
    staleBefore: Date;
  }): Promise<ApplyRow[]> {
    if (params.ids.length === 0) return [];
    const table = schema.nocturneAppliesTable;
    return db
      .update(table)
      .set({ updatedAt: new Date() })
      .where(
        and(
          inArray(table.id, params.ids),
          eq(table.state, "done"),
          lt(table.updatedAt, params.staleBefore),
        ),
      )
      .returning();
  }

  /** Save where the apply is, as its Sink said. */
  static async update(params: {
    id: string;
    state: NocturneApplyState;
    url: string | null;
    error: string | null;
    ref: Record<string, unknown> | null;
  }): Promise<ApplyRow> {
    const { id, ...fields } = params;
    const table = schema.nocturneAppliesTable;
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
    const [row] = await NocturneApplyModel.findForProposals({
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
    const table = schema.nocturneAppliesTable;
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

  /**
   * The done applies of one scope's own proposals: a
   * repository's team proposals whose live citations bind to it, opened as
   * pull requests; or a person's personal proposals whose live citations are
   * all theirs, applied on their computer. Nothing of another scope: a
   * repository's list never holds a person's own change.
   */
  static async findDoneOfScope(params: {
    organizationId: string;
    scope: { repo: string } | { owner: string };
    /** Only the applies of these proposals, when given. */
    proposalIds?: string[];
  }): Promise<ApplyRow[]> {
    const applies = schema.nocturneAppliesTable;
    const proposals = schema.nocturneProposalsTable;
    const ofScope =
      "repo" in params.scope
        ? and(
            eq(proposals.scope, "team"),
            eq(applies.sink, "pull_request"),
            sql`${proposalCanonicalRepo()} = ${params.scope.repo}`,
          )
        : and(
            eq(proposals.scope, "personal"),
            eq(applies.sink, "archestra_cli"),
            // Applied on this person's computer, not only cited by them now.
            eq(applies.userId, params.scope.owner),
            proposalCitesOnly(params.scope.owner),
          );
    if (params.proposalIds?.length === 0) return [];
    const rows = await db
      .select({ apply: applies })
      .from(applies)
      .innerJoin(proposals, eq(proposals.id, applies.proposalId))
      .where(
        and(
          eq(applies.organizationId, params.organizationId),
          eq(proposals.organizationId, params.organizationId),
          eq(applies.state, "done"),
          params.proposalIds
            ? inArray(applies.proposalId, params.proposalIds)
            : undefined,
          ofScope,
        ),
      );
    return rows.map((row) => row.apply);
  }

  /**
   * What each of the proposals says and rests on, for a scope's landed
   * proposals once they are chosen: the aggregates are read for these alone.
   */
  static async findLandedBasis(params: {
    organizationId: string;
    proposalIds: string[];
  }): Promise<
    Array<{
      proposalId: string;
      changeKind: NocturneChangeKind;
      body: NocturneProposalBody;
      /** The records the proposal rests on (`proposalRecordIds`). */
      recordIds: string[];
      /** Its live citations' pieces, of which a superseded cut has no record. */
      pieces: NocturnePieceRef[];
    }>
  > {
    if (params.proposalIds.length === 0) return [];
    const proposals = schema.nocturneProposalsTable;
    return db
      .select({
        proposalId: proposals.id,
        changeKind: proposals.changeKind,
        body: proposals.body,
        recordIds: proposalRecordIds(),
        pieces: proposalPieces(),
      })
      .from(proposals)
      .where(
        and(
          eq(proposals.organizationId, params.organizationId),
          inArray(proposals.id, params.proposalIds),
        ),
      );
  }
}

export default NocturneApplyModel;

export type { ApplyRow as NocturneApplyRow };

/** Whether this call took the proposal for its apply, and that apply. */
type NocturneApplyClaim = { claimed: boolean; apply: ApplyRow };
