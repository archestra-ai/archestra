import { sql } from "drizzle-orm";
import {
  check,
  pgEnum,
  pgTable,
  primaryKey,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import agentsTable from "./agent";
import serviceAccountsTable from "./service-account";
import { softDeletablePgTable } from "./soft-deletable-table";
import { team } from "./team";
import usersTable from "./user";

/**
 * A project: a named collection of chat conversations that owns its result
 * files directly (`files.project_id`). Files belong to the project, not to any
 * one member.
 *
 * Sharing (below) grants project access: browse chats, start your own, and
 * full rights over the project's files (list/download/delete).
 *
 * Deleting a project soft-deletes the row (`deleted_at`) and every read here
 * filters it out, so the project is gone as far as the API is concerned. What
 * it OWNS is RETAINED, not removed — its files and scheduled tasks keep pointing
 * at the retained row and are hidden behind the live-project guard, so a
 * `restore()` recovers them intact along with the share config and pins. The
 * one exception is chats, which detach (`project_id` → NULL) and survive as
 * ordinary conversations. A `project:admin` restores via the restore endpoint;
 * there is no automatic purge, so retained rows and bytes accumulate until a
 * future hard-delete path reclaims them.
 */
const projectsTable = softDeletablePgTable(
  "projects",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull(),
    /** The owner when a person owns the project. */
    ownerUserId: text("user_id").references(() => usersTable.id, {
      onDelete: "cascade",
    }),
    /** The owner when a service account owns the project. */
    ownerServiceAccountId: uuid("owner_service_account_id").references(
      () => serviceAccountsTable.id,
      { onDelete: "cascade" },
    ),
    /**
     * The owner as a principal id: the user's id, or `service-account:<id>`
     * for a service account. Computed from the two columns below, so every
     * ownership comparison reads one column; write those two, never this one.
     */
    userId: text("owner_id")
      .notNull()
      .generatedAlwaysAs(
        sql`coalesce(user_id, 'service-account:' || owner_service_account_id::text)`,
      ),
    /** Validated display name; editable by the owner (unique per user). */
    name: text("name").notNull(),
    /**
     * Immutable URL-safe identifier derived from the name at creation, unique
     * per org. Addresses the project's folder in the filesystem file store, so
     * renaming the display name never moves files on disk.
     */
    slug: text("slug").notNull(),
    description: text("description"),
    /** Emoji character or base64-encoded image data URL, like agents/catalog. */
    icon: text("icon"),
    /**
     * Org-scoped chat agent preselected for new chats and scheduled tasks
     * started in this project; null falls through to the organization default.
     * Restricted to `scope: "org"` agents so every member of a shared project
     * can use it, and re-validated on read: agents soft-delete, so SET NULL
     * never fires, and an agent rescoped away from `org` leaves a pin that
     * still points at a live row the members can no longer see.
     */
    defaultAgentId: uuid("default_agent_id").references(() => agentsTable.id, {
      onDelete: "set null",
    }),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
    updatedAt: timestamp("updated_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    // display name stays unique per user: one member can't have two same-named
    // projects, but different members may reuse a name (their slugs differ).
    // Soft-deleted rows are excluded so deleting a project frees its name.
    uniqueIndex("projects_user_name_uidx")
      .on(table.userId, table.name)
      .where(sql`${table.deletedAt} IS NULL`),
    // the slug is the project's folder in the filesystem file store, so it must
    // be unique across the org's members. Deliberately TOTAL (soft-deleted rows
    // included): the retained row must keep its slug for a `restore()` to land
    // on the same folder, so a recreated same-named project gets a fresh
    // suffixed slug via `generateUniqueSlug` instead of colliding with it.
    uniqueIndex("projects_org_slug_uidx").on(table.organizationId, table.slug),
    check(
      "projects_one_owner_check",
      sql`num_nonnulls(${table.ownerUserId}, ${table.ownerServiceAccountId}) = 1`,
    ),
  ],
);

export const projectShareVisibilityEnum = pgEnum("project_share_visibility", [
  "organization",
  "team",
  // Named individuals, listed in `project_share_user`. Mirrors
  // `conversation_shares`, which has carried this option from the start — a
  // project shared with two colleagues should not have to go organization-wide.
  "user",
]);

/** One share row per project; mirrors `conversation_shares`. */
export const projectSharesTable = pgTable("project_shares", {
  id: uuid("id").primaryKey().defaultRandom(),
  projectId: uuid("project_id")
    .notNull()
    .references(() => projectsTable.id, { onDelete: "cascade" })
    .unique(),
  organizationId: text("organization_id").notNull(),
  createdByUserId: text("created_by_user_id").notNull(),
  visibility: projectShareVisibilityEnum("visibility")
    .notNull()
    .default("organization"),
  createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
});

export const projectShareTeamsTable = pgTable(
  "project_share_team",
  {
    shareId: uuid("share_id")
      .notNull()
      .references(() => projectSharesTable.id, { onDelete: "cascade" }),
    teamId: text("team_id")
      .notNull()
      .references(() => team.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.shareId, table.teamId] }),
  }),
);

/** Named individuals a project is shared with; mirrors `conversation_share_user`. */
export const projectShareUsersTable = pgTable(
  "project_share_user",
  {
    shareId: uuid("share_id")
      .notNull()
      .references(() => projectSharesTable.id, { onDelete: "cascade" }),
    userId: text("user_id")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => ({
    pk: primaryKey({ columns: [table.shareId, table.userId] }),
  }),
);

export default projectsTable;
