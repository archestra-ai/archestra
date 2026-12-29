import { describe, expect, it } from "vitest";
import type { Interaction } from "./common";
import ParseInteraction from "./parse";

describe("ParseInteraction", () => {
  it("shows the page as the user turn and its markdown as the reply", () => {
    const utils = new ParseInteraction({
      type: "azure:parse",
      model: "team-parse",
      request: {
        model: "team-parse",
        document: {
          type: "image_url",
          image_url: "data:image/png;media-not-kept,",
        },
      },
      response: {
        pages: [
          { index: 0, markdown: { content: "# Invoice 4471" } },
          { index: 1, markdown: { content: "Total: 42 USD" } },
        ],
      },
    } as unknown as Interaction);

    expect(utils.getLastUserMessage()).toBe(
      "Document page: data:image/png;media-not-kept,",
    );
    expect(utils.getLastAssistantResponse()).toBe(
      "# Invoice 4471\n\nTotal: 42 USD",
    );
    expect(utils.mapToUiMessages()).toHaveLength(2);
  });

  it("shows nothing for a failed call", () => {
    const utils = new ParseInteraction({
      type: "azure:parse",
      model: "team-parse",
      request: {},
      response: { error: { message: "rate limited" } },
    } as unknown as Interaction);

    expect(utils.getLastUserMessage()).toBe("");
    expect(utils.mapToUiMessages()).toEqual([]);
  });
});
