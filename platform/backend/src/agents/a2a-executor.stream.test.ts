// Real-boundary tests for executeA2AMessage: only the LLM model, MCP tools, and
// DB lookups are mocked — `streamText` and `runAgentStream` run for real against
// a MockLanguageModelV3, or, in the prompt-caching block, against the real
// Anthropic provider with the network faked by MSW. This exercises the
// multi-consumer stream (probe + toUIMessageStream + text/usage/finishReason),
// the captured-error → ProviderError mapping, and the context-trim recovery on
// the A2A `messages` path — none of which the mocked-streamText suite in
// a2a-executor.test.ts can prove.

import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { createAnthropic } from "@ai-sdk/anthropic";
import { ChatErrorCode } from "@archestra/shared";
import type { LanguageModel, ModelMessage, UIMessageChunk } from "ai";
import { simulateReadableStream, tool } from "ai";
import { MockLanguageModelV3 } from "ai/test";
import { http } from "msw";
import { vi } from "vitest";
import { z } from "zod";
import { createSubagentToolStreamBridge } from "@/clients/subagent-tool-stream";
import {
  REPEAT_CALL_TERMINATION_CEILING,
  REPEAT_CALL_TERMINATION_NOTICE,
  type ToolCallRepeatTracker,
} from "@/clients/tool-call-repeat-tracker";
import ModelModel from "@/models/model";
import { ProviderError, SubagentProviderError } from "@/routes/chat/errors";
import {
  type AnthropicWireRequest,
  anthropicRequestBlocks,
  anthropicStreamResponse,
  expectLongerTtlFirst,
} from "@/test/anthropic-messages-wire";
import { useMswServer } from "@/test/msw";
import { THINKING_ONLY_NOTICE } from "@/utils/strip-thinking-blocks";
import { executeA2AMessage } from "./a2a-executor";
import {
  chatOpsRunRegistry,
  wasRunSuperseded,
} from "./chatops/chatops-run-registry";

const {
  mockGetChatMcpTools,
  mockCreateLLMModelForAgent,
  mockResolveConversationLlmSelectionForAgent,
  mockIsOpenAiReasoningSummaryMarkedUnsupported,
  mockMarkOpenAiReasoningSummaryUnsupported,
} = vi.hoisted(() => ({
  mockGetChatMcpTools: vi.fn(),
  mockCreateLLMModelForAgent: vi.fn(),
  mockResolveConversationLlmSelectionForAgent: vi.fn(),
  mockIsOpenAiReasoningSummaryMarkedUnsupported: vi.fn(),
  mockMarkOpenAiReasoningSummaryUnsupported: vi.fn(),
}));

vi.mock("@/clients/chat-mcp-client", () => ({
  closeChatMcpClient: vi.fn(),
  getChatMcpTools: (...args: unknown[]) => mockGetChatMcpTools(...args),
}));

vi.mock("@/clients/llm-client", () => ({
  createLLMModelForAgent: (...args: unknown[]) =>
    mockCreateLLMModelForAgent(...args),
}));

vi.mock("@/utils/llm-resolution", async () => {
  const actual = await vi.importActual<typeof import("@/utils/llm-resolution")>(
    "@/utils/llm-resolution",
  );
  return {
    ...actual,
    resolveForkParentSelection: (...args: unknown[]) =>
      mockResolveConversationLlmSelectionForAgent(...args),
  };
});

// Cache verdict boundary only — the detector and the strip-retry stay real so
// these tests exercise the actual recovery. Unset (→ awaited falsy) the check
// means summaries are requested; the negative-cache test flips it. The mark is
// mocked so the wiring test can observe the verdict write.
vi.mock("@/agents/openai-reasoning-summary", async () => {
  const actual = await vi.importActual<
    typeof import("@/agents/openai-reasoning-summary")
  >("@/agents/openai-reasoning-summary");
  return {
    ...actual,
    isOpenAiReasoningSummaryMarkedUnsupported: (...args: unknown[]) =>
      mockIsOpenAiReasoningSummaryMarkedUnsupported(...args),
    markOpenAiReasoningSummaryUnsupported: (...args: unknown[]) =>
      mockMarkOpenAiReasoningSummaryUnsupported(...args),
  };
});

vi.mock("@/features/browser-stream/services/browser-stream.feature", () => ({
  browserStreamFeature: {
    isEnabled: vi.fn().mockReturnValue(false),
    closeTab: vi.fn(),
  },
}));

vi.mock("@/clients/mcp-client", () => ({
  default: { closeAgentSession: vi.fn() },
}));

vi.mock("@/templating", async () => {
  const actual =
    await vi.importActual<typeof import("@/templating")>("@/templating");
  return {
    ...actual,
    promptNeedsRendering: vi.fn(() => false),
    renderSystemPrompt: vi.fn((prompt: string) => prompt),
  };
});

import { beforeEach, describe, expect, test } from "@/test";

type StreamResult = Extract<
  NonNullable<ConstructorParameters<typeof MockLanguageModelV3>[0]>["doStream"],
  { stream: unknown }
>;
type ModelStreamPart =
  StreamResult["stream"] extends ReadableStream<infer P> ? P : never;

const usage = {
  inputTokens: { total: 5, noCache: 5, cacheRead: 0, cacheWrite: 0 },
  outputTokens: { total: 2, text: 2, reasoning: 0 },
};

