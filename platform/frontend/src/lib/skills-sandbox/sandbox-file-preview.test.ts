// @vitest-environment node
import { describe, expect, test } from "vitest";
import { sandboxFilePreviewKind } from "./sandbox-file-preview";

describe("sandboxFilePreviewKind", () => {
  test("classifies images, text, and other", () => {
    expect(sandboxFilePreviewKind("image/png")).toBe("image");
    expect(sandboxFilePreviewKind("text/markdown")).toBe("text");
    expect(sandboxFilePreviewKind("application/json")).toBe("text");
    expect(sandboxFilePreviewKind("application/pdf")).toBe("none");
  });
});
