import { createSelectSchema } from "drizzle-zod";
import type { z } from "zod";
import { schema } from "@/database/schema";
import { SkillSandboxFileStorageProviderSchema } from "./skill-sandbox";

export const SelectPersistedFileSchema = createSelectSchema(schema.filesTable, {
  storageProvider: SkillSandboxFileStorageProviderSchema,
});

/**
 * One persistent My Files row (the `files` table), with its author as one
 * principal id: a person's user id, or `service-account:<id>`.
 */
export type PersistedFile = Omit<
  z.infer<typeof SelectPersistedFileSchema>,
  "userId" | "serviceAccountId"
> & { userId: string };

/**
 * Minimal row shape the byte-storage router needs to read or delete a stored
 * blob. `files` rows carry where their bytes are; upload rows
 * (`skill_sandbox_files`, always Postgres bytes) omit that, and a missing
 * provider is treated as `db`. A row stored outside the database must carry
 * its organization, which scopes the lookup of its blob provider.
 */
/** Where a new row's bytes are: the columns to insert with it. */
export type StoredBytes = {
  storageProvider: "db" | "blob_provider";
  data: Buffer | null;
  objectKey: string | null;
  blobProviderId: string | null;
};

export type StoredBlobRow = {
  id: string;
  data: Buffer | null;
  organizationId?: string;
  storageProvider?: z.infer<typeof SkillSandboxFileStorageProviderSchema>;
  objectKey?: string | null;
  blobProviderId?: string | null;
};
