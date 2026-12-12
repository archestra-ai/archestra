import { ChatErrorCode } from "@archestra/shared";
import { stepCountIs, type streamText, tool } from "ai";
import { HttpResponse, http } from "msw";
import { describe, expect, test } from "vitest";
import { z } from "zod";
import { createStepContextGuard } from "@/agents/step-context-guard";
import { createDirectLLMModel } from "@/clients/llm-client";
import { mapProviderError } from "@/routes/chat/errors";
import { useMswServer } from "@/test/msw";
import { runAgentStream } from "./agent-run-stream";

// A tool loop against a vLLM server whose window fills up mid-turn: the turn
// starts small, and JSON tool results full of numbers (about 2 characters per
// token, half of what the 4-characters estimate assumes) push a later step
// over the limit.
describe("runAgentStream — context overflow inside a tool loop (vLLM)", () => {
  const server = useMswServer();

  test("a turn that overflows at a later step still completes, compacted by the step guard", async () => {
    const vllm = serveVllmToolLoop({ server, rounds: 4, callsPerRound: 3 });

    const outcome = await runToolLoop({ withStepGuard: true });

    expect(outcome.error).toBeUndefined();
    expect(outcome.text).toBe(FINAL_TEXT);
    // The guard sizes later steps from the token counts vLLM reported, so the
    // request never reaches the limit and nothing is rejected.
    expect(vllm.rejections).toBe(0);
  });

  test("a step the provider rejects for its context length is trimmed and retried in place", async () => {
    // One round of parallel calls overflows the window by itself, before any
    // step has reported how dense these results are.
    const vllm = serveVllmToolLoop({ server, rounds: 1, callsPerRound: 12 });

    const outcome = await runToolLoop({ withStepGuard: false });

    expect(outcome.error).toBeUndefined();
    expect(outcome.text).toBe(FINAL_TEXT);
    expect(vllm.rejections).toBeGreaterThan(0);
    // The retried request keeps every call paired with a (shrunk) result.
    const accepted = vllm.acceptedRequests.at(-1);
    expect(
      accepted?.messages.filter((m) => m.role === "tool").length,
    ).toBeGreaterThan(0);
  });

  test("the rejection maps to an actionable context-too-long error, not a generic invalid request", () => {
    const result = mapProviderError(
      {
        name: "AI_APICallError",
        statusCode: 400,
        responseBody: JSON.stringify(vllmContextLengthBody()),
        isRetryable: false,
      },
      "vllm",
    );

    expect(result.code).toBe(ChatErrorCode.ContextTooLong);
    expect(result.isRetryable).toBe(false);
  });
});

const VLLM_BASE_URL = "https://vllm.test/v1";
const VLLM_MODEL = "qwen-test";
const CONTEXT_WINDOW = 131_072;
const MAX_OUTPUT_TOKENS = 32_768;
const FINAL_TEXT = "Here is the summary.";
const SYSTEM_PROMPT = "You answer questions about sales data.";
// About 10K tokens of numeric JSON per call at 2 characters per token.
const TOOL_RESULT_CHARS = 20_000;
const VLLM_CHARS_PER_TOKEN = 2;

interface WireRequest {
  max_tokens?: number;
  messages: Array<{ role: string; content?: unknown }>;
}

async function runToolLoop(params: { withStepGuard: boolean }): Promise<{
  text: string;
  error: unknown;
}> {
  // The model's context length is set to what the output reservation leaves
  // of the window, since the guard budgets input only.
  const guard = createStepContextGuard({
    contextLength: CONTEXT_WINDOW - MAX_OUTPUT_TOKENS,
    systemPrompt: SYSTEM_PROMPT,
  });
  const config: Parameters<typeof streamText>[0] = {
    model: createDirectLLMModel({
      provider: "vllm",
      apiKey: undefined,
      modelName: VLLM_MODEL,
      baseUrl: VLLM_BASE_URL,
    }),
    system: SYSTEM_PROMPT,
    messages: [{ role: "user", content: "Summarize sales by region." }],
    maxOutputTokens: MAX_OUTPUT_TOKENS,
    maxRetries: 0,
    tools: {
      query_data: tool({
        description: "Run a grouped aggregate",
        inputSchema: z.object({ query: z.number() }),
        execute: async ({ query }) => numericJson(query),
      }),
    },
    stopWhen: stepCountIs(10),
    // As in chat: the opening step is sized before the turn starts, every
    // later one goes through the guard.
    ...(params.withStepGuard && {
      prepareStep: ({ messages, stepNumber, steps }) =>
        stepNumber > 0 ? guard({ messages, steps }) : { messages },
    }),
    onError: () => {},
  };

  const { result } = await runAgentStream({ config });
  let text = "";
  let error: unknown;
  for await (const part of result.fullStream) {
    if (part.type === "text-delta") text += part.text;
    if (part.type === "error") error = part.error;
  }
  return { text, error };
}