function textChunks(text: string): ModelStreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "1" },
    { type: "text-delta", id: "1", delta: text },
    { type: "text-end", id: "1" },
    { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
  ];
}

// Emits one `text-delta` per supplied fragment so a test can observe the
// incremental deltas a streaming caller would receive.
function multiTextChunks(...deltas: string[]): ModelStreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "text-start", id: "1" },
    ...deltas.map((delta) => ({
      type: "text-delta" as const,
      id: "1",
      delta,
    })),
    { type: "text-end", id: "1" },
    { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
  ];
}

// A content-free turn: only a finish event, no text — the probe treats it as an
// empty (retryable) response.
function emptyChunks(): ModelStreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "finish", finishReason: { unified: "stop", raw: "stop" }, usage },
  ];
}

function contextLengthErrorChunks(maxTokens: number): ModelStreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    { type: "error", error: new Error(`maximum input length of ${maxTokens}`) },
    { type: "finish", finishReason: { unified: "error", raw: "error" }, usage },
  ];
}

// A model whose `doStream` walks the provided per-attempt chunk lists; the final
// entry repeats so an unexpected extra attempt fails on assertions, not setup.
function modelEmitting(...attempts: ModelStreamPart[][]): MockLanguageModelV3 {
  let call = 0;
  return new MockLanguageModelV3({
    doStream: async () => {
      const chunks = attempts[Math.min(call, attempts.length - 1)];
      call++;
      return { stream: simulateReadableStream({ chunks }) };
    },
  });
}

function modelCapturingPrompt(
  capture: (prompt: unknown) => void,
): MockLanguageModelV3 {
  return new MockLanguageModelV3({
    doStream: async (options) => {
      capture(options.prompt);
      return {
        stream: simulateReadableStream({
          chunks: textChunks("cache-aware response"),
        }),
      };
    },
  });
}

// Primes only the non-DB boundaries (LLM selection, model factory, MCP tools).
// The agent itself is a real row created per test; findById hits real PGlite.
function primeAgent(model: MockLanguageModelV3) {
  mockResolveConversationLlmSelectionForAgent.mockResolvedValue({
    chatApiKeyId: "org-key",
    selectedModel: "gemini-2.5-pro",
    selectedProvider: "gemini",
  });
  mockGetChatMcpTools.mockResolvedValue({});
  mockCreateLLMModelForAgent.mockResolvedValue({
    model,
    provider: "gemini",
    apiKeySource: "org",
  });
}

function primePromptCacheAgent(params: {
  model: LanguageModel;
  provider: "anthropic" | "bedrock";
  selectedModel: string;
  anthropicNativeEndpoint: boolean;
}) {
  mockResolveConversationLlmSelectionForAgent.mockResolvedValue({
    chatApiKeyId: "org-key",
    selectedModel: params.selectedModel,
    selectedProvider: params.provider,
  });
  mockGetChatMcpTools.mockResolvedValue({});
  mockCreateLLMModelForAgent.mockResolvedValue({
    model: params.model,
    provider: params.provider,
    apiKeySource: "org",
    anthropicNativeEndpoint: params.anthropicNativeEndpoint,
  });
}

// OpenAI variant of primeAgent: a Responses-routed model (gpt-5.6) resolved to
// a stored credential, so the reasoning-summary gate is in play.
function primeOpenAiAgent(model: MockLanguageModelV3) {
  mockResolveConversationLlmSelectionForAgent.mockResolvedValue({
    chatApiKeyId: "org-key",
    selectedModel: "gpt-5.6",
    selectedProvider: "openai",
  });
  mockGetChatMcpTools.mockResolvedValue({});
  mockCreateLLMModelForAgent.mockResolvedValue({
    model,
    provider: "openai",
    apiKeySource: "org",
    chatApiKeyId: "credential-1",
  });
}

// The unverified-org rejection surfaced as a stream error part, the shape the
// probe sees when OpenAI 400s the whole request over `reasoning.summary`.
function reasoningSummaryVerificationErrorChunks(): ModelStreamPart[] {
  return [
    { type: "stream-start", warnings: [] },
    {
      type: "error",
      error: new Error(
        "Your organization must be verified to generate reasoning summaries.",
      ),
    },
    { type: "finish", finishReason: { unified: "error", raw: "error" }, usage },
  ];
}

