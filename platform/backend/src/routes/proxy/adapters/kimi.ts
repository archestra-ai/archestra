/**
 * Kimi (Moonshot AI) LLM Proxy Adapter - OpenAI-compatible
 *
 * Kimi uses an OpenAI-compatible API, so the whole adapter is OpenAI's,
 * configured for Kimi via createOpenAiCompatibleAdapterFactory.
 *
 * @see https://platform.moonshot.ai/docs/api/chat
 */
import OpenAIProvider from "openai";
import config from "@/config";
import { metrics } from "@/observability";
import type { CreateClientOptions } from "@/types";
import { fetchWithAbortSignal } from "@/utils/client-disconnect-signal";
import { assertProviderApiKey } from "./assert-provider-api-key";
import { createOpenAiCompatibleAdapterFactory } from "./openai-compatible-adapter";
import { withSystemForDeveloperRole } from "./openai-translator-utils";
import { PROXY_SDK_MAX_RETRIES } from "./sdk-retry-policy";

export const kimiAdapterFactory = createOpenAiCompatibleAdapterFactory({
  provider: "kimi",
  interactionType: "kimi:chatCompletions",
  getBaseUrl: () => config.llm.kimi.baseUrl,
  prepareRequest: withSystemForDeveloperRole,
  createClient(
    apiKey: string | undefined,
    options: CreateClientOptions,
  ): OpenAIProvider {
    assertProviderApiKey(apiKey, "kimi");

    const customFetch = options.agent
      ? metrics.llm.getObservableFetch("kimi", options.agent, options.source)
      : undefined;

    return new OpenAIProvider({
      maxRetries: PROXY_SDK_MAX_RETRIES,
      apiKey,
      baseURL: options.baseUrl ?? config.llm.kimi.baseUrl,
      fetch: fetchWithAbortSignal(customFetch, options.abortSignal),
      defaultHeaders: options.defaultHeaders,
    });
  },
});
