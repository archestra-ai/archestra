import { pgTable, primaryKey, text, uniqueIndex } from "drizzle-orm/pg-core";

/**
 * Normalized name claims for named resources: one normalized comparison key
 * (`name_key`) per organization and resource kind.
 *
 * No code reads or writes this table. Migration 0668 created it and the code
 * that used it was removed; the definition stays so that the schema matches
 * the migration history. Rows written while that code ran may still be here.
 */
const resourceNameClaimsTable = pgTable(
  "resource_name_claims",
  {
    resourceKind: text("resource_kind").notNull(),
    resourceId: text("resource_id").notNull(),
    organizationId: text("organization_id").notNull(),
    nameKey: text("name_key").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.resourceKind, table.resourceId] }),
    uniqueIndex("resource_name_claims_name_key_uidx").on(
      table.organizationId,
      table.resourceKind,
      table.nameKey,
    ),
  ],
);

export default resourceNameClaimsTable;
