import { and, eq, or, sql } from "drizzle-orm";
import db, { schema } from "@/database";

class RoomMemberModel {
  /** Add the user to the room; a no-op when they are already in it. */
  static async add(params: { roomId: string; userId: string }): Promise<void> {
    await db
      .insert(schema.roomMembersTable)
      .values(params)
      .onConflictDoNothing();
  }

  /**
   * The room's members with this email, or with this name. A name can match
   * several members; the caller decides what that means.
   */
  static async findByEmailOrName(params: {
    roomId: string;
    emailOrName: string;
  }) {
    return db
      .select(userColumns)
      .from(schema.roomMembersTable)
      .innerJoin(
        schema.usersTable,
        eq(schema.usersTable.id, schema.roomMembersTable.userId),
      )
      .where(
        and(
          eq(schema.roomMembersTable.roomId, params.roomId),
          or(
            emailIs(params.emailOrName),
            eq(schema.usersTable.name, params.emailOrName),
          ),
        ),
      );
  }
}

export default RoomMemberModel;

// === internal ===

const userColumns = {
  id: schema.usersTable.id,
  name: schema.usersTable.name,
  email: schema.usersTable.email,
};

/** Emails compare without case, as sign-in does. */
function emailIs(email: string) {
  return eq(sql`lower(${schema.usersTable.email})`, email.toLowerCase());
}
