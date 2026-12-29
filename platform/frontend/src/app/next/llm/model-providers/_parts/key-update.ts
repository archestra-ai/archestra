import type { archestraApiTypes } from "@archestra/shared";
import type { ProfileLabel } from "@/components/agent-labels";
import {
  deserializeAzureIdentity,
  deserializeExtraHeaders,
  deserializeVertexAiSettings,
  LLM_PROVIDER_API_KEY_PLACEHOLDER,
  type LlmProviderApiKeyFormValues,
  type LlmProviderApiKeyResponse,
  serializeAzureIdentity,
  serializeExtraHeaders,
  serializeVertexAiSettings,
} from "@/components/llm-provider-api-key-form";

type UpdateBody = archestraApiTypes.UpdateLlmProviderApiKeyData["body"];

/** The form's values for a saved key: what Discard puts back. */
export function savedFormValues(
  apiKey: LlmProviderApiKeyResponse,
): LlmProviderApiKeyFormValues {
  return {
    name: apiKey.name,
    provider: apiKey.provider,
    apiKey: apiKey.secretId ? LLM_PROVIDER_API_KEY_PLACEHOLDER : "",
    baseUrl: apiKey.baseUrl ?? null,
    inferenceBaseUrl: apiKey.inferenceBaseUrl ?? null,
    extraHeaders: deserializeExtraHeaders(apiKey.extraHeaders),
    azureIdentity: deserializeAzureIdentity(apiKey.azureIdentity),
    vertexAiSettings: deserializeVertexAiSettings(apiKey.vertexAiSettings),
    shared: apiKey.userId === null,
    isPrimary: apiKey.isPrimary ?? false,
    bedrockAuthMethod: "api-key",
    awsAccessKeyId: null,
    awsSecretAccessKey: null,
    awsSessionToken: null,
    // Opens on the auth-method tab that matches the stored credential.
    authMethod: apiKey.subscriptionKind ? "subscription" : "api-key",
  };
}

/**
 * The update a Save sends for an ordinary or subscription key, as the old
 * edit dialog sends it: an unchanged secret (the masked placeholder) is left
 * out, AWS keys only go when both are typed, Azure and Vertex settings only
 * for their providers, and sharing is left to the access section.
 */
export function buildKeyUpdate({
  values,
  apiKey,
  labels,
  geminiVertexAiEnabled,
}: {
  values: LlmProviderApiKeyFormValues;
  apiKey: Pick<LlmProviderApiKeyResponse, "secretId">;
  labels: ProfileLabel[];
  geminiVertexAiEnabled: boolean;
}): UpdateBody {
  const apiKeyChanged =
    values.apiKey !== LLM_PROVIDER_API_KEY_PLACEHOLDER && values.apiKey !== "";
  const isBedrockSigV4 =
    values.provider === "bedrock" && values.bedrockAuthMethod === "sigv4";
  const sigV4Provided = Boolean(
    isBedrockSigV4 && values.awsAccessKeyId && values.awsSecretAccessKey,
  );
  const hasSecret = apiKey.secretId || apiKeyChanged ? "set" : null;
  return {
    name: values.name.trim() || undefined,
    apiKey:
      !isBedrockSigV4 && apiKeyChanged
        ? (values.apiKey ?? undefined)
        : undefined,
    baseUrl: values.baseUrl || null,
    inferenceBaseUrl: values.inferenceBaseUrl || null,
    extraHeaders: serializeExtraHeaders(values.extraHeaders),
    azureIdentity:
      values.provider === "azure"
        ? serializeAzureIdentity({ ...values, apiKey: hasSecret })
        : undefined,
    vertexAiSettings:
      values.provider === "gemini" && geminiVertexAiEnabled
        ? serializeVertexAiSettings({ ...values, apiKey: hasSecret })
        : undefined,
    isPrimary: values.isPrimary,
    awsAccessKeyId: sigV4Provided
      ? (values.awsAccessKeyId ?? undefined)
      : undefined,
    awsSecretAccessKey: sigV4Provided
      ? (values.awsSecretAccessKey ?? undefined)
      : undefined,
    awsSessionToken: sigV4Provided
      ? (values.awsSessionToken ?? undefined)
      : undefined,
    labels,
  };
}
