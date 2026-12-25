import { sql } from "drizzle-orm";
import {
  check,
  customType,
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uniqueIndex,
  uuid,
} from "drizzle-orm/pg-core";
import type { SkillSandboxFileStorageProvider } from "@/types/skill-sandbox";
import appsTable from "./app";
import blobProvidersTable from "./blob-provider";
import conversationsTable from "./conversation";
import projectsTable from "./project";
import serviceAccountsTable from "./service-account";
import skillSandboxesTable from "./skill-sandbox";
import usersTable from "./user";

const bytea = customType<{ data: Buffer; driverParam: Buffer }>({
  dataType() {
    return "bytea";
  },
});

/**
 * Persistent user files ("My Files" / PFS): everything `download_file` and
 * `save_file` produce.
 *
 * Ownership is direct, no folder indirection:
 *   - `user_id` / `service_account_id` — the AUTHOR (exactly one is set). A
 *     file with no `project_id` is the author's own personal file.
 *   - `project_id` — when set, the file belongs to that PROJECT; access is the
 *     project's membership (not the author). Deleting the project deletes the
 *     file (cascade).
 *   - `app_id` — when set, the file belongs to that MCP App's per-viewer
 *     namespace: the author is the viewer who was running the app, and the pair
 *     (app, viewer) is the whole scope. App files never mix with a chat's or a
 *     project's files, on any app surface. Deleting the app deletes them
 *     (cascade).
 *
 * Bytes live inline (`storage_provider = 'db'`, `data` bytea) or in the blob
 * provider the row names (`blob_provider_id`), under `object_key`. A row keeps
 * the provider it was written to, so it stays readable after the
 * organization's file storage setting changes
 * (`skills-sandbox/file-storage.ts`).
 */