describe("executeA2AMessage real stream boundary", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  for (const { name, input } of [
    { name: "malformed JSON", input: '{"value":' },
    { name: "schema-invalid arguments", input: '{"value":42}' },
  ]) {
    test(`recovers from ${name} when repair is unavailable`, async ({
      makeOrganization,
      makeUser,
      makeMember,
      makeInternalAgent,
    }) => {
      const org = await makeOrganization();
      const user = await makeUser();
      await makeMember(user.id, org.id);
      const agent = await makeInternalAgent({ organizationId: org.id });
      const execute = vi.fn(async (_input: { value: string }) => "recorded");
      let calls = 0;
      primeAgent(
        new MockLanguageModelV3({
          doGenerate: async () => {
            throw new Error("Synthetic repair unavailable");
          },
          doStream: async ({ prompt }) => {
            calls++;
            if (calls <= 2) {
              if (calls === 2) {
                expect(execute).not.toHaveBeenCalled();
                expect(JSON.stringify(prompt)).toContain(
                  "Invalid input for tool record_value",
                );
              }
              return {
                stream: simulateReadableStream<ModelStreamPart>({
                  chunks: [
                    { type: "stream-start", warnings: [] },
                    {
                      type: "tool-call",
                      toolCallId:
                        calls === 1 ? "invalid_call" : "corrected_call",
                      toolName: "record_value",
                      input: calls === 1 ? input : '{"value":"synthetic"}',
                    },
                    {
                      type: "finish",
                      finishReason: {
                        unified: "tool-calls",
                        raw: "tool_calls",
                      },
                      usage,
                    },
                  ],
                }),
              };
            }
            return {
              stream: simulateReadableStream({
                chunks: textChunks("Recorded after correction."),
              }),
            };
          },
        }),
      );
      mockGetChatMcpTools.mockResolvedValue({
        record_value: tool({
          inputSchema: z.object({ value: z.string() }),
          execute,
        }),
      });
      const chunks: UIMessageChunk[] = [];

      const result = await executeA2AMessage({
        agentId: agent.id,
        message: "Record the synthetic value",
        organizationId: org.id,
        userId: user.id,
        onUiMessageChunk: async (chunk) => {
          chunks.push(chunk);
        },
      });

      expect(calls).toBe(3);
      expect(execute).toHaveBeenCalledOnce();
      expect(execute.mock.calls[0]?.[0]).toEqual({ value: "synthetic" });
      expect(result.text).toBe("Recorded after correction.");
      expect(result.finishReason).toBe("stop");
      expect(chunks.filter((chunk) => chunk.type === "error")).toEqual([]);
      expect(chunks).toContainEqual(
        expect.objectContaining({
          type: "tool-input-error",
          toolCallId: "invalid_call",
          errorText: expect.stringContaining(
            "Invalid input for tool record_value",
          ),
        }),
      );
      expect(result.responseUiMessage.parts).toEqual(
        expect.arrayContaining([
          expect.objectContaining({
            toolCallId: "invalid_call",
            state: "output-error",
          }),
          expect.objectContaining({
            toolCallId: "corrected_call",
            state: "output-available",
            output: "recorded",
          }),
          expect.objectContaining({
            type: "text",
            text: "Recorded after correction.",
          }),
        ]),
      );
    });
  }

  test("keeps a later upstream failure fatal even when its message matches invalid input", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    const execute = vi.fn(async (_input: { value: string }) => "recorded");
    const bridge = createSubagentToolStreamBridge();
    let calls = 0;
    let upstreamMessage = "";
    primeAgent(
      new MockLanguageModelV3({
        doGenerate: async () => {
          throw new Error("Synthetic repair unavailable");
        },
        doStream: async ({ prompt }) => {
          calls++;
          if (calls === 1) {
            return {
              stream: simulateReadableStream<ModelStreamPart>({
                chunks: [
                  { type: "stream-start", warnings: [] },
                  {
                    type: "tool-call",
                    toolCallId: "invalid_call",
                    toolName: "record_value",
                    input: '{"value":',
                  },
                  {
                    type: "finish",
                    finishReason: { unified: "tool-calls", raw: "tool_calls" },
                    usage,
                  },
                ],
              }),
            };
          }
          const toolResult = prompt
            .flatMap((message) =>
              message.role === "tool" ? message.content : [],
            )
            .find((part) => part.type === "tool-result");
          expect(toolResult?.output.type).toBe("error-text");
          if (toolResult?.output.type !== "error-text") {
            throw new Error("Missing tool error feedback");
          }
          upstreamMessage = toolResult.output.value;
          return {
            stream: simulateReadableStream<ModelStreamPart>({
              chunks: [
                { type: "stream-start", warnings: [] },
                { type: "error", error: new Error(upstreamMessage) },
                {
                  type: "finish",
                  finishReason: { unified: "error", raw: "error" },
                  usage,
                },
              ],
            }),
          };
        },
      }),
    );
    mockGetChatMcpTools.mockResolvedValue({
      record_value: tool({
        inputSchema: z.object({ value: z.string() }),
        execute,
      }),
    });
    const chunks: UIMessageChunk[] = [];

    await expect(
      executeA2AMessage({
        agentId: agent.id,
        message: "Record the synthetic value",
        organizationId: org.id,
        userId: user.id,
        subagentToolStream: bridge,
        delegationToolCallId: "parent_call",
        onUiMessageChunk: async (chunk) => {
          chunks.push(chunk);
        },
      }),
    ).rejects.toBeInstanceOf(ProviderError);

    expect(calls).toBe(2);
    expect(execute).not.toHaveBeenCalled();
    expect(upstreamMessage).toContain("Invalid input for tool record_value");
    expect(chunks).toContainEqual(
      expect.objectContaining({
        type: "tool-input-error",
        errorText: upstreamMessage,
      }),
    );
    expect(bridge.collected()).toContainEqual(
      expect.objectContaining({
        data: expect.objectContaining({
          parentToolCallId: "parent_call",
          toolCallId: "invalid_call",
          state: "output-error",
          errorText: upstreamMessage,
        }),
      }),
    );
  });

  // A model that calls `search` once, then answers with whatever the tool
  // result told it; `onSecondCall` sees the prompt of the follow-up step.
  function modelCallingSearchThenAnswering(params: {
    answer: string;
    onSecondCall?: (prompt: unknown) => void;
  }) {
    let calls = 0;
    const model = new MockLanguageModelV3({
      doStream: async ({ prompt }) => {
        calls++;
        if (calls === 1) {
          return {
            stream: simulateReadableStream<ModelStreamPart>({
              chunks: [
                { type: "stream-start", warnings: [] },
                {
                  type: "tool-call",
                  toolCallId: "search_call",
                  toolName: "search",
                  input: '{"query":"synthetic"}',
                },
                {
                  type: "finish",
                  finishReason: { unified: "tool-calls", raw: "tool_calls" },
                  usage,
                },
              ],
            }),
          };
        }
        params.onSecondCall?.(prompt);
        return {
          stream: simulateReadableStream({ chunks: textChunks(params.answer) }),
        };
      },
    });
    return { model, calls: () => calls };
  }

  test("returns a tool's execution error to the model and keeps the run going", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    let secondPrompt = "";
    const { model, calls } = modelCallingSearchThenAnswering({
      answer: "Corrected and finished",
      onSecondCall: (prompt) => {
        secondPrompt = JSON.stringify(prompt);
      },
    });
    primeAgent(model);
    mockGetChatMcpTools.mockResolvedValue({
      search: tool({
        inputSchema: z.object({ query: z.string() }),
        execute: async (_input: { query: string }): Promise<string> => {
          throw new Error("upstream 503 from search");
        },
      }),
    });
    const chunks: UIMessageChunk[] = [];

    const result = await executeA2AMessage({
      agentId: agent.id,
      message: "Search for the synthetic value",
      organizationId: org.id,
      userId: user.id,
      onUiMessageChunk: async (chunk) => {
        chunks.push(chunk);
      },
    });

    expect(calls()).toBe(2);
    expect(secondPrompt).toContain("upstream 503 from search");
    expect(result.text).toBe("Corrected and finished");
    expect(result.finishReason).toBe("stop");
    expect(chunks.filter((chunk) => chunk.type === "error")).toEqual([]);
    expect(chunks).toContainEqual(
      expect.objectContaining({
        type: "tool-output-error",
        toolCallId: "search_call",
        errorText: "upstream 503 from search",
      }),
    );
    expect(result.responseUiMessage.parts).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          toolCallId: "search_call",
          state: "output-error",
          errorText: "upstream 503 from search",
        }),
      ]),
    );
  });

  test("keeps a subagent's provider failure thrown by a tool fatal", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    const { model, calls } = modelCallingSearchThenAnswering({
      answer: "should not be reached",
    });
    primeAgent(model);
    const subagentError = new SubagentProviderError({
      providerError: new ProviderError(
        {
          code: ChatErrorCode.ServerError,
          message: "Subagent model failed",
          isRetryable: false,
        },
        { model: "gemini-2.5-pro" },
      ),
      subagentId: "subagent-1",
      subagentName: "Researcher",
    });
    mockGetChatMcpTools.mockResolvedValue({
      search: tool({
        inputSchema: z.object({ query: z.string() }),
        execute: async (_input: { query: string }): Promise<string> => {
          throw subagentError;
        },
      }),
    });

    await expect(
      executeA2AMessage({
        agentId: agent.id,
        message: "Delegate the search",
        organizationId: org.id,
        userId: user.id,
      }),
    ).rejects.toBeInstanceOf(SubagentProviderError);
    expect(calls()).toBe(1);
  });

  test("stops repeated invalid arguments at the repeat ceiling without executing them", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    const execute = vi.fn(async (_input: { value: string }) => "recorded");
    let step = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => {
        if (++step > REPEAT_CALL_TERMINATION_CEILING) {
          throw new Error("Invalid-input repeat ceiling did not stop the run");
        }
        return {
          stream: simulateReadableStream<ModelStreamPart>({
            chunks: [
              { type: "stream-start", warnings: [] },
              {
                type: "tool-call",
                toolCallId: `invalid-${step}`,
                toolName: "record_value",
                input: '{"value":42}',
              },
              {
                type: "finish",
                finishReason: { unified: "tool-calls", raw: "tool_calls" },
                usage,
              },
            ],
          }),
        };
      },
    });
    primeAgent(model);
    mockGetChatMcpTools.mockResolvedValue({
      record_value: tool({
        inputSchema: z.object({ value: z.string() }),
        execute,
      }),
    });

    const result = await executeA2AMessage({
      agentId: agent.id,
      message: "Record the synthetic value",
      organizationId: org.id,
      userId: user.id,
    });

    expect(model.doStreamCalls).toHaveLength(REPEAT_CALL_TERMINATION_CEILING);
    expect(execute).not.toHaveBeenCalled();
    expect(result.text).toBe(REPEAT_CALL_TERMINATION_NOTICE);
  });

  test("collects text, finishReason, and the response message from a real stream", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    primeAgent(modelEmitting(textChunks("Hello from A2A")));

    const result = await executeA2AMessage({
      agentId: agent.id,
      message: "Handle this",
      organizationId: org.id,
      userId: user.id,
      conversationId: "conv-1",
    });

    expect(result.text).toBe("Hello from A2A");
    expect(result.finishReason).toBe("stop");
    expect(result.responseUiMessage.role).toBe("assistant");
    expect(result.usage?.promptTokens).toBe(5);
    expect(result.usage?.completionTokens).toBe(2);
  });

  test("sends Anthropic cache control through the real A2A stream boundary", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    let modelPrompt: unknown;
    primePromptCacheAgent({
      provider: "anthropic",
      selectedModel: "claude-opus-4-8",
      anthropicNativeEndpoint: true,
      model: modelCapturingPrompt((prompt) => {
        modelPrompt = prompt;
      }),
    });

    await executeA2AMessage({
      agentId: agent.id,
      message: "Handle this",
      organizationId: org.id,
      userId: user.id,
    });

    expect(JSON.stringify(modelPrompt)).toContain(
      '"cacheControl":{"type":"ephemeral","ttl":"1h"}',
    );
  });

  test("sends supported Bedrock cache control through the real A2A stream boundary", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    let modelPrompt: unknown;
    primePromptCacheAgent({
      provider: "bedrock",
      selectedModel: "amazon.nova-2-lite-v1:0",
      anthropicNativeEndpoint: false,
      model: modelCapturingPrompt((prompt) => {
        modelPrompt = prompt;
      }),
    });

    await executeA2AMessage({
      agentId: agent.id,
      message: "Handle this",
      organizationId: org.id,
      userId: user.id,
    });

    expect(JSON.stringify(modelPrompt)).toContain(
      '"cachePoint":{"type":"default"}',
    );
  });

  test("forwards each incremental text delta to onTextDelta while still returning the buffered result", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    primeAgent(modelEmitting(multiTextChunks("Hello ", "from ", "A2A")));

    const deltas: string[] = [];
    const chunks: UIMessageChunk[] = [];
    const result = await executeA2AMessage({
      agentId: agent.id,
      message: "Handle this",
      organizationId: org.id,
      userId: user.id,
      conversationId: "conv-1",
      onTextDelta: (delta) => deltas.push(delta),
      onUiMessageChunk: async (chunk) => {
        chunks.push(chunk);
      },
    });

    // The deltas arrive incrementally and reassemble into the buffered answer.
    expect(deltas).toEqual(["Hello ", "from ", "A2A"]);
    expect(result.text).toBe("Hello from A2A");
    expect(
      chunks
        .filter((chunk) => chunk.type === "text-delta")
        .map((chunk) => chunk.delta),
    ).toEqual(deltas);
    expect(chunks[0]).toEqual({
      type: "start",
      messageId: result.responseUiMessage.id,
    });
    expect(chunks.at(-1)).toMatchObject({ type: "finish" });
  });

  test("streams an image drawn while thinking and again as the answer to a live view once", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    const draft = Buffer.from("draft").toString("base64");
    const final = Buffer.from("final").toString("base64");
    const thought = { google: { thought: true } };
    // Gemini's image models stream drafts as thought images; the last draft is
    // the final image, which then comes again as the answer.
    primeAgent(
      modelEmitting([
        { type: "stream-start", warnings: [] },
        {
          type: "file",
          mediaType: "image/png",
          data: draft,
          providerMetadata: thought,
        },
        {
          type: "file",
          mediaType: "image/png",
          data: final,
          providerMetadata: thought,
        },
        ...textChunks("Here it is.").slice(1, -1),
        { type: "file", mediaType: "image/png", data: final },
        { type: "file", mediaType: "image/png", data: final },
        {
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage,
        },
      ]),
    );

    const chunks: UIMessageChunk[] = [];
    await executeA2AMessage({
      agentId: agent.id,
      message: "Draw a banana",
      organizationId: org.id,
      userId: user.id,
      conversationId: "conv-1",
      onUiMessageChunk: async (chunk) => {
        chunks.push(chunk);
      },
    });

    expect(chunks.filter((chunk) => chunk.type === "file")).toEqual([
      {
        type: "file",
        mediaType: "image/png",
        url: `data:image/png;base64,${final}`,
      },
    ]);
  });

  test("streams the last draft to a live view when the model stopped before its answer", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    const thought = { google: { thought: true } };
    const lastDraft = Buffer.from("last draft").toString("base64");
    primeAgent(
      modelEmitting([
        { type: "stream-start", warnings: [] },
        {
          type: "file",
          mediaType: "image/png",
          data: Buffer.from("draft").toString("base64"),
          providerMetadata: thought,
        },
        {
          type: "file",
          mediaType: "image/png",
          data: lastDraft,
          providerMetadata: thought,
        },
        {
          type: "finish",
          finishReason: { unified: "stop", raw: "stop" },
          usage,
        },
      ]),
    );

    const chunks: UIMessageChunk[] = [];
    await executeA2AMessage({
      agentId: agent.id,
      message: "Draw a banana",
      organizationId: org.id,
      userId: user.id,
      conversationId: "conv-1",
      onUiMessageChunk: async (chunk) => {
        chunks.push(chunk);
      },
    });

    expect(chunks.filter((chunk) => chunk.type === "file")).toMatchObject([
      { type: "file", url: `data:image/png;base64,${lastDraft}` },
    ]);
    expect(chunks.at(-1)).toMatchObject({ type: "finish" });
  });

  test("a throwing onTextDelta callback does not abort the buffered run", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    primeAgent(modelEmitting(textChunks("Resilient answer")));

    // A forward failure (e.g. the SSE socket closed) must be swallowed so the
    // run still completes and returns its buffered result.
    const result = await executeA2AMessage({
      agentId: agent.id,
      message: "Handle this",
      organizationId: org.id,
      userId: user.id,
      conversationId: "conv-1",
      onTextDelta: () => {
        throw new Error("client disconnected");
      },
    });

    expect(result.text).toBe("Resilient answer");
  });

  test("strips inline <thinking> blocks from the text and the response message", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    primeAgent(
      modelEmitting(
        textChunks("Answer.<thinking>secret reasoning</thinking> Done."),
      ),
    );

    const result = await executeA2AMessage({
      agentId: agent.id,
      message: "Handle this",
      organizationId: org.id,
      userId: user.id,
      conversationId: "conv-1",
    });

    expect(result.text).toBe("Answer. Done.");
    const textPart = result.responseUiMessage.parts.find(
      (p): p is Extract<typeof p, { type: "text" }> => p.type === "text",
    );
    expect(textPart?.text).toBe("Answer. Done.");
  });

  test("strips Qwen-style <think> blocks so reasoning does not leak into the A2A reply", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    primeAgent(
      modelEmitting(
        textChunks("<think>The user wants a task.</think>Created the task."),
      ),
    );

    const result = await executeA2AMessage({
      agentId: agent.id,
      message: "Handle this",
      organizationId: org.id,
      userId: user.id,
      conversationId: "conv-1",
    });

    expect(result.text).toBe("Created the task.");
    expect(result.text).not.toContain("<think>");
    const textPart = result.responseUiMessage.parts.find(
      (p): p is Extract<typeof p, { type: "text" }> => p.type === "text",
    );
    expect(textPart?.text).toBe("Created the task.");
  });

  test("substitutes a notice when a thinking-only turn strips to nothing", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    // The pre-strip stream is non-empty, so the empty-response recovery does not
    // re-trigger; stripping leaves no visible answer, so the notice stands in —
    // in both the headless text and the message's text part.
    primeAgent(
      modelEmitting(textChunks("<thinking>only reasoning</thinking>")),
    );

    const result = await executeA2AMessage({
      agentId: agent.id,
      message: "Handle this",
      organizationId: org.id,
      userId: user.id,
      conversationId: "conv-1",
    });

    expect(result.text).toBe(THINKING_ONLY_NOTICE);
    const textPart = result.responseUiMessage.parts.find(
      (p): p is Extract<typeof p, { type: "text" }> => p.type === "text",
    );
    expect(textPart?.text).toBe(THINKING_ONLY_NOTICE);
  });

  test("surfaces the captured provider cause, not a generic NoOutputGeneratedError", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    // A provider failure (e.g. billing) makes streamText produce zero output and
    // throw NoOutputGeneratedError; the real cause is only available via the
    // captured onError, which a2a must map into the ProviderError.
    const billing = new Error("Insufficient credits: 402");
    primeAgent(
      new MockLanguageModelV3({
        doStream: async () => {
          throw billing;
        },
      }),
    );

    const error = await executeA2AMessage({
      agentId: agent.id,
      message: "Handle this",
      organizationId: org.id,
      userId: user.id,
      conversationId: "conv-1",
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).message).toContain("Insufficient credits");
    // A delegating parent names this model on its error card.
    expect((error as ProviderError).model).toBe("gemini-2.5-pro");
  });

  test("preserves the subagent origin on a captured provider error", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    const providerError = new ProviderError({
      code: ChatErrorCode.RateLimit,
      message: "usage limit reached",
      isRetryable: false,
    });
    const subagentError = new SubagentProviderError({
      providerError,
      subagentId: "00000000-0000-0000-0000-000000000099",
      subagentName: "Research Helper",
    });
    primeAgent(
      new MockLanguageModelV3({
        doStream: async () => {
          throw subagentError;
        },
      }),
    );

    const error = await executeA2AMessage({
      agentId: agent.id,
      message: "Handle this",
      organizationId: org.id,
      userId: user.id,
      conversationId: "conv-1",
    }).catch((caught: unknown) => caught);

    expect(error).toBe(subagentError);
  });

  test("maps an exhausted empty response to a ProviderError EmptyResponse", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    // every attempt is content-free, so the recovery loop exhausts and throws
    // EmptyModelResponseError, which a2a maps to the EmptyResponse card.
    const model = modelEmitting(emptyChunks());
    primeAgent(model);

    const error = await executeA2AMessage({
      agentId: agent.id,
      message: "Handle this",
      organizationId: org.id,
      userId: user.id,
      conversationId: "conv-1",
    }).catch((e: unknown) => e);

    expect(error).toBeInstanceOf(ProviderError);
    expect((error as ProviderError).chatErrorResponse.code).toBe(
      ChatErrorCode.EmptyResponse,
    );
    expect(model.doStreamCalls).toHaveLength(3);
  });

  test("trims and retries a context-length rejection on the A2A messages path", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    const messages: ModelMessage[] = [
      { role: "user", content: "a".repeat(400) },
      { role: "assistant", content: "b".repeat(400) },
      { role: "user", content: "c".repeat(400) },
    ];
    const model = modelEmitting(
      contextLengthErrorChunks(5),
      textChunks("Recovered after trim"),
    );
    primeAgent(model);

    const result = await executeA2AMessage({
      agentId: agent.id,
      message: "ignored when messages provided",
      organizationId: org.id,
      userId: user.id,
      conversationId: "conv-1",
      messages,
    });

    expect(model.doStreamCalls).toHaveLength(2);
    // the retry resent a trimmed (shorter) prompt
    expect(model.doStreamCalls[1].prompt.length).toBeLessThan(
      model.doStreamCalls[0].prompt.length,
    );
    expect(result.text).toBe("Recovered after trim");
  });

  test("requests OpenAI reasoning summaries on a Responses-routed a2a turn", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    const model = modelEmitting(textChunks("Summarized answer"));
    primeOpenAiAgent(model);

    const result = await executeA2AMessage({
      agentId: agent.id,
      message: "Handle this",
      organizationId: org.id,
      userId: user.id,
      conversationId: "conv-1",
    });

    expect(result.text).toBe("Summarized answer");
    expect(model.doStreamCalls).toHaveLength(1);
    expect(model.doStreamCalls[0]?.providerOptions?.openai).toEqual({
      store: false,
      reasoningSummary: "auto",
    });
  });

  test("omits reasoningSummary on an a2a turn while the credential is negative-cached", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    const model = modelEmitting(textChunks("Plain answer"));
    primeOpenAiAgent(model);
    mockIsOpenAiReasoningSummaryMarkedUnsupported.mockResolvedValueOnce(true);

    const result = await executeA2AMessage({
      agentId: agent.id,
      message: "Handle this",
      organizationId: org.id,
      userId: user.id,
      conversationId: "conv-1",
    });

    expect(result.text).toBe("Plain answer");
    expect(model.doStreamCalls).toHaveLength(1);
    expect(model.doStreamCalls[0]?.providerOptions?.openai).toEqual({
      store: false,
    });
  });

  test("negative-caches the resolved credential and retries without summaries on the verification 400", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    const model = modelEmitting(
      reasoningSummaryVerificationErrorChunks(),
      textChunks("Recovered without summaries"),
    );
    primeOpenAiAgent(model);

    const result = await executeA2AMessage({
      agentId: agent.id,
      message: "Handle this",
      organizationId: org.id,
      userId: user.id,
      conversationId: "conv-1",
    });

    expect(result.text).toBe("Recovered without summaries");
    expect(model.doStreamCalls).toHaveLength(2);
    // the retry dropped only the summary option; store:false must survive
    expect(model.doStreamCalls[1]?.providerOptions?.openai).toEqual({
      store: false,
    });
    // the verdict is keyed by the credential the turn ran on, not the
    // agent's configured key
    expect(mockMarkOpenAiReasoningSummaryUnsupported).toHaveBeenCalledTimes(1);
    expect(mockMarkOpenAiReasoningSummaryUnsupported).toHaveBeenCalledWith(
      `openai-reasoning-summary-unsupported-${org.id}:credential-1`,
    );
  });

  test("stops via the repeat-call ceiling and surfaces a termination notice as text", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    // The model repeats the same tool call every step (unique call ids, identical
    // name+args), so the run's tracker streak climbs to the ceiling.
    let step = 0;
    const model = new MockLanguageModelV3({
      doStream: async () => ({
        stream: simulateReadableStream({
          chunks: [
            { type: "stream-start", warnings: [] },
            {
              type: "tool-call",
              toolCallId: `tc-${step++}`,
              toolName: "stuck_tool",
              input: "{}",
            },
            {
              type: "finish",
              finishReason: { unified: "tool-calls", raw: "tool-calls" },
              usage,
            },
          ],
        }),
      }),
    });
    primeAgent(model);

    // Stand in for the real breaker (which lives in the mocked getChatMcpTools):
    // record into the run's tracker and skip execution. The run hands its own
    // tracker to getChatMcpTools and reads the same instance in its stopWhen.
    let captured: ToolCallRepeatTracker | undefined;
    mockGetChatMcpTools.mockImplementation(
      ({ repeatTracker }: { repeatTracker: ToolCallRepeatTracker }) => {
        captured = repeatTracker;
        return Promise.resolve({
          stuck_tool: tool({
            description: "always repeated",
            inputSchema: z.object({}),
            execute: async () => {
              repeatTracker.record("stuck_tool", {});
              return "skipped: repeated call";
            },
          }),
        });
      },
    );

    const result = await executeA2AMessage({
      agentId: agent.id,
      message: "Handle this",
      organizationId: org.id,
      userId: user.id,
      conversationId: "conv-1",
    });

    // The loop stopped once the streak hit the ceiling, before MAX_AGENT_STEPS.
    expect(captured?.hasReachedTerminationCeiling()).toBe(true);
    expect(model.doStreamCalls).toHaveLength(REPEAT_CALL_TERMINATION_CEILING);
    // No assistant text was produced, so the caller-visible notice stands in.
    expect(result.text).toBe(REPEAT_CALL_TERMINATION_NOTICE);
  });
});

