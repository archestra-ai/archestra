import {
  boolean,
  index,
  pgTable,
  text,
  timestamp,
  uuid,
  varchar,
} from "drizzle-orm/pg-core";
import type { ResourceVisibilityScope, VirtualApiKeyType } from "@/types";
import modelPoolsTable from "./model-pool";
import secretsTable from "./secret";
import serviceAccountsTable from "./service-account";
import { team } from "./team";
import usersTable from "./user";

const virtualApiKeysTable = pgTable(
  "virtual_api_keys",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull(),
    name: varchar("name", { length: 256 }).notNull(),
    /**
     * Kind of key. `standard` maps to provider API keys and is sent in the
     * Authorization header; `passthrough` carries no provider credential and is
     * sent in the X-Archestra-Virtual-Key header for user attribution.
     */
    keyType: text("key_type")
      .$type<VirtualApiKeyType>()
      .notNull()
      .default("standard"),
    includeFutureProviders: boolean("include_future_providers")
      .notNull()
      .default(false),
    /** Reference to secret table where token value is stored */
    secretId: uuid("secret_id")
      .notNull()
      .references(() => secretsTable.id, { onDelete: "cascade" }),
    /** First 14 chars of token (archestra_xxxx) for display */
    tokenStart: varchar("token_start", { length: 16 }).notNull(),
    scope: text("scope")
      .$type<ResourceVisibilityScope>()
      .notNull()
      .default("org"),
    authorId: text("author_id").references(() => usersTable.id, {
      onDelete: "set null",
    }),
    expiresAt: timestamp("expires_at", { mode: "date", withTimezone: true }),
    /** Service account creator; separate from human ownership. */
    createdByServiceAccountId: uuid("created_by_service_account_id").references(
      () => serviceAccountsTable.id,
      { onDelete: "set null" },
    ),
    /**
     * Team this key's LLM spend is charged to. When set, the team's cost
     * limits and statistics count the key's usage in place of the LLM
     * proxy's teams, and the owner's personal limit does not apply.
     */
    billingTeamId: text("billing_team_id").references(() => team.id, {
      onDelete: "set null",
    }),
    /**
     * Set on the key of an Agent Runtime run whose agent is on a model pool.
     * The run's client names the one model it was started with,
     * `modelPoolModel`; requests on this key for that model are served by the
     * pool's members. Never set through the virtual key API.
     */
    modelPoolId: uuid("model_pool_id").references(() => modelPoolsTable.id, {
      onDelete: "set null",
    }),
    /** The model a run on `modelPoolId` starts on, as `provider:model`. */
    modelPoolModel: text("model_pool_model"),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
    lastUsedAt: timestamp("last_used_at", { mode: "date" }),
  },
  (table) => [
    index("virtual_api_keys_secret_id_idx").on(table.secretId),
    index("idx_virtual_api_key_organization_id").on(table.organizationId),
    index("idx_virtual_api_key_token_start").on(table.tokenStart),
    index("idx_virtual_api_key_scope").on(table.scope),
    index("idx_virtual_api_key_author_id").on(table.authorId),
  ],
);

export default virtualApiKeysTable;
