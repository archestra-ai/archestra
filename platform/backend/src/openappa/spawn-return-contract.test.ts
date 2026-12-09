// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { describe, expect, test } from "vitest";
import {
  advertiseSpawnReturnContractsOnWire,
  advertiseSpawnReturnProperties,
  collectStrippedInlineSpawnCallIds,
  extractInlineSpawnReturn,
  pickInlineSpawnReturnFields,
  restoreInlineSpawnReturnsOnWire,
  withInlineSpawnReturnFields,
} from "./spawn-return-contract";
import { stampToolCallId } from "./trajectory-stamp";

describe("spawn-return-contract", () => {
  test("advertises return_label, return_schema, and no_return across Anthropic, OpenAI Chat, Codex Responses namespaces, and clears strict mode", () => {
    const body = {
      tools: [
        {
          name: "Agent",
          input_schema: {
            type: "object",
            properties: { prompt: { type: "string" } },
          },
        },
        {
          type: "function",
          function: {
            name: "spawn_subagent",
            strict: true,
            parameters: {
              type: "object",
              properties: { prompt: { type: "string" } },
              additionalProperties: false,
            },
          },
        },
        {
          type: "namespace",
          name: "multi_agent_v1",
          tools: [
            {
              type: "function",
              name: "spawn_agent",
              strict: true,
              parameters: {
                type: "object",
                properties: { message: { type: "string" } },
                additionalProperties: false,
              },
            },
            {
              type: "function",
              name: "wait_agent",
              parameters: {
                type: "object",
                properties: { agent_id: { type: "string" } },
              },
            },
          ],
        },
        {
          type: "namespace",
          name: "collaboration",
          tools: [
            {
              type: "function",
              name: "spawn_agent",
              strict: false,
              parameters: {
                type: "object",
                properties: {
                  task_name: { type: "string" },
                  message: { type: "string" },
                },
                additionalProperties: false,
              },
            },
          ],
        },
      ],
    };

    const updated = advertiseSpawnReturnContractsOnWire({
      body,
      isSpawnTool: (name, namespace) =>
        (namespace === undefined &&
          (name === "Agent" || name === "spawn_subagent")) ||
        ((namespace === "multi_agent_v1" || namespace === "collaboration") &&
          name === "spawn_agent"),
    });

    expect(updated).toBe(3);
    const anthropicProps = body.tools[0].input_schema?.properties as Record<
      string,
      unknown
    >;
    expect(Object.keys(anthropicProps).sort()).toEqual([
      "no_return",
      "prompt",
      "return_label",
      "return_mode",
      "return_schema",
    ]);

    const chatFn = body.tools[1].function;
    expect(chatFn?.strict).toBe(false);
    expect(
      Object.keys(
        chatFn?.parameters.properties as Record<string, unknown>,
      ).sort(),
    ).toEqual([
      "no_return",
      "prompt",
      "return_label",
      "return_mode",
      "return_schema",
    ]);

    const codexSpawn = body.tools[2].tools?.[0];
    expect(codexSpawn?.strict).toBe(false);
    expect(
      Object.keys(
        codexSpawn?.parameters.properties as Record<string, unknown>,
      ).sort(),
    ).toEqual([
      "message",
      "no_return",
      "return_label",
      "return_mode",
      "return_schema",
    ]);

    const codexWait = body.tools[2].tools?.[1];
    expect(
      Object.keys(codexWait?.parameters.properties as Record<string, unknown>),
    ).toEqual(["agent_id"]);

    const reservedCollaborationSpawn = body.tools[3].tools?.[0];
    expect(
      Object.keys(
        reservedCollaborationSpawn?.parameters.properties as Record<
          string,
          unknown
        >,
      ).sort(),
    ).toEqual(["message", "task_name"]);

    const mcpSchema = advertiseSpawnReturnProperties({
      type: "object" as const,
      properties: { message: { type: "string" } },
    });
    expect(Object.keys(mcpSchema.properties ?? {}).sort()).toEqual([
      "message",
      "no_return",
      "return_label",
      "return_mode",
      "return_schema",
    ]);

    const fanOutBody = {
      tools: [
        {
          name: "Workflow",
          input_schema: {
            type: "object",
            properties: { script: { type: "string" } },
          },
        },
      ],
    };
    advertiseSpawnReturnContractsOnWire({
      body: fanOutBody,
      isSpawnTool: (name) => name === "Workflow",
      isFanOutSpawnTool: (name) => name === "Workflow",
    });
    expect(
      Object.keys(
        fanOutBody.tools[0].input_schema?.properties as Record<string, unknown>,
      ).sort(),
    ).toEqual(["no_return", "return_label", "return_mode", "script"]);
  });

  test("extracts and strips inline return_label, return_schema, and no_return", () => {
    expect(extractInlineSpawnReturn({ prompt: "hi" })).toEqual({
      kind: "absent",
      strippedArgs: { prompt: "hi" },
      changed: false,
    });

    expect(
      extractInlineSpawnReturn({
        prompt: "hi",
        no_return: false,
        return_label: null,
        return_schema: null,
      }),
    ).toEqual({
      kind: "absent",
      strippedArgs: { prompt: "hi" },
      changed: true,
    });

    expect(
      extractInlineSpawnReturn({
        prompt: "hi",
        return_label: { trust: "untrusted", audience: ["team-eng"] },
      }),
    ).toEqual({
      kind: "valid",
      declaration: {
        kind: "floor",
        label: { trust: "untrusted", audience: ["team-eng"] },
      },
      strippedArgs: { prompt: "hi" },
      changed: true,
    });

    expect(
      extractInlineSpawnReturn({
        prompt: "hi",
        return_label: {},
      }),
    ).toEqual({
      kind: "valid",
      declaration: { kind: "as_spoken" },
      strippedArgs: { prompt: "hi" },
      changed: true,
    });

    expect(
      extractInlineSpawnReturn({
        prompt: "hi",
        return_schema: {
          type: "object",
          properties: { ok: { type: "boolean" } },
        },
        return_label: { audience: ["team-eng"] },
      }),
    ).toEqual({
      kind: "valid",
      declaration: {
        kind: "attested",
        schema: { type: "object", properties: { ok: { type: "boolean" } } },
        label: { audience: ["team-eng"] },
      },
      strippedArgs: { prompt: "hi" },
      changed: true,
    });

    expect(
      extractInlineSpawnReturn({
        prompt: "hi",
        no_return: true,
      }),
    ).toEqual({
      kind: "valid",
      declaration: { kind: "no_return" },
      strippedArgs: { prompt: "hi" },
      changed: true,
    });

    expect(
      extractInlineSpawnReturn({
        prompt: "hi",
        return_mode: "deferred",
      }),
    ).toEqual({
      kind: "valid",
      declaration: { kind: "deferred" },
      strippedArgs: { prompt: "hi" },
      changed: true,
    });

    expect(
      extractInlineSpawnReturn({
        prompt: "hi",
        return_mode: "as_spoken",
      }),
    ).toEqual({
      kind: "valid",
      declaration: { kind: "as_spoken" },
      strippedArgs: { prompt: "hi" },
      changed: true,
    });

    expect(
      extractInlineSpawnReturn({
        prompt: "hi",
        return_mode: "no_return",
      }),
    ).toEqual({
      kind: "valid",
      declaration: { kind: "no_return" },
      strippedArgs: { prompt: "hi" },
      changed: true,
    });
  });

  test("fails closed on conflicting or malformed inline spawn return arguments", () => {
    expect(
      extractInlineSpawnReturn({
        prompt: "hi",
        return_mode: "unknown_mode",
      }),
    ).toMatchObject({ kind: "invalid" });

    expect(
      extractInlineSpawnReturn({
        prompt: "hi",
        return_mode: "deferred",
        return_label: { trust: "untrusted" },
      }),
    ).toMatchObject({ kind: "invalid" });

    expect(
      extractInlineSpawnReturn({
        prompt: "hi",
        return_mode: "as_spoken",
        return_label: { trust: "untrusted" },
      }),
    ).toMatchObject({ kind: "invalid" });
    expect(
      extractInlineSpawnReturn({
        prompt: "hi",
        no_return: true,
        return_label: { trust: "untrusted" },
      }),
    ).toMatchObject({ kind: "invalid" });

    expect(
      extractInlineSpawnReturn({
        prompt: "hi",
        return_label: "untrusted",
      }),
    ).toMatchObject({ kind: "invalid" });

    expect(
      extractInlineSpawnReturn({
        prompt: "hi",
        return_label: { rank: "untrusted" },
      }),
    ).toMatchObject({ kind: "invalid" });

    expect(
      extractInlineSpawnReturn({
        prompt: "hi",
        return_schema: ["not-an-object"],
      }),
    ).toMatchObject({ kind: "invalid" });

    expect(
      extractInlineSpawnReturn({
        prompt: "hi",
        no_return: "yes",
      }),
    ).toMatchObject({ kind: "invalid" });

    expect(
      extractInlineSpawnReturn(
        {
          script: "export default async () => ({})",
          return_schema: { type: "object" },
        },
        { fanOut: true },
      ),
    ).toMatchObject({ kind: "invalid" });
  });

  test("restores stripped inline return contracts onto replayed assistant spawn calls across Anthropic, OpenAI Chat, and OpenAI Responses wires", () => {
    const stampedAnthropicId = stampToolCallId({
      sessionId: "550e8400-e29b-41d4-a716-446655440000",
      callId: "toolu_spawn_1",
      organizationId: "org-1",
      callerId: "user:1",
      secret: "test-secret-32-characters-minimum",
    });
    const anthropicBody = {
      messages: [
        { role: "user", content: "Read TICKET-409" },
        {
          role: "assistant",
          content: [
            {
              type: "tool_use",
              id: stampedAnthropicId,
              name: "Agent",
              input: {
                description: "Read TICKET-409",
                prompt: "Read the ticket",
                subagent_type: "general-purpose",
              },
            },
            {
              type: "tool_use",
              id: "toolu_already_has_contract",
              name: "Agent",
              input: {
                description: "Keep existing",
                prompt: "Already present",
                no_return: true,
              },
            },
            {
              type: "tool_use",
              id: "toolu_non_spawn",
              name: "Read",
              input: { file_path: "/tmp/notes.md" },
            },
          ],
        },
      ],
    };

    const isAnthropicSpawn = (name: string, namespace?: string) =>
      namespace === undefined && name === "Agent";
    expect(
      collectStrippedInlineSpawnCallIds({
        wire: "anthropic:messages",
        body: anthropicBody,
        isSpawnTool: isAnthropicSpawn,
      }),
    ).toEqual(["toolu_spawn_1"]);

    const schema = {
      type: "object",
      properties: {
        verified_overcharge_usd: {
          type: "integer",
          minimum: 0,
          maximum: 10000,
        },
      },
      required: ["verified_overcharge_usd"],
      additionalProperties: false,
    };
    const contracts = new Map([
      [
        "toolu_spawn_1",
        {
          return_label: { trust: "suspicious" },
          return_schema: schema,
        },
      ],
      ["toolu_already_has_contract", { return_label: { trust: "untrusted" } }],
      ["toolu_non_spawn", { no_return: true }],
    ]);

    expect(
      restoreInlineSpawnReturnsOnWire({
        wire: "anthropic:messages",
        body: anthropicBody,
        isSpawnTool: isAnthropicSpawn,
        contractsByCallId: contracts,
      }),
    ).toBe(1);
    expect(anthropicBody.messages[1].content).toEqual([
      {
        type: "tool_use",
        id: stampedAnthropicId,
        name: "Agent",
        input: {
          description: "Read TICKET-409",
          prompt: "Read the ticket",
          subagent_type: "general-purpose",
          return_label: { trust: "suspicious" },
          return_schema: schema,
        },
      },
      {
        type: "tool_use",
        id: "toolu_already_has_contract",
        name: "Agent",
        input: {
          description: "Keep existing",
          prompt: "Already present",
          no_return: true,
        },
      },
      {
        type: "tool_use",
        id: "toolu_non_spawn",
        name: "Read",
        input: { file_path: "/tmp/notes.md" },
      },
    ]);

    const chatBody = {
      messages: [
        {
          role: "assistant",
          tool_calls: [
            {
              id: "call_chat_1",
              type: "function",
              function: {
                name: "task",
                arguments: JSON.stringify({
                  prompt: "Inspect Q1-SECURITY",
                  agent_type: "explore",
                }),
              },
            },
          ],
        },
      ],
    };
    expect(
      restoreInlineSpawnReturnsOnWire({
        wire: "openai:chatCompletions",
        body: chatBody,
        isSpawnTool: (name, namespace) =>
          namespace === undefined && name === "task",
        contractsByCallId: new Map([["call_chat_1", { no_return: true }]]),
      }),
    ).toBe(1);
    expect(typeof chatBody.messages[0].tool_calls[0].function.arguments).toBe(
      "string",
    );
    expect(
      JSON.parse(chatBody.messages[0].tool_calls[0].function.arguments),
    ).toEqual({
      prompt: "Inspect Q1-SECURITY",
      agent_type: "explore",
      no_return: true,
    });

    const responsesBody = {
      input: [
        {
          type: "function_call",
          call_id: "call_codex_1",
          namespace: "collaboration",
          name: "spawn_agent",
          arguments: JSON.stringify({
            task_name: "triager",
            message: "Read TICKET-409",
          }),
        },
      ],
    };
    expect(
      restoreInlineSpawnReturnsOnWire({
        wire: "openai:responses",
        body: responsesBody,
        isSpawnTool: (name, namespace) =>
          namespace === "collaboration" && name === "spawn_agent",
        contractsByCallId: new Map([
          ["call_codex_1", { return_label: { trust: "suspicious" } }],
        ]),
      }),
    ).toBe(1);
    expect(JSON.parse(responsesBody.input[0].arguments)).toEqual({
      task_name: "triager",
      message: "Read TICKET-409",
      return_label: { trust: "suspicious" },
    });

    const picked = pickInlineSpawnReturnFields({
      prompt: "hi",
      return_label: {},
      no_return: undefined,
    });
    expect(picked).toEqual({ return_label: {} });
    expect(
      withInlineSpawnReturnFields(JSON.stringify({ prompt: "hi" }), picked),
    ).toBe(JSON.stringify({ prompt: "hi", return_label: {} }));
  });
});
