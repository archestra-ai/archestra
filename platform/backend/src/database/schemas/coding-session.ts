import {
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  CodingSessionClientId,
  CodingSessionFileEntry,
  CodingSessionMinerState,
} from "@/types/session-upload";
import desktopDevicesTable from "./desktop-device";
import organizationsTable from "./organization";
import usersTable from "./user";

/**
 * A coding agent session that a person's `archestra` program uploaded: its
 * metadata, one row per session of a person. Its files are in
 * `coding_session_files`. Only the person who uploaded it reads it.
 */
const codingSessionsTable = pgTable(
  "coding_sessions",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    /** Whose session it is: the person of the device that sent it. */
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    /** The signed-in `archestra` program that sent it last. */
    desktopDeviceId: uuid("desktop_device_id").references(
      () => desktopDevicesTable.id,
      { onDelete: "set null" },
    ),
    clientId: text("client_id").$type<CodingSessionClientId>().notNull(),
    /** The client's id of the session: the file name of a Claude Code session. */
    sessionId: text("session_id").notNull(),
    /** The git remote of the session's folder, with no credentials; "" for none. */
    repo: text("repo").notNull(),
    /** The repo's name from its remote, or "no repo". */
    project: text("project").notNull(),
    title: text("title").notNull(),
    startedAt: timestamp("started_at", { mode: "date" }),
    endedAt: timestamp("ended_at", { mode: "date" }),
    /** The repo's main checkout on the person's computer, from `~`; "" for none. */
    checkout: text("checkout").notNull().default(""),
    /**
     * The files the last upload named, each at its hash. The session is
     * complete when `coding_session_files` has each of them.
     */
    files: jsonb("files").$type<CodingSessionFileEntry[]>().notNull(),
    /** Where the nocturne's review of the session got to; none before the first. */
    minerState: jsonb("miner_state").$type<CodingSessionMinerState>(),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex("coding_sessions_org_user_client_session_uidx").on(
      table.organizationId,
      table.userId,
      table.clientId,
      table.sessionId,
    ),
  ],
);

export default codingSessionsTable;
