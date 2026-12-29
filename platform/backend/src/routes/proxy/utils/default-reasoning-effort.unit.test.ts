import type {
  ReasoningEffortLevel,
  SupportedProviderDiscriminator,
} from "@archestra/shared/model-constants";
import { describe, expect, test } from "vitest";
import { openaiToConverse } from "../adapters/bedrock-openai-translator";
import { withDefaultReasoningEffort } from "./default-reasoning-effort";

const ALL_LEVELS: ReasoningEffortLevel[] = [
  "none",
  "minimal",
  "low",
  "medium",
  "high",
  "xhigh",
  "max",
];

function apply(params: {
  interactionType: SupportedProviderDiscriminator;
  request: Record<string, unknown>;
  modelId?: string;
  effort?: ReasoningEffortLevel;
  acceptedEfforts?: ReasoningEffortLevel[];
  /** Defaults to the request itself, as on an untranslated route. */
  clientRequest?: unknown;
}) {
  return withDefaultReasoningEffort({
    interactionType: params.interactionType,
    clientRequest: params.clientRequest ?? params.request,
    request: params.request,
    modelId: params.modelId ?? "some-model",
    effort: params.effort ?? "high",
    acceptedEfforts: params.acceptedEfforts ?? ALL_LEVELS,
  }) as Record<string, unknown>;
}

const chat = { model: "m", messages: [{ role: "user", content: "hi" }] };

describe("withDefaultReasoningEffort — every wire", () => {
  test("leaves the request alone when the model has no default", () => {
    const request = { ...chat };
    expect(
      withDefaultReasoningEffort({
        interactionType: "openai:chatCompletions",
        clientRequest: request,
        request,
        modelId: "gpt-5",
        effort: undefined,
        acceptedEfforts: ALL_LEVELS,
      }),
    ).toBe(request);
  });

  test("skips a level the model no longer takes", () => {
    const result = apply({
      interactionType: "openai:chatCompletions",
      request: { ...chat },
      effort: "xhigh",
      acceptedEfforts: ["low", "medium", "high"],
    });
    expect(result).not.toHaveProperty("reasoning_effort");
  });

  test("leaves a wire with no reasoning setting alone", () => {
    const request = { model: "command-a", messages: [] };
    expect(apply({ interactionType: "cohere:chat", request })).toBe(request);
  });
});

describe("withDefaultReasoningEffort — Chat Completions", () => {
  test("sends the default as reasoning_effort", () => {
    for (const interactionType of [
      "openai:chatCompletions",
      "vllm:chatCompletions",
      "ollama:chatCompletions",
      "github-copilot:chatCompletions",
    ] as const) {
      expect(apply({ interactionType, request: { ...chat } })).toMatchObject({
        reasoning_effort: "high",
      });
    }
  });

  test.for(["low", "none"] as const)(
    "keeps the client's reasoning_effort %s",
    (clientEffort) => {
      const result = apply({
        interactionType: "openai:chatCompletions",
        request: { ...chat, reasoning_effort: clientEffort },
      });
      expect(result.reasoning_effort).toBe(clientEffort);
    },
  );

  test("OpenRouter gets reasoning.effort, kept beside the client's other reasoning options", () => {
    const result = apply({
      interactionType: "openrouter:chatCompletions",
      request: { ...chat, reasoning: { exclude: true } },
    });
    expect(result).not.toHaveProperty("reasoning_effort");
    expect(result.reasoning).toEqual({ exclude: true, effort: "high" });
  });

  test("OpenRouter keeps a client's reasoning token budget", () => {
    const result = apply({
      interactionType: "openrouter:chatCompletions",
      request: { ...chat, reasoning: { max_tokens: 2000 } },
    });
    expect(result.reasoning).toEqual({ max_tokens: 2000 });
  });
});

