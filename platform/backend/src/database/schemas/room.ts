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
 * A room: a feed of messages that sessions of several people share. Members
 * are in `room_members`; only they can read it, post to it or fetch its files.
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
    /** What the room is for, in a line. */
    topic: text("topic").notNull().default(""),
    /** A message shown to a session once, when it joins the room. */
    intro: text("intro").notNull().default(""),
    /** How many prompts pass between reminders to share findings here. */
    remindEvery: integer("remind_every").notNull().default(5),
    /**
     * When on, the coding sessions of the room's members are asked to join
     * it by themselves. Only stored here: the client acts on it.
     */
    autoJoin: boolean("auto_join").notNull().default(true),
    /** A private room is available only to the person who made it. */
    isPrivate: boolean("is_private").notNull().default(false),
    /**
     * The secret a person joins with: whoever holds it and is in the
     * organization becomes a member. Random and unguessable.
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
