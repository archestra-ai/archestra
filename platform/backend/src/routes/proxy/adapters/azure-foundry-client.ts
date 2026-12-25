/**
 * The HTTP client for Foundry's routes outside the OpenAI surface, such as
 * Microsoft's decision models and the vendor-native `/providers/<vendor>/...`
 * APIs (Cohere rerank, Black Forest Labs FLUX). They live on the resource
 * itself, whatever deployment path the connection's base URL names.
 *
 * The call is made with the Azure AI Foundry connection the virtual key maps
 * to: its API key in the `api-key` header, or, when the connection has no key
 * and Entra ID is enabled, a Microsoft Entra ID token for the connection's own
 * identity. These routes take the Cognitive Services audience on every base
 * URL form, unlike the OpenAI v1 routes.
 *
 * The OpenAI SDK is only the HTTP client here: its generic `post` gives the
 * proxy the shared retry policy, the observable fetch, and an `APIError` that
 * carries the upstream status, so error handling matches the other providers.
 */
import OpenAIProvider from "openai";
import {
  getAzureCognitiveServicesBearerTokenProvider,
  isAzureOpenAiEntraIdEnabled,
} from "@/clients/azure-openai-credentials";
import { normalizeAzureApiKey } from "@/clients/azure-url";
import config from "@/config";
import { metrics } from "@/observability";
import type { CreateClientOptions } from "@/types";
import { ApiError } from "@/types";
import { fetchWithAbortSignal } from "@/utils/client-disconnect-signal";
import { PROXY_SDK_MAX_RETRIES } from "./sdk-retry-policy";

/**
 * A client whose base URL is the whole upstream endpoint, built by `endpoint`
 * from the connection's base URL. Send with `postToFoundryEndpoint`.
 */
export function createAzureFoundryClient(
  apiKey: string | undefined,
  options: CreateClientOptions,
  endpoint: (baseUrl: string) => string,
): OpenAIProvider {
  const baseUrl = options.baseUrl || config.llm.azure.baseUrl;
  if (!baseUrl) {
    throw new ApiError(
      400,
      "The Azure AI Foundry connection has no base URL to send the request to.",
    );
  }
  if (!apiKey && !isAzureOpenAiEntraIdEnabled()) {
    throw new ApiError(401, "API key required for Azure AI Foundry");
  }
  const normalizedApiKey = apiKey
    ? (normalizeAzureApiKey(apiKey) ?? apiKey)
    : undefined;
  const customFetch = options.agent
    ? metrics.llm.getObservableFetch("azure", options.agent, options.source)
    : undefined;

  return new OpenAIProvider({
    maxRetries: PROXY_SDK_MAX_RETRIES,
    // The SDK sends this as `Authorization: Bearer`; Foundry reads the key
    // from `api-key`, so a key connection's bearer is ignored upstream.
    apiKey:
      normalizedApiKey ??
      getAzureCognitiveServicesBearerTokenProvider(options.azureIdentity),
    baseURL: endpoint(baseUrl),
    fetch: fetchWithAbortSignal(customFetch, options.abortSignal),
    defaultHeaders: {
      ...options.defaultHeaders,
      ...(normalizedApiKey ? { "api-key": normalizedApiKey } : {}),
    },
  });
}

/** Sends `body` to the client's endpoint as it is. */
export function postToFoundryEndpoint<T>(
  client: unknown,
  body: unknown,
): Promise<T> {
  const sdk = client as OpenAIProvider;
  return sdk.post<T>(sdk.baseURL, { body }) as Promise<T>;
}
