import { z } from "zod";

// Limits on what one inventory may carry. Defined first: the schemas below
// read them as the module loads.
const NAME_MAX = 1_000;
const PATH_MAX = 4_096;
const VERSION_MAX = 100;
const KEY_MAX = 256;
const KEYS_MAX = 200;
const ARGS_MAX = 200;
const HARNESSES_MAX = 10;
const MCP_SERVERS_MAX = 1_000;
const SKILLS_MAX = 2_000;
const DESCRIPTION_MAX = 10_000;
/** One SKILL.md; the marketplace refuses larger ones with a reason. */
const SKILL_TEXT_MAX = 2 * 1024 * 1024;
/** One file of a skill, as text or base64. */
const SKILL_FILE_MAX = 8 * 1024 * 1024;
const SKILL_FILES_MAX = 500;
/** The whole inventory, with the files of the person's own skills. */
export const MY_AI_INVENTORY_BODY_MAX = 64 * 1024 * 1024;

// === Enums ===

/** The coding harnesses whose setup the `archestra` program reads. */
export const MyAiHarnessIdSchema = z.enum(["claude_code", "codex"]);
export type MyAiHarnessId = z.infer<typeof MyAiHarnessIdSchema>;

export const MyAiPlatformSchema = z.enum(["macos", "linux", "windows"]);
export type MyAiPlatform = z.infer<typeof MyAiPlatformSchema>;

/** Where a harness keeps an MCP server: for the person, a project, or a plugin. */
export const MyAiServerScopeSchema = z.enum([
  "user",
  "project",
  "local",
  "plugin",
]);
export type MyAiServerScope = z.infer<typeof MyAiServerScopeSchema>;

export const MyAiTransportSchema = z.enum(["stdio", "http", "sse"]);
export type MyAiTransport = z.infer<typeof MyAiTransportSchema>;

/** Where a harness found a skill. Only `user` skills go to the marketplace. */
export const MyAiSkillSourceSchema = z.enum([
  "user",
  "project",
  "plugin",
  "system",
  "synced",
]);
export type MyAiSkillSource = z.infer<typeof MyAiSkillSourceSchema>;

// === Request body ===

const KeyNamesSchema = z
  .array(z.string().min(1).max(KEY_MAX))
  .max(KEYS_MAX)
  .nullish()
  .transform((keys) => keys ?? []);

/** An optional text; `null` and a missing field mean the same. */
const optionalText = (max: number) =>
  z
    .string()
    .max(max)
    .nullish()
    .transform((value) => value ?? undefined);

export const MyAiReportedServerSchema = z
  .object({
    harness: MyAiHarnessIdSchema,
    scope: MyAiServerScopeSchema,
    /** The project folder or the plugin's name. */
    scopeRef: optionalText(PATH_MAX),
    name: z.string().trim().min(1).max(NAME_MAX),
    transport: MyAiTransportSchema,
    command: optionalText(PATH_MAX),
    args: z
      .array(z.string().max(PATH_MAX))
      .max(ARGS_MAX)
      .nullish()
      .transform((args) => args ?? []),
    cwd: optionalText(PATH_MAX),
    url: optionalText(PATH_MAX),
    /** Names only: the program never sends a value. */
    envKeys: KeyNamesSchema,
    headerKeys: KeyNamesSchema,
    /** The env and header keys whose values were written in the config itself. */
    inlineSecretKeys: KeyNamesSchema,
    enabled: z
      .boolean()
      .nullish()
      .transform((enabled) => enabled ?? true),
  })
  .strict()
  .superRefine((server, ctx) => {
    if (server.transport === "stdio" && !server.command) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "A stdio server needs its command",
        path: ["command"],
      });
    }
    if (server.transport !== "stdio" && !server.url) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "An http or sse server needs its url",
        path: ["url"],
      });
    }
  });
export type MyAiReportedServer = z.infer<typeof MyAiReportedServerSchema>;

const MyAiSkillFileSchema = z
  .object({
    path: z.string().min(1).max(PATH_MAX),
    content: z.string().max(SKILL_FILE_MAX),
    encoding: z
      .enum(["utf8", "base64"])
      .nullish()
      .transform((encoding) => encoding ?? "utf8"),
  })
  .strict();

export const MyAiReportedSkillSchema = z
  .object({
    harness: MyAiHarnessIdSchema,
    source: MyAiSkillSourceSchema,
    /** The project folder or the plugin's name. */
    sourceRef: optionalText(PATH_MAX),
    name: z.string().trim().min(1).max(NAME_MAX),
    description: z
      .string()
      .max(DESCRIPTION_MAX)
      .nullish()
      .transform((description) => description ?? ""),
    /** SHA-256 of the skill's folder, in hex. */
    digest: z.string().regex(/^[0-9a-f]{64}$/, "a SHA-256 in hex"),
    /** The SKILL.md: sent for the person's own skills only. */
    content: optionalText(SKILL_TEXT_MAX),
    files: z
      .array(MyAiSkillFileSchema)
      .max(SKILL_FILES_MAX)
      .nullish()
      .transform((files) => files ?? undefined),
  })
  .strict()
  .superRefine((skill, ctx) => {
    if (
      skill.source !== "user" &&
      (skill.content !== undefined || skill.files !== undefined)
    ) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: "Send content and files for user skills only",
        path: ["content"],
      });
    }
  });
