import type { MyListResource } from "@archestra/shared";
import {
  index,
  pgTable,
  primaryKey,
  text,
  timestamp,
} from "drizzle-orm/pg-core";
import organizationsTable from "./organization";
import usersTable from "./user";

/**
 * What a person decided about an object somebody else shares: `added` puts it
 * in their list, `dismissed` keeps it out, whether they dismissed a
 * suggestion or removed it later. Their own objects and required ones are in
 * the list without a row. The object can be of any listed kind, so its id has
 * no foreign key; a row whose object is gone matches nothing.
 */
const myListItemsTable = pgTable(
  "my_list_items",
  {
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    resource: text("resource").$type<MyListResource>().notNull(),
    resourceId: text("resource_id").notNull(),
    state: text("state").$type<"added" | "dismissed">().notNull(),
    updatedAt: timestamp("updated_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    primaryKey({
      columns: [
        table.userId,
        table.organizationId,
        table.resource,
        table.resourceId,
      ],
    }),
    // Backs the FK cascade delete from organizations; the PK starts with user_id.
    index("my_list_items_organization_id_idx").on(table.organizationId),
  ],
);

export default myListItemsTable;
