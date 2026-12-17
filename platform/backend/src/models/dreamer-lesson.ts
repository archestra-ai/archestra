import { and, asc, desc, eq, inArray, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import { qualified } from "./dreamer-visibility";

/**
 * Lessons are read inside a proposal, which decides who sees them (see
 * `dreamerVisibility.proposal`), or inside an insight the viewer may see.
 */
class DreamerLessonModel {
  /** Lessons of a proposal the viewer already may see: they come with it. */
  static async findByIds(params: { organizationId: string; ids: string[] }) {
    if (params.ids.length === 0) return [];
    return db
      .select(lessonColumns())
      .from(schema.dreamerLessonsTable)
      .where(
        and(
          inArray(schema.dreamerLessonsTable.id, params.ids),
          eq(schema.dreamerLessonsTable.organizationId, params.organizationId),
        ),
      )
      .orderBy(
        asc(schema.dreamerLessonsTable.createdAt),
        asc(schema.dreamerLessonsTable.id),
      );
  }

  /**
   * The newest lesson of an insight the viewer already may see: what the
   * last run that curated it made of it, a change or why none.
   */
  static async findNewestOfInsight(params: {
    organizationId: string;
    insightId: string;
  }) {
    const table = schema.dreamerLessonsTable;
    const links = schema.dreamerLessonInsightsTable;
    const [row] = await db
      .select({
        changeKind: table.changeKind,
        whyNone: table.whyNone,
        whyNoneCategory: table.whyNoneCategory,
      })
      .from(table)
      .innerJoin(links, eq(links.lessonId, table.id))
      .where(
        and(
          eq(links.insightId, params.insightId),
          eq(table.organizationId, params.organizationId),
        ),
      )
      .orderBy(desc(table.createdAt), desc(table.id))
      .limit(1);
    return row ?? null;
  }

  /** Which entries of which records the lessons cite directly. */
  static async findEntryRefs(lessonIds: string[]) {
    if (lessonIds.length === 0) return [];
    const table = schema.dreamerLessonEntriesTable;
    return db
      .select({
        lessonId: table.lessonId,
        recordId: table.recordId,
        entryId: table.entryId,
      })
      .from(table)
      .where(inArray(table.lessonId, lessonIds))
      .orderBy(asc(table.createdAt), asc(table.recordId), asc(table.entryId));
  }
}

export default DreamerLessonModel;

// === internal ===

function lessonColumns() {
  const table = schema.dreamerLessonsTable;
  return {
    id: table.id,
    runId: table.runId,
    text: table.text,
    changeKind: table.changeKind,
    skill: table.skill,
    scope: table.scope,
    whyNone: table.whyNone,
    whyNoneCategory: table.whyNoneCategory,
    insightIds: sql<string[]>`coalesce((
      select json_agg(li.insight_id order by li.insight_id)
      from ${schema.dreamerLessonInsightsTable} li
      where li.lesson_id = ${qualified(table.id)}
    ), '[]'::json)`,
  };
}
