import { describe, expect, test } from "vitest";
import type { OpenAi } from "@/types";
import { openaiToAnthropic } from "./anthropic-openai-translator";

const marker = { type: "ephemeral", ttl: "5m" } as const;
function translate(messages: unknown[], extra = {}) {
  return openaiToAnthropic({
    model: "claude-sonnet-4-6",
    messages,
    ...extra,
  } as OpenAi.Types.ChatCompletionsRequest).anthropicBody;
}

describe("caller cache boundaries", () => {
  test.each(["system", "developer"])(
    "keeps a %s breakpoint before later unmarked text",
    (role) => {
      const messages = [
        {
          role,
          content: [
            { type: "text", text: "stable", cache_control: marker },
            { type: "text", text: "changing" },
          ],
        },
      ];
      const original = structuredClone(messages);
      expect(translate(messages).system).toEqual([
        { type: "text", text: "stable", cache_control: marker },
        { type: "text", text: "changing" },
      ]);
      expect(messages).toEqual(original);
    },
  );

  test.each(["user", "assistant"])(
    "places a %s message marker on its final block",
    (role) => {
      const result = translate([
        { role, content: "answer", cache_control: marker },
      ]);
      expect(result.messages[0].content).toEqual([
        { type: "text", text: "answer", cache_control: marker },
      ]);
    },
  );

  test("marks the tool-use boundary when the assistant has no text", () => {
    const result = translate([
      {
        role: "assistant",
        content: null,
        tool_calls: [
          {
            id: "call_1",
            type: "function",
            function: { name: "lookup", arguments: "{}" },
          },
        ],
        cache_control: marker,
      },
    ]);
    expect(result.messages[0].content).toEqual([
      {
        type: "tool_use",
        id: "call_1",
        name: "lookup",
        input: {},
        cache_control: marker,
      },
    ]);
  });

  test("preserves a marker on a tool result without extending it to the next user turn", () => {
    const result = translate([
      {
        role: "tool",
        tool_call_id: "call_1",
        content: "result",
        cache_control: marker,
      },
      { role: "user", content: "next" },
    ]);
    expect(result.messages).toEqual([
      {
        role: "user",
        content: [
          {
            type: "tool_result",
            tool_use_id: "call_1",
            content: "result",
            cache_control: marker,
          },
        ],
      },
      { role: "user", content: "next" },
    ]);
  });

  test("keeps image and PDF markers on their converted blocks", () => {
    const result = translate([
      {
        role: "user",
        content: [
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64,aGVsbG8=" },
            cache_control: marker,
          },
          {
            type: "file",
            file: { file_data: "data:application/pdf;base64,cGRm" },
            cache_control: marker,
          },
        ],
      },
    ]);
    expect(result.messages[0].content).toEqual([
      {
        type: "image",
        source: { type: "base64", media_type: "image/png", data: "aGVsbG8=" },
        cache_control: marker,
      },
      {
        type: "document",
        source: { type: "base64", media_type: "application/pdf", data: "cGRm" },
        cache_control: marker,
      },
    ]);
  });

  test.each([
    [
      {
        role: "function",
        name: "lookup",
        content: "result",
        cache_control: marker,
      },
    ],
    [
      {
        role: "assistant",
        content: [{ type: "refusal", refusal: "no", cache_control: marker }],
      },
    ],
    [
      {
        role: "user",
        content: [
          {
            type: "input_audio",
            input_audio: { data: "YQ==", format: "wav" },
            cache_control: marker,
          },
        ],
      },
    ],
    [
      {
        role: "user",
        content: [
          {
            type: "file",
            file: { file_id: "file_external" },
            cache_control: marker,
          },
        ],
      },
    ],
    [{ role: "user", content: "", cache_control: marker }],
    [
      {
        role: "user",
        content: [{ type: "text", text: "", cache_control: marker }],
      },
    ],
    [
      {
        role: "user",
        content: [
          {
            type: "text",
            text: "prefix",
            cache_control: { ...marker, ttl: "1h" },
          },
        ],
        cache_control: marker,
      },
    ],
  ])("rejects a boundary it cannot faithfully represent: %j", (message) => {
    expect(() => translate([message])).toThrow(/cache_control/);
  });

  test("does not confuse property ordering with conflicting controls", () => {
    expect(() =>
      translate([
        {
          role: "user",
          content: [
            {
              type: "text",
              text: "prefix",
              cache_control: { ttl: "5m", type: "ephemeral" },
            },
          ],
          cache_control: marker,
        },
      ]),
    ).not.toThrow();
  });
});

