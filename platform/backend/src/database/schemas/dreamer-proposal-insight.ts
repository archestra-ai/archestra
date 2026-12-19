import {
  index,
  pgTable,
  primaryKey,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import dreamerInsightsTable from "./dreamer-insight";
import dreamerProposalsTable from "./dreamer-proposal";

/** Dreamer: an insight a proposal was made from. */
const dreamerProposalInsightsTable = pgTable(
  "dreamer_proposal_insights",
  {
    proposalId: uuid("proposal_id")
      .notNull()
      .references(() => dreamerProposalsTable.id, { onDelete: "cascade" }),
    insightId: uuid("insight_id")
      .notNull()
      .references(() => dreamerInsightsTable.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({ columns: [table.proposalId, table.insightId] }),
    index("dreamer_proposal_insights_insight_id_idx").on(table.insightId),
  ],
);

export default dreamerProposalInsightsTable;
