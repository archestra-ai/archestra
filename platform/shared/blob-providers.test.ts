import { describe, expect, test } from "vitest";
import {
  filesystemFolderError,
  trimSlashes,
  trimTrailingSlashes,
} from "./blob-providers";

describe("trimSlashes", () => {
  test("drops slashes at both ends only", () => {
    expect(trimSlashes("//a/b//")).toBe("a/b");
    expect(trimSlashes("a//b")).toBe("a//b");
    expect(trimSlashes("///")).toBe("");
    expect(trimSlashes("")).toBe("");
  });

  test("trimTrailingSlashes keeps leading slashes", () => {
    expect(trimTrailingSlashes("/a/b//")).toBe("/a/b");
    expect(trimTrailingSlashes("/")).toBe("");
  });

  test("a long run of slashes takes linear time", () => {
    const input = `${"/".repeat(200_000)}x`;
    const started = performance.now();
    expect(trimSlashes(input)).toBe("x");
    expect(trimTrailingSlashes(input)).toBe(input);
    expect(performance.now() - started).toBeLessThan(500);
  });
});

describe("filesystemFolderError", () => {
  test("accepts a folder with outer slashes", () => {
    expect(filesystemFolderError("/team/files/")).toBeNull();
  });

  test("refuses empty segments", () => {
    expect(filesystemFolderError("team//files")).toBe(
      "A folder cannot contain empty segments (//)",
    );
  });
});
