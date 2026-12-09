import {
  boolean,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import organizationsTable from "./organization";
import usersTable from "./user";

/**
 * A room: a feed of messages that sessions of several people share. Every
 * person of the organization is in it, unless it is private.
 */
const roomsTable = pgTable(
  "rooms",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /**
     * Sequence number the next message gets. Incremented in the transaction
     * that inserts the message, so sequences are gapless and a reader never
     * sees N+1 before N (mirrors `a2a_task.next_event_seq`).
     */
    nextMessageSeq: integer("next_message_seq").notNull().default(1),
    /** What the room is for: its one description. */
    topic: text("topic").notNull().default(""),
    /**
     * Unused: a room has one description, its topic. Kept until a later
     * migration drops the column.
     */
    intro: text("intro").notNull().default(""),
    /**
     * Unused: nothing reminds a session to post. Kept until a later
     * migration drops the column.
     */
    remindEvery: integer("remind_every").notNull().default(5),
    /**
     * Unused: sessions are no longer told to join a room by themselves. Kept
     * until a later migration drops the column.
     */
    autoJoin: boolean("auto_join").notNull().default(true),
    /** A private room is available only to the person who made it. */
    isPrivate: boolean("is_private").notNull().default(false),
    /**
     * Unused: nobody joins a room with a code any more. Kept until a later
     * migration drops the column.
     */
    inviteCode: text("invite_code").notNull(),
    /** Creator. Nulled rather than cascaded: the room outlives them. */
    createdBy: text("created_by").references(() => usersTable.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("rooms_organization_id_name_uidx").on(
      table.organizationId,
      table.name,
    ),
    uniqueIndex("rooms_invite_code_uidx").on(table.inviteCode),
  ],
);

export default roomsTable;
