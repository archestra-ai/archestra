// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import {
  index,
  integer,
  jsonb,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type {
  WorkloadIdentityProviderJwks,
  WorkloadIdentityProviderKeySource,
} from "@/types/oauth-client-workload-identity-provider";
import oauthClientsTable from "./oauth-client";
import organizationsTable from "./organization";
import usersTable from "./user";

/**
 * A Workload Identity Provider an OAuth client trusts: another platform's
 * issuer whose signed Workload Authorization Grants are exchanged for the
 * client's access tokens. Unlike a federated credential it names no subject:
 * every agent the provider vouches for gets what the client allows, and no
 * more. See `services/workload-identity/workload-authorization-grant.ts`.
 */
const oauthClientWorkloadIdentityProvidersTable = pgTable(
  "oauth_client_workload_identity_providers",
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
    /** Exact `iss` value. */
    issuer: text("issuer").notNull(),
    keySource: text("key_source")
      .$type<WorkloadIdentityProviderKeySource>()
      .notNull(),
    /** The JWK Set URL, for the `jwks_url` key source. */
    jwksUrl: text("jwks_url"),
    /** The pasted JWK Set, for the `inline_jwks` key source. */
    jwks: jsonb("jwks").$type<WorkloadIdentityProviderJwks>(),
    /**
     * The claim that tells this provider apart on an issuer several customers
     * share, and the value it must have. Both empty when the issuer is the
     * provider's own; empty rather than null so the unique index below covers
     * that case too.
     */
    claimName: text("claim_name").notNull().default(""),
    claimValue: text("claim_value").notNull().default(""),
    /** Most agents this provider may introduce. */
    maxAgents: integer("max_agents").notNull().default(1000),
    /** Last access token issued through this provider. */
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
    index("oauth_client_workload_identity_providers_client_idx").on(
      table.oauthClientId,
    ),
    uniqueIndex(
      "oauth_client_workload_identity_providers_client_name_unique_idx",
    ).on(table.oauthClientId, table.name),
    // A grant must match at most one provider of an organization.
    uniqueIndex(
      "oauth_client_workload_identity_providers_org_issuer_claim_unique_idx",
    ).on(table.organizationId, table.issuer, table.claimName, table.claimValue),
  ],
);

export default oauthClientWorkloadIdentityProvidersTable;
