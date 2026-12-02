import { describe, expect, test } from "vitest";
import { cursorFormSchema } from "./cursor-forms";

describe("question forms for Cursor", () => {
  test("a checkbox names its option, and a text field its purpose", () => {
    // Cursor shows a checkbox's description and nothing else, so an option
    // without one read "Enable option_1".
    expect(
      cursorFormSchema({
        type: "object",
        properties: {
          option_0: {
            type: "boolean",
            title: "Red",
            description: "A warm color",
            default: false,
          },
          option_1: { type: "boolean", title: "Green", default: false },
          archestra_other_answer: { type: "string", title: "Type something" },
        },
        required: [],
      }),
    ).toEqual({
      type: "object",
      properties: {
        option_0: {
          type: "boolean",
          title: "Red",
          description: "Red: A warm color",
          default: false,
        },
        option_1: {
          type: "boolean",
          title: "Green",
          description: "Green",
          default: false,
        },
        archestra_other_answer: {
          type: "string",
          title: "Type something",
          description: "Type something",
        },
      },
      required: [],
    });
  });
});
