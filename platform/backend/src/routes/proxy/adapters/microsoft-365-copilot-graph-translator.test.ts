import { describe, expect, test } from "vitest";
import { ApiError, type OpenAi } from "@/types";
import {
  assertNoTools,
  buildGraphChatBody,
  extractGraphResponseText,
} from "./microsoft-365-copilot-graph-translator";

type Request = OpenAi.Types.ChatCompletionsRequest;

const MODEL = "microsoft-365-copilot";

function makeRequest(overrides: Partial<Request> = {}): Request {
  return {
    model: MODEL,
    messages: [{ role: "user", content: "Hello" }],
    ...overrides,
  } as Request;
}

describe("assertNoTools", () => {
  test("rejects a tool_choice forcing a tool", () => {
    const request = makeRequest({
      tool_choice: "required",
    } as Partial<Request>);
    expect(() => assertNoTools(request)).toThrow(ApiError);
  });

  test('accepts tool_choice "none"', () => {
    const request = makeRequest({ tool_choice: "none" } as Partial<Request>);
    expect(() => assertNoTools(request)).not.toThrow();
  });

  test("rejects legacy functions", () => {
    const request = makeRequest({
      functions: [{ name: "read_file" }],
    } as unknown as Partial<Request>);
    expect(() => assertNoTools(request)).toThrow(ApiError);
  });
});

describe("buildGraphChatBody", () => {
  test("uses the latest user message as the prompt", () => {
    const body = buildGraphChatBody(
      makeRequest({
        messages: [
          { role: "user", content: "first question" },
          { role: "assistant", content: "first answer" },
          { role: "user", content: "second question" },
        ],
      }),
    );

    expect(body.message.text).toBe("second question");
    expect(body.additionalContext).toHaveLength(1);
    expect(body.additionalContext?.[0].text).toContain("user: first question");
    expect(body.additionalContext?.[0].text).toContain(
      "assistant: first answer",
    );
    // The Chat API rejects requests without a locationHint.
    expect(body.locationHint).toEqual({ timeZone: "UTC" });
  });

  test("serializes system messages into an Instructions section", () => {
    const body = buildGraphChatBody(
      makeRequest({
        messages: [
          { role: "system", content: "Answer in French." },
          { role: "user", content: "Hello" },
        ],
      }),
    );

    expect(body.message.text).toBe("Hello");
    expect(body.additionalContext?.[0].text).toContain("Instructions:");
    expect(body.additionalContext?.[0].text).toContain("Answer in French.");
  });

  test("joins text parts of a structured user message", () => {
    const body = buildGraphChatBody(
      makeRequest({
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: "part one" },
              { type: "text", text: "part two" },
            ],
          },
        ],
      }),
    );
    expect(body.message.text).toBe("part one\npart two");
  });

  test("rejects a request without any user message", () => {
    expect(() =>
      buildGraphChatBody(
        makeRequest({
          messages: [{ role: "system", content: "only instructions" }],
        }),
      ),
    ).toThrow(ApiError);
  });

  test("rejects a request whose last user message has no text", () => {
    expect(() =>
      buildGraphChatBody(
        makeRequest({
          messages: [
            {
              role: "user",
              content: [
                {
                  type: "image_url",
                  image_url: { url: "https://example.com/x.png" },
                },
              ],
            },
          ],
        } as unknown as Partial<Request>),
      ),
    ).toThrow(ApiError);
  });
});

describe("extractGraphResponseText", () => {
  test("picks the last response message from the documented shape", () => {
    const text = extractGraphResponseText({
      id: "conv-1",
      messages: [
        {
          "@odata.type": "#microsoft.graph.copilotConversationRequestMessage",
          text: "the user's own prompt",
        },
        {
          "@odata.type": "#microsoft.graph.copilotConversationResponseMessage",
          text: "Copilot's answer",
          adaptiveCards: [],
          attributions: [],
        },
      ],
    });
    expect(text).toBe("Copilot's answer");
  });

  test("ignores request-message echoes", () => {
    const text = extractGraphResponseText({
      messages: [
        {
          "@odata.type": "#microsoft.graph.copilotConversationRequestMessage",
          text: "prompt echo",
        },
      ],
    });
    expect(text).toBeUndefined();
  });

  test("handles single-message payloads defensively", () => {
    expect(extractGraphResponseText({ text: "direct" })).toBe("direct");
    expect(extractGraphResponseText({ message: { text: "nested" } })).toBe(
      "nested",
    );
  });

  test("returns undefined for unrecognized payloads", () => {
    expect(extractGraphResponseText(null)).toBeUndefined();
    expect(extractGraphResponseText("plain string")).toBeUndefined();
    expect(extractGraphResponseText({ messages: [] })).toBeUndefined();
  });
});
