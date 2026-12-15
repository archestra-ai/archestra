import { desc, eq, inArray, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import type {
  A2AMessage,
  InsertA2AMessage,
  InsertA2AMessageWithId,
} from "@/types";

export class A2AMessageIdExistsError extends Error {
  constructor() {
    super("A message with the given ID already exists");
    this.name = "A2AMessageIdExistsError";
  }
}

/** Whether a failed insert lost to an existing `a2a_message` row with the same id. */
export function isA2AMessageIdConflict(error: unknown): boolean {
  const err = error as {
    cause?: { code?: string; constraint?: string };
  };
  return (
    err.cause?.code === "23505" && err.cause?.constraint === "a2a_message_pkey"
  );
}

class A2AMessageModel {
  private static async touchContext(contextId: string): Promise<void> {
    await db
      .update(schema.a2aContextsTable)
      .set({ updatedAt: new Date() })
      .where(eq(schema.a2aContextsTable.id, contextId));
  }

  static async createWithId(data: InsertA2AMessageWithId): Promise<A2AMessage> {
    try {
      const [message] = await db
        .insert(schema.a2aMessagesTable)
        .values(data)
        .returning();

      await A2AMessageModel.touchContext(data.contextId);

      return message;
    } catch (error) {
      if (isA2AMessageIdConflict(error)) {
        throw new A2AMessageIdExistsError();
      }
      throw error;
    }
  }

  static async create(data: InsertA2AMessage): Promise<A2AMessage> {
    const [message] = await db
      .insert(schema.a2aMessagesTable)
      .values(data)
      .returning();

    await A2AMessageModel.touchContext(data.contextId);

    return message;
  }

  static async bulkCreate(messages: InsertA2AMessage[]): Promise<void> {
    if (messages.length === 0) {
      return;
    }

    await db.insert(schema.a2aMessagesTable).values(messages);

    // Update context's updatedAt for all affected contexts
    const uniqueContextIds = [...new Set(messages.map((m) => m.contextId))];
    await Promise.all(
      uniqueContextIds.map((id) => A2AMessageModel.touchContext(id)),
    );
  }

  static async updateContent(id: string, content: unknown): Promise<void> {
    await db
      .update(schema.a2aMessagesTable)
      .set({ content, updatedAt: new Date() })
      .where(eq(schema.a2aMessagesTable.id, id));
  }

  static async updateContentAndParts(
    id: string,
    content: unknown,
    parts: unknown[],
  ): Promise<void> {
    await db
      .update(schema.a2aMessagesTable)
      .set({ content, parts, updatedAt: new Date() })
      .where(eq(schema.a2aMessagesTable.id, id));
  }

  /**
   * Attach a context-level message to a task after the fact. Used when the
   * user turn was persisted before execution (stateful pre-persist) and the
   * run then created an approval task — the triggering message belongs to
   * that task's history.
   */
  static async assignTask(
    id: string,
    taskId: string,
  ): Promise<A2AMessage | null> {
    const [updated] = await db
      .update(schema.a2aMessagesTable)
      .set({ taskId, updatedAt: new Date() })
      .where(eq(schema.a2aMessagesTable.id, id))
      .returning();

    return updated ?? null;
  }

  static async findById(id: string): Promise<A2AMessage | null> {
    const [message] = await db
      .select()
      .from(schema.a2aMessagesTable)
      .where(eq(schema.a2aMessagesTable.id, id))
      .limit(1);

    return message ?? null;
  }

  static async findLastByContextId(
    contextId: string,
  ): Promise<A2AMessage | null> {
    const [message] = await db
      .select()
      .from(schema.a2aMessagesTable)
      .where(eq(schema.a2aMessagesTable.contextId, contextId))
      .orderBy(desc(schema.a2aMessagesTable.createdAt))
      .limit(1);

    return message ?? null;
  }

  static async findLastByTaskId(taskId: string): Promise<A2AMessage | null> {
    const [message] = await db
      .select()
      .from(schema.a2aMessagesTable)
      .where(eq(schema.a2aMessagesTable.taskId, taskId))
      .orderBy(desc(schema.a2aMessagesTable.createdAt))
      .limit(1);

    return message ?? null;
  }

  static async findByContextId(contextId: string): Promise<A2AMessage[]> {
    const messages = await db
      .select()
      .from(schema.a2aMessagesTable)
      .where(eq(schema.a2aMessagesTable.contextId, contextId))
      .orderBy(schema.a2aMessagesTable.createdAt);

    return messages;
  }

  static async findByTaskId(taskId: string): Promise<A2AMessage[]> {
    const messages = await db
      .select()
      .from(schema.a2aMessagesTable)
      .where(eq(schema.a2aMessagesTable.taskId, taskId))
      .orderBy(schema.a2aMessagesTable.createdAt);

    return messages;
  }

  /** Batch variant of findByTaskId (N+1 prevention for task listings). */
  static async findByTaskIds(
    taskIds: string[],
  ): Promise<Map<string, A2AMessage[]>> {
    if (taskIds.length === 0) {
      return new Map();
    }
    const messages = await db
      .select()
      .from(schema.a2aMessagesTable)
      .where(inArray(schema.a2aMessagesTable.taskId, taskIds))
      .orderBy(schema.a2aMessagesTable.createdAt);

    const byTask = new Map<string, A2AMessage[]>();
    for (const message of messages) {
      if (!message.taskId) continue;
      const list = byTask.get(message.taskId) ?? [];
      list.push(message);
      byTask.set(message.taskId, list);
    }
    return byTask;
  }

  /**
   * Fetch only the first user-message parts needed to label task listings.
   *
   * The full-message batch above is intentionally kept for A2A transcript
   * consumers. Listings must not use it: agent replies can contain multi-MB
   * execution transcripts in both `parts` and `content`, while a listing only
   * needs the first user prompt.
   */
  static async findFirstUserPartsByTaskIds(
    taskIds: string[],
  ): Promise<Map<string, unknown[]>> {
    if (taskIds.length === 0) {
      return new Map();
    }

    // Probe the task/created-at index and stop at the first user message for
    // each task. DISTINCT ON visits and sorts all matching rows first, even
    // though the listing only consumes one of them.
    const rows = await db.execute<{ task_id: string; parts: unknown[] }>(sql`
      SELECT first_message.task_id, first_message.parts
      FROM unnest(${sql.param([...new Set(taskIds)])}::uuid[]) AS requested(task_id)
      CROSS JOIN LATERAL (
        SELECT message.task_id, message.parts
        FROM a2a_message message
        WHERE message.task_id = requested.task_id AND message.role = 'ROLE_USER'
        ORDER BY message.created_at, message.id
        LIMIT 1
      ) first_message
    `);
    return new Map(rows.rows.map((row) => [row.task_id, row.parts]));
  }

  static async delete(id: string): Promise<void> {
    await db
      .delete(schema.a2aMessagesTable)
      .where(eq(schema.a2aMessagesTable.id, id));
  }

  static async getTotalCount(): Promise<number> {
    const [{ count }] = await db
      .select({ count: sql<number>`count(${schema.a2aMessagesTable.id})` })
      .from(schema.a2aMessagesTable);

    return Number(count);
  }
}

export default A2AMessageModel;