const filesTable = pgTable(
  "files",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    organizationId: text("organization_id").notNull(),
    /**
     * Author — whoever produced the file; their deletion removes it. Null when
     * a service account authored it.
     */
    userId: text("user_id").references(() => usersTable.id, {
      onDelete: "cascade",
    }),
    /** Authoring service account; null when a person authored the file. */
    serviceAccountId: uuid("service_account_id").references(
      () => serviceAccountsTable.id,
      { onDelete: "cascade" },
    ),
    /** Owning project; null = the author's own file. Project delete cascades. */
    projectId: uuid("project_id").references(() => projectsTable.id, {
      onDelete: "cascade",
    }),
    /** Conversation the file was produced in, when known (chat Files panel). */
    conversationId: uuid("conversation_id").references(
      () => conversationsTable.id,
      { onDelete: "set null" },
    ),
    /** Owning MCP App; null = not an app file. Scope is (app, author/viewer). */
    appId: uuid("app_id").references(() => appsTable.id, {
      onDelete: "cascade",
    }),
    /** Producing sandbox — PURE PROVENANCE; never used for access. */
    sandboxId: uuid("sandbox_id").references(() => skillSandboxesTable.id, {
      onDelete: "set null",
    }),
    filename: text("filename").notNull(),
    mimeType: text("mime_type").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    storageProvider: text("storage_provider")
      .$type<SkillSandboxFileStorageProvider>()
      .notNull()
      .default("db"),
    /** Bytes when storage_provider = 'db'; null when object_key is set. */
    data: bytea("data"),
    /**
     * Object key relative to the blob provider's key prefix (or root). The
     * prefix is applied when the object is read.
     */
    objectKey: text("object_key"),
    /**
     * The blob provider holding the bytes. NO ACTION, not cascade or set
     * null: deleting a provider must not leave rows whose bytes can no longer
     * be found, so the delete is refused while files are stored in it.
     */
    blobProviderId: uuid("blob_provider_id").references(
      () => blobProvidersTable.id,
      { onDelete: "no action" },
    ),
    createdAt: timestamp("created_at", { mode: "date" }).notNull().defaultNow(),
  },
  (table) => [
    index("files_organization_id_idx").on(table.organizationId),
    index("files_user_id_idx").on(table.userId),
    index("files_service_account_id_idx").on(table.serviceAccountId),
    index("files_project_id_idx").on(table.projectId),
    index("files_conversation_id_idx").on(table.conversationId),
    index("files_sandbox_id_idx").on(table.sandboxId),
    index("files_app_id_idx").on(table.appId),
    index("files_blob_provider_id_idx")
      .on(table.blobProviderId)
      .where(sql`${table.blobProviderId} IS NOT NULL`),
    // Filename uniqueness per owner scope, so the human-readable filesystem
    // layout is collision-free and a repeat write is rejected rather than
    // overwriting. No-project files belong to a conversation and live at
    // `<email>/<conversationId>/<filename>`, so a name is unique per
    // (author, conversation) — two conversations may reuse a name.
    uniqueIndex("files_user_conversation_filename_uidx")
      .on(table.userId, table.conversationId, table.filename)
      .where(
        sql`${table.projectId} IS NULL AND ${table.conversationId} IS NOT NULL`,
      ),
    // An MCP App's files are unique per (viewer, app) — the app's whole
    // namespace. Disjoint from the orphan index below, which excludes app rows,
    // so an app write can never collide with a headless one on filename alone.
    uniqueIndex("files_user_app_filename_uidx")
      .on(table.userId, table.appId, table.filename)
      .where(sql`${table.appId} IS NOT NULL`),
    // TODO(headless-files): a no-project write with no conversation (headless
    // A2A / ChatOps / schedule / email execution) lands here as a flat
    // `<email>/<filename>` orphan, kept unique per author by this index. Such
    // files are created but no longer surfaced anywhere (the global "My Files"
    // list was removed). Revisit to either surface them (e.g. scope by
    // isolationKey) or reject no-project writes that have no conversation.
    uniqueIndex("files_user_filename_orphan_uidx")
      .on(table.userId, table.filename)
      .where(
        sql`${table.projectId} IS NULL AND ${table.conversationId} IS NULL AND ${table.appId} IS NULL`,
      ),
    // The same three author scopes for a service account, whose rows have a
    // NULL user_id that the indexes above treat as distinct.
    uniqueIndex("files_service_account_conversation_filename_uidx")
      .on(table.serviceAccountId, table.conversationId, table.filename)
      .where(
        sql`${table.serviceAccountId} IS NOT NULL AND ${table.projectId} IS NULL AND ${table.conversationId} IS NOT NULL`,
      ),
    uniqueIndex("files_service_account_app_filename_uidx")
      .on(table.serviceAccountId, table.appId, table.filename)
      .where(
        sql`${table.serviceAccountId} IS NOT NULL AND ${table.appId} IS NOT NULL`,
      ),
    uniqueIndex("files_service_account_filename_orphan_uidx")
      .on(table.serviceAccountId, table.filename)
      .where(
        sql`${table.serviceAccountId} IS NOT NULL AND ${table.projectId} IS NULL AND ${table.conversationId} IS NULL AND ${table.appId} IS NULL`,
      ),
    uniqueIndex("files_project_filename_uidx")
      .on(table.projectId, table.filename)
      .where(sql`${table.projectId} IS NOT NULL`),
    check(
      "files_author_chk",
      sql`num_nonnulls(${table.userId}, ${table.serviceAccountId}) = 1`,
    ),
    // exactly one byte location per row; provider-agnostic so adding an
    // external backend later needs no CHECK migration.
    check(
      "files_storage_payload_chk",
      sql`(
        (${table.storageProvider} =  'db' AND ${table.data} IS NOT NULL AND ${table.objectKey} IS NULL)
        OR (${table.storageProvider} <> 'db' AND ${table.objectKey} IS NOT NULL AND ${table.data} IS NULL)
      )`,
    ),
    // `filesystem` and `s3` rows predate blob providers: they have no provider
    // until startup points them at the one created from the deprecated
    // ARCHESTRA_FILE_STORAGE_* variables, so the id is optional for them.
    check(
      "files_blob_provider_chk",
      sql`(
        (${table.storageProvider} = 'db' AND ${table.blobProviderId} IS NULL)
        OR (${table.storageProvider} = 'blob_provider' AND ${table.blobProviderId} IS NOT NULL)
        OR ${table.storageProvider} IN ('filesystem', 's3')
      )`,
    ),
  ],
);

export default filesTable;
