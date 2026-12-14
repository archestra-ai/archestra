import { beforeEach, describe, expect, it, vi } from "vitest";

// generateText is the model boundary; mock it so the retry policy (headroom on
// truncation vs correction turn on disobedience) is exercised deterministically.
vi.mock("@/logging");
vi.mock("ai", () => ({ generateText: vi.fn() }));

import { generateText } from "ai";
import { generateTaggedText } from "./generate-tagged-text";

const mockGen = vi.mocked(generateText);
type GenResult = Awaited<ReturnType<typeof generateText>>;
type GenParams = Parameters<typeof generateTaggedText>[0];

/** Minimal generateText result: only text + finishReason metadata are read. */
function res(
  text: string,
  finishReason: "stop" | "length" | "content-filter",
  extra: { rawFinishReason?: string; providerMetadata?: unknown } = {},
): GenResult {
  return { text, finishReason, ...extra } as unknown as GenResult;
}

const MODEL = {} as unknown as GenParams["model"];

/** Run one draft with the fixed inputs the mocked responses answer. */
function runDraft() {
  return generateTaggedText({
    model: MODEL,
    tag: "x",
    system: "sys",
    prompt: "the ask",
    maxOutputTokens: 100,
  });
}

describe("generateTaggedText retry policy", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  it("retries a `length` truncation with DOUBLE the room and a fresh prompt, not a correction turn", async () => {
    // Truncated mid-answer (no closing tag), then the full answer with headroom.
    mockGen
      .mockResolvedValueOnce(res("<x>the ans", "length"))
      .mockResolvedValueOnce(res("<x>the answer</x>", "stop"));

    const result = await runDraft();

    expect(result).toBe("the answer");
    expect(mockGen).toHaveBeenCalledTimes(2);
    // First call: the caller's ceiling. Second: doubled, and STILL a fresh
    // `prompt` (re-ask with more room), never a same-budget `messages` turn.
    expect(mockGen.mock.calls[0][0].maxOutputTokens).toBe(100);
    expect(mockGen.mock.calls[1][0].maxOutputTokens).toBe(200);
    expect(mockGen.mock.calls[1][0].prompt).toBe("the ask");
    expect(mockGen.mock.calls[1][0].messages).toBeUndefined();
  });

  it("sends a same-budget correction turn when the model finished but skipped the tag", async () => {
    mockGen
      .mockResolvedValueOnce(res("no tag here, sorry", "stop"))
      .mockResolvedValueOnce(res("<x>fixed</x>", "stop"));

    const result = await runDraft();

    expect(result).toBe("fixed");
    // Correction turn: same budget, and a messages array showing it its reply.
    expect(mockGen.mock.calls[1][0].maxOutputTokens).toBe(100);
    expect(Array.isArray(mockGen.mock.calls[1][0].messages)).toBe(true);
    expect(mockGen.mock.calls[1][0].prompt).toBeUndefined();
  });

  it.each([
    ["finished with no text", "", "stop", 100],
    ["finished with only whitespace", " \n\t", "stop", 100],
    [
      "truncated before any text with no ceiling to raise",
      "",
      "length",
      undefined,
    ],
  ] as const)(
    "re-asks the prompt instead of sending an empty assistant turn when the first reply %s",
    async (_case, text, finishReason, maxOutputTokens) => {
      mockGen
        .mockResolvedValueOnce(res(text, finishReason))
        .mockResolvedValueOnce(res("<x>answer</x>", "stop"));

      const result = await generateTaggedText({
        model: MODEL,
        tag: "x",
        system: "sys",
        prompt: "the ask",
        maxOutputTokens,
      });

      expect(result).toBe("answer");
      expect(mockGen.mock.calls[1][0].prompt).toBe("the ask");
      expect(mockGen.mock.calls[1][0].messages).toBeUndefined();
      expect(mockGen.mock.calls[1][0].maxOutputTokens).toBe(maxOutputTokens);
    },
  );

  it.each([
    ["clamps the headroom retry to the model's cap", 150, 150],
    ["skips the retry when the first attempt already used the cap", 100, null],
  ] as const)("%s", async (_case, maxOutputCeiling, retried) => {
    // Queue only the replies the case consumes: clearAllMocks keeps unused
    // once-values, and tests run shuffled.
    mockGen.mockResolvedValueOnce(res("<x>the ans", "length"));
    if (retried !== null) {
      mockGen.mockResolvedValueOnce(res("<x>the answer</x>", "stop"));
    }

    const result = await generateTaggedText({
      model: MODEL,
      tag: "x",
      system: "sys",
      prompt: "the ask",
      maxOutputTokens: 100,
      maxOutputCeiling,
    });

    expect(mockGen.mock.calls.map(([call]) => call.maxOutputTokens)).toEqual(
      retried === null ? [100] : [100, retried],
    );
    expect(result).toBe(retried === null ? null : "the answer");
  });

  it("returns null when even the headroom retry truncates again", async () => {
    mockGen
      .mockResolvedValueOnce(res("<x>trunc", "length"))
      .mockResolvedValueOnce(res("<x>still trunc", "length"));

    expect(await runDraft()).toBeNull();
  });

  it("does not retry when the first attempt is refused by a content filter", async () => {
    const filtered: unknown[] = [];
    mockGen.mockResolvedValueOnce(
      res("", "content-filter", {
        rawFinishReason: "refusal",
        providerMetadata: {
          anthropic: {
            stopDetails: {
              type: "refusal",
              category: "cyber",
              explanation: "Refused due to cyber risk concerns.",
            },
          },
        },
      }),
    );

    const result = await generateTaggedText({
      model: MODEL,
      tag: "x",
      system: "sys",
      prompt: "the ask",
      maxOutputTokens: 100,
      onContentFilter: (info) => filtered.push(info),
    });

    expect(result).toBeNull();
    expect(mockGen).toHaveBeenCalledTimes(1);
    expect(filtered).toEqual([
      expect.objectContaining({
        finishReason: "content-filter",
        rawFinishReason: "refusal",
      }),
    ]);
  });

  it("reports a content-filter refusal that occurs on the retry attempt", async () => {
    const filtered: unknown[] = [];
    mockGen
      .mockResolvedValueOnce(res("<x>trunc", "length"))
      .mockResolvedValueOnce(
        res("", "content-filter", { rawFinishReason: "content_filter" }),
      );

    const result = await generateTaggedText({
      model: MODEL,
      tag: "x",
      system: "sys",
      prompt: "the ask",
      maxOutputTokens: 100,
      onContentFilter: (info) => filtered.push(info),
    });

    expect(result).toBeNull();
    expect(mockGen).toHaveBeenCalledTimes(2);
    expect(filtered).toEqual([
      expect.objectContaining({
        finishReason: "content-filter",
        rawFinishReason: "content_filter",
      }),
    ]);
  });

  it("keeps extracted tagged text when a retry finishes with content-filter after closing the tag", async () => {
    const filtered: unknown[] = [];
    mockGen
      .mockResolvedValueOnce(res("<x>trunc", "length"))
      .mockResolvedValueOnce(res("<x>usable</x>", "content-filter"));

    const result = await generateTaggedText({
      model: MODEL,
      tag: "x",
      system: "sys",
      prompt: "the ask",
      maxOutputTokens: 100,
      onContentFilter: (info) => filtered.push(info),
    });

    expect(result).toBe("usable");
    expect(filtered).toEqual([]);
  });
});
