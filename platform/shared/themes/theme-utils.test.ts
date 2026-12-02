import { describe, expect, test } from "vitest";
import { SUPPORTED_THEMES } from "./theme-config";
import { getThemeMetadata } from "./theme-utils";

describe("getThemeMetadata", () => {
  test("returns an entry for every supported theme", () => {
    const metadata = getThemeMetadata();
    expect(metadata).toHaveLength(SUPPORTED_THEMES.length);
    for (const id of SUPPORTED_THEMES) {
      expect(metadata.find((t) => t.id === id)).toBeDefined();
    }
  });
});
