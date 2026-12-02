import { describe, expect, test } from "vitest";
import {
  internalResources,
  resourceCategories,
  resources,
} from "./permission.types";

describe("permission.types", () => {
  test("every non-internal resource appears in exactly one category", () => {
    const allCategorizedResources = Object.values(resourceCategories).flat();
    for (const resource of resources) {
      if (internalResources.includes(resource)) continue;
      expect(
        allCategorizedResources.filter((candidate) => candidate === resource),
      ).toHaveLength(1);
    }
  });

  test("no category contains internal resources", () => {
    const allCategorizedResources = Object.values(resourceCategories).flat();
    for (const internal of internalResources) {
      expect(allCategorizedResources).not.toContain(internal);
    }
  });
});
