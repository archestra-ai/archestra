import type {
  NocturneApplyState,
  NocturneSinkId,
} from "@archestra/shared/nocturne";
import {
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import nocturneProposalsTable from "./nocturne-proposal";
import organizationsTable from "./organization";
import usersTable from "./user";

/**
 * Nocturne: a proposal applied by a Sink, such as a pull request opened with
 * a shared change. One row per proposal: a failed apply is tried again in
 * the same row, any other one stands.
 */
const nocturneAppliesTable = pgTable(
  "dreamer_applies",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    proposalId: uuid("proposal_id")
      .notNull()
      .references(() => nocturneProposalsTable.id, { onDelete: "cascade" }),
    sink: text("sink").$type<NocturneSinkId>().notNull(),
    state: text("state").$type<NocturneApplyState>().notNull(),
    /** What the Sink made, such as the pull request. */
    url: text("url"),
    error: text("error"),
    /** The Sink's own data for checking later where its apply is. */
    ref: jsonb("ref").$type<Record<string, unknown>>(),
    /** Who applied it last. Nulled rather than cascaded. */
    userId: text("user_id").references(() => usersTable.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    uniqueIndex("dreamer_applies_proposal_uidx").on(table.proposalId),
    index("dreamer_applies_org_idx").on(table.organizationId),
  ],
);

export default nocturneAppliesTable;
