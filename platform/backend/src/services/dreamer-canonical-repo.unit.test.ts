import { describe, expect, test } from "vitest";
import { canonicalRepoOf } from "./dreamer-canonical-repo";
import { canonicalRepoCases } from "./dreamer-canonical-repo.test-cases";

describe("canonicalRepoOf", () => {
  test.each(canonicalRepoCases)("$raw", ({ raw, expected }) => {
    expect(canonicalRepoOf(raw)).toBe(expected);
  });

  test("a missing remote has no canonical repo", () => {
    expect(canonicalRepoOf(null)).toBeNull();
  });
});