describe("withDefaultReasoningEffort — Responses", () => {
  test("adds reasoning.effort next to a summary request", () => {
    const result = apply({
      interactionType: "openai:responses",
      request: { model: "gpt-5", input: "hi", reasoning: { summary: "auto" } },
      effort: "low",
    });
    expect(result.reasoning).toEqual({ summary: "auto", effort: "low" });
  });

  test("keeps the client's reasoning.effort", () => {
    const result = apply({
      interactionType: "azure:responses",
      request: {
        model: "gpt-5",
        input: "hi",
        reasoning: { effort: "minimal" },
      },
    });
    expect(result.reasoning).toEqual({ effort: "minimal" });
  });
});

describe("withDefaultReasoningEffort — Anthropic Messages", () => {
  test("sends output_config.effort, also beside adaptive thinking that only asks for summaries", () => {
    const result = apply({
      interactionType: "anthropic:messages",
      request: {
        model: "claude-opus-5",
        max_tokens: 1024,
        messages: [],
        thinking: { type: "adaptive", display: "summarized" },
      },
      effort: "medium",
    });
    expect(result.output_config).toEqual({ effort: "medium" });
  });

  test.for([{ type: "enabled", budget_tokens: 2048 }, { type: "disabled" }])(
    "keeps the client's thinking $type",
    (thinking) => {
      const result = apply({
        interactionType: "anthropic:messages",
        request: { model: "claude-opus-5", messages: [], thinking },
      });
      expect(result).not.toHaveProperty("output_config");
    },
  );
});

describe("withDefaultReasoningEffort — Gemini", () => {
  test("sends a thinking level on Gemini 3, keeping the client's summary request", () => {
    const result = apply({
      interactionType: "gemini:generateContent",
      modelId: "gemini-3-pro-preview",
      request: {
        contents: [],
        generationConfig: { thinkingConfig: { includeThoughts: true } },
      },
      effort: "high",
    });
    expect(result.generationConfig).toEqual({
      thinkingConfig: { includeThoughts: true, thinkingLevel: "high" },
    });
  });

  test("sends a token budget on Gemini 2.5", () => {
    const result = apply({
      interactionType: "gemini:generateContent",
      modelId: "gemini-2.5-flash",
      request: { contents: [] },
      effort: "medium",
    });
    expect(result.generationConfig).toEqual({
      thinkingConfig: { thinkingBudget: 8192 },
    });
  });

  test("drops the summary request when the default turns thinking off", () => {
    const result = apply({
      interactionType: "gemini:generateContent",
      modelId: "gemini-2.5-flash",
      request: {
        contents: [],
        generationConfig: { thinkingConfig: { includeThoughts: true } },
      },
      effort: "none",
    });
    expect(result.generationConfig).toEqual({
      thinkingConfig: { thinkingBudget: 0 },
    });
  });

  test("keeps the client's thinking level", () => {
    const result = apply({
      interactionType: "gemini:generateContent",
      modelId: "gemini-3-pro-preview",
      request: {
        contents: [],
        generationConfig: { thinkingConfig: { thinkingLevel: "low" } },
      },
    });
    expect(result.generationConfig).toEqual({
      thinkingConfig: { thinkingLevel: "low" },
    });
  });
});

