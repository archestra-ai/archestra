import { and, asc, count, desc, eq, inArray, sql } from "drizzle-orm";
import db, { schema, withDbTransaction } from "@/database";
import type { DreamerRecordInput } from "@/types/dreamer";
import {
  type DreamerViewer,
  dreamerVisibility,
  qualified,
} from "./dreamer-visibility";

class DreamerRecordModel {
  /**
   * Store the caller's records. A session sent before replaces its record,
   * so one session keeps one row; counts tell new sessions from resent ones.
   * A session whose record its person deleted is not stored again.
   */
  static async upsertMany(params: {
    organizationId: string;
    userId: string;
    records: DreamerRecordInput[];
  }): Promise<{ created: number; updated: number; ignored: number }> {
    const deleted = new Set(
      (
        await db
          .select({ sessionId: schema.dreamerDeletedSessionsTable.sessionId })
          .from(schema.dreamerDeletedSessionsTable)
          .where(
            and(
              eq(
                schema.dreamerDeletedSessionsTable.organizationId,
                params.organizationId,
              ),
              eq(schema.dreamerDeletedSessionsTable.userId, params.userId),
              inArray(
                schema.dreamerDeletedSessionsTable.sessionId,
                params.records.map((record) => record.sessionId),
              ),
            ),
          )
      ).map((row) => row.sessionId),
    );
    const records = params.records.filter(
      (record) => !deleted.has(record.sessionId),
    );
    const ignored = params.records.length - records.length;
    if (records.length === 0) return { created: 0, updated: 0, ignored };
    const table = schema.dreamerRecordsTable;
    const rows = await db
      .insert(table)
      .values(
        records.map(({ skipped: _, ...record }) => ({
          ...record,
          organizationId: params.organizationId,
          userId: params.userId,
        })),
      )
      .onConflictDoUpdate({
        target: [table.organizationId, table.userId, table.sessionId],
        set: {
          repo: sql`excluded.repo`,
          project: sql`excluded.project`,
          day: sql`excluded.day`,
          title: sql`excluded.title`,
          promptsReviewed: sql`excluded.prompts_reviewed`,
          minerVersion: sql`excluded.miner_version`,
          tasks: sql`excluded.tasks`,
          problems: sql`excluded.problems`,
          updatedAt: new Date(),
        },
      })
      // xmax is 0 only on a row this statement inserted.
      .returning({ inserted: sql<boolean>`(xmax = 0)` });
    const created = rows.filter((row) => row.inserted).length;
    return { created, updated: rows.length - created, ignored };
  }

  /** A page of the records the viewer may read, newest session day first. */
  static async findPage(params: {
    viewer: DreamerViewer;
    limit: number;
    offset: number;
  }) {
    const where = dreamerVisibility.record(params.viewer);
    const [rows, [{ total }]] = await Promise.all([
      db
        .select(summaryColumns)
        .from(schema.dreamerRecordsTable)
        .innerJoin(
          schema.usersTable,
          eq(schema.usersTable.id, schema.dreamerRecordsTable.userId),
        )
        .where(where)
        .orderBy(
          desc(schema.dreamerRecordsTable.day),
          desc(schema.dreamerRecordsTable.createdAt),
          desc(schema.dreamerRecordsTable.id),
        )
        .limit(params.limit)
        .offset(params.offset),
      db
        .select({ total: count() })
        .from(schema.dreamerRecordsTable)
        .where(where),
    ]);
    return { rows, total };
  }

  /** The record, with its tasks and problems, when the viewer may read it. */
  static async findById(params: { viewer: DreamerViewer; id: string }) {
    const [record] = await db
      .select(fullColumns)
      .from(schema.dreamerRecordsTable)
      .innerJoin(
        schema.usersTable,
        eq(schema.usersTable.id, schema.dreamerRecordsTable.userId),
      )
      .where(
        and(
          eq(schema.dreamerRecordsTable.id, params.id),
          dreamerVisibility.record(params.viewer),
        ),
      )
      .limit(1);
    return record ?? null;
  }

