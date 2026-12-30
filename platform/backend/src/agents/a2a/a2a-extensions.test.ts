import { describe, expect, test } from "vitest";
import {
  A2A_ACTIVITY_EXTENSION_URI,
  A2A_DELEGATED_RUNS_EXTENSION_URI,
  A2A_RUNTIME_SELECTION_EXTENSION_URI,
  A2A_USAGE_EXTENSION_URI,
  buildA2AAgentCardExtensions,
  resolveActivatedA2AExtensions,
} from "./a2a-extensions";

describe("resolveActivatedA2AExtensions", () => {
  test("no header activates nothing", () => {
    expect(resolveActivatedA2AExtensions(undefined).size).toBe(0);
    expect(resolveActivatedA2AExtensions("").size).toBe(0);
  });

  test("reads a comma-separated list and ignores URIs it does not implement", () => {
    const activated = resolveActivatedA2AExtensions(
      ` ${A2A_USAGE_EXTENSION_URI} ,https://example.com/ext/v1,${A2A_ACTIVITY_EXTENSION_URI}`,
    );
    // Card order, not the order the client sent.
    expect([...activated]).toEqual([
      A2A_ACTIVITY_EXTENSION_URI,
      A2A_USAGE_EXTENSION_URI,
    ]);
  });

  test("reads a header sent more than once", () => {
    const activated = resolveActivatedA2AExtensions([
      A2A_DELEGATED_RUNS_EXTENSION_URI,
      `${A2A_RUNTIME_SELECTION_EXTENSION_URI}, ${A2A_DELEGATED_RUNS_EXTENSION_URI}`,
    ]);
    expect([...activated]).toEqual([
      A2A_DELEGATED_RUNS_EXTENSION_URI,
      A2A_RUNTIME_SELECTION_EXTENSION_URI,
    ]);
  });
});

describe("buildA2AAgentCardExtensions", () => {
  test("declares every extension as optional, each with a description", () => {
    const declared = buildA2AAgentCardExtensions();
    expect(declared.map((extension) => extension.uri)).toEqual([
      A2A_DELEGATED_RUNS_EXTENSION_URI,
      A2A_ACTIVITY_EXTENSION_URI,
      A2A_USAGE_EXTENSION_URI,
      A2A_RUNTIME_SELECTION_EXTENSION_URI,
    ]);
    for (const extension of declared) {
      expect(extension.required).toBe(false);
      expect(extension.description.length).toBeGreaterThan(0);
    }
  });
});
