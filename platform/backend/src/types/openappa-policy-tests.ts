import { createSelectSchema } from "drizzle-zod";
import { z } from "zod";
import { openappaPolicyTestRunsTable } from "@/database/schemas/openappa-policy-tests";
import { GuardrailsValidationSchema } from "./guardrails-policy";

export const PolicyTestDirectorySchema = z
  .string()
  .min(1)
  .max(240)
  .regex(/^[a-zA-Z0-9_.-]+(?:\/[a-zA-Z0-9_.-]+)*$/)
  .refine(
    (path) => !path.split("/").some((part) => part === "." || part === ".."),
    "Use a repository-relative directory",
  );
export const PolicyTestFileSchema = z.strictObject({
  path: PolicyTestDirectorySchema.refine(
    (path) => path.endsWith(".appa"),
    "Validation files must end in .appa",
  ),
  content: z
    .string()
    .max(65536)
    .refine(
      (content) => Buffer.byteLength(content) <= 65536,
      "Validation file exceeds 64 KiB",
    ),
});
export const PolicyTestFilesSchema = z
  .array(PolicyTestFileSchema)
  .max(32)
  .refine(
    (files) => new Set(files.map((file) => file.path)).size === files.length,
    "Validation file paths must be unique",
  )
  .refine(
    (files) =>
      files.reduce((size, file) => size + Buffer.byteLength(file.content), 0) <=
      524288,
    "Validation collection exceeds 512 KiB",
  );
export type PolicyTestFile = z.infer<typeof PolicyTestFileSchema>;
export const InspectPolicyTestsSchema = z.strictObject({
  files: PolicyTestFilesSchema,
});
export const PolicyTestInspectionSchema = z.object({
  files: z.array(
    z.object({
      path: z.string(),
      tools: z.array(z.string()),
      assertionCount: z.number().int().nonnegative().nullable(),
      error: z.string().nullable(),
    }),
  ),
});
export const PolicyTestCollectionSchema = z.object({
  source: z.enum(["local", "github"]),
  files: PolicyTestFilesSchema,
  version: z.string(),
  sourceCommit: z.string().nullable(),
  directory: z.string(),
  activeDirectory: z.string(),
  error: z.string().nullable(),
  /**
   * Where each environment's validations are kept, the built-in environment
   * first. The built-in environment's folder is the validations' own: the
   * directory under Git sync, and the collection's root (`""`) without it,
   * where every path outside `environments/` is its file. Another
   * environment's folder is told by its id, never by its name, and a file
   * directly in it is that environment's. `runsIn` says which environment
   * each file belongs to.
   */
  environments: z.array(
    z.object({
      /** The environment's id, or `default` for the built-in one. */
      environment: z.string(),
      name: z.string(),
      /** The folder, from the repository root or the local collection's root. */
      folder: z.string(),
    }),
  ),
  /**
   * Why the environments' folders could not be read from the repository;
   * their validations cannot run until they can. Null when they were read.
   */
  environmentsError: z.string().nullable(),
  /**
   * The environment each validation belongs to and runs in: the built-in
   * one for a file of the validations' own folder, and the environment
   * whose folder holds it for any other. A file in no folder validations
   * are kept in is left out.
   */
  runsIn: z.array(
    z.object({
      path: z.string(),
      environment: z.string(),
      name: z.string(),
    }),
  ),
});
export type PolicyTestCollection = z.infer<typeof PolicyTestCollectionSchema>;
const PolicyTestStepSchema = z.object({
  line: z.number().int().nonnegative(),
  tool: z.string(),
  expected: z.string(),
  actual: z.string().nullable(),
  status: z.enum(["passed", "failed", "cannot_run"]),
  error: z.string().nullable().optional(),
  /** Why a blocked call was blocked; runs recorded before it have none. */
  reasons: z.array(z.string()).optional(),
});
export const PolicyTestResultSchema = z.object({
  path: z.string(),
  assertionCount: z.number().int().nonnegative(),
  status: z.enum(["passed", "failed", "cannot_run"]),
  error: z.string().nullable().optional(),
  contentHash: z.string(),
  /** Wall time replay spent on the file; absent on runs recorded before it was measured. */
  durationMs: z.number().int().nonnegative().optional(),
  steps: z.array(PolicyTestStepSchema),
});
export const PolicyTestRunResultSchema = z.object({
  trigger: z.enum(["manual", "github_sync", "policy_change"]).optional(),
  /** Set when the run replayed only some of the saved files. */
  partial: z.boolean().optional(),
  executionError: z.string().optional(),
  source: z.enum(["local", "github"]),
  sourceVersion: z.string(),
  sourceCommit: z.string().nullable(),
  definitionHash: z.string(),
  policyRevision: z.number().int().nonnegative(),
  policyHash: z.string(),
  effectivePolicyHash: z.string(),
  engineVersion: z.string(),
  draft: z.boolean(),
  files: z.array(PolicyTestResultSchema),
  validation: GuardrailsValidationSchema,
});
export type PolicyTestRunResult = z.infer<typeof PolicyTestRunResultSchema>;
export const PolicyTestRunSchema = createSelectSchema(
  openappaPolicyTestRunsTable,
)
  .omit({ organizationId: true, result: true })
  .extend(PolicyTestRunResultSchema.shape);
export const UpdatePolicyTestsSchema = z.strictObject({
  files: PolicyTestFilesSchema,
  expectedVersion: z.string(),
});
export const RunPolicyTestsSchema = z.strictObject({
  files: PolicyTestFilesSchema.refine(
    (files) => files.length > 0,
    "Select at least one validation file",
  ),
  sourceVersion: z.string(),
  directory: PolicyTestDirectorySchema.default("traces"),
  /** Run only these saved files instead of the whole suite. */
  partial: z.boolean().optional(),
  /**
   * Set to stream this run's progress to the requesting user's open sockets as
   * `openappa_validation_progress` messages carrying this token.
   */
  progressToken: z.string().uuid().optional(),
});
export const PreviewPolicyTestSchema = RunPolicyTestsSchema.omit({
  partial: true,
  progressToken: true,
}).extend({
  files: PolicyTestFilesSchema.refine(
    (files) => files.length === 1,
    "An editor preview runs exactly one validation file",
  ),
});
