import { describe, expect, test } from "vitest";
import { canonicalRepoCases } from "./nocturne-canonical-repo.test-cases";
import { nocturneCore } from "./nocturne-pipeline/core";

describe("nocturneCore.canonicalRepo", () => {
  test.each(canonicalRepoCases)("$raw", ({ raw, expected }) => {
    expect(nocturneCore.canonicalRepo({ remote: raw })).toBe(expected);
  });

  test("a canonical value is taken only as the core writes it", () => {
    expect(
      nocturneCore.canonicalRepo({ canonical: "github.com/acme/app" }),
    ).toBe("github.com/acme/app");
    expect(
      nocturneCore.canonicalRepo({ canonical: "github.com/Acme/App" }),
    ).toBeNull();
    expect(
      nocturneCore.canonicalRepo({ canonical: "git@github.com:acme/app.git" }),
    ).toBeNull();
  });
});
