import { z } from "zod";

/** One bullet of what a review's ruling would cover, as the runtime types it. */
export type ReviewScopeItem = z.output<typeof ReviewScopeSchema>[number];

/**
 * Parses a review's stored scope. `undefined` means unknown, so a caller
 * shows the review text; `[]` means the ruling accepts nothing else. A shape
 * this build does not know is unknown too, never a partial list. A
 * `narrowing` item, which reviews staged before the runtime stopped writing
 * them can still hold, is accepted and dropped: accepting a narrowing is the
 * agent's step, not the reviewer's.
 */
export function parseReviewScope(
  json: string | undefined,
): ReviewScopeItem[] | undefined {
  if (json === undefined) return undefined;
  try {
    const parsed = ReviewScopeSchema.safeParse(JSON.parse(json));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

const ReviewRequirementSchema = z.discriminatedUnion("type", [
  z.object({ type: z.literal("trust"), required: z.string() }),
  z.object({ type: z.literal("public_audience") }),
  z.object({ type: z.literal("audience"), readers: z.array(z.string()) }),
  z.object({ type: z.literal("effect"), excludes: z.string() }),
]);

const ReviewScopeItemSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("attention"),
    mark: z.string(),
    text: z.string(),
  }),
  z.object({
    kind: z.literal("requirement"),
    requirement: ReviewRequirementSchema,
    text: z.string(),
  }),
  z.object({ kind: z.literal("narrowing") }),
]);

const ReviewScopeSchema = z
  .array(ReviewScopeItemSchema)
  .transform((items) =>
    items.flatMap((item) => (item.kind === "narrowing" ? [] : [item])),
  );
