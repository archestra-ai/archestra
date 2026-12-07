import {
  and,
  asc,
  count,
  desc,
  eq,
  gt,
  inArray,
  isNull,
  lt,
  max,
  ne,
  or,
  sql,
} from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import db, { schema } from "@/database";

/**
 * Thrown inside the append transaction to roll it back when the files named
 * cannot be attached: not in the room, not the poster's, or already attached.
 */
export class RoomFilesNotAttachableError extends Error {
  constructor() {
    super("Room files cannot be attached");
  }
}

/** Rolls the append transaction back when the request id was already used. */
class DuplicateRequestError extends Error {}

class RoomMessageModel {
  /**
   * Append a message: allocate its seq from the room row, insert it, close
   * the asks its thread reply answers, and attach its files, in one
   * transaction. The room row lock makes the commits of one room serial, so a
   * reader never sees seq N+1 before N.
   *
   * Null (and nothing written, no seq used) when the poster already used this
   * request id in the room.
   */
  static async append(params: {
    roomId: string;
    userId: string;
    senderLabel: string;
    body: string;
    replyToSeq: number | null;
    clientRequestId: string;
    askUserId: string | null;
    fileIds: string[];
  }): Promise<{ seq: number } | null> {
    const { fileIds, ...message } = params;
    try {
      return await db.transaction(async (tx) => {
        const [allocated] = await tx
          .update(schema.roomsTable)
          .set({
            nextMessageSeq: sql`${schema.roomsTable.nextMessageSeq} + 1`,
          })
          .where(eq(schema.roomsTable.id, params.roomId))
          .returning({ next: schema.roomsTable.nextMessageSeq });
        const seq = allocated.next - 1;

        const [inserted] = await tx
          .insert(schema.roomMessagesTable)
          .values({ ...message, seq })
          .onConflictDoNothing({
            target: [
              schema.roomMessagesTable.roomId,
              schema.roomMessagesTable.userId,
              schema.roomMessagesTable.clientRequestId,
            ],
          })
          .returning({ id: schema.roomMessagesTable.id });
        if (!inserted) throw new DuplicateRequestError();

        // A reply answers what its thread asked of the poster: the message
        // replied to, and the other replies to it.
        if (params.replyToSeq !== null) {
          await tx
            .update(schema.roomMessagesTable)
            .set({ askClosedAt: new Date() })
            .where(
              and(
                eq(schema.roomMessagesTable.roomId, params.roomId),
                eq(schema.roomMessagesTable.askUserId, params.userId),
                isNull(schema.roomMessagesTable.askClosedAt),
                ne(schema.roomMessagesTable.id, inserted.id),
                or(
                  eq(schema.roomMessagesTable.seq, params.replyToSeq),
                  eq(schema.roomMessagesTable.replyToSeq, params.replyToSeq),
                ),
              ),
            );
        }

        if (fileIds.length > 0) {
          const attached = await tx
            .update(schema.roomFilesTable)
            .set({ messageId: inserted.id })
            .where(
              and(
                inArray(schema.roomFilesTable.id, fileIds),
                eq(schema.roomFilesTable.roomId, params.roomId),
                eq(schema.roomFilesTable.uploadedBy, params.userId),
                isNull(schema.roomFilesTable.messageId),
              ),
            )
            .returning({ id: schema.roomFilesTable.id });
          if (attached.length !== fileIds.length) {
            throw new RoomFilesNotAttachableError();
          }
        }

        return { seq };
      });
    } catch (error) {
      if (error instanceof DuplicateRequestError) return null;
      throw error;
    }
  }

  /** Close the ask of a message, if it is open and addressed to this user. */
  static async closeAsk(params: {
    roomId: string;
    seq: number;
    userId: string;
  }): Promise<void> {
    await db
      .update(schema.roomMessagesTable)
      .set({ askClosedAt: new Date() })
      .where(
        and(
          eq(schema.roomMessagesTable.roomId, params.roomId),
          eq(schema.roomMessagesTable.seq, params.seq),
          eq(schema.roomMessagesTable.askUserId, params.userId),
          isNull(schema.roomMessagesTable.askClosedAt),
        ),
      );
  }

  static async findBySeq(params: { roomId: string; seq: number }) {
    const [message] = await selectMessages().where(
      and(
        eq(schema.roomMessagesTable.roomId, params.roomId),
        eq(schema.roomMessagesTable.seq, params.seq),
      ),
    );
    return message;
  }

