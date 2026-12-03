import { and, asc, eq } from "drizzle-orm";
import db, { schema } from "@/database";

class RoomModel {
  /**
   * Create a room with its creator as the first member. Null when the
   * organization already has a room of that name.
   */
  static async create(params: {
    organizationId: string;
    name: string;
    createdBy: string;
    inviteCode: string;
    topic?: string;
    intro?: string;
    remindEvery?: number;
  }) {
    return db.transaction(async (tx) => {
      const [room] = await tx
        .insert(schema.roomsTable)
        .values(params)
        .onConflictDoNothing({
          target: [schema.roomsTable.organizationId, schema.roomsTable.name],
        })
        .returning(roomColumns);
      if (!room) return null;

      await tx
        .insert(schema.roomMembersTable)
        .values({ roomId: room.id, userId: params.createdBy });
      return room;
    });
  }

  /** Change what the room says about itself. */
  static async update(
    id: string,
    changes: { topic?: string; intro?: string; remindEvery?: number },
  ) {
    const [room] = await db
      .update(schema.roomsTable)
      .set(changes)
      .where(eq(schema.roomsTable.id, id))
      .returning(roomColumns);
    return room;
  }

  /**
   * The room, when it is in the organization and the user is a member of it.
   * One query for all three conditions, so a caller cannot tell a missing
   * room from one they may not see.
   */
  static async findForMember(params: {
    roomId: string;
    organizationId: string;
    userId: string;
  }) {
    const [room] = await db
      .select({
        ...roomColumns,
        nextMessageSeq: schema.roomsTable.nextMessageSeq,
      })
      .from(schema.roomsTable)
      .innerJoin(
        schema.roomMembersTable,
        eq(schema.roomMembersTable.roomId, schema.roomsTable.id),
      )
      .where(
        and(
          eq(schema.roomsTable.id, params.roomId),
          eq(schema.roomsTable.organizationId, params.organizationId),
          eq(schema.roomMembersTable.userId, params.userId),
        ),
      )
      .limit(1);
    return room;
  }

  /** The organization's room that this invite code opens. */
  static async findByInviteCode(params: {
    organizationId: string;
    inviteCode: string;
  }) {
    const [room] = await db
      .select(roomColumns)
      .from(schema.roomsTable)
      .where(
        and(
          eq(schema.roomsTable.organizationId, params.organizationId),
          eq(schema.roomsTable.inviteCode, params.inviteCode),
        ),
      )
      .limit(1);
    return room;
  }

  /** The organization's rooms the user is a member of, by name. */
  static async findAllForMember(params: {
    organizationId: string;
    userId: string;
  }) {
    return db
      .select(roomColumns)
      .from(schema.roomsTable)
      .innerJoin(
        schema.roomMembersTable,
        eq(schema.roomMembersTable.roomId, schema.roomsTable.id),
      )
      .where(
        and(
          eq(schema.roomsTable.organizationId, params.organizationId),
          eq(schema.roomMembersTable.userId, params.userId),
        ),
      )
      .orderBy(asc(schema.roomsTable.name));
  }

  /**
   * The room and who is in it, so a new member shows as a diff. Without the
   * invite code: the audit log is read by people who are not members.
   */
  static async findByIdForAudit(
    id: string,
    organizationId: string,
  ): Promise<Record<string, unknown> | null> {
    const [room] = await db
      .select({
        id: schema.roomsTable.id,
        name: schema.roomsTable.name,
        topic: schema.roomsTable.topic,
        intro: schema.roomsTable.intro,
        remindEvery: schema.roomsTable.remindEvery,
        organizationId: schema.roomsTable.organizationId,
        createdBy: schema.roomsTable.createdBy,
      })
      .from(schema.roomsTable)
      .where(
        and(
          eq(schema.roomsTable.id, id),
          eq(schema.roomsTable.organizationId, organizationId),
        ),
      )
      .limit(1);
    if (!room) return null;

    const members = await db
      .select({ email: schema.usersTable.email })
      .from(schema.roomMembersTable)
      .innerJoin(
        schema.usersTable,
        eq(schema.usersTable.id, schema.roomMembersTable.userId),
      )
      .where(eq(schema.roomMembersTable.roomId, id))
      .orderBy(asc(schema.usersTable.email));
    return { ...room, members: members.map((member) => member.email) };
  }
}

export default RoomModel;

// === internal ===

/** A room as the API returns it to its members. */
const roomColumns = {
  id: schema.roomsTable.id,
  name: schema.roomsTable.name,
  topic: schema.roomsTable.topic,
  intro: schema.roomsTable.intro,
  remindEvery: schema.roomsTable.remindEvery,
  inviteCode: schema.roomsTable.inviteCode,
};
