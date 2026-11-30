import { sql } from "drizzle-orm";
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
import type { TeamMemberRole } from "@/types/team-role";
import organizationsTable from "./organization";
import serviceAccountsTable from "./service-account";
import usersTable from "./user";

export const team = pgTable(
  "team",
  {
    id: text("id").primaryKey(),
    name: text("name").notNull(),
    description: text("description"),
    /**
     * A digest of the name's comparison key, written by saves that ran the
     * name check. See models/_shared/name-claim.ts.
     */
    nameKey: text("name_key"),
    /** The exact name `nameKey` was computed from. The claim counts only while this equals `name`. */
    nameKeySource: text("name_key_source"),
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
  (table) => [
    index("team_parent_team_id_idx").on(table.parentId),
    // Two saves that both ran the name check cannot both hold one name.
    uniqueIndex("team_name_key_uidx")
      .on(table.organizationId, table.nameKey)
      .where(sql`${table.nameKeySource} = ${table.name}`),
  ],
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
    role: text("role").$type<TeamMemberRole>().default("member").notNull(),
    /**
     * Indicates this membership was created via SSO team sync.
     * Synced members are automatically managed during SSO login.
     * Members without this flag were added manually and won't be removed by sync.
     */
    syncedFromSso: boolean("synced_from_sso").notNull().default(false),
    /**
     * Set when Team Sync chose this member's current role. Sync demotes an
     * Admin only when it made them one; a role changed by hand stays put.
     */
    roleSyncedFromSso: boolean("role_synced_from_sso").notNull().default(false),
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
