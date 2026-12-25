import { and, asc, eq, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import { isUuid } from "@/utils/uuid";

/** A file an A2A task produced, as its response artifact describes it. */
export type A2ATaskDeliveredFile = {
  fileId: string;
  filename: string;
  mimeType: string;
};

/**
 * The files an A2A task's run produced, delivered as file parts of the task's
 * response artifact and downloadable by whoever may read the task.
 */
class A2ATaskFileModel {
  /**
   * Link a file a tool just wrote to the A2A task the run belongs to. A run id
   * that names no A2A task (a chat turn, a schedule run) records nothing, and
   * so does a file outside the organization of the task's agent. Repeat writes
   * of the same file (an overwrite) keep their first position.
   */
  static async recordForTask(params: {
    taskId: string;
    fileId: string;
  }): Promise<void> {
    if (!isUuid(params.taskId) || !isUuid(params.fileId)) return;
    const task = schema.a2aTasksTable;
    const agent = schema.agentsTable;
    const file = schema.filesTable;
    await db
      .insert(schema.a2aTaskFilesTable)
      .select(
        db
          .select({
            taskId: task.id,
            fileId: file.id,
            createdAt: sql<Date>`now()`.as("created_at"),
          })
          .from(task)
          .innerJoin(agent, eq(agent.id, task.agentId))
          .innerJoin(
            file,
            and(
              eq(file.id, params.fileId),
              eq(file.organizationId, agent.organizationId),
            ),
          )
          .where(eq(task.id, params.taskId)),
      )
      .onConflictDoNothing();
  }

  /** The task's files in the order the run produced them. */
  static async findDeliveredFiles(
    taskId: string,
  ): Promise<A2ATaskDeliveredFile[]> {
    const link = schema.a2aTaskFilesTable;
    const file = schema.filesTable;
    return await db
      .select({
        fileId: file.id,
        filename: file.filename,
        mimeType: file.mimeType,
      })
      .from(link)
      .innerJoin(file, eq(file.id, link.fileId))
      .where(eq(link.taskId, taskId))
      .orderBy(asc(link.createdAt), asc(file.filename));
  }

  /** Whether the task delivered this file. */
  static async isDeliveredByTask(params: {
    taskId: string;
    fileId: string;
  }): Promise<boolean> {
    if (!isUuid(params.taskId) || !isUuid(params.fileId)) return false;
    const link = schema.a2aTaskFilesTable;
    const [row] = await db
      .select({ fileId: link.fileId })
      .from(link)
      .where(
        and(eq(link.taskId, params.taskId), eq(link.fileId, params.fileId)),
      )
      .limit(1);
    return Boolean(row);
  }
}

export default A2ATaskFileModel;
