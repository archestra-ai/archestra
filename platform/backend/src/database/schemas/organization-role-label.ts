import {
  pgTable,
  primaryKey,
  text,
  timestamp,
  uuid,
} from "drizzle-orm/pg-core";
import labelKeyTable from "./label-key";
import labelValueTable from "./label-value";
import { organizationRole } from "./organization-role";

/**
 * Key/value labels attached to custom roles, at most one value per key. Role
 * ids are text (Better Auth ids). Predefined roles are not rows, so they never
 * carry labels.
 */
const organizationRoleLabelsTable = pgTable(
  "organization_role_labels",
  {
    roleId: text("role_id")
      .notNull()
      .references(() => organizationRole.id, { onDelete: "cascade" }),
    keyId: uuid("key_id")
      .notNull()
      .references(() => labelKeyTable.id, { onDelete: "cascade" }),
    valueId: uuid("value_id")
      .notNull()
      .references(() => labelValueTable.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [primaryKey({ columns: [table.roleId, table.keyId] })],
);

export default organizationRoleLabelsTable;
