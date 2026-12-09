import { describe, expect, test } from "vitest";
import {
  parseTrajectoryStamp,
  restoreTrajectoryStampText,
  stampedSessions,
  stampToolCallId,
} from "./trajectory-stamp";
import { restoreTrajectoryStamps } from "./wire";

const stamp = (sessionId: string, callId: string) =>
  stampToolCallId({ sessionId, callId });
const parsed = (id: string) => {
  const value = parseTrajectoryStamp(id);
  if (!value) throw new Error(`not a stamp: ${id}`);
  return value;
};

describe("trajectory stamps", () => {
  test("a stamp carries the provider's call id and its session, in an id every provider accepts", () => {
    const id = stamp("0d3990dc-ace0-4952-8ac5-2d5281e7261b", "toolu_01AbC");

    expect(id).toMatch(/^[A-Za-z0-9_-]+$/);
    expect(parseTrajectoryStamp(id)).toMatchObject({
      sessionId: "0d3990dc-ace0-4952-8ac5-2d5281e7261b",
      callId: "toolu_01AbC",
    });
    expect(stampedSessions([parsed(id)])).toEqual([
      "0d3990dc-ace0-4952-8ac5-2d5281e7261b",
    ]);
  });

  test("provider ids are not stamps", () => {
    for (const id of ["toolu_01AbC", "call_abc", "fc_123", "appat1", ""]) {
      expect(parseTrajectoryStamp(id)).toBeUndefined();
    }
  });

  test("an id stamped with a tag before the tag was dropped still parses and restores", () => {
    const payload = Buffer.from("session-a\u0000call_1").toString("base64url");
    const tagged = `appat1${payload}${"T".repeat(22)}`;

    expect(parseTrajectoryStamp(tagged)).toEqual({
      sessionId: "session-a",
      callId: "call_1",
    });
    expect(restoreTrajectoryStampText(`spawned by ${tagged}.`)).toBe(
      "spawned by call_1.",
    );
    expect(parseTrajectoryStamp(`appat1${payload}`)).toBeUndefined();
  });

  test("names each session once, the one with the latest calls last", () => {
    const stamps = [
      parsed(stamp("parent", "call_1")),
      parsed(stamp("fork", "call_2")),
      parsed(stamp("parent", "call_3")),
      parsed(stamp("fork", "call_4")),
      parsed(stamp("fork", "call_4")),
    ];

    expect(stampedSessions(stamps)).toEqual(["parent", "fork"]);
  });

  test("restores the provider's ids on every wire and reports the stamps", () => {
    const anthropic = {
      messages: [
        {
          role: "assistant",
          content: [
            { type: "text", text: "Reading it" },
            {
              type: "tool_use",
              id: stamp("s", "toolu_1"),
              name: "Read",
              input: {},
            },
          ],
        },
        {
          role: "user",
          content: [
            {
              type: "tool_result",
              tool_use_id: stamp("s", "toolu_1"),
              content: "ok",
            },
          ],
        },
      ],
    };
    const responses = {
      input: [
        {
          type: "function_call",
          id: "fc_1",
          call_id: stamp("s", "call_1"),
          name: "shell",
          arguments: "{}",
        },
        {
          type: "function_call_output",
          call_id: stamp("s", "call_1"),
          output: "ok",
        },
      ],
    };
    const chat = {
      messages: [
        {
          role: "assistant",
          tool_calls: [
            {
              id: stamp("s", "call_1"),
              type: "function",
              function: { name: "shell", arguments: "{}" },
            },
          ],
        },
        { role: "tool", tool_call_id: stamp("s", "call_1"), content: "ok" },
      ],
    };

    expect(
      restoreTrajectoryStamps({
        interactionType: "anthropic:messages",
        body: anthropic,
      }),
    ).toHaveLength(2);
    expect(anthropic.messages[0].content[1]).toMatchObject({ id: "toolu_1" });
    expect(anthropic.messages[1].content[0]).toMatchObject({
      tool_use_id: "toolu_1",
    });

    expect(
      restoreTrajectoryStamps({
        interactionType: "openai:responses",
        body: responses,
      }),
    ).toHaveLength(2);
    expect(responses.input.map((item) => item.call_id)).toEqual([
      "call_1",
      "call_1",
    ]);

    expect(
      restoreTrajectoryStamps({
        interactionType: "openai:chatCompletions",
        body: chat,
      }),
    ).toHaveLength(2);
    expect(chat.messages[0].tool_calls?.[0].id).toBe("call_1");
    expect(chat.messages[1].tool_call_id).toBe("call_1");
  });

  test("restores the provider's ids on the other wires a conversation can move to", () => {
    // The model router picks a provider per request, and a client can switch
    // providers mid-session: a history stamped on one wire reaches another,
    // and a stamp is longer than some providers take.
    const converse = (id: string) => ({
      messages: [
        {
          role: "assistant",
          content: [{ toolUse: { toolUseId: id, name: "read", input: {} } }],
        },
        {
          role: "user",
          content: [
            { toolResult: { toolUseId: id, content: [{ text: "ok" }] } },
          ],
        },
      ],
    });
    const gemini = (id: string) => ({
      contents: [
        {
          role: "model",
          parts: [{ functionCall: { id, name: "read", args: {} } }],
        },
        {
          role: "user",
          parts: [{ functionResponse: { id, name: "read", response: {} } }],
        },
      ],
    });
    const cohere = (id: string) => ({
      messages: [
        {
          role: "assistant",
          tool_calls: [
            {
              id,
              type: "function",
              function: { name: "read", arguments: "{}" },
            },
          ],
        },
        { role: "tool", tool_call_id: id, content: "ok" },
      ],
    });

    for (const [interactionType, body, restored] of [
      [
        "bedrock:converse",
        converse(stamp("s", "toolu_1")),
        converse("toolu_1"),
      ],
      ["gemini:generateContent", gemini(stamp("s", "fc_1")), gemini("fc_1")],
      ["cohere:chat", cohere(stamp("s", "call_1")), cohere("call_1")],
    ] as const) {
      expect(restoreTrajectoryStamps({ interactionType, body })).toHaveLength(
        2,
      );
      expect(body).toEqual(restored);
    }
  });

  test("restores stamps standing alone in text and leaves look-alike tokens", () => {
    const id = stamp("0d3990dc-ace0-4952-8ac5-2d5281e7261b", "toolu_01AbC");
    expect(restoreTrajectoryStampText(`<tool-use-id>${id}</tool-use-id>`)).toBe(
      "<tool-use-id>toolu_01AbC</tool-use-id>",
    );
    for (const text of [
      "appat1notastampatall0000000000",
      `x${id}`,
      `${id}x_`,
    ]) {
      expect(restoreTrajectoryStampText(text)).toBe(text);
    }
    const plain = "no stamp here";
    expect(restoreTrajectoryStampText(plain)).toBe(plain);
  });
});
