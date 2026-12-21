import {
  index,
  pgTable,
  primaryKey,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import nocturneInsightsTable from "./nocturne-insight";
import nocturneProposalsTable from "./nocturne-proposal";

/** Nocturne: an insight a proposal was made from. */
const nocturneProposalInsightsTable = pgTable(
  "dreamer_proposal_insights",
  {
    proposalId: uuid("proposal_id")
      .notNull()
      .references(() => nocturneProposalsTable.id, { onDelete: "cascade" }),
    insightId: uuid("insight_id")
      .notNull()
      .references(() => nocturneInsightsTable.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.proposalId, table.insightId] }),
    index("dreamer_proposal_insights_insight_id_idx").on(table.insightId),
  ],
);

export default nocturneProposalInsightsTable;
