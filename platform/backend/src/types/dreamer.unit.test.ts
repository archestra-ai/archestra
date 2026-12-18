import { describe, expect, test } from "vitest";
import { DreamerInsightKindSchema, DreamerInsightSchema } from "./dreamer";

describe("DreamerInsightKindSchema", () => {
  test.each(["problem", "chore"])("accepts %s", (kind) => {
    expect(DreamerInsightKindSchema.parse(kind)).toBe(kind);
  });

  test.each(["task", "Problem", ""])("rejects %o", (kind) => {
    expect(DreamerInsightKindSchema.safeParse(kind).success).toBe(false);
  });

  test("an insight's kind may be null (one from before kinds), never unknown", () => {
    const shape = DreamerInsightSchema.shape.kind;
    expect(shape.safeParse(null).success).toBe(true);
    expect(shape.safeParse("task").success).toBe(false);
  });
});
