import type {
  DreamerChangeKind,
  DreamerProposalBody,
  DreamerScope,
} from "@archestra/shared/dreamer";
import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import type { DreamerCitation } from "@/types/dreamer";
import dreamerRunsTable from "./dreamer-run";
import organizationsTable from "./organization";

/** Dreamer: a change to a person's or a team's setup that insights call for. */
const dreamerProposalsTable = pgTable(
  "dreamer_proposals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    runId: uuid("run_id")
      .notNull()
      .references(() => dreamerRunsTable.id, { onDelete: "cascade" }),
    changeKind: text("change_kind").$type<DreamerChangeKind>().notNull(),
    scope: text("scope").$type<DreamerScope>().notNull(),
    repo: text("repo"),
    /** The file or skill the proposal changes. */
    target: text("target").notNull(),
    /** The rule text, the edit, the skill file or the fix. */
    body: jsonb("body").$type<DreamerProposalBody>().notNull(),
    /** The proposal rests on N of the M sessions it looked at. */
    sessionsN: integer("sessions_n").notNull(),
    sessionsM: integer("sessions_m").notNull(),
    /**
     * The pieces the proposal rests on, as written; its live citations and
     * people count come from them. `[]` once all are retracted.
     */
    citations: jsonb("citations").$type<DreamerCitation[]>().notNull(),
    /** The proposal's identity across runs, for superseding it. */
    fingerprint: text("fingerprint"),
    /** (scope, canonical repo, kind, resolved target): what it means to change. */
    intentKey: text("intent_key"),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [
    index("dreamer_proposals_org_run_idx").on(
      table.organizationId,
      table.runId,
    ),
    index("dreamer_proposals_run_id_idx").on(table.runId),
  ],
);

export default dreamerProposalsTable;