// vLLM's own accounting: the prompt and the reserved output share the window,
// and a request that does not fit is refused before any generation.
function serveVllmToolLoop(params: {
  server: ReturnType<typeof useMswServer>;
  rounds: number;
  callsPerRound: number;
}): { rejections: number; acceptedRequests: WireRequest[] } {
  const state = { rejections: 0, acceptedRequests: [] as WireRequest[] };
  params.server.use(
    http.post(`${VLLM_BASE_URL}/chat/completions`, async ({ request }) => {
      const body = (await request.json()) as WireRequest;
      const promptTokens = Math.ceil(
        JSON.stringify(body.messages).length / VLLM_CHARS_PER_TOKEN,
      );
      const outputTokens = body.max_tokens ?? 0;
      if (promptTokens + outputTokens > CONTEXT_WINDOW) {
        state.rejections++;
        return HttpResponse.json(vllmContextLengthBody(outputTokens), {
          status: 400,
        });
      }

      const round = state.acceptedRequests.length;
      state.acceptedRequests.push(body);
      const delta =
        round < params.rounds
          ? {
              role: "assistant",
              tool_calls: Array.from(
                { length: params.callsPerRound },
                (_, index) => ({
                  index,
                  id: `call_${round}_${index}`,
                  type: "function",
                  function: {
                    name: "query_data",
                    arguments: JSON.stringify({ query: round * 100 + index }),
                  },
                }),
              ),
            }
          : { role: "assistant", content: FINAL_TEXT };
      return sse([
        chunk({ delta, finish_reason: null }),
        chunk({
          delta: {},
          finish_reason: round < params.rounds ? "tool_calls" : "stop",
        }),
        {
          ...chunk(null),
          usage: {
            prompt_tokens: promptTokens,
            completion_tokens: 20,
            total_tokens: promptTokens + 20,
          },
        },
      ]);
    }),
  );
  return state;
}

// The body vLLM 0.26 sends. It stops tokenizing at the limit, so the prompt
// count is always "at least" one past it, whatever the real size.
function vllmContextLengthBody(outputTokens = MAX_OUTPUT_TOKENS) {
  const inputLimit = CONTEXT_WINDOW - outputTokens;
  return {
    error: {
      message: `This model's maximum context length is ${CONTEXT_WINDOW} tokens. However, you requested ${outputTokens} output tokens and your prompt contains at least ${inputLimit + 1} input tokens, for a total of at least ${CONTEXT_WINDOW + 1} tokens. Please reduce the length of the input prompt or the number of requested output tokens. (parameter=input_tokens, value=${inputLimit + 1})`,
      type: "BadRequestError",
      param: "input_tokens",
      code: 400,
    },
  };
}

function chunk(
  choice: { delta: unknown; finish_reason: string | null } | null,
) {
  return {
    id: "chatcmpl-test",
    object: "chat.completion.chunk",
    created: 1,
    model: VLLM_MODEL,
    choices: choice ? [{ index: 0, ...choice }] : [],
  };
}

function sse(chunks: unknown[]): HttpResponse<string> {
  return new HttpResponse(
    `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`,
    { headers: { "Content-Type": "text/event-stream" } },
  );
}

function numericJson(seed: number): string {
  const rows: string[] = [];
  let length = 0;
  for (let i = 0; length < TOOL_RESULT_CHARS; i++) {
    const row = `{"g":${seed + i},"v":${(i * 7919 + seed) % 100_000}.${i % 100}}`;
    rows.push(row);
    length += row.length + 1;
  }
  return `[${rows.join(",")}]`;
}
