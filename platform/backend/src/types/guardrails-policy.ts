import { createSelectSchema } from "drizzle-zod";
import { z } from "zod";
import {
  guardrailsEnvironmentPolicyRevisionsTable,
  guardrailsPolicyRevisionsTable,
} from "@/database/schemas/guardrails-policy";
import { GuardrailsPolicyContentSchema } from "./guardrails-policy-proposal";

export const UnsupportedAppaClientActionSchema = z.enum(["bypass", "block"]);
export type UnsupportedAppaClientAction = z.infer<
  typeof UnsupportedAppaClientActionSchema
>;

/**
 * What happens to a call waiting for human approval: it waits for a person
 * (`block`), or the platform lets it through and records a yell in sessions
 * no person answers for (`unattended`: Agent Runtime runs and workloads) or in
 * every session (`everywhere`).
 */
export const HumanApprovalModeSchema = z.enum([
  "block",
  "unattended",
  "everywhere",
]);
export type HumanApprovalMode = z.infer<typeof HumanApprovalModeSchema>;

/**
 * What happens to a call no remedy can lift: it is refused (`refuse`), or the
 * platform lets it through and records a yell (`allow`). The `blocked` mark is
 * always refused.
 */
export const UnapprovableBlockModeSchema = z.enum(["refuse", "allow"]);
export type UnapprovableBlockMode = z.infer<typeof UnapprovableBlockModeSchema>;

export const GuardrailsModeSchema = z.enum(["off", "observe", "enforce"]);
export type GuardrailsMode = z.infer<typeof GuardrailsModeSchema>;

/**
 * Who answers what a person would be asked, in Enforce: the person (`ask`),
 * or the platform, in sessions an Agent Runtime credential opened
 * (`auto_unattended`) or in every session (`auto_everywhere`).
 */
export const PersonApprovalSchema = z.enum([
  "ask",
  "auto_unattended",
  "auto_everywhere",
]);
export type PersonApproval = z.infer<typeof PersonApprovalSchema>;

/** Attention marks the Observe approver never attends. */
export const EnforcedMarksSchema = z
  .array(
    z
      .string()
      .trim()
      .min(1)
      .max(128)
      .refine((mark) => !mark.includes("\u0000"), "A mark cannot contain NUL"),
  )
  .max(64)
  .refine((marks) => new Set(marks).size === marks.length, "Duplicate mark");

export const GuardrailsPolicySchema = createSelectSchema(
  guardrailsPolicyRevisionsTable,
).extend({ updatedAt: z.coerce.date().nullable() });
export const ValidateGuardrailsPolicySchema = z.strictObject({
  content: GuardrailsPolicyContentSchema.min(1),
});
export const UpdateGuardrailsPolicySchema =
  ValidateGuardrailsPolicySchema.extend({
    expectedRevision: z.number().int().nonnegative(),
  });
export const GuardrailsValidationSchema = z.object({
  valid: z.boolean(),
  errors: z.array(z.string()),
  /** Valid, but composed degraded: a battery the document names governs nothing. */
  warnings: z.array(z.string()),
});
export type GuardrailsPolicy = z.infer<typeof GuardrailsPolicySchema>;

/**
 * An environment as a policy level names it: its id, or `default` for the
 * built-in environment, which has no row of its own.
 */
export const EnvironmentRefSchema = z.union([
  z.string().uuid(),
  z.literal("default"),
]);

/** One revision of an environment's own level of the policy. */
export const GuardrailsEnvironmentPolicySchema = createSelectSchema(
  guardrailsEnvironmentPolicyRevisionsTable,
).extend({ updatedAt: z.coerce.date().nullable() });
export type GuardrailsEnvironmentPolicy = z.infer<
  typeof GuardrailsEnvironmentPolicySchema
>;

export const UpdateGuardrailsEnvironmentPolicySchema = z.strictObject({
  content: GuardrailsPolicyContentSchema,
  expectedRevision: z.number().int().nonnegative(),
});
export const ValidateGuardrailsEnvironmentPolicySchema = z.strictObject({
  content: GuardrailsPolicyContentSchema,
});

/** One environment as the policy's levels list it. */
export const GuardrailsPolicyEnvironmentSchema = z.object({
  /** The environment's id, or `default` for the built-in one. */
  id: EnvironmentRefSchema,
  name: z.string(),
  /**
   * Whether it is the built-in environment. Its policy is the policy itself,
   * with the batteries: every other environment follows it, under rules of
   * its own.
   */
  isDefault: z.boolean(),
  /** Whether new MCP servers are put in this environment unless another is picked. */
  newServersDefault: z.boolean(),
  /**
   * Whether it holds rules of its own on top of the built-in environment's
   * policy, which it follows alone when not. Always false for the built-in
   * environment.
   */
  hasOverrides: z.boolean(),
  /** The latest saved revision of its level; 0 when it was never saved. */
  revision: z.number().int().nonnegative(),
  /** How many MCP servers it holds. */
  servers: z.number().int().nonnegative(),
  /** Whether the caller may change its level. */
  canUpdate: z.boolean(),
});
export type GuardrailsPolicyEnvironment = z.infer<
  typeof GuardrailsPolicyEnvironmentSchema
>;

/**
 * The repository files an environment's own policy includes from its folder,
 * in include order, as Git sync last accepted them.
 */
export const GuardrailsEnvironmentPolicyFilesSchema = z.object({
  files: z.array(
    z.object({
      /** The file's path from the policy file's folder. */
      path: z.string(),
      /** Its path within the environment's folder, as the include names it. */
      name: z.string(),
      /** Whether it holds one MCP server's rules: a file of the servers' folder. */
      mcpServerRules: z.boolean(),
      content: z.string(),
    }),
  ),
});
export type GuardrailsEnvironmentPolicyFiles = z.infer<
  typeof GuardrailsEnvironmentPolicyFilesSchema
>;

/** The served policy as one environment follows it; null when none is served. */
export const GuardrailsEnvironmentEffectivePolicySchema = z.object({
  content: z.string().nullable(),
});

export const GuardrailsAnnotationRequestSchema = z.looseObject({
  version: z.literal(1),
  kind: z.literal("annotation"),
});
export const GuardrailsAnnotationSchema = z.object({
  version: z.literal(1),
  answer: z.object({
    delta: z.strictObject({}),
    requires: z.object({
      history: z.array(z.never()),
      attention: z.array(z.never()),
    }),
    emits: z.array(z.never()),
  }),
});
