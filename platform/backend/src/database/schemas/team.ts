import {
  type AnyPgColumn,
  boolean,
  index,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import organizationsTable from "./organization";
import serviceAccountsTable from "./service-account";
import usersTable from "./user";

export const team = pgTable(
  "team",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    description: text("description"),
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    roles: text("roles").array().notNull().default([]),
    // SPDX-SnippetEnd
    organizationId: text("organization_id")
      .notNull()
      .references(() => organizationsTable.id, { onDelete: "cascade" }),
    parentId: text("parent_team_id").references((): AnyPgColumn => team.id, {
      onDelete: "set null",
    }),
    createdBy: text("created_by").references(() => usersTable.id, {
      onDelete: "cascade",
    }),
    /** Service account creator; separate from human ownership. */
    createdByServiceAccountId: uuid("created_by_service_account_id").references(
      () => serviceAccountsTable.id,
      { onDelete: "set null" },
    ),
    createdAt: timestamp("created_at").notNull(),
    updatedAt: timestamp("updated_at")
      .$onUpdate(() => /* @__PURE__ */ new Date())
      .notNull(),
  },
  (table) => [index("team_parent_team_id_idx").on(table.parentId)],
);

export const teamMember = pgTable(
  "team_member",
  {
    id: text("id").primaryKey(),
    teamId: text("team_id")
      .notNull()
      .references(() => team.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    /**
     * Indicates this membership was created via SSO team sync.
     * Synced members are automatically managed during SSO login.
     * Members without this flag were added manually and won't be removed by sync.
     */
    syncedFromSso: boolean("synced_from_sso").notNull().default(false),
    /**
     * @deprecated Unused. Who may manage a team is a permission grant on the
     * team, not a role of its members. The column stays, with its default,
     * until the release after the one that stopped writing it, so a rolling
     * upgrade never has a server writing a column that is gone.
     */
    deprecatedRole: text("role").default("member").notNull(),
    /** @deprecated Unused, like {@link deprecatedRole}. */
    deprecatedRoleSyncedFromSso: boolean("role_synced_from_sso")
      .notNull()
      .default(false),
    createdAt: timestamp("created_at").notNull(),
  },
  (table) => [
    uniqueIndex("team_member_team_id_user_id_unique_idx").on(
      table.teamId,
      table.userId,
    ),
    index("team_member_team_id_user_id_idx").on(table.teamId, table.userId),
    index("team_member_user_id_team_id_idx").on(table.userId, table.teamId),
  ],
);