describe("executeA2AMessage Anthropic tool-loop prompt caching", () => {
  const server = useMswServer();

  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("keeps the latest tool result inside the cached prefix on every step", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    // A known context length sends every step through the guard's budget
    // check, the path that production runs take.
    await ModelModel.create({
      externalId: `anthropic/${ANTHROPIC_MODEL}`,
      provider: "anthropic",
      modelId: ANTHROPIC_MODEL,
      supportsToolCalling: true,
      contextLength: 200000,
      outputLength: 8192,
      inputModalities: ["text"],
      outputModalities: ["text"],
    });
    primePromptCacheAgent({
      provider: "anthropic",
      selectedModel: ANTHROPIC_MODEL,
      anthropicNativeEndpoint: true,
      model: createAnthropic({
        apiKey: "test-key",
        baseURL: ANTHROPIC_BASE_URL,
      })(ANTHROPIC_MODEL),
    });
    mockGetChatMcpTools.mockResolvedValue({ inspect_path: inspectPathTool() });
    const requests = serveAnthropicToolLoop({ server, toolSteps: 4 });

    const result = await executeA2AMessage({
      agentId: agent.id,
      message: "Inspect four API paths.",
      organizationId: org.id,
      userId: user.id,
    });

    expect(result.text).toBe(TOOL_LOOP_FINAL_TEXT);
    expect(requests).toHaveLength(5);
    for (const [step, request] of requests.entries()) {
      expectLongerTtlFirst({ request, label: `request ${step + 1}` });
      const toolResults = anthropicRequestBlocks(request).filter(
        (block) => block.type === "tool_result",
      );
      expect(toolResults).toHaveLength(step);
      if (step > 0) {
        expect(
          toolResults.at(-1)?.cache_control,
          `request ${step + 1} must cache its latest tool result`,
        ).toMatchObject({ type: "ephemeral" });
      }
    }
  });
});

