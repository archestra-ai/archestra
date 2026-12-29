import { index, pgTable, text, timestamp } from "drizzle-orm/pg-core";
import type { ConnectionSetupPlatform } from "@/types/connection-setup";
import organizationsTable from "./organization";
import usersTable from "./user";

/**
 * The sign-in of the `archestra` program on one computer: a CLI grant, by
 * its OAuth grant id. It is the person's one login on that computer. The
 * setups of its apps, its desktop device and every short-lived token of the
 * program come from it. A grant is here from its issue, also when it has no
 * app setup (a computer with only the MCP bridge, or no app to connect).
 */
const archestraCliGrantsTable = pgTable(
  "archestra_cli_grants",
  {
    /** The OAuth grant id of the grant's tokens (`authorization_code_id`). */
    grantId: text("grant_id").primaryKey(),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    /** The organization the person approved the sign-in in. */
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    /** Hostname of the computer, as the program named it at sign-in. */
    deviceName: text("device_name"),
    platform: text("platform").$type<ConnectionSetupPlatform>(),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    // A person's computers in one organization: the Connect page lists them
    // at each load.
    index("archestra_cli_grants_user_org_idx").on(
      table.userId,
      table.organizationId,
    ),
  ],
);

export default archestraCliGrantsTable;
