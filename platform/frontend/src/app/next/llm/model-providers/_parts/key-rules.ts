import { isProviderApiKeyOptional } from "@archestra/shared";
import { subscriptionKindOfCredential } from "@/app/llm/model-providers/_parts/subscription-offers";
import type { LlmProviderApiKeyResponse } from "@/components/llm-provider-api-key-form";
import { knowledgeBaseUsagesOf } from "@/components/llm-provider-key-delete";

/**
 * The rules Model Providers applies to a provider key, as plain functions:
 * whose a subscription is, why a key can't be removed, what a row's status
 * says. The list page and the key's page both use them.
 */

/** How a subscription or plan reads on its row. */
export type ConnectionStatus =
  | "connected"
  | "reconnect"
  | "not-connected"
  | "error";

/** A personal subscription's status, from its credential and the key list. */
export function personalSubscriptionStatus(params: {
  credential: Pick<
    LlmProviderApiKeyResponse,
    "requiresReauthentication"
  > | null;
  /** The viewer's keys could not be read, so the status is unknown. */
  loadFailed: boolean;
}): ConnectionStatus {
  if (params.loadFailed) return "error";
  if (!params.credential) return "not-connected";
  return params.credential.requiresReauthentication ? "reconnect" : "connected";
}

/**
 * Whether `credential` is the viewer's own personal key: the one case the
 * backend lets remove without the llmProviderApiKey:delete permission.
 * False while the session is still loading.
 */
export function isOwnPersonalCredential(
  credential: Pick<LlmProviderApiKeyResponse, "scope" | "userId"> | null,
  currentUserId: string | null | undefined,
): boolean {
  return (
    credential !== null &&
    credential.scope === "personal" &&
    currentUserId != null &&
    credential.userId === currentUserId
  );
}

/** The viewer's own personal subscription (not a plain personal API key). */
export function isOwnSubscriptionCredential(
  credential: LlmProviderApiKeyResponse,
  currentUserId: string | null | undefined,
): boolean {
  return (
    isOwnPersonalCredential(credential, currentUserId) &&
    subscriptionKindOfCredential(credential) !== null
  );
}

/** "Used for knowledge base embedding and OCR", or null. */
export function knowledgeBaseUsage(
  organization: Parameters<typeof knowledgeBaseUsagesOf>[0],
  keyId: string,
): string | null {
  const usages = knowledgeBaseUsagesOf(organization, keyId);
  return usages.length > 0
    ? `Used for knowledge base ${usages.join(" and ")}`
    : null;
}

/**
 * Why a key can't be deleted or disconnected, or null when it can. The IaC
 * lock comes first, then a system key, then a knowledge base job set to it.
 */
export function removeBlockedReason(params: {
  apiKey: Pick<LlmProviderApiKeyResponse, "isSystem">;
  lockedReason: string | null | undefined;
  usage: string | null;
  verb: "deleting" | "disconnecting";
}): string | null {
  if (params.lockedReason) return params.lockedReason;
  if (params.apiKey.isSystem) return "System keys cannot be deleted";
  if (params.usage)
    return `${params.usage}. Remove it from Settings > Knowledge before ${params.verb}.`;
  return null;
}

/**
 * Whether a personal subscription's Disconnect is refused: only its owner
 * disconnects it, and not while a knowledge base job uses it.
 */
export function subscriptionDisconnectReason(params: {
  credential: LlmProviderApiKeyResponse;
  currentUserId: string | null | undefined;
  usage: string | null;
}): string | null {
  if (!isOwnPersonalCredential(params.credential, params.currentUserId))
    return "You can only disconnect your own personal subscription.";
  return params.usage
    ? `${params.usage}. Remove it from Settings > Knowledge before disconnecting.`
    : null;
}

/**
 * Whether a key's credential is in place: a stored secret, a system key from
 * the environment, or a provider that works without a key in this
 * deployment.
 */
export function isKeyConfigured(
  apiKey: Pick<
    LlmProviderApiKeyResponse,
    "isSystem" | "secretId" | "secretStorageType" | "provider"
  >,
  features: {
    azureEntraIdEnabled: boolean;
    anthropicKeylessAuthEnabled: boolean;
    geminiVertexAiEnabled: boolean;
  },
): boolean {
  return Boolean(
    apiKey.isSystem ||
    apiKey.secretId ||
    apiKey.secretStorageType === "vault" ||
    apiKey.secretStorageType === "database" ||
    isProviderApiKeyOptional({ provider: apiKey.provider, ...features }),
  );
}
