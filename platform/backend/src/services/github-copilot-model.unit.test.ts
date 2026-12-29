import { describe, expect, test } from "vitest";
import { githubCopilotCatalogModelId } from "./github-copilot-model";

describe("githubCopilotCatalogModelId", () => {
  test.each([
    ["claude-sonnet-5-5", "claude-sonnet-5.5"],
    ["claude-sonnet-5.5", "claude-sonnet-5.5"],
    ["claude-3-7-sonnet-thought", "claude-3.7-sonnet-thought"],
    ["claude-sonnet-4", "claude-sonnet-4"],
    // A dated snapshot suffix is not a version.
    ["claude-sonnet-4-20250514", "claude-sonnet-4-20250514"],
    ["claude-sonnet-4-5-20250929", "claude-sonnet-4.5-20250929"],
    ["gpt-5-1", "gpt-5-1"],
  ])("reads %s as %s for Copilot", (model, expected) => {
    expect(githubCopilotCatalogModelId("github-copilot", model)).toBe(expected);
  });

  test("leaves other providers' ids unchanged", () => {
    expect(githubCopilotCatalogModelId("anthropic", "claude-sonnet-4-5")).toBe(
      "claude-sonnet-4-5",
    );
  });
});