export type MyAiReportedSkill = z.infer<typeof MyAiReportedSkillSchema>;

export const MyAiHarnessSchema = z
  .object({
    id: MyAiHarnessIdSchema,
    version: z
      .string()
      .max(VERSION_MAX)
      .nullish()
      .transform((version) => version ?? null),
  })
  .strict();
export type MyAiHarness = z.infer<typeof MyAiHarnessSchema>;

export const MyAiDeviceSchema = z
  .object({
    hostname: z.string().trim().min(1).max(NAME_MAX),
    platform: MyAiPlatformSchema,
  })
  .strict();
export type MyAiDevice = z.infer<typeof MyAiDeviceSchema>;

export const PutMyAiInventoryBodySchema = z
  .object({
    device: MyAiDeviceSchema,
    harnesses: z
      .array(MyAiHarnessSchema)
      .max(HARNESSES_MAX)
      .refine(
        (harnesses) =>
          new Set(harnesses.map(({ id }) => id)).size === harnesses.length,
        "Name each harness once",
      ),
    mcpServers: z.array(MyAiReportedServerSchema).max(MCP_SERVERS_MAX),
    skills: z.array(MyAiReportedSkillSchema).max(SKILLS_MAX),
  })
  .strict();
export type PutMyAiInventoryBody = z.infer<typeof PutMyAiInventoryBodySchema>;

// === Stored ===

/** What became of a reported skill in the skill marketplace. */
export const MyAiSkillMarketplaceSchema = z.discriminatedUnion("status", [
  z.object({ status: z.literal("uploaded"), skillId: z.string() }),
  z.object({ status: z.literal("not_uploaded"), reason: z.string() }),
  z.object({ status: z.literal("failed"), reason: z.string() }),
]);
export type MyAiSkillMarketplace = z.infer<typeof MyAiSkillMarketplaceSchema>;

/** A reported skill as stored: its text lives in the marketplace, not here. */
export type MyAiStoredSkill = Omit<MyAiReportedSkill, "content" | "files"> & {
  marketplace: MyAiSkillMarketplace;
};

// === Responses ===

export const PutMyAiInventoryResponseSchema = z.object({
  mcpServers: z.number().int(),
  skills: z.number().int(),
  skillsUploaded: z.number().int(),
  skillsUnchanged: z.number().int(),
  skillsFailed: z.number().int(),
});
export type PutMyAiInventoryResponse = z.infer<
  typeof PutMyAiInventoryResponseSchema
>;

export const MyAiServerNoteSchema = z.object({
  kind: z.enum([
    "inline_secrets",
    "depends_on_computer",
    "already_archestra",
    "disabled",
  ]),
  /** How many: the inline secrets' keys; null for the other notes. */
  count: z.number().int().nullable(),
});
export type MyAiServerNote = z.infer<typeof MyAiServerNoteSchema>;

/**
 * What happens to a server: it moves to the deployment, it stays on the
 * computer it runs from, or it is left alone (it already goes through the
 * deployment, or the person turned it off).
 */
export const MyAiServerOutcomeSchema = z.enum([
  "moves",
  "stays_on_computer",
  "already_archestra",
  "disabled",
]);
export type MyAiServerOutcome = z.infer<typeof MyAiServerOutcomeSchema>;

export const MyAiServerSourceSchema = z.object({
  harness: MyAiHarnessIdSchema,
  scope: MyAiServerScopeSchema,
  scopeRef: z.string().nullable(),
  name: z.string(),
  enabled: z.boolean(),
});

export const MyAiServerSchema = z.object({
  /** Stable for one inventory: the server's merge key. */
  id: z.string(),
  name: z.string(),
  transport: MyAiTransportSchema,
  /** Every place the server was found; the first is the one shown. */
  sources: z.array(MyAiServerSourceSchema),
  notes: z.array(MyAiServerNoteSchema),
  outcome: MyAiServerOutcomeSchema,
  /**
   * The server's config as the deployment would keep it, with key names
   * only: each env and header value is a reference to a secret.
   */
  config: z.record(z.string(), z.unknown()),
});
export type MyAiServer = z.infer<typeof MyAiServerSchema>;

export const MyAiSkillSchema = z.object({
  /** The skill's digest. */
  id: z.string(),
  name: z.string(),
  description: z.string(),
  sources: z.array(
    z.object({
      harness: MyAiHarnessIdSchema,
      source: MyAiSkillSourceSchema,
      sourceRef: z.string().nullable(),
    }),
  ),
  marketplace: MyAiSkillMarketplaceSchema,
});
export type MyAiSkill = z.infer<typeof MyAiSkillSchema>;

export const MyAiViewSchema = z.object({
  /** Null until the person's program reports. */
  device: z
    .object({ hostname: z.string(), platform: MyAiPlatformSchema })
    .nullable(),
  harnesses: z.array(
    z.object({ id: MyAiHarnessIdSchema, version: z.string().nullable() }),
  ),
  reportedAt: z.date().nullable(),
  servers: z.array(MyAiServerSchema),
  skills: z.array(MyAiSkillSchema),
});
export type MyAiView = z.infer<typeof MyAiViewSchema>;
