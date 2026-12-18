// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import {
  index,
  jsonb,
  pgTable,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import type { DelegationScope } from "@/types/service-account-delegation";
import organizationsTable from "./organization";
import serviceAccountsTable from "./service-account";
import usersTable from "./user";

/**
 * A service account that acts on behalf of a person (RFC 8693 delegation):
 * when it runs one of `agentIds`, tools that resolve credentials at call time
 * use that person's connections instead of the account's.
 *
 * Anyone who may edit the account can propose one; only the person can
 * approve it. Approval records the scope it was given for (`approvedScope`:
 * the agents' versions and the account's federated credentials), and the
 * delegation stops working as soon as the live scope differs from it.
 */
const serviceAccountDelegationsTable = pgTable(
  "service_account_delegations",
  {
    serviceAccountId: uuid("service_account_id")
      .primaryKey()
      .references(() => serviceAccountsTable.id, { onDelete: "cascade" }),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    /** The person whose connections the account may use. */
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    /** The only agents whose runs may use them. */
    agentIds: uuid("agent_ids").array().notNull(),
    /** What the person approved; null until they do. */
    approvedScope: jsonb("approved_scope").$type<DelegationScope>(),
    approvedAt: timestamp("approved_at", { mode: "date" }),
    /** Who proposed it: a person, or a service account such as Terraform's. */
    createdBy: text("created_by").references(() => usersTable.id, {
      onDelete: "set null",
    }),
    createdByServiceAccountId: uuid("created_by_service_account_id").references(
      () => serviceAccountsTable.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date()),
  },
  (table) => [index("service_account_delegations_user_idx").on(table.userId)],
);

export default serviceAccountDelegationsTable;
