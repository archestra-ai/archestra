import { sql } from "drizzle-orm";
import {
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import roomsTable from "./room";
import usersTable from "./user";

/**
 * One message of a room's feed, ordered by `seq` (allocated from
 * `rooms.next_message_seq` in the inserting transaction). `seq` is the cursor
 * readers page by.
 */
const roomMessagesTable = pgTable(
  "room_messages",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    roomId: uuid("room_id")
      .notNull()
      .references(() => roomsTable.id, { onDelete: "cascade" }),
    seq: integer("seq").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    /** Which of the sender's sessions posted it; chosen by the client. */
    senderLabel: text("sender_label").notNull(),
    body: text("body").notNull(),
    /** The message this one replies to: the start of its thread. */
    replyToSeq: integer("reply_to_seq"),
    /** Makes a retried post return the first message instead of a second. */
    clientRequestId: text("client_request_id").notNull(),
    /**
     * The member this message waits for, if any. Nulled when that user is
     * deleted: the message stays, the ask is gone.
     */
    askUserId: text("ask_user_id").references(() => usersTable.id, {
      onDelete: "set null",
    }),
    /** Set when the asked member replied in the thread or closed the ask. */
    askClosedAt: timestamp("ask_closed_at", { mode: "date" }),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    uniqueIndex("room_messages_room_id_seq_uidx").on(table.roomId, table.seq),
    uniqueIndex("room_messages_room_user_request_uidx").on(
      table.roomId,
      table.userId,
      table.clientRequestId,
    ),
    // The open asks waiting for one person, across rooms.
    index("room_messages_open_ask_user_id_idx")
      .on(table.askUserId)
      .where(sql`${table.askClosedAt} IS NULL`),
  ],
);

export default roomMessagesTable;
