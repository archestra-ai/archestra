// @vitest-environment node
import { describe, expect, it } from "vitest";
import { hasNewerVersion } from "./version";

describe("hasNewerVersion", () => {
  it("returns false when versions are the same (no prefixes)", () => {
    expect(hasNewerVersion("1.0.37", "1.0.37")).toBe(false);
  });

  it("returns false when versions are the same but latest has v prefix", () => {
    expect(hasNewerVersion("1.0.37", "v1.0.37")).toBe(false);
  });

  it("returns false when versions are the same but latest has platform-v prefix", () => {
    expect(hasNewerVersion("1.0.37", "platform-v1.0.37")).toBe(false);
  });

  it("returns true when latest is a newer patch version", () => {
    expect(hasNewerVersion("1.0.37", "platform-v1.0.38")).toBe(true);
  });

  it("returns true when latest is a newer major version", () => {
    expect(hasNewerVersion("1.0.37", "platform-v2.0.0")).toBe(true);
  });

  it("returns false when current is newer than latest", () => {
    expect(hasNewerVersion("1.0.38", "platform-v1.0.37")).toBe(false);
  });

  it("returns false when current version is a commit hash (dev build)", () => {
    expect(hasNewerVersion("abc1234", "platform-v1.0.38")).toBe(false);
  });

  it("returns false when current version is a full commit hash starting with a digit", () => {
    expect(
      hasNewerVersion(
        "1fb94dd9badfb738525eaa3a4fe23fd7d6aacb1d",
        "platform-v1.0.57",
      ),
    ).toBe(false);
  });

  it("returns false when latest tag is not semver", () => {
    expect(hasNewerVersion("1.0.37", "latest")).toBe(false);
  });

  it("handles prerelease versions correctly", () => {
    expect(hasNewerVersion("1.0.37", "v1.0.38-beta.1")).toBe(true);
  });

  it("correctly compares when string comparison would fail (1.0.9 vs 1.0.10)", () => {
    // String comparison: "1.0.9" > "1.0.10" (because "9" > "1")
    // Semver comparison: 1.0.9 < 1.0.10 (correct)
    expect(hasNewerVersion("1.0.9", "1.0.10")).toBe(true);
  });
});
