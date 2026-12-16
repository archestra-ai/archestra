import type { SupportedProvider } from "@archestra/shared";
import { generateText } from "ai";
import type { LLMModel } from "@/clients/llm-client";
import {
  getProviderChatInteractionType,
  withKbObservability,
} from "@/knowledge-base/kb-interaction";

/**
 * One call of the dreamer to its model, shown in Logs under its source:
 * `dreamer:miner` for the Miner, `dreamer:run` for the Grouper and the
 * Curator. Logs show the model, the tokens and the cost of the call, not its
 * text: the prompt holds what a person did in a session, and the answer
 * quotes it.
 */
export async function dreamerGenerateText(params: {
  source: "dreamer:miner" | "dreamer:run";
  provider: SupportedProvider;
  model: LLMModel;
  modelName: string;
  system: string;
  prompt: string;
  maxOutputTokens: number | undefined;
  abortSignal: AbortSignal;
}): Promise<string> {
  const result = await withKbObservability({
    operationName: "chat",
    provider: params.provider,
    model: params.modelName,
    source: params.source,
    type: getProviderChatInteractionType(params.provider),
    callback: () =>
      generateText({
        model: params.model,
        system: params.system,
        prompt: params.prompt,
        maxOutputTokens: params.maxOutputTokens,
        abortSignal: params.abortSignal,
      }),
    buildInteraction: (response) => {
      const inputTokens = response.usage.inputTokens ?? 0;
      const outputTokens = response.usage.outputTokens ?? 0;
      return {
        request: {
          model: params.modelName,
          messages: [
            { role: "system" as const, content: NOT_STORED },
            { role: "user" as const, content: NOT_STORED },
          ],
        },
        response: {
          id: `dreamer-${crypto.randomUUID()}`,
          object: "chat.completion" as const,
          created: Math.floor(Date.now() / 1000),
          model: params.modelName,
          choices: [
            {
              index: 0,
              message: {
                role: "assistant" as const,
                content: NOT_STORED,
                refusal: null,
              },
              finish_reason: "stop" as const,
              logprobs: null,
            },
          ],
          usage: {
            prompt_tokens: inputTokens,
            completion_tokens: outputTokens,
            total_tokens: inputTokens + outputTokens,
          },
        },
        model: params.modelName,
        inputTokens,
        outputTokens,
      };
    },
  });
  return result.text;
}

const NOT_STORED =
  "(The dreamer does not keep the text of its calls: it holds what people did in their sessions.)";
