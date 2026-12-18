// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { sql } from "drizzle-orm";
import {
  check,
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { OauthClientFederatedCredentialAdmits } from "@/types/oauth-client-federated-credential";
import type { FederatedCredentialClaimConditions } from "@/types/service-account-federated-credential";
import oauthClientsTable from "./oauth-client";
import organizationsTable from "./organization";
import usersTable from "./user";
import workloadIdentityProvidersTable from "./workload-identity-provider";

/**
 * A trust policy that lets workloads of a workload identity provider sign in
 * as a managed OAuth client without its secret. It admits either one
 * workload, whose token is sent as the `client_assertion` of a client
 * credentials grant and matched exactly like a service account's federated
 * credentials, or any agent the provider vouches for with a Workload
 * Authorization Grant, each recorded in `oauth_client_workload_agents`. See
 * `services/workload-identity` for the checks.
 */
const oauthClientFederatedCredentialsTable = pgTable(
  "oauth_client_federated_credentials",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    /** The `oauth_client.id` (not its public `client_id`). */
    oauthClientId: text("oauth_client_id")
      .notNull()
      .references(() => oauthClientsTable.id, { onDelete: "cascade" }),
    name: text("name").notNull(),
    /**
     * @deprecated The issuer is the provider's (`providerId`). Kept for rows
     * written before providers existed; never read or written.
     */
    issuer: text("issuer"),
    /** Whose tokens it trusts: the issuer and its signing keys. */
    providerId: uuid("provider_id")
      .notNull()
      .references(() => workloadIdentityProvidersTable.id, {
        onDelete: "restrict",
      }),
    /** One workload (`subject`), or any agent the provider vouches for. */
    admits: text("admits")
      .$type<OauthClientFederatedCredentialAdmits>()
      .notNull()
      .default("subject"),
    /** One value the token's `aud` must contain. Only for one workload. */
    audience: text("audience"),
    /** Exact `sub` value. Only for one workload. */
    subject: text("subject"),
    /** Further claims that must equal these values exactly. */
    claimConditions: jsonb("claim_conditions")
      .$type<FederatedCredentialClaimConditions>()
      .notNull()
      .default({}),
    /** Most agents it may admit. Only for any agent. */
    maxAgents: integer("max_agents"),
    /** Last access token issued through this credential. */
    lastUsedAt: timestamp("last_used_at", { mode: "date" }),
    createdBy: text("created_by").references(() => usersTable.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date" })
      .notNull()
      .defaultNow()
      .$onUpdate(() => /* @__PURE__ */ new Date()),
  },
  (table) => [
    index("oauth_client_federated_credentials_provider_idx").on(
      table.providerId,
    ),
    uniqueIndex("oauth_client_federated_credentials_client_name_unique_idx").on(
      table.oauthClientId,
      table.name,
    ),
    check(
      "oauth_client_federated_credentials_admits_check",
      sql`(${table.admits} = 'subject' and ${table.audience} is not null and ${table.subject} is not null and ${table.maxAgents} is null) or (${table.admits} = 'any_agent' and ${table.audience} is null and ${table.subject} is null and ${table.maxAgents} is not null)`,
    ),
  ],
);

export default oauthClientFederatedCredentialsTable;
