import { ASK_USER_OTHER_ANSWER_FIELD } from "@archestra/shared";
import { describe, expect, test } from "vitest";
import { parseChoiceQuestion } from "./chatops-question";

describe("parseChoiceQuestion", () => {
  test("reads a single choice with descriptions and ignores the typed answer field", () => {
    expect(
      parseChoiceQuestion(
        singleChoiceSchema([
          { label: "A", description: "First" },
          { label: "B" },
        ]),
      ),
    ).toEqual({
      multiple: false,
      options: [{ label: "A", description: "First" }, { label: "B" }],
    });
  });

  test("reads one boolean per option as several choices", () => {
    expect(parseChoiceQuestion(multiChoiceSchema(["A", "B"]))).toEqual({
      multiple: true,
      options: [{ label: "A" }, { label: "B" }],
    });
  });

  test.each([
    undefined,
    { type: "object" },
    { type: "object", properties: { name: { type: "string" } } },
    {
      type: "object",
      properties: { option_0: { type: "string", title: "A" } },
    },
  ])("refuses a form it cannot show as choices: %j", (schema) => {
    expect(parseChoiceQuestion(schema)).toBeNull();
  });
});

function singleChoiceSchema(
  options: Array<{ label: string; description?: string }>,
) {
  return {
    type: "object",
    properties: {
      choice: {
        type: "string",
        title: "Choice",
        enum: options.map((option) => option.label),
        ...(options.some((option) => option.description) && {
          enumDescriptions: options.map((option) => option.description ?? ""),
        }),
      },
      [ASK_USER_OTHER_ANSWER_FIELD]: {
        type: "string",
        title: "Type something",
      },
    },
    required: [],
  };
}

function multiChoiceSchema(labels: string[]) {
  return {
    type: "object",
    properties: Object.fromEntries(
      labels.map((label, index) => [
        `option_${index}`,
        { type: "boolean", title: label, default: false },
      ]),
    ),
  };
}
