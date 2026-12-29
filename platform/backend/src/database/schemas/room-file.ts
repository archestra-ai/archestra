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
import blobProvidersTable from "./blob-provider";
import roomsTable from "./room";
import roomMessagesTable from "./room-message";
import usersTable from "./user";

const bytea = customType<{ data: Buffer; driverParam: Buffer }>({
  dataType() {
    return "bytea";
  },
});

/**
 * A file uploaded to a room. Until a message attaches it (`message_id`), only
 * its uploader can read it; after that, the room's members can.
 *
 * The `storage_provider` / `data` / `object_key` / `blob_provider_id` columns
 * match `files` and `kb_files`, so `skills-sandbox/file-storage.ts`'s
 * `readRowBytes` works on these rows unchanged. The organization is the
 * room's, so a reader passes it alongside the row.
 */
const roomFilesTable = pgTable(
  "room_files",
  {
    id: uuid("id").primaryKey().defaultRandom(),
    roomId: uuid("room_id")
      .notNull()
      .references(() => roomsTable.id, { onDelete: "cascade" }),
    /** Null until a message attaches the file. */
    messageId: uuid("message_id").references(() => roomMessagesTable.id, {
      onDelete: "cascade",
    }),
    uploadedBy: text("uploaded_by")
      .notNull()
      .references(() => usersTable.id, { onDelete: "cascade" }),
    /** Makes a retried upload return the first file instead of a second. */
    clientRequestId: text("client_request_id").notNull(),
    name: text("name").notNull(),
    sizeBytes: integer("size_bytes").notNull(),
    storageProvider: text("storage_provider")
      .$type<SkillSandboxFileStorageProvider>()
      .notNull()
      .default("db"),
    /** Bytes when storage_provider = 'db'; null when object_key is set. */
    data: bytea("data"),
    /** Object key relative to the blob provider's key prefix. */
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
    uniqueIndex("room_files_room_uploader_request_uidx").on(
      table.roomId,
      table.uploadedBy,
      table.clientRequestId,
    ),
    index("room_files_message_id_idx").on(table.messageId),
    index("room_files_blob_provider_id_idx")
      .on(table.blobProviderId)
      .where(sql`${table.blobProviderId} IS NOT NULL`),
    // Exactly one byte location per row; provider-agnostic, mirroring `files`.
    check(
      "room_files_storage_payload_chk",
      sql`(
        (${table.storageProvider} =  'db' AND ${table.data} IS NOT NULL AND ${table.objectKey} IS NULL)
        OR (${table.storageProvider} <> 'db' AND ${table.objectKey} IS NOT NULL AND ${table.data} IS NULL)
      )`,
    ),
    // Mirrors `files_blob_provider_chk`: a `blob_provider` row names its
    // provider, a `db` row names none.
    check(
      "room_files_blob_provider_chk",
      sql`(
        (${table.storageProvider} = 'db' AND ${table.blobProviderId} IS NULL)
        OR (${table.storageProvider} = 'blob_provider' AND ${table.blobProviderId} IS NOT NULL)
        OR ${table.storageProvider} IN ('filesystem', 's3')
      )`,
    ),
  ],
);

export default roomFilesTable;