  /**
   * Delete the person's own record, and keep its session from being stored
   * again. Its tasks and problems leave every insight and lesson (the link
   * rows cascade); an insight or lesson left with no entries is deleted, and
   * so is a proposal left with no lessons, with their labels. Items that keep
   * other entries stay as they are until the next run. False when the record
   * is not the person's.
   */
  static async deleteForOwner(params: {
    organizationId: string;
    userId: string;
    id: string;
  }): Promise<boolean> {
    return withDbTransaction(async (tx) => {
      const records = schema.dreamerRecordsTable;
      const [record] = await tx
        .select({ sessionId: records.sessionId })
        .from(records)
        .where(
          and(
            eq(records.id, params.id),
            eq(records.organizationId, params.organizationId),
            eq(records.userId, params.userId),
          ),
        );
      if (!record) return false;

      const insightEntries = schema.dreamerInsightEntriesTable;
      const lessonEntries = schema.dreamerLessonEntriesTable;
      const proposalLessons = schema.dreamerProposalLessonsTable;
      const insightIds = (
        await tx
          .selectDistinct({ id: insightEntries.insightId })
          .from(insightEntries)
          .where(eq(insightEntries.recordId, params.id))
      ).map((row) => row.id);
      const lessonIds = (
        await tx
          .selectDistinct({ id: lessonEntries.lessonId })
          .from(lessonEntries)
          .where(eq(lessonEntries.recordId, params.id))
      ).map((row) => row.id);
      const proposalIds =
        lessonIds.length === 0
          ? []
          : (
              await tx
                .selectDistinct({ id: proposalLessons.proposalId })
                .from(proposalLessons)
                .where(inArray(proposalLessons.lessonId, lessonIds))
            ).map((row) => row.id);

      await tx
        .insert(schema.dreamerDeletedSessionsTable)
        .values({
          organizationId: params.organizationId,
          userId: params.userId,
          sessionId: record.sessionId,
        })
        .onConflictDoNothing();
      await tx.delete(records).where(eq(records.id, params.id));

      const insights = schema.dreamerInsightsTable;
      const goneInsights =
        insightIds.length === 0
          ? []
          : await tx
              .delete(insights)
              .where(
                and(
                  inArray(insights.id, insightIds),
                  sql`not exists (select 1 from ${insightEntries} e where e.insight_id = ${qualified(insights.id)})`,
                ),
              )
              .returning({ id: insights.id });
      const lessons = schema.dreamerLessonsTable;
      if (lessonIds.length > 0) {
        await tx
          .delete(lessons)
          .where(
            and(
              inArray(lessons.id, lessonIds),
              sql`not exists (select 1 from ${lessonEntries} e where e.lesson_id = ${qualified(lessons.id)})`,
            ),
          );
      }
      const proposals = schema.dreamerProposalsTable;
      const goneProposals =
        proposalIds.length === 0
          ? []
          : await tx
              .delete(proposals)
              .where(
                and(
                  inArray(proposals.id, proposalIds),
                  sql`not exists (select 1 from ${proposalLessons} pl where pl.proposal_id = ${qualified(proposals.id)})`,
                ),
              )
              .returning({ id: proposals.id });

      const labels = schema.dreamerLabelsTable;
      for (const [targetType, gone] of [
        ["insight", goneInsights],
        ["proposal", goneProposals],
      ] as const) {
        if (gone.length === 0) continue;
        await tx.delete(labels).where(
          and(
            eq(labels.organizationId, params.organizationId),
            eq(labels.targetType, targetType),
            inArray(
              labels.targetId,
              gone.map((row) => row.id),
            ),
          ),
        );
      }
      return true;
    });
  }

  /**
   * The records among `ids` whose entries the viewer may see inside an item
   * of the given scope.
   */
  static async findEntrySources(params: {
    viewer: DreamerViewer;
    ids: string[];
    team: boolean;
  }) {
    if (params.ids.length === 0) return [];
    return db
      .select(fullColumns)
      .from(schema.dreamerRecordsTable)
      .innerJoin(
        schema.usersTable,
        eq(schema.usersTable.id, schema.dreamerRecordsTable.userId),
      )
      .where(
        and(
          inArray(schema.dreamerRecordsTable.id, params.ids),
          eq(
            schema.dreamerRecordsTable.organizationId,
            params.viewer.organizationId,
          ),
          dreamerVisibility.entrySource(params.viewer, { team: params.team }),
        ),
      );
  }

  /** Every record of the organization, for the dreamer job, which reads them all. */
  static async findForJob(organizationId: string) {
    const table = schema.dreamerRecordsTable;
    return db
      .select({
        id: table.id,
        userId: table.userId,
        sessionId: table.sessionId,
        repo: table.repo,
        day: table.day,
        tasks: table.tasks,
        problems: table.problems,
      })
      .from(table)
      .where(eq(table.organizationId, organizationId))
      .orderBy(asc(table.day), asc(table.sessionId), asc(table.id));
  }
}

export default DreamerRecordModel;

// === internal ===

const summaryColumns = {
  id: schema.dreamerRecordsTable.id,
  userId: schema.dreamerRecordsTable.userId,
  userName: schema.usersTable.name,
  sessionId: schema.dreamerRecordsTable.sessionId,
  repo: schema.dreamerRecordsTable.repo,
  project: schema.dreamerRecordsTable.project,
  day: schema.dreamerRecordsTable.day,
  title: schema.dreamerRecordsTable.title,
  promptsReviewed: schema.dreamerRecordsTable.promptsReviewed,
  minerVersion: schema.dreamerRecordsTable.minerVersion,
  createdAt: schema.dreamerRecordsTable.createdAt,
  updatedAt: schema.dreamerRecordsTable.updatedAt,
};

const fullColumns = {
  ...summaryColumns,
  tasks: schema.dreamerRecordsTable.tasks,
  problems: schema.dreamerRecordsTable.problems,
};
