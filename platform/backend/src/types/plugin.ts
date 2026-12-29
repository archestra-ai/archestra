import {
  CreatedByNullableSchema,
  ResourcePermissionGrantSchema,
  ResourceVisibilityScopeSchema,
} from "@archestra/shared";
import { createSelectSchema } from "drizzle-zod";
import { z } from "zod";
import { schema } from "@/database/schema";
import { GitProviderSchema } from "./git-host";
import { LabelWithDetailsSchema } from "./label";
import {
  isSafePluginPath,
  PLUGIN_MAX_FILE_BYTES,
  PLUGIN_MAX_FILES,
  PLUGIN_MAX_TOTAL_BYTES,
} from "./plugin-file-constraints";

export { PLUGIN_DELIVERY_MAX_COUNT } from "@archestra/shared/connection-setup";
export {
  isSafePluginPath,
  PLUGIN_MAX_FILE_BYTES,
  PLUGIN_MAX_FILES,
  PLUGIN_MAX_TOTAL_BYTES,
} from "./plugin-file-constraints";
/** Byte cap on one plugin delivery, kept in whole MiB so messages read cleanly. */
export const PLUGIN_DELIVERY_MAX_MIB = 1110;
export const PLUGIN_DELIVERY_MAX_BYTES = PLUGIN_DELIVERY_MAX_MIB * 1024 * 1024;

export const ClientTypeSchema = z.enum([
  "claude-code",
  "claude-desktop",
  "copilot-cli",
  "codex",
  "cursor",
  "antigravity",
]);
export type ClientType = z.infer<typeof ClientTypeSchema>;

export const PluginSourceKindSchema = z.enum(["manual", "github"]);
export type PluginSourceKind = z.infer<typeof PluginSourceKindSchema>;

export const PluginGithubSyncIntervalSchema = z.enum(["15m", "1h", "1d"]);
export type PluginGithubSyncInterval = z.infer<
  typeof PluginGithubSyncIntervalSchema
>;

export const PluginPlatformSchema = z.enum(["posix", "windows"]);
export type PluginPlatform = z.infer<typeof PluginPlatformSchema>;

export const PluginFileEncodingSchema = z.enum(["utf8", "base64"]);
export type PluginFileEncoding = z.infer<typeof PluginFileEncodingSchema>;

export const PluginFileModeSchema = z.enum(["100644", "100755"]);
export type PluginFileMode = z.infer<typeof PluginFileModeSchema>;

export const SelectPluginSchema = createSelectSchema(schema.pluginsTable, {
  clientType: ClientTypeSchema,
  supportedPlatforms: z.array(PluginPlatformSchema).min(1),
  sourceKind: PluginSourceKindSchema,
  sourceProvider: z.union([GitProviderSchema, z.null()]),
  scope: ResourceVisibilityScopeSchema,
  githubSyncInterval: z.union([PluginGithubSyncIntervalSchema, z.null()]),
})
  // A retired column (see the table), kept out of everything the API says.
  .omit({ enabled: true });

export const SelectPluginFileSchema = createSelectSchema(
  schema.pluginFilesTable,
  {
    encoding: PluginFileEncodingSchema,
    mode: PluginFileModeSchema,
  },
);

export const PluginFileInputSchema = z.object({
  path: z
    .string()
    .min(1)
    .max(512)
    .refine(isSafePluginPath, "File path must be a safe relative path"),
  content: z.string().max(1_024_000),
  encoding: PluginFileEncodingSchema.default("utf8"),
  mode: PluginFileModeSchema.default("100644"),
});

export const PluginFileSetSchema = z
  .object({
    files: z.array(PluginFileInputSchema).min(1).max(PLUGIN_MAX_FILES),
    labels: z.array(LabelWithDetailsSchema).optional(),
  })
  .superRefine(validateFileSet);

