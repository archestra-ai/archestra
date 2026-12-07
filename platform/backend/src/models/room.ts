import { and, asc, eq, or } from "drizzle-orm";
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
    autoJoin?: boolean;
    isPrivate?: boolean;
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
    changes: {
      topic?: string;
      intro?: string;
      remindEvery?: number;
      autoJoin?: boolean;
    },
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

  /** The organization's room that this invite code opens, and who made it. */
  static async findByInviteCode(params: {
    organizationId: string;
    inviteCode: string;
  }) {
    const [room] = await db
      .select({ ...roomColumns, createdBy: schema.roomsTable.createdBy })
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
   * The rooms of the organization that are not private, and the private ones
   * this user made, by name, each with the name of who made it: null when
   * that person is gone.
   */
  static async findAllForOrganization(params: {
    organizationId: string;
    privateOf: string;
  }) {
    return db
      .select({ ...roomColumns, createdByName: schema.usersTable.name })
      .from(schema.roomsTable)
      .leftJoin(
        schema.usersTable,
        eq(schema.usersTable.id, schema.roomsTable.createdBy),
      )
      .where(
        and(
          eq(schema.roomsTable.organizationId, params.organizationId),
          or(
            eq(schema.roomsTable.isPrivate, false),
            eq(schema.roomsTable.createdBy, params.privateOf),
          ),
        ),
      )
      .orderBy(asc(schema.roomsTable.name));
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
  autoJoin: schema.roomsTable.autoJoin,
  private: schema.roomsTable.isPrivate,
};
