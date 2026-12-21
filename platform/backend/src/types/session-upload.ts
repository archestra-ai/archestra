import type * as Wire from "@archestra/nocturne-rs/wire";
import type { NocturneTriage } from "@archestra/shared/nocturne";
import { z } from "zod";

// Limits on what an upload may carry. Defined first: the schemas below read
// them as the module loads.
const PATH_MAX = 1_024;
const NAME_MAX = 1_000;
const FILES_PER_SESSION_MAX = 1_000;
const SETUP_ITEMS_MAX = 2_000;
/** One rule file or one skill's file. */
const SETUP_TEXT_MAX = 1024 * 1024;
/** The gzip of one session file, as it arrives. */
export const SESSION_FILE_BODY_MAX = 256 * 1024 * 1024;
/** One session file, unpacked: what Postgres keeps in one value, with room. */
export const SESSION_FILE_SIZE_MAX = 900 * 1024 * 1024;

// === Enums ===

/** The coding agents whose sessions the `archestra` program uploads. */
export const CodingSessionClientIdSchema = z.enum(["claude-code"]);
export type CodingSessionClientId = z.infer<typeof CodingSessionClientIdSchema>;

export const AgentSetupItemKindSchema = z.enum(["rule", "skill"]);
export type AgentSetupItemKind = z.infer<typeof AgentSetupItemKindSchema>;

/** For whom a rule file or a skill is: the person, a repo, or a folder in no repo. */
export const AgentSetupItemScopeSchema = z.union([
  z.literal("personal"),
  z.object({ repo: z.string().max(NAME_MAX) }).strict(),
  z.object({ folder: z.string().max(NAME_MAX) }).strict(),
]);
export type AgentSetupItemScope = z.infer<typeof AgentSetupItemScopeSchema>;

/**
 * Where the nocturne's review of an uploaded session got to. The Miner reviews
 * the session in pieces, cut at its compactions; `pieces` holds each piece by
 * its id (`<session id>`, then `<session id>-c<n>`).
 */
export type CodingSessionMinerState = {
  minerVersion: string;
  pieces: Record<string, CodingSessionPieceState>;
};

/**
 * One piece of a session: the Miner's record, which the next review goes on
 * from, and its checkpoint, how much of the piece the record covers; a piece
 * the Miner skipped as private has `skipped` instead.
 */
export type CodingSessionPieceState = {
  checkpoint: Wire.MinerCheckpoint | null;
  record: Wire.Record | null;
  skipped: string | null;
  /**
   * The triage of the review in flight, kept until its record is published:
   * a request re-planned (a batch's revalidation, an answer applied) reuses
   * it instead of asking again. Never kept for a piece skipped as private.
   */
  triage?: NocturneTriage;
};

// === Request bodies ===

const Sha256Schema = z.string().regex(/^[0-9a-f]{64}$/, "a SHA-256 in hex");

/** A file of a session, relative to the client's project folder. */
export const SessionFilePathSchema = z
  .string()
  .min(1)
  .max(PATH_MAX)
  .refine(isRelativeFilePath, "a relative path of a file, with `/`");

export const SessionIdSchema = z
  .string()
  .min(1)
  .max(200)
  .regex(/^[A-Za-z0-9][A-Za-z0-9._-]*$/, "a session id");

const SessionFileSchema = z.object({
  path: SessionFilePathSchema,
  size: z.number().int().min(0).max(SESSION_FILE_SIZE_MAX),
  sha256: Sha256Schema,
});

export type CodingSessionFileEntry = z.infer<typeof SessionFileSchema>;

export const PutCodingSessionBodySchema = z.object({
  repo: z.string().max(NAME_MAX),
  project: z.string().trim().min(1).max(NAME_MAX),
  title: z.string().max(NAME_MAX),
  startedAt: z.coerce.date().nullable(),
  endedAt: z.coerce.date().nullable(),
  checkout: z.string().max(NAME_MAX).default(""),
  files: z
    .array(SessionFileSchema)
    .min(1)
    .max(FILES_PER_SESSION_MAX)
    .refine(
      (files) => new Set(files.map(({ path }) => path)).size === files.length,
      "Name each file once",
    ),
});
export type PutCodingSessionBody = z.infer<typeof PutCodingSessionBodySchema>;

export const AgentSetupItemInputSchema = z.object({
  kind: AgentSetupItemKindSchema,
  path: z.string().trim().min(1).max(PATH_MAX),
  label: z.string().trim().min(1).max(NAME_MAX),
  name: z.string().max(NAME_MAX).default(""),
  scope: AgentSetupItemScopeSchema,
  description: z.string().max(NAME_MAX).default(""),
  sha256: Sha256Schema,
  /** Left out when the deployment has the file at this hash already. */
  text: z.string().max(SETUP_TEXT_MAX).optional(),
  /** When the file last changed on the computer, read with its text. */
  mtime: z.coerce.date().optional(),
});
export type AgentSetupItemInput = z.infer<typeof AgentSetupItemInputSchema>;

/** One personal file after Apply or Undo. A missing file is an explicit removal. */
export const PutAgentSetupItemBodySchema = z.union([
  z
    .object({
      item: AgentSetupItemInputSchema.extend({
        scope: z.literal("personal"),
        text: AgentSetupItemInputSchema.shape.text.unwrap(),
      }),
    })
    .strict(),
  z.object({ remove: AgentSetupItemInputSchema.shape.path }).strict(),
]);
export type PutAgentSetupItemBody = z.infer<typeof PutAgentSetupItemBodySchema>;

export const PutAgentSetupBodySchema = z.object({
  items: z
    .array(AgentSetupItemInputSchema)
    .max(SETUP_ITEMS_MAX)
    .refine(
      (items) => new Set(items.map(({ path }) => path)).size === items.length,
      "Name each file once",
    ),
});

// === Responses ===

export const SessionUploadStateSchema = z.object({
  /** Send the final setup PUT even when no file changed. */
  needsSetup: z.boolean(),
  sessions: z.array(
    z.object({
      clientId: CodingSessionClientIdSchema,
      sessionId: z.string(),
      files: z.array(SessionFileSchema),
    }),
  ),
  setup: z.array(z.object({ path: z.string(), sha256: z.string() })),
});
export type SessionUploadState = z.infer<typeof SessionUploadStateSchema>;

export const MissingResponseSchema = z.object({ missing: z.array(z.string()) });

export const PutSessionFileResponseSchema = SessionFileSchema;

// === internal ===

/** `a/b.jsonl`: no empty, `.` or `..` part, no `\`, no leading `/`. */
function isRelativeFilePath(path: string): boolean {
  if (path.includes("\\") || path.includes("\0")) return false;
  return path
    .split("/")
    .every((part) => part !== "" && part !== "." && part !== "..");
}
