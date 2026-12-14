import { and, asc, eq, inArray, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import {
  type DreamerViewer,
  dreamerVisibility,
  qualified,
} from "./dreamer-visibility";

class DreamerLessonModel {
  /** The lessons of the runs (or of every run) the viewer may see. */
  static async findAll(params: { viewer: DreamerViewer; runIds?: string[] }) {
    if (params.runIds?.length === 0) return [];
    return db
      .select(lessonColumns())
      .from(schema.dreamerLessonsTable)
      .where(
        and(
          dreamerVisibility.lesson(params.viewer),
          params.runIds === undefined
            ? undefined
            : inArray(schema.dreamerLessonsTable.runId, params.runIds),
        ),
      )
      .orderBy(
        asc(schema.dreamerLessonsTable.createdAt),
        asc(schema.dreamerLessonsTable.id),
      );
  }

  /** The lesson, when the viewer may see it. */
  static async findById(params: { viewer: DreamerViewer; id: string }) {
    const [lesson] = await db
      .select(lessonColumns())
      .from(schema.dreamerLessonsTable)
      .where(
        and(
          eq(schema.dreamerLessonsTable.id, params.id),
          dreamerVisibility.lesson(params.viewer),
        ),
      )
      .limit(1);
    return lesson ?? null;
  }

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
    insightIds: sql<string[]>`coalesce((
      select json_agg(li.insight_id order by li.insight_id)
      from ${schema.dreamerLessonInsightsTable} li
      where li.lesson_id = ${qualified(table.id)}
    ), '[]'::json)`,
  };
}
