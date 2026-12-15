// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import {
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import oauthClientWorkloadIdentityProvidersTable from "./oauth-client-workload-identity-provider";

/**
 * An agent that exchanged a Workload Authorization Grant: one row per
 * provider and `sub`. A `sub` means something only within its provider, so
 * it is never looked up on its own.
 */
const oauthClientWorkloadAgentsTable = pgTable(
  "oauth_client_workload_agents",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    providerId: uuid("provider_id")
      .notNull()
      .references(() => oauthClientWorkloadIdentityProvidersTable.id, {
        onDelete: "cascade",
      }),
    /** The grant's `sub`: the provider's identifier for the agent. */
    subject: text("subject").notNull(),
    /** The grant's `nickname`: a label for people, never an identifier. */
    nickname: text("nickname"),
    firstSeenAt: timestamp("first_seen_at", { mode: "date" })
      .notNull()
      .defaultNow(),
    lastSeenAt: timestamp("last_seen_at", { mode: "date" })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    uniqueIndex("oauth_client_workload_agents_provider_subject_unique_idx").on(
      table.providerId,
      table.subject,
    ),
  ],
);

export default oauthClientWorkloadAgentsTable;
