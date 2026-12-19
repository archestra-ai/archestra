import { describe, expect, test } from "vitest";
import { canonicalRepoCases } from "./dreamer-canonical-repo.test-cases";
import { dreamerCore } from "./dreamer-pipeline/core";

describe("dreamerCore.canonicalRepo", () => {
  test.each(canonicalRepoCases)("$raw", ({ raw, expected }) => {
    expect(dreamerCore.canonicalRepo({ remote: raw })).toBe(expected);
  });

  test("a canonical value is taken only as the core writes it", () => {
    expect(
      dreamerCore.canonicalRepo({ canonical: "github.com/acme/app" }),
    ).toBe("github.com/acme/app");
    expect(
      dreamerCore.canonicalRepo({ canonical: "github.com/Acme/App" }),
    ).toBeNull();
    expect(
      dreamerCore.canonicalRepo({ canonical: "git@github.com:acme/app.git" }),
    ).toBeNull();
  });
});