  static async findByClientRequestId(params: {
    roomId: string;
    userId: string;
    clientRequestId: string;
  }) {
    const [message] = await selectMessages().where(
      and(
        eq(schema.roomMessagesTable.roomId, params.roomId),
        eq(schema.roomMessagesTable.userId, params.userId),
        eq(schema.roomMessagesTable.clientRequestId, params.clientRequestId),
      ),
    );
    return message;
  }

  /**
   * The room's messages after a seq, oldest first. With `thread`, only the
   * message that starts that thread and the replies to it.
   */
  static async findAfter(params: {
    roomId: string;
    after: number;
    limit: number;
    thread?: number;
  }) {
    return selectMessages()
      .where(
        and(
          eq(schema.roomMessagesTable.roomId, params.roomId),
          gt(schema.roomMessagesTable.seq, params.after),
          params.thread === undefined
            ? undefined
            : or(
                eq(schema.roomMessagesTable.seq, params.thread),
                eq(schema.roomMessagesTable.replyToSeq, params.thread),
              ),
        ),
      )
      .orderBy(asc(schema.roomMessagesTable.seq))
      .limit(params.limit);
  }

  /**
   * The room's threads, the one with the newest message first: for each, the
   * seq of the message that starts it, how many replies it has, and the seq
   * of its last message. With `before`, only threads whose last message is
   * before that seq.
   */
  static async findThreads(params: {
    roomId: string;
    before?: number;
    limit: number;
  }) {
    const start = sql<number>`coalesce(${schema.roomMessagesTable.replyToSeq}, ${schema.roomMessagesTable.seq})`;
    const lastSeq = max(schema.roomMessagesTable.seq);
    return db
      .select({
        start,
        replies: count(schema.roomMessagesTable.replyToSeq),
        lastSeq: sql<number>`${lastSeq}`,
      })
      .from(schema.roomMessagesTable)
      .where(eq(schema.roomMessagesTable.roomId, params.roomId))
      .groupBy(start)
      .having(
        params.before === undefined ? undefined : lt(lastSeq, params.before),
      )
      .orderBy(desc(lastSeq))
      .limit(params.limit);
  }

  static async findBySeqs(params: { roomId: string; seqs: number[] }) {
    if (params.seqs.length === 0) return [];
    return selectMessages().where(
      and(
        eq(schema.roomMessagesTable.roomId, params.roomId),
        inArray(schema.roomMessagesTable.seq, params.seqs),
      ),
    );
  }

  /**
   * The messages still waiting for this user, in the organization's rooms the
   * user is a member of: oldest first, at most `limit`.
   */
  static async findOpenAsksFor(params: {
    organizationId: string;
    userId: string;
    limit: number;
  }) {
    return selectMessages()
      .innerJoin(
        schema.roomMembersTable,
        and(
          eq(schema.roomMembersTable.roomId, schema.roomMessagesTable.roomId),
          eq(schema.roomMembersTable.userId, params.userId),
        ),
      )
      .where(
        and(
          eq(schema.roomsTable.organizationId, params.organizationId),
          eq(schema.roomMessagesTable.askUserId, params.userId),
          isNull(schema.roomMessagesTable.askClosedAt),
        ),
      )
      .orderBy(
        asc(schema.roomMessagesTable.createdAt),
        asc(schema.roomMessagesTable.seq),
      )
      .limit(params.limit);
  }
}

export default RoomMessageModel;

// === internal ===

const askedUsersTable = alias(schema.usersTable, "asked_user");

/**
 * A message with its room and the names of its sender and of the member it
 * waits for.
 */
function selectMessages() {
  return db
    .select({
      id: schema.roomMessagesTable.id,
      roomId: schema.roomMessagesTable.roomId,
      roomName: schema.roomsTable.name,
      seq: schema.roomMessagesTable.seq,
      userName: schema.usersTable.name,
      senderLabel: schema.roomMessagesTable.senderLabel,
      body: schema.roomMessagesTable.body,
      replyToSeq: schema.roomMessagesTable.replyToSeq,
      askUserId: schema.roomMessagesTable.askUserId,
      askUserName: askedUsersTable.name,
      askClosedAt: schema.roomMessagesTable.askClosedAt,
      createdAt: schema.roomMessagesTable.createdAt,
    })
    .from(schema.roomMessagesTable)
    .innerJoin(
      schema.roomsTable,
      eq(schema.roomsTable.id, schema.roomMessagesTable.roomId),
    )
    .innerJoin(
      schema.usersTable,
      eq(schema.usersTable.id, schema.roomMessagesTable.userId),
    )
    .leftJoin(
      askedUsersTable,
      eq(askedUsersTable.id, schema.roomMessagesTable.askUserId),
    )
    .$dynamic();
}
