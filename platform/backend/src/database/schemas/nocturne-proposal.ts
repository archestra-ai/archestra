import type {
  NocturneChangeKind,
  NocturneProposalBody,
  NocturneScope,
} from "@archestra/shared/nocturne";
import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import type { NocturneCitation } from "@/types/nocturne";
import nocturneRunsTable from "./nocturne-run";
import organizationsTable from "./organization";

/** Nocturne: a change to a person's or a team's setup that insights call for. */
const nocturneProposalsTable = pgTable(
  "dreamer_proposals",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    runId: uuid("run_id")
      .notNull()
      .references(() => nocturneRunsTable.id, { onDelete: "cascade" }),
    changeKind: text("change_kind").$type<NocturneChangeKind>().notNull(),
    scope: text("scope").$type<NocturneScope>().notNull(),
    repo: text("repo"),
    /** The file or skill the proposal changes. */
    target: text("target").notNull(),
    /** The rule text, the edit, the skill file or the fix. */
    body: jsonb("body").$type<NocturneProposalBody>().notNull(),
    /** The proposal rests on N of the M sessions it looked at. */
    sessionsN: integer("sessions_n").notNull(),
    sessionsM: integer("sessions_m").notNull(),
    /**
     * The pieces the proposal rests on, as written; its live citations and
     * people count come from them. `[]` once all are retracted.
     */
    citations: jsonb("citations").$type<NocturneCitation[]>().notNull(),
    /** The proposal's identity across runs, for superseding it. */
    fingerprint: text("fingerprint"),
    /** (scope, canonical repo, kind, resolved target): what it means to change. */
    intentKey: text("intent_key"),
    /** The later run that found it no longer helps, and why: it is hidden. */
    withdrawn: jsonb("withdrawn").$type<{ runId: string; reason: string }>(),
    /**
     * The `seq` of the last run that found it still needed: what was proposed
     * up to that run does not supersede it.
     */
    stoodRunSeq: integer("stood_run_seq"),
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

export default nocturneProposalsTable;
