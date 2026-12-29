import { describe, expect, it } from "vitest";
import type { Interaction } from "./common";
import RerankInteraction from "./rerank";

describe("RerankInteraction", () => {
  it("shows the query as the user turn and one line per ranked document", () => {
    const utils = new RerankInteraction({
      type: "azure:rerank",
      model: "team-rerank",
      request: {
        model: "team-rerank",
        query: "refund for a double charge",
        documents: ["Shipping takes 3-5 days.", "Refunds within 24 hours."],
      },
      response: {
        results: [
          { index: 1, relevance_score: 0.599 },
          { index: 0, relevance_score: 0.004 },
        ],
      },
    } as unknown as Interaction);

    expect(utils.getLastUserMessage()).toBe("refund for a double charge");
    expect(utils.getLastAssistantResponse()).toBe(
      "#1 (0.599): Refunds within 24 hours.\n#0 (0.004): Shipping takes 3-5 days.",
    );
    expect(utils.mapToUiMessages()).toHaveLength(2);
  });

  it("shows nothing for a failed call", () => {
    const utils = new RerankInteraction({
      type: "azure:rerank",
      model: "team-rerank",
      request: { query: "q", documents: [] },
      response: { error: { message: "nope" } },
    } as unknown as Interaction);

    expect(utils.getLastAssistantResponse()).toBe("");
    expect(utils.mapToUiMessages()).toEqual([
      { role: "user", parts: [{ type: "text", text: "q" }] },
    ]);
  });
});