describe("executeA2AMessage superseded by a chat follow-up", () => {
  beforeEach(() => {
    vi.clearAllMocks();
  });

  test("ends as a cancellation when the follow-up arrives while the answer streams", async ({
    makeOrganization,
    makeUser,
    makeMember,
    makeInternalAgent,
  }) => {
    const org = await makeOrganization();
    const user = await makeUser();
    await makeMember(user.id, org.id);
    const agent = await makeInternalAgent({ organizationId: org.id });
    // A real server and fetch: the abort has to reach the response body, which
    // rejects with the abort's reason.
    const upstream = await startUnfinishedAnthropicAnswer("Looking into");
    primePromptCacheAgent({
      provider: "anthropic",
      selectedModel: ANTHROPIC_MODEL,
      anthropicNativeEndpoint: true,
      model: createAnthropic({
        apiKey: "test-key",
        baseURL: upstream.baseUrl,
      })(ANTHROPIC_MODEL),
    });

    const thread = {
      provider: "slack",
      channelId: "C1",
      threadId: "1",
    } as const;
    const first = chatOpsRunRegistry.register(thread, {
      supersede: { senderId: "U1", sequence: 1 },
    });
    let followUp: ReturnType<typeof chatOpsRunRegistry.register> | undefined;

    try {
      const run = executeA2AMessage({
        agentId: agent.id,
        message: "first message",
        organizationId: org.id,
        userId: user.id,
        abortSignal: first.signal,
        onTextDelta: () => {
          followUp ??= chatOpsRunRegistry.register(thread, {
            supersede: { senderId: "U1", sequence: 2 },
          });
        },
      });

      await expect(run).rejects.toMatchObject({
        name: "ProviderError",
        chatErrorResponse: { code: ChatErrorCode.Aborted },
      });
      expect(wasRunSuperseded(first.signal)).toBe(true);
    } finally {
      first.unregister();
      followUp?.unregister();
      await upstream.close();
    }
  });
});