export const CreatePluginSchema = z
  .object({
    displayName: z.string().trim().min(1).max(120),
    description: z.string().max(1_000).default(""),
    icon: z
      .string()
      .nullable()
      .optional()
      .describe("Emoji or base64 image data URL shown with the name."),
    clientType: ClientTypeSchema,
    supportedPlatforms: z.array(PluginPlatformSchema).min(1).optional(),
    files: z.array(PluginFileInputSchema).min(1).max(PLUGIN_MAX_FILES),
    labels: z.array(LabelWithDetailsSchema).optional(),
    initialGrants: z.array(ResourcePermissionGrantSchema).max(200).optional(),
  })
  // Strict: the retired scope/teamIds/userIds fields are refused, not
  // silently dropped. Access is set with initialGrants.
  .strict()
  .superRefine(validateFileSet);

export const UpdatePluginSchema = z
  .object({
    displayName: z.string().trim().min(1).max(120).optional(),
    description: z.string().max(1_000).optional(),
    icon: z
      .string()
      .nullable()
      .optional()
      .describe("Emoji or base64 image data URL shown with the name."),
    supportedPlatforms: z.array(PluginPlatformSchema).min(1).optional(),
    clientType: ClientTypeSchema.optional().describe(
      "The client the plugin is for. Manual plugins only: a Git plugin's " +
        "client is the one its repository was imported for. The files are " +
        "left as they are, so they have to suit the new client's layout.",
    ),
    labels: z.array(LabelWithDetailsSchema).optional(),
    githubSource: z
      .object({
        repoUrl: z.string().trim().min(1).max(2_048),
        ref: z.union([z.string().trim().min(1).max(1_024), z.null()]),
        syncInterval: z.union([PluginGithubSyncIntervalSchema, z.null()]),
        authentication: z
          .object({
            githubAppConfigId: z.string().uuid().nullable(),
            githubPatId: z.string().uuid().nullable(),
            gitlabTokenId: z.string().uuid().nullable().optional(),
          })
          .refine(
            (value) =>
              [
                value.githubAppConfigId,
                value.githubPatId,
                value.gitlabTokenId,
              ].filter(Boolean).length <= 1,
            { message: "Choose only one Git authentication method" },
          )
          .optional(),
      })
      .optional(),
    files: z
      .array(PluginFileInputSchema)
      .min(1)
      .max(PLUGIN_MAX_FILES)
      .optional(),
    baseContentHash: z
      .string()
      .optional()
      .describe(
        "The plugin's `contentHash` when `files` was composed. When sent, " +
          "the files are replaced only while the plugin still has that " +
          "hash; otherwise the save is refused with 409. Omit to replace " +
          "the files whatever they are now.",
      ),
  })
  // Strict: the retired scope/teamIds/userIds fields are refused, not
  // silently dropped. Access is edited through the resource permissions API.
  .strict()
  .superRefine((value, ctx) => {
    if (Object.keys(value).length === 0) {
      ctx.addIssue({
        code: "custom",
        message: "At least one field is required",
      });
    }
    if (value.files) validateFileSet(value, ctx);
  });

export const PluginTeamSchema = z.object({ id: z.string(), name: z.string() });
export const PluginUserSchema = z.object({
  id: z.string(),
  name: z.string(),
  email: z.string(),
});

const PublicPluginSchema = SelectPluginSchema.omit({ syncGeneration: true });

/**
 * `createdBy` sits here rather than on the detail schema alone so every plugin
 * a route hands back carries it: the detail page seeds its cache from the
 * update and GitHub-apply responses as well as from the read, and a shape that
 * dropped the creator on those would blank the fact until the next refetch.
 */
export const PluginWithVisibilitySchema = PublicPluginSchema.extend({
  teams: z.array(PluginTeamSchema),
  users: z.array(PluginUserSchema),
  labels: z.array(LabelWithDetailsSchema),
  createdBy: CreatedByNullableSchema,
});

