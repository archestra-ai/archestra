import { randomBytes } from "node:crypto";
import { and, asc, eq, inArray, or, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import RoomFileModel from "./room-file";

/**
 * Who is in a room, as a condition on the rooms table: every person of its
 * organization when it is not private, only the person who made it when it
 * is. The organization is the caller's to check.
 */
export function roomHasUser(userId: string | typeof schema.usersTable.id) {
  return or(
    eq(schema.roomsTable.isPrivate, false),
    eq(schema.roomsTable.createdBy, userId),
  );
}

class RoomModel {
  /** Create a room. Null when the organization already has one of that name. */
  static async create(params: {
    organizationId: string;
    name: string;
    createdBy: string;
    topic?: string;
    isPrivate?: boolean;
  }) {
    const [room] = await db
      .insert(schema.roomsTable)
      .values({
        ...params,
        // The invite_code column is unused, kept until a later migration drops it.
        inviteCode: randomBytes(24).toString("base64url"),
      })
      .onConflictDoNothing({
        target: [schema.roomsTable.organizationId, schema.roomsTable.name],
      })
      .returning(roomColumns);
    return room ?? null;
  }

  /** Change what the room says about itself. */
  static async update(
    id: string,
    changes: {
      topic?: string;
      isPrivate?: false;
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
   * The room, when it is in the organization and the user is in it. One query
   * for both conditions, so a caller cannot tell a missing room from one they
   * may not see.
   */
  static async findForUser(params: {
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
      .where(
        and(
          eq(schema.roomsTable.id, params.roomId),
          eq(schema.roomsTable.organizationId, params.organizationId),
          roomHasUser(params.userId),
        ),
      )
      .limit(1);
    return room;
  }

  /**
   * The organization's rooms the user is in, by name, each with the name of
   * who made it: null when that person is gone.
   */
  static async findAllForUser(params: {
    organizationId: string;
    userId: string;
  }) {
    return db
      .select({
        ...roomColumns,
        createdBy: schema.roomsTable.createdBy,
        createdByName: schema.usersTable.name,
      })
      .from(schema.roomsTable)
      .leftJoin(
        schema.usersTable,
        eq(schema.usersTable.id, schema.roomsTable.createdBy),
      )
      .where(
        and(
          eq(schema.roomsTable.organizationId, params.organizationId),
          roomHasUser(params.userId),
        ),
      )
      .orderBy(asc(schema.roomsTable.name));
  }

  /**
   * Delete a room the user made, with its messages and files. Returns where
   * the files stored outside Postgres were, for the caller to remove once this
   * is committed, or null when the room is not theirs or does not exist.
   */
  static async deleteByCreator(params: {
    roomId: string;
    organizationId: string;
    userId: string;
  }) {
    const ofCreator = and(
      eq(schema.roomsTable.id, params.roomId),
      eq(schema.roomsTable.organizationId, params.organizationId),
      eq(schema.roomsTable.createdBy, params.userId),
    );
    return db.transaction(async (tx) => {
      // Locked first: an upload into the room waits for the delete and then
      // fails, so no file is added after its bytes are listed.
      const [room] = await tx
        .select({ id: schema.roomsTable.id })
        .from(schema.roomsTable)
        .where(ofCreator)
        .for("update");
      if (!room) return null;
      const files = await RoomFileModel.findExternalBytesByRoom(room.id, tx);
      await tx.delete(schema.roomsTable).where(ofCreator);
      return files;
    });
  }

  /**
   * The people in the room whose name, without white space and case, is one
   * of `handles`: how a message mentions a person, as `@AdaLovelace`.
   */
  static async findPeopleByHandles(params: {
    roomId: string;
    handles: string[];
  }) {
    if (params.handles.length === 0) return [];
    const handle = sql<string>`lower(regexp_replace(${schema.usersTable.name}, '\\s+', '', 'g'))`;
    return db
      .select({ id: schema.usersTable.id, handle })
      .from(schema.roomsTable)
      .innerJoin(
        schema.membersTable,
        eq(
          schema.membersTable.organizationId,
          schema.roomsTable.organizationId,
        ),
      )
      .innerJoin(
        schema.usersTable,
        eq(schema.usersTable.id, schema.membersTable.userId),
      )
      .where(
        and(
          eq(schema.roomsTable.id, params.roomId),
          roomHasUser(schema.usersTable.id),
          inArray(handle, params.handles),
        ),
      );
  }

  /**
   * The people in the room with this email, or with this name. A name can
   * match several people; the caller decides what that means.
   */
  static async findPeopleByEmailOrName(params: {
    roomId: string;
    emailOrName: string;
  }) {
    return db
      .select({
        id: schema.usersTable.id,
        name: schema.usersTable.name,
        email: schema.usersTable.email,
      })
      .from(schema.roomsTable)
      .innerJoin(
        schema.membersTable,
        eq(
          schema.membersTable.organizationId,
          schema.roomsTable.organizationId,
        ),
      )
      .innerJoin(
        schema.usersTable,
        eq(schema.usersTable.id, schema.membersTable.userId),
      )
      .where(
        and(
          eq(schema.roomsTable.id, params.roomId),
          roomHasUser(schema.usersTable.id),
          or(
            // Emails compare without case, as sign-in does.
            eq(
              sql`lower(${schema.usersTable.email})`,
              params.emailOrName.toLowerCase(),
            ),
            eq(schema.usersTable.name, params.emailOrName),
          ),
        ),
      );
  }
}

export default RoomModel;

// === internal ===

/** A room as the API returns it. */
const roomColumns = {
  id: schema.roomsTable.id,
  name: schema.roomsTable.name,
  topic: schema.roomsTable.topic,
  private: schema.roomsTable.isPrivate,
};
