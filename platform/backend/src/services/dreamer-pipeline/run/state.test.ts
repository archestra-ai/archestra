import { describe, expect, test } from "vitest";
import {
  DreamerUnknownStateError,
  parseRunState,
  STATE_VERSION,
} from "@/services/dreamer-pipeline/run/state";

describe("parseRunState", () => {
  test.each([4, 5, 6, STATE_VERSION])(
    "reads what a finished run of version %i saw",
    (version) => {
      expect(parseRunState({ version, stage: "done", seen: ["a"] })).toEqual({
        version,
        stage: "done",
        seen: ["a"],
      });
    },
  );

  test("refuses a finished run of a version before 4", () => {
    expect(() =>
      parseRunState({ version: 3, stage: "done", seen: [] }),
    ).toThrow(DreamerUnknownStateError);
  });
});
