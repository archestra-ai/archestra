import {
  foreignKey,
  integer,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import organizationsTable from "./organization";
import usersTable from "./user";

export const guardrailsPolicyRevisionsTable = pgTable(
  "guardrails_policy_revisions",
  {
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    revision: integer().notNull(),
    content: text().notNull(),
    contentHash: text("content_hash").notNull(),
    updatedBy: text("updated_by").references(() => usersTable.id, {
      onDelete: "set null",
    }),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.organizationId, table.revision] })],
);

/**
 * An environment's own level of the policy: the rules its MCP servers' tools
 * follow on top of the organization's. `environmentRef` is the environment's
 * id, or `default` for the built-in one, which has no row of its own. It is
 * not a foreign key: a deleted environment's revisions stay as its record.
 */
export const guardrailsEnvironmentPolicyRevisionsTable = pgTable(
  "guardrails_environment_policy_revisions",
  {
    organizationId: text("organization_id").notNull(),
    environmentRef: text("environment_ref").notNull(),
    revision: integer().notNull(),
    content: text().notNull(),
    contentHash: text("content_hash").notNull(),
    updatedBy: text("updated_by"),
    updatedAt: timestamp("updated_at", { withTimezone: true })
      .notNull()
      .defaultNow(),
  },
  (table) => [
    // Named: the derived names are longer than PostgreSQL keeps.
    primaryKey({
      name: "guardrails_environment_policy_revisions_pk",
      columns: [table.organizationId, table.environmentRef, table.revision],
    }),
    foreignKey({
      name: "guardrails_environment_policy_revisions_organization_fk",
      columns: [table.organizationId],
      foreignColumns: [organizationsTable.id],
    }).onDelete("cascade"),
    foreignKey({
      name: "guardrails_environment_policy_revisions_updated_by_fk",
      columns: [table.updatedBy],
      foreignColumns: [usersTable.id],
    }).onDelete("set null"),
  ],
);