describe("cache breakpoints added for a client that sets none", () => {
  const added = { type: "ephemeral" } as const;
  const tools = [
    {
      type: "function",
      function: { name: "read", parameters: { type: "object" } },
    },
    {
      type: "function",
      function: { name: "write", parameters: { type: "object" } },
    },
  ];
  const withBreakpoints = (messages: unknown[], extra = {}) =>
    openaiToAnthropic(
      {
        model: "claude-sonnet-4-6",
        messages,
        ...extra,
      } as OpenAi.Types.ChatCompletionsRequest,
      { addCacheBreakpoints: true },
    ).anthropicBody;
  const markers = (body: ReturnType<typeof withBreakpoints>) =>
    JSON.stringify(body).split('"cache_control"').length - 1;
  const loop = [
    { role: "system", content: "You are a coding agent." },
    { role: "user", content: "Fix the bug." },
    {
      role: "assistant",
      content: null,
      tool_calls: [
        {
          id: "call_1",
          type: "function",
          function: { name: "read", arguments: '{"path":"a.ts"}' },
        },
      ],
    },
    { role: "tool", tool_call_id: "call_1", content: "file contents" },
  ];

  test("ends the static prefix on the system prompt and moves the second onto the latest block", () => {
    const body = withBreakpoints(loop, { tools });
    expect(body.system).toEqual([
      { type: "text", text: "You are a coding agent.", cache_control: added },
    ]);
    // The system breakpoint covers the tools before it.
    expect(body.tools?.some((tool) => "cache_control" in tool)).toBe(false);
    expect(body.messages.at(-1)?.content).toEqual([
      {
        type: "tool_result",
        tool_use_id: "call_1",
        content: "file contents",
        cache_control: added,
      },
    ]);
    expect(markers(body)).toBe(2);
    expect(body.cache_control).toBeUndefined();
  });

  test("keeps the shared prefix the same shape from one request of the loop to the next: only the marker moves", () => {
    const first = withBreakpoints(loop.slice(0, 2), { tools });
    const next = withBreakpoints(loop, { tools });
    const unmarked = (value: unknown) =>
      JSON.parse(JSON.stringify(value), (key, field) =>
        key === "cache_control" ? undefined : field,
      );
    expect(unmarked(next.system)).toEqual(unmarked(first.system));
    expect(unmarked(next.tools)).toEqual(unmarked(first.tools));
    expect(unmarked(next.messages.slice(0, first.messages.length))).toEqual(
      unmarked(first.messages),
    );
    // The first request's last message was a plain string; it is the same
    // one text block on both requests, marked on the first only.
    expect(first.messages[0].content).toEqual([
      { type: "text", text: "Fix the bug.", cache_control: added },
    ]);
    expect(next.messages[0].content).toEqual([
      { type: "text", text: "Fix the bug." },
    ]);
    expect(markers(next)).toBe(2);
  });

  test("sends every non-empty plain-string message as one text block, leaving nested tool results as they are", () => {
    const body = withBreakpoints([
      ...loop,
      { role: "assistant", content: "Fixed." },
      { role: "user", content: "" },
    ]);
    expect(body.messages.map((message) => message.content)).toEqual([
      [{ type: "text", text: "Fix the bug." }],
      [
        {
          type: "tool_use",
          id: "call_1",
          name: "read",
          input: { path: "a.ts" },
        },
      ],
      [
        {
          type: "tool_result",
          tool_use_id: "call_1",
          content: "file contents",
        },
      ],
      [{ type: "text", text: "Fixed.", cache_control: added }],
      "",
    ]);
  });

  test("marks the last tool when there is no system prompt", () => {
    const body = withBreakpoints([{ role: "user", content: "Hi" }], { tools });
    expect(body.system).toBeUndefined();
    expect(body.tools?.map((tool) => "cache_control" in tool)).toEqual([
      false,
      true,
    ]);
    expect(body.messages[0].content).toEqual([
      { type: "text", text: "Hi", cache_control: added },
    ]);
  });

  test("walks back past an empty last message to the nearest block that can hold one", () => {
    const body = withBreakpoints([
      { role: "system", content: "   " },
      {
        role: "user",
        content: [
          { type: "text", text: "Look at this" },
          {
            type: "image_url",
            image_url: { url: "data:image/png;base64,AA==" },
          },
        ],
      },
      { role: "assistant", content: "" },
    ]);
    // A blank system prompt and an empty reply take no marker.
    expect(body.system).toBe("   ");
    expect(body.messages.at(-1)?.content).toBe("");
    const user = body.messages[0].content as Array<Record<string, unknown>>;
    expect(user.map((block) => block.cache_control)).toEqual([
      undefined,
      added,
    ]);
    expect(markers(body)).toBe(1);
  });

  test("adds nothing when the client set any marker", () => {
    const body = withBreakpoints(
      [
        { role: "system", content: "You are a coding agent." },
        {
          role: "user",
          content: [{ type: "text", text: "Fix it.", cache_control: marker }],
        },
        { role: "assistant", content: "Done." },
      ],
      { tools },
    );
    expect(body.system).toBe("You are a coding agent.");
    expect(markers(body)).toBe(1);
  });

  test("adds nothing for traffic that does not ask for it", () => {
    expect(markers(translate(loop, { tools }))).toBe(0);
  });

  test("does not change the client's own request objects", () => {
    const messages = structuredClone(loop);
    withBreakpoints(messages, { tools });
    expect(messages).toEqual(loop);
  });
});
