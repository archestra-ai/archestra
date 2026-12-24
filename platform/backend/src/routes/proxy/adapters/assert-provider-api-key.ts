import {
  providerDisplayNames,
  type SupportedProvider,
} from "@archestra/shared";
import { ApiError } from "@/types";

/**
 * Refuses a request that reached a provider which needs an API key without
 * one: the caller's virtual key or token is valid, but the provider key it
 * stands for holds no usable secret (removed, or never saved). The OpenAI SDK
 * throws a plain error for this, naming its own environment variable, which
 * the proxy could only answer as a server error.
 */
export function assertProviderApiKey(
  apiKey: string | undefined,
  provider: SupportedProvider,
): asserts apiKey is string {
  if (!apiKey) {
    throw new ApiError(
      401,
      `API key required for ${providerDisplayNames[provider]}`,
    );
  }
}
