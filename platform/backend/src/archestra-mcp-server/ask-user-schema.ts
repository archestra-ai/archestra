import { z } from "zod";

// Declared first: the exported schemas below are built from them.
const AskUserOptionSchema = z
  .object({
    label: z.string().min(1).max(200).describe("The option shown to the user."),
    description: z
      .string()
      .max(500)
      .optional()
      .describe("Optional extra detail shown next to the option."),
  })
  .strict();

// A plain string is the label alone; models often write options that way.
const AskUserOptionsSchema = z
  .array(
    z.union([
      AskUserOptionSchema,
      z
        .string()
        .min(1)
        .max(200)
        .transform((label) => ({ label })),
    ]),
  )
  .min(2)
  .max(12);

export const AskUserSchema = z.object({
  question: z
    .string()
    .min(1)
    .max(2000)
    .describe(
      "The question shown above the options, as plain text. Put links and commands in your reply text.",
    ),
  header: z
    .string()
    .trim()
    .min(1)
    .max(30)
    .optional()
    .describe(
      "A very short label shown as the question's tab, e.g. 'Visibility'.",
    ),
  options: AskUserOptionsSchema.optional().describe(
    "The options the user can pick, each a label string or an object with a label and description. Labels must be unique. Required unless remedy_offer_ids names exactly one review awaiting approval; then the platform shows its own fixed choices and ignores these.",
  ),
  allowMultiple: z
    .boolean()
    .optional()
    .describe(
      "When true, the user may select more than one option. Defaults to false (exactly one).",
    ),
  remedy_offer_ids: z
    .array(z.string().min(1).max(128))
    .max(12)
    .optional()
    .describe(
      "Exact offer IDs from the blocked ruling that this question asks the user to decide: a review execute_remedy_plan requires, or a plan that would prevent what the user asked for. Say in the question what it would prevent. Omit for ordinary questions.",
    ),
});

export const OrdinaryAskUserSchema = AskUserSchema.extend({
  options: AskUserOptionsSchema,
});

/**
 * Whether model-written ask_user arguments make an ordinary question this
 * tool would show. A proxy that hands the call to a client's own question
 * tool checks it first, so the client never shows one the gateway refuses.
 */
export function isOrdinaryAskUserQuestion(args: unknown): boolean {
  const parsed = OrdinaryAskUserSchema.safeParse(args);
  return parsed.success && hasDistinctLabels(parsed.data.options);
}

export function hasDistinctLabels(
  options: readonly { label: string }[],
): boolean {
  return new Set(options.map((option) => option.label)).size === options.length;
}