describe("withDefaultReasoningEffort — Bedrock Converse", () => {
  const converse = (overrides: Record<string, unknown> = {}) => ({
    modelId: "us.anthropic.claude-sonnet-4-6",
    messages: [{ role: "user", content: [{ text: "hi" }] }],
    ...overrides,
  });

  test("Claude 4.6 and later: adaptive thinking with the effort", () => {
    const result = apply({
      interactionType: "bedrock:converse",
      modelId: "us.anthropic.claude-sonnet-4-6",
      request: converse({ additionalModelRequestFields: { top_k: 5 } }),
      effort: "medium",
    });
    expect(result.additionalModelRequestFields).toEqual({
      top_k: 5,
      thinking: { type: "adaptive", display: "summarized" },
      output_config: { effort: "medium" },
    });
  });

  test("older Claude: a thinking budget fitted under the output cap", () => {
    const result = apply({
      interactionType: "bedrock:converse",
      modelId: "anthropic.claude-sonnet-4-5-20250929-v1:0",
      request: converse({ inferenceConfig: { maxTokens: 4096 } }),
      effort: "high",
    });
    expect(result.additionalModelRequestFields).toEqual({
      thinking: { type: "enabled", budget_tokens: 4095 },
    });
  });

  test("older Claude: no default when the request sets a temperature, which budget thinking refuses", () => {
    const request = converse({ inferenceConfig: { temperature: 0.2 } });
    const result = apply({
      interactionType: "bedrock:converse",
      modelId: "anthropic.claude-sonnet-4-5-20250929-v1:0",
      request,
      effort: "low",
    });
    expect(result).toBe(request);
  });

  test("older Claude: no default on a tool-result continuation", () => {
    const request = converse({
      messages: [
        { role: "user", content: [{ text: "hi" }] },
        {
          role: "assistant",
          content: [{ toolUse: { toolUseId: "t1", name: "x", input: {} } }],
        },
        {
          role: "user",
          content: [{ toolResult: { toolUseId: "t1", content: [] } }],
        },
      ],
    });
    const result = apply({
      interactionType: "bedrock:converse",
      modelId: "anthropic.claude-sonnet-4-5-20250929-v1:0",
      request,
      effort: "low",
    });
    expect(result).toBe(request);
  });

  test("Nova and gpt-oss use their own dialects", () => {
    expect(
      apply({
        interactionType: "bedrock:converse",
        modelId: "amazon.nova-2-lite-v1:0",
        request: converse(),
        effort: "low",
      }).additionalModelRequestFields,
    ).toEqual({
      reasoningConfig: { type: "enabled", maxReasoningEffort: "low" },
    });
    expect(
      apply({
        interactionType: "bedrock:converse",
        modelId: "openai.gpt-oss-120b-1:0",
        request: converse(),
        effort: "medium",
      }).additionalModelRequestFields,
    ).toEqual({ reasoning_effort: "medium" });
  });

  test("keeps the client's native reasoning fields", () => {
    const request = converse({
      additionalModelRequestFields: {
        thinking: { type: "enabled", budget_tokens: 2048 },
      },
    });
    expect(
      apply({
        interactionType: "bedrock:converse",
        modelId: "us.anthropic.claude-sonnet-4-6",
        request,
      }),
    ).toBe(request);
  });

  test("OpenAI-compatible route: the default fills a request that set no reasoning_effort", () => {
    const openai = {
      model: "us.anthropic.claude-sonnet-4-6",
      messages: [{ role: "user" as const, content: "hi" }],
    };
    const { converseBody } = openaiToConverse(openai);
    const result = apply({
      interactionType: "bedrock:converse",
      modelId: openai.model,
      clientRequest: openai,
      request: converseBody as unknown as Record<string, unknown>,
      effort: "high",
    });
    expect(result.additionalModelRequestFields).toMatchObject({
      output_config: { effort: "high" },
    });
  });

  test('OpenAI-compatible route: a client reasoning_effort of "none" wins', () => {
    const openai = {
      model: "us.anthropic.claude-sonnet-4-6",
      messages: [{ role: "user" as const, content: "hi" }],
      reasoning_effort: "none" as const,
    };
    const { converseBody } = openaiToConverse(openai);
    const result = apply({
      interactionType: "bedrock:converse",
      modelId: openai.model,
      clientRequest: openai,
      request: converseBody as unknown as Record<string, unknown>,
    });
    expect(result).not.toHaveProperty("additionalModelRequestFields");
  });
});

describe("withDefaultReasoningEffort — Ollama native", () => {
  test.for([
    ["none", false],
    ["medium", true],
  ] as const)("%s sends think: %s", ([effort, think]) => {
    const result = apply({
      interactionType: "ollama-native:chat",
      request: { model: "qwen3", messages: [] },
      effort,
    });
    expect(result.think).toBe(think);
  });

  test("keeps the client's think", () => {
    const result = apply({
      interactionType: "ollama-native:chat",
      request: { model: "qwen3", messages: [], think: false },
      effort: "high",
    });
    expect(result.think).toBe(false);
  });
});
