import { describe, expect, test } from "vitest";
import { unexpectedFailure } from "@/services/nocturne-run-support";

describe("unexpectedFailure", () => {
  test("keeps an error's name and code, never its message", () => {
    const secret = "sk-live-123 in what the person typed";
    const error = Object.assign(new TypeError(secret), { code: "ECONNRESET" });

    expect(unexpectedFailure(error)).toBe(
      "The run failed unexpectedly (TypeError, ECONNRESET)",
    );
  });

  test("a name or code that could carry text is left out", () => {
    const error = Object.assign(new Error("x"), {
      name: "token sk-live-123 leaked",
      code: { nested: true },
    });

    expect(unexpectedFailure(error)).toBe("The run failed unexpectedly");
    expect(unexpectedFailure("a thrown string")).toBe(
      "The run failed unexpectedly (string)",
    );
  });
});
