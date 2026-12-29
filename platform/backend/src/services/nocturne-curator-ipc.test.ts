import { describe, expect, test } from "vitest";
import { ResolveTargetArgsSchema } from "./nocturne-curator-ipc";

describe("ResolveTargetArgsSchema", () => {
  test("takes only the compact target the binary sends", () => {
    const parse = (target: unknown) =>
      ResolveTargetArgsSchema.safeParse({ target, citations: ["p1"] }).success;
    expect(parse({ kind: "repo_file", rel_path: "AGENTS.md" })).toBe(true);
    expect(parse({ kind: "personal_rule" })).toBe(true);
    expect(parse({ kind: "repo_file", rel_path: " " })).toBe(false);
    expect(parse({ kind: "personal_skill", name: "" })).toBe(false);
    expect(parse({ kind: "repo_file", rel_path: "a.md", name: "" })).toBe(
      false,
    );
    expect(parse({ kind: "personal_rule", name: null })).toBe(false);
  });
});