/** One version of a plugin's files, as the history lists it. */
export const SelectPluginVersionSchema = createSelectSchema(
  schema.pluginVersionsTable,
);
export const SelectPluginVersionFileSchema = createSelectSchema(
  schema.pluginVersionFilesTable,
  { encoding: PluginFileEncodingSchema, mode: PluginFileModeSchema },
);
/** A version with the files it holds. */
export const PluginVersionDetailSchema = SelectPluginVersionSchema.extend({
  files: z.array(SelectPluginVersionFileSchema),
});

export const PluginWithFilesSchema = PluginWithVisibilitySchema.extend({
  files: z.array(SelectPluginFileSchema),
});

export const PluginListItemSchema = PluginWithVisibilitySchema.omit({
  githubAppConfigId: true,
  githubPatId: true,
  gitlabTokenId: true,
  lastSyncError: true,
}).extend({
  teams: z.array(PluginTeamSchema),
  users: z.array(PluginUserSchema),
  // Already hydrated by `attachVisibility`; declared here so the list response
  // carries them for the row tags and the label filter.
  labels: z.array(LabelWithDetailsSchema),
  fileCount: z.number().int().nonnegative(),
});

export type Plugin = z.infer<typeof SelectPluginSchema>;
export type PluginFile = z.infer<typeof SelectPluginFileSchema>;
export type PluginVersion = z.infer<typeof SelectPluginVersionSchema>;
export type PluginVersionFile = z.infer<typeof SelectPluginVersionFileSchema>;
export type PluginFileInput = z.infer<typeof PluginFileInputSchema>;
export type CreatePlugin = z.infer<typeof CreatePluginSchema>;
export type UpdatePlugin = z.infer<typeof UpdatePluginSchema>;
export type PluginWithVisibility = z.infer<typeof PluginWithVisibilitySchema>;
export type PluginWithFiles = z.infer<typeof PluginWithFilesSchema>;
export type PluginListItem = z.infer<typeof PluginListItemSchema>;

export function validateFileSet(
  value: { files?: PluginFileInput[] },
  ctx: z.RefinementCtx,
): void {
  const files = value.files ?? [];
  const seen = new Set<string>();
  let totalBytes = 0;
  for (const [index, file] of files.entries()) {
    const lower = file.path.toLowerCase();
    if (seen.has(lower)) {
      ctx.addIssue({
        code: "custom",
        path: ["files", index, "path"],
        message: "File paths must be unique ignoring case",
      });
    }
    seen.add(lower);
    const canonicalBase64 =
      file.encoding !== "base64" || isCanonicalBase64(file.content);
    if (!canonicalBase64) {
      ctx.addIssue({
        code: "custom",
        path: ["files", index, "content"],
        message: "Base64 file content must be canonical and padded",
      });
    }
    const byteLength = canonicalBase64
      ? file.encoding === "base64"
        ? Buffer.from(file.content, "base64").length
        : Buffer.byteLength(file.content, "utf8")
      : 0;
    if (byteLength > PLUGIN_MAX_FILE_BYTES) {
      ctx.addIssue({
        code: "custom",
        path: ["files", index, "content"],
        message: `File exceeds ${PLUGIN_MAX_FILE_BYTES} decoded bytes`,
      });
    }
    totalBytes += byteLength;
  }
  // A plugin whose files are all blank installs nothing: it would sit in the
  // list and hand every installer an empty folder.
  if (files.length > 0 && files.every((file) => file.content.trim() === "")) {
    ctx.addIssue({
      code: "custom",
      path: ["files"],
      message: "At least one file must have content",
    });
  }
  if (totalBytes > PLUGIN_MAX_TOTAL_BYTES) {
    ctx.addIssue({
      code: "custom",
      path: ["files"],
      message: `Plugin exceeds ${PLUGIN_MAX_TOTAL_BYTES} decoded bytes`,
    });
  }
}

function isCanonicalBase64(value: string): boolean {
  if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
    return false;
  }
  return Buffer.from(value, "base64").toString("base64") === value;
}
