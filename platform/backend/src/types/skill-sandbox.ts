import { createInsertSchema, createSelectSchema } from "drizzle-zod";
import { z } from "zod";
import { schema } from "@/database/schema";

/** Discriminator for an ordered sandbox replay event. */
export const SkillSandboxReplayEventKindSchema = z.enum([
  "command",
  "upload",
  "skill_mount",
]);
export type SkillSandboxReplayEventKind = z.infer<
  typeof SkillSandboxReplayEventKindSchema
>;

/** Role of a sandbox file: an uploaded input or an exported output artifact. */
export const SkillSandboxFileKindSchema = z.enum(["upload", "artifact"]);
export type SkillSandboxFileKind = z.infer<typeof SkillSandboxFileKindSchema>;

/**
 * Where a file's bytes live: inline in Postgres (`db`), or in the blob
 * provider the row names (`blob_provider`). `filesystem` and `s3` are rows
 * written while the store was chosen by `ARCHESTRA_FILE_STORAGE_PROVIDER`;
 * startup points them at the blob provider created from those variables.
 */
export const SkillSandboxFileStorageProviderSchema = z.enum([
  "db",
  "blob_provider",
  "filesystem",
  "s3",
]);
export type SkillSandboxFileStorageProvider = z.infer<
  typeof SkillSandboxFileStorageProviderSchema
>;

/**
 * How an upload entered the sandbox (nullable column). `my_file` = copied from
 * the user's persistent My Files storage; these uploads surface in the
 * conversation Files panel.
 */
export const SandboxFileOriginSchema = z.enum(["my_file"]);
export type SandboxFileOrigin = z.infer<typeof SandboxFileOriginSchema>;

export const SelectSkillSandboxSchema = createSelectSchema(
  schema.skillSandboxesTable,
);
export const InsertSkillSandboxSchema = createInsertSchema(
  schema.skillSandboxesTable,
).omit({
  id: true,
  createdAt: true,
});

export const SelectSkillSandboxCommandSchema = createSelectSchema(
  schema.skillSandboxCommandsTable,
);
export const InsertSkillSandboxCommandSchema = createInsertSchema(
  schema.skillSandboxCommandsTable,
).omit({
  id: true,
  createdAt: true,
});

export const SelectSkillSandboxFileSchema = createSelectSchema(
  schema.skillSandboxFilesTable,
  {
    kind: SkillSandboxFileKindSchema,
    origin: SandboxFileOriginSchema.nullable(),
  },
);
export const InsertSkillSandboxFileSchema = createInsertSchema(
  schema.skillSandboxFilesTable,
  {
    kind: SkillSandboxFileKindSchema,
    origin: SandboxFileOriginSchema.nullable().optional(),
  },
).omit({
  id: true,
  createdAt: true,
});

export const SelectSkillSandboxReplayEventSchema = createSelectSchema(
  schema.skillSandboxReplayEventsTable,
  { kind: SkillSandboxReplayEventKindSchema },
);
export const InsertSkillSandboxReplayEventSchema = createInsertSchema(
  schema.skillSandboxReplayEventsTable,
  { kind: SkillSandboxReplayEventKindSchema },
).omit({
  id: true,
  createdAt: true,
});

export const SelectSkillSandboxSkillMountSchema = createSelectSchema(
  schema.skillSandboxSkillMountsTable,
);
export const InsertSkillSandboxSkillMountSchema = createInsertSchema(
  schema.skillSandboxSkillMountsTable,
).omit({
  id: true,
  createdAt: true,
});

/**
 * A sandbox with its owner as one principal id: a person's user id, or
 * `service-account:<id>`. The model maps it to the owner columns.
 */
export type SkillSandbox = Omit<
  z.infer<typeof SelectSkillSandboxSchema>,
  "userId" | "serviceAccountId"
> & { userId: string };
export type InsertSkillSandbox = Omit<
  z.infer<typeof InsertSkillSandboxSchema>,
  "userId" | "serviceAccountId"
> & { userId: string };
export type SkillSandboxCommand = z.infer<
  typeof SelectSkillSandboxCommandSchema
>;
export type InsertSkillSandboxCommand = z.infer<
  typeof InsertSkillSandboxCommandSchema
>;
export type SkillSandboxFile = z.infer<typeof SelectSkillSandboxFileSchema>;
/**
 * An upload row without its payload. The replay listing reads metadata only;
 * bytes load lazily when a spool miss or a small-file inline actually needs
 * them (see `skills-sandbox/upload-spool.ts`).
 */
export type SkillSandboxFileMetadata = Omit<SkillSandboxFile, "data">;
export type InsertSkillSandboxFile = z.infer<
  typeof InsertSkillSandboxFileSchema
>;

/**
 * One row of a user's file listing as the model returns it. `storageProvider` /
 * `objectKey` are the byte-location seam (always `db` / null today).
 */
export type SandboxArtifactRow = {
  id: string;
  filename: string;
  mimeType: string;
  sizeBytes: number;
  createdAt: Date;
  storageProvider: SkillSandboxFileStorageProvider;
  objectKey: string | null;
  blobProviderId: string | null;
  /** Owning project; null = the author's own file. */
  projectId: string | null;
};

/**
 * One file as the My Files surfaces render it. `id` is the file row id used for
 * download via `/api/skill-sandbox/artifacts/:id`; it stays nullable in the
 * wire schema for compatibility but is always set now (Postgres-only storage).
 */
export const SandboxFileListItemSchema = z.object({
  /** Row id for DB-backed files; null for files discovered on disk (no row). */
  id: z.string().uuid().nullable(),
  /**
   * Opaque handle for download/delete: the row id for DB-backed files, or an
   * `fd_`-prefixed encoded path for disk-only files. Always present — use this
   * (not `id`) to build the artifact URL and to delete.
   */
  downloadRef: z.string(),
  filename: z.string(),
  mimeType: z.string(),
  sizeBytes: z.number().int().nonnegative(),
  createdAt: z.date(),
  downloadable: z.boolean(),
  /** Owning project (null = the caller's own file) + its display name. */
  projectId: z.string().uuid().nullable(),
  projectName: z.string().nullable(),
});

export type SandboxFileListItem = z.infer<typeof SandboxFileListItemSchema>;
export type SkillSandboxReplayEvent = z.infer<
  typeof SelectSkillSandboxReplayEventSchema
>;
export type InsertSkillSandboxReplayEvent = z.infer<
  typeof InsertSkillSandboxReplayEventSchema
>;
export type SkillSandboxSkillMount = z.infer<
  typeof SelectSkillSandboxSkillMountSchema
>;
export type InsertSkillSandboxSkillMount = z.infer<
  typeof InsertSkillSandboxSkillMountSchema
>;

/**
 * Branded sandbox id so callers cannot accidentally pass a raw uuid string
 * where the runtime expects a sandbox handle.
 */
export type SandboxId = string & { readonly __brand: "SandboxId" };

export function asSandboxId(id: string): SandboxId {
  return id as SandboxId;
}
