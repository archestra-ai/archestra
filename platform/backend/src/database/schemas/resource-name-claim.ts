import { pgTable, primaryKey, text, uniqueIndex } from "drizzle-orm/pg-core";

/**
 * Active normalized name claims for named resources.
 *
 * Each row reserves a normalized comparison key (`name_key`) within an
 * organization and resource kind so concurrent saves that pass the application
 * name check cannot both succeed. Existing resource tables stay untouched.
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
