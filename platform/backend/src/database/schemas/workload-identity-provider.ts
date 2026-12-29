// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import {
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
} from "@/types/workload-identity-provider";
import organizationsTable from "./organization";
import usersTable from "./user";

/**
 * An issuer whose signed tokens let workloads and agents sign in without a
 * stored secret: a CI system, a Kubernetes cluster, another agent platform.
 * Defined once per organization; federated credentials on service accounts
 * and OAuth clients name it to say who may sign in as them. See
 * `services/workload-identity`.
 */
const workloadIdentityProvidersTable = pgTable(
  "workload_identity_providers",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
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
    // A token's `iss` names at most one provider of an organization.
    uniqueIndex("workload_identity_providers_org_issuer_unique_idx").on(
      table.organizationId,
      table.issuer,
    ),
    uniqueIndex("workload_identity_providers_org_name_unique_idx").on(
      table.organizationId,
      table.name,
    ),
  ],
);

export default workloadIdentityProvidersTable;
