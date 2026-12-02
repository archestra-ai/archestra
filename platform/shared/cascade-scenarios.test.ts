/**
 * Predicate baseline sweep — runs every scenario in `CASCADE_SCENARIOS`
 * through the shared `isMetadataOnlyEdit` predicate.
 *
 * This test answers: "given the scenario's edit applied to the
 * scenario's shape, does the shared predicate classify the diff as the
 * scenario claims it should?"
 *
 * This is only a baseline. The shared predicate can NOT make the full
 * cascade decision on its own — it has no concept of schema evolution
 * (optional vs required env vars), no knowledge of which DB columns
 * are runtime-relevant, and no view of which install rows exist. The
 * authoritative decision lives in:
 *   • backend/src/services/mcp-reinstall.ts → `requiresNewUserInputForReinstall`
 *   • backend/src/routes/internal-mcp-catalog.ts → `cascadeReinstallForCatalog`
 *
 * Backend/frontend/e2e test suites should each import `CASCADE_SCENARIOS`
 * and assert their layer's slice of the contract.
 */

import { describe, expect, test } from "vitest";
import {
  CASCADE_SCENARIOS,
  type CascadeScenario,
  type SharedPredicateExpectation,
} from "./cascade-scenarios";
import { isMetadataOnlyEdit } from "./catalog-runtime-fields";
import { CATALOG_SHAPES } from "./catalog-shape-fixtures";

describe("cascade scenarios — shared predicate sweep", () => {
  test.each(CASCADE_SCENARIOS)(
    "$id ($expected): $userAction",
    (scenario: CascadeScenario) => {
      const baseline = CATALOG_SHAPES[scenario.shape];
      const edited = scenario.edit(baseline);
      const isMetadataOnly = isMetadataOnlyEdit(
        baseline as Record<string, unknown>,
        edited as Record<string, unknown>,
      );

      const expected: Record<SharedPredicateExpectation, boolean> = {
        // The predicate's contract: `true` when every diff is in
        // METADATA_ONLY_CATALOG_FIELDS AND at least one such diff exists.
        "metadata-only-diff": true,
        // Some non-metadata field differs → false.
        "non-metadata-diff": false,
        // Nothing differs → false (by contract, not by accident).
        "no-diff": false,
      };

      expect(isMetadataOnly).toBe(expected[scenario.sharedPredicate]);
    },
  );
});
