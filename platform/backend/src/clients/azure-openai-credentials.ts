import {
  DefaultAzureCredential,
  getBearerTokenProvider,
  type TokenCredential,
  WorkloadIdentityCredential,
} from "@azure/identity";
import { isAzureOpenAiV1BaseUrl } from "@/clients/azure-url";
import config from "@/config";
import type { AzureIdentity } from "@/types";

const AZURE_OPENAI_TOKEN_SCOPE = "https://cognitiveservices.azure.com/.default";
const AZURE_AI_FOUNDRY_TOKEN_SCOPE = "https://ai.azure.com/.default";
const AZURE_MANAGEMENT_TOKEN_SCOPE = "https://management.azure.com/.default";

const azureBearerTokenProviders = new Map<string, () => Promise<string>>();

export function isAzureOpenAiEntraIdEnabled(): boolean {
  return config.llm.azure.entraIdEnabled;
}

export function isAnthropicAzureFoundryEntraIdEnabled(): boolean {
  return config.llm.anthropic.azureFoundryEntraIdEnabled;
}

export function getAzureOpenAiBearerTokenProvider(
  baseUrl?: string,
  identity?: AzureIdentity | null,
): () => Promise<string> {
  return getAzureBearerTokenProvider(
    resolveAzureOpenAiTokenScope(baseUrl),
    identity,
  );
}

/**
 * Tokens for the Cognitive Services audience whatever the base URL: what
 * Foundry's non-OpenAI routes, such as Microsoft's decision models, accept.
 */
export function getAzureCognitiveServicesBearerTokenProvider(
  identity?: AzureIdentity | null,
): () => Promise<string> {
  return getAzureBearerTokenProvider(AZURE_OPENAI_TOKEN_SCOPE, identity);
}

export function getAzureAiFoundryBearerTokenProvider(): () => Promise<string> {
  return getAzureBearerTokenProvider(AZURE_AI_FOUNDRY_TOKEN_SCOPE);
}

export function getAzureManagementBearerTokenProvider(
  identity?: AzureIdentity | null,
): () => Promise<string> {
  return getAzureBearerTokenProvider(AZURE_MANAGEMENT_TOKEN_SCOPE, identity);
}

function resolveAzureOpenAiTokenScope(baseUrl?: string): string {
  return isAzureOpenAiV1BaseUrl(baseUrl)
    ? AZURE_AI_FOUNDRY_TOKEN_SCOPE
    : AZURE_OPENAI_TOKEN_SCOPE;
}

function getAzureBearerTokenProvider(
  scope: string,
  identity?: AzureIdentity | null,
): () => Promise<string> {
  const tenantId = identity?.tenantId || undefined;
  const clientId = identity?.clientId || undefined;
  const cacheKey = `${scope}|${tenantId ?? ""}|${clientId ?? ""}`;
  let provider = azureBearerTokenProviders.get(cacheKey);
  if (!provider) {
    provider = getBearerTokenProvider(
      createAzureCredential({ tenantId, clientId }),
      scope,
    );
    azureBearerTokenProviders.set(cacheKey, provider);
  }

  return provider;
}

/**
 * A connection that names its own tenant or managed identity exchanges the
 * pod's projected service account token for that identity. A value the
 * connection leaves out comes from the pod's AZURE_TENANT_ID or
 * AZURE_CLIENT_ID. A connection that names neither keeps the default chain.
 */
function createAzureCredential(params: {
  tenantId?: string;
  clientId?: string;
}): TokenCredential {
  if (!params.tenantId && !params.clientId) {
    return new DefaultAzureCredential();
  }

  return new WorkloadIdentityCredential({
    ...(params.tenantId ? { tenantId: params.tenantId } : {}),
    ...(params.clientId ? { clientId: params.clientId } : {}),
  });
}
