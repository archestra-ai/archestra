import { describe, expect, it } from "vitest";
import { extractTaggedText } from "./generate-tagged-text";

describe("extractTaggedText", () => {
  it("ignores reasoning or prose outside the tag", () => {
    const raw = "Let me think...\n<x>the answer</x>\nDone.";
    expect(extractTaggedText(raw, "x")).toBe("the answer");
  });

  it("returns null when the tag is absent", () => {
    expect(extractTaggedText("just a bare sentence", "x")).toBeNull();
  });

  it("returns null when the tag wraps only whitespace", () => {
    expect(extractTaggedText("<x>   </x>", "x")).toBeNull();
  });
});
