import { Agent } from "undici";
import { describe, expect, test } from "vitest";
import config from "@/config";
import { getLlmUpstreamDispatcher } from "./llm-upstream-dispatcher";

describe("getLlmUpstreamDispatcher", () => {
  test("returns an Agent when a timeout is configured, undefined otherwise", () => {
    const result = getLlmUpstreamDispatcher();
    if (config.llmProxy.upstreamTimeoutMs === undefined) {
      expect(result).toBeUndefined();
    } else {
      expect(result).toBeInstanceOf(Agent);
    }
  });
});