/** An Anthropic server that streams the start of an answer and never ends it. */
async function startUnfinishedAnthropicAnswer(text: string) {
  const complete = await anthropicStreamResponse({
    model: ANTHROPIC_MODEL,
    block: { type: "text", text },
  }).text();
  const unfinished = complete.slice(
    0,
    complete.indexOf("event: content_block_stop"),
  );
  const upstream = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "text/event-stream" });
    response.write(unfinished);
  });
  await new Promise<void>((resolve) =>
    upstream.listen(0, "127.0.0.1", resolve),
  );
  const { port } = upstream.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${port}/v1`,
    close: () =>
      new Promise((resolve) => {
        upstream.close(resolve);
        upstream.closeAllConnections();
      }),
  };
}

const ANTHROPIC_BASE_URL = "https://anthropic.test/v1";
const ANTHROPIC_MODEL = "claude-haiku-4-5";
const TOOL_LOOP_FINAL_TEXT = "All paths are inspected.";

function inspectPathTool() {
  return tool({
    description: "Inspect one API path",
    inputSchema: z.object({ path: z.number() }),
    execute: async ({ path }) => `Path ${path}: ${"ok ".repeat(200)}`,
  });
}

// Answers each request with one inspect_path call until `toolSteps` tool
// results are in the request, then with the final text. Returns the captured
// request bodies in order.
function serveAnthropicToolLoop(params: {
  server: ReturnType<typeof useMswServer>;
  toolSteps: number;
}): AnthropicWireRequest[] {
  const requests: AnthropicWireRequest[] = [];
  params.server.use(
    http.post(`${ANTHROPIC_BASE_URL}/messages`, async ({ request }) => {
      const body = (await request.json()) as AnthropicWireRequest;
      requests.push(body);
      const completed = anthropicRequestBlocks(body).filter(
        (block) => block.type === "tool_result",
      ).length;
      return anthropicStreamResponse({
        model: ANTHROPIC_MODEL,
        block:
          completed < params.toolSteps
            ? {
                type: "tool_use",
                id: `tool_${completed + 1}`,
                name: "inspect_path",
                input: { path: completed + 1 },
              }
            : { type: "text", text: TOOL_LOOP_FINAL_TEXT },
      });
    }),
  );
  return requests;
}
