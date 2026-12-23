import type {
  NocturneInsightKind,
  NocturneInsightQuote,
} from "@archestra/shared/nocturne";
import { sql } from "drizzle-orm";
import {
  check,
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import type { NocturneInsightNoChange } from "@/types/nocturne";
import nocturneRunsTable from "./nocturne-run";
import organizationsTable from "./organization";

/**
 * Nocturne: a group of tasks and problems from many sessions that show the
 * same thing. An insight lives across runs: a later run adds entries to it.
 */
const nocturneInsightsTable = pgTable(
  "dreamer_insights",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    what: text("what").notNull(),
    kind: text("kind").$type<NocturneInsightKind>().notNull(),
    /** The Grouper's self-standing account of it. */
    description: text("description").notNull().default(""),
    /** A few of its entries, verbatim; a quote leaves with its entry. */
    quotes: jsonb("quotes")
      .$type<NocturneInsightQuote[]>()
      .notNull()
      .default([]),
    /**
     * Why the last run that curated it proposed no change; null when it
     * proposed one, no run curated it yet, or its entries changed since.
     */
    noChange: jsonb("no_change").$type<NocturneInsightNoChange>(),
    createdRunId: uuid("created_run_id").references(
      () => nocturneRunsTable.id,
      {
        onDelete: "set null",
      },
    ),
    /** The last run that changed the insight. */
    updatedRunId: uuid("updated_run_id").references(
      () => nocturneRunsTable.id,
      {
        onDelete: "set null",
      },
    ),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index("dreamer_insights_org_idx").on(table.organizationId),
    check(
      "dreamer_insights_kind_check",
      sql`${table.kind} in ('problem', 'chore', 'load')`,
    ),
  ],
);

export default nocturneInsightsTable;
