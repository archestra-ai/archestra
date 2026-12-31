import { createHmac } from "node:crypto";
import {
  hasArchestraTokenPrefix,
  isSubscriptionCredential,
  type SupportedProvider,
} from "@archestra/shared";
import type { FastifyRequest } from "fastify";
import { serviceAccountUserId } from "@/auth/service-account-user-id";
import {
  getBedrockBaseUrl,
  isBedrockIamAuthEnabled,
} from "@/clients/bedrock-credentials";
import config from "@/config";
import { LlmProviderApiKeyModel, MemberModel, UserTokenModel } from "@/models";
import { softDeletedUsers } from "@/services/soft-deleted-users";
import { assertSubscriptionCredentialForProvider } from "@/services/subscription-credential-guard";
import {
  ApiError,
  type AzureIdentity,
  type GatewayAgent,
  type InteractionAuthMethod,
  type VertexAiSettings,
} from "@/types";
import { resolveProviderApiKey } from "@/utils/llm-api-key-resolution";
import {
  type ProviderKeySelection,
  selectMappedProviderKey,
} from "@/utils/provider-key-mappings";
import {
  assertConsistentUserCredentials,
  assertMayUseAgent,
  attemptJwksAuth,
  isJwtLike,
  resolveAgent,
  validateLlmOAuthAccessToken,
  validatePassthroughVirtualKey,
  validateVirtualApiKey,
  virtualKeyRateLimiter,
} from "./llm-proxy-auth";

export type ProxyResourcePrincipal = {
  kind: "user" | "service_account" | "virtual_key" | "oauth_client";
  id: string;
};

export type ProxyResourceCredential = {
  agent: GatewayAgent;
  principal: ProxyResourcePrincipal;
  /** Validated financial identities for the same common limit checks as inference. */
  limitContext: {
    userId?: string;
    virtualKeyId?: string;
    passthroughVirtualKeyId?: string;
    llmOauthClientId?: string;
    billingTeamId?: string;
  };
  providerAccount: {
    providerApiKeyId: string;
    baseUrl: string;
    credentialBinding: string;
  };
  apiKey?: string;
  /** The identity the account's Azure AI Foundry connection signs in as. */
  azureIdentity?: AzureIdentity | null;
  /** How an account with no API key signs in, when the deployment has it do so. */
  keylessIdentity: KeylessIdentity | null;
  /** The connection's own Vertex AI project, location and identity. */
  vertexAiSettings?: VertexAiSettings | null;
  defaultHeaders?: Record<string, string>;
  abortSignal?: AbortSignal;
  authMethod: InteractionAuthMethod;
  authenticatedApp?: { id: string; name: string };
  /**
   * The provider credential is the caller's own token rather than a stored
   * provider key, so nothing can act for the caller after this request.
   */
  callerSuppliedCredential: boolean;
};

/** Providers whose resource APIs (files, batches) the proxy serves itself. */
const RESOURCE_PROVIDERS = [
  "azure",
  "openai",
  "anthropic",
  "gemini",
  "bedrock",
] as const;
type ResourceProvider = (typeof RESOURCE_PROVIDERS)[number];

/**
 * Resource APIs have no inference model. Reuse the proxy validators with strict
 * account selection instead of letting their ordinary model/default routing pick
 * an account. The returned binding is for a caller-owned resource ledger; it is
 * neither a provider credential nor an authorization grant on another request.
 */
export async function resolveProxyResourceCredential(params: {
  request: FastifyRequest;
  provider: SupportedProvider;
  agentId?: string;
  signal?: AbortSignal;
}): Promise<ProxyResourceCredential> {
  const { request } = params;
  const provider = RESOURCE_PROVIDERS.find((item) => item === params.provider);
  if (!provider)
    throw new ApiError(
      400,
      "Provider resource APIs are not supported for this provider.",
    );
  const authorization = singleHeader(request, "authorization");
  const token =
    authorization?.match(/^Bearer\s+([^\s,]+)$/i)?.[1] ??
    // SDK-style credential headers are read for batch clients only.
    (config.llmProxy.batchEnabled
      ? providerStyleToken(request, provider)
      : undefined);
  const passthroughToken = singleHeader(request, "x-archestra-virtual-key");
  if (!token && !passthroughToken)
    throw new ApiError(401, "Resource requests require a platform credential.");
  const named = singleHeader(request, "provider-api-key-id");
  const chatNamed = singleHeader(request, "x-archestra-chat-api-key-id");
  if (named && chatNamed && named !== chatNamed)
    throw new ApiError(400, "Conflicting provider account selectors.");
  const selection: ProviderKeySelection = {
    requireUnique: true,
    providerApiKeyId: named ?? chatNamed,
  };
  const candidate = token ?? passthroughToken;
  await virtualKeyRateLimiter.check({ ip: request.ip, credential: candidate });
  try {
    const agent = await resolveAgent(params.agentId);
    const passthrough = passthroughToken
      ? await validatePassthroughVirtualKey({
          tokenValue: passthroughToken,
          agent,
        })
      : undefined;
    let principal: ProxyResourcePrincipal | undefined;
    const limitContext: ProxyResourceCredential["limitContext"] = {
      passthroughVirtualKeyId: passthrough?.passthroughVirtualKeyId,
      billingTeamId: passthrough?.billingTeamId,
    };
    let apiKey: string | undefined;
    let providerApiKeyId: string | undefined;
    let authMethod: InteractionAuthMethod = "unknown";
    let authenticatedApp: ProxyResourceCredential["authenticatedApp"];
    let callerSuppliedCredential = false;
    const jwks = token
      ? await attemptJwksAuth(request, agent, provider, selection)
      : null;
    if (jwks) {
      if (!jwks.userId || jwks.organizationId !== agent.organizationId)
        throw new ApiError(
          403,
          "Resource principal does not belong to this organization.",
        );
      principal = { kind: "user", id: jwks.userId };
      authMethod = "jwks";
      apiKey = jwks.apiKey;
      providerApiKeyId = jwks.chatApiKeyId;
    } else if (token && hasArchestraTokenPrefix(token)) {
      const personal = await UserTokenModel.validateToken(token);
      if (personal) {
        if (personal.organizationId !== agent.organizationId)
          throw new ApiError(
            403,
            "Resource principal does not belong to this organization.",
          );
        await assertResourceUserAccess(personal.userId, agent);
        const resolved = await resolveProviderApiKey({
          organizationId: agent.organizationId,
          userId: personal.userId,
          provider,
          selection,
        });
        principal = { kind: "user", id: personal.userId };
        authMethod = "personal_token";
        apiKey = resolved.apiKey;
        providerApiKeyId = resolved.chatApiKeyId;
      } else {
        const resolved = await validateVirtualApiKey({
          tokenValue: token,
          expectedProvider: provider,
          expectedOrganizationId: agent.organizationId,
          providerKeySelection: selection,
          agent,
        });
        principal = resolved.serviceAccountId
          ? { kind: "service_account", id: resolved.serviceAccountId }
          : resolved.virtualKeyIsPersonal && resolved.virtualKeyAuthorId
            ? { kind: "user", id: resolved.virtualKeyAuthorId }
            : resolved.virtualKeyId
              ? { kind: "virtual_key", id: resolved.virtualKeyId }
              : undefined;
        authMethod = "virtual_key";
        apiKey = resolved.apiKey;
        providerApiKeyId = resolved.chatApiKeyId;
        limitContext.virtualKeyId = resolved.virtualKeyId;
        limitContext.billingTeamId ??= resolved.billingTeamId;
      }
    } else if (token) {
      const oauth = await validateLlmOAuthAccessToken({
        tokenValue: token,
        expectedProvider: provider,
        agent,
        providerKeySelection: selection,
      });
      if (oauth) {
        principal = oauth.serviceAccountId
          ? { kind: "service_account", id: oauth.serviceAccountId }
          : oauth.userId
            ? { kind: "user", id: oauth.userId }
            : oauth.authenticatedApp
              ? { kind: "oauth_client", id: oauth.authenticatedApp.id }
              : undefined;
        authMethod = oauth.authMethod;
        authenticatedApp = oauth.authenticatedApp
          ? { id: oauth.authenticatedApp.id, name: oauth.authenticatedApp.name }
          : undefined;
        apiKey = oauth.apiKey;
        providerApiKeyId = oauth.chatApiKeyId;
        limitContext.llmOauthClientId = oauth.authenticatedApp?.id;
        limitContext.billingTeamId ??= oauth.billingTeamId;
      } else if (passthrough) {
        // A changing caller bearer token is not a stable provider-account identity.
        if (isJwtLike(token))
          throw new ApiError(
            401,
            "File bearer authentication requires a configured provider account with a stable identity.",
          );
        const available = await LlmProviderApiKeyModel.getAvailableKeysForUser(
          agent.organizationId,
          passthrough.userId,
          [],
          provider,
        );
        const selected = await selectMappedProviderKey({
          mappings: available.map((key) => ({
            ...key,
            providerApiKeyId: key.id,
          })),
          provider,
          selection,
        });
        principal = { kind: "user", id: passthrough.userId };
        authMethod = "passthrough_virtual_key";
        providerApiKeyId = selected?.id;
        apiKey = token;
        callerSuppliedCredential = true;
      }
    }
    if (!principal || !providerApiKeyId)
      throw new ApiError(
        401,
        "Resource requests require a mapped platform credential and a configured provider account.",
      );
    if (principal.kind === "service_account" && passthrough?.userId)
      throw new ApiError(
        401,
        "Credentials identify both a user and a service account.",
      );
    limitContext.userId =
      principal.kind === "user" ? principal.id : passthrough?.userId;
    if (principal.kind === "user")
      await assertResourceUserAccess(principal.id, agent);
    if (principal.kind === "service_account")
      await assertMayUseAgent({
        agent,
        userId: serviceAccountUserId(principal.id),
      });
    assertConsistentUserCredentials([
      principal.kind === "user" ? principal.id : undefined,
      passthrough?.userId,
    ]);
    const row = await LlmProviderApiKeyModel.findById(providerApiKeyId);
    if (
      !row ||
      row.organizationId !== agent.organizationId ||
      row.provider !== provider ||
      row.requiresReauthentication
    )
      throw new ApiError(
        403,
        "The selected provider account is unavailable to this resource request.",
      );
    assertSubscriptionCredentialForProvider({ apiKey, provider });
    if (isSubscriptionCredential(apiKey))
      throw new ApiError(
        400,
        "Subscription credentials do not support provider resource APIs.",
      );
    // Inference can refresh workload tokens, but resource handles must bind a
    // stable upstream identity. A configured row alone cannot prove that identity.
    // The deployment's own Google or AWS identity is as stable as a key.
    const keylessIdentity = apiKey ? null : keylessProviderIdentity(provider);
    if (!apiKey && !keylessIdentity)
      throw new ApiError(
        401,
        "Provider resource APIs require an API-key credential with a stable account binding.",
      );
    const { baseUrl, accountEndpoint } = providerResourceEndpoint(
      provider,
      row,
    );
    // Include the actual credential for raw passthrough, so two provider accounts
    // at the same URL can never share a file namespace. HMAC output is nonsecret.
    if (!config.auth.secret)
      throw new ApiError(
        503,
        "Resource binding is unavailable until the authentication secret is configured.",
      );
    const credentialBinding = createHmac("sha256", config.auth.secret)
      .update(
        JSON.stringify({
          version: 1,
          organizationId: agent.organizationId,
          principal,
          provider,
          providerApiKeyId,
          endpoint: accountEndpoint,
          headers: row.extraHeaders ?? {},
          credential: apiKey ?? {
            keylessIdentity,
            vertexAiSettings: row.vertexAiSettings,
          },
        }),
      )
      .digest("hex");
    await virtualKeyRateLimiter.recordSuccess({ credential: candidate });
    return {
      agent,
      principal,
      limitContext,
      providerAccount: { providerApiKeyId, baseUrl, credentialBinding },
      apiKey,
      azureIdentity: row.azureIdentity,
      keylessIdentity,
      vertexAiSettings: row.vertexAiSettings,
      defaultHeaders: row.extraHeaders ?? undefined,
      abortSignal: params.signal,
      authMethod,
      authenticatedApp,
      callerSuppliedCredential,
    };
  } catch (error) {
    if (error instanceof ApiError && error.statusCode === 401)
      await virtualKeyRateLimiter.recordFailure({
        ip: request.ip,
        credential: candidate,
      });
    throw error;
  }
}

/**
 * The account endpoint a stored provider key's resource calls go to.
 *
 * @throws ApiError 400 when no endpoint is configured or it is not a plain URL
 */
export function providerResourceEndpoint(
  provider: SupportedProvider,
  row: { inferenceBaseUrl: string | null; baseUrl: string | null },
): { baseUrl: string; accountEndpoint: string } {
  const defaultBase = RESOURCE_PROVIDERS.find((item) => item === provider);
  const configuredBase =
    row.inferenceBaseUrl ||
    row.baseUrl ||
    (defaultBase ? DEFAULT_RESOURCE_BASE_URL[defaultBase]() : undefined);
  if (!configuredBase)
    throw new ApiError(
      400,
      "Resource requests require a configured provider resource endpoint.",
    );
  const url = new URL(configuredBase);
  if (
    !["https:", "http:"].includes(url.protocol) ||
    url.username ||
    url.password ||
    url.search ||
    url.hash
  )
    throw new ApiError(400, "Invalid provider resource endpoint.");
  if (provider === "azure")
    url.pathname = url.pathname.replace(/\/deployments\/[^/]+\/?$/, "");
  url.pathname = url.pathname.replace(/\/+$/, "");
  const baseUrl = url.toString().replace(/\/$/, "");
  return {
    baseUrl,
    accountEndpoint:
      provider === "azure"
        ? baseUrl.replace(/\/openai\/v1$/, "/openai")
        : baseUrl,
  };
}

const DEFAULT_RESOURCE_BASE_URL: Record<
  ResourceProvider,
  () => string | undefined
> = {
  azure: () => config.llm.azure.baseUrl,
  openai: () => config.llm.openai.baseUrl || "https://api.openai.com/v1",
  anthropic: () => config.llm.anthropic.baseUrl,
  gemini: () => config.llm.gemini.baseUrl,
  bedrock: () => getBedrockBaseUrl(),
};

export type KeylessIdentity = "vertex-ai" | "bedrock-iam";

/**
 * The identity a provider's stored accounts sign in with when they hold no
 * key: the deployment's Google identity for Gemini on Vertex AI, and its AWS
 * credential chain for Bedrock with IAM authentication.
 */
export function keylessProviderIdentity(
  provider: SupportedProvider,
): KeylessIdentity | null {
  if (provider === "gemini" && config.llm.gemini.vertexAi.enabled)
    return "vertex-ai";
  if (provider === "bedrock" && isBedrockIamAuthEnabled()) return "bedrock-iam";
  return null;
}

/**
 * A platform credential sent where the provider's own SDK puts its API key.
 * Anthropic's SDK sends `x-api-key`, Azure's `api-key`, and Google's
 * `x-goog-api-key` or `?key=`.
 */
function providerStyleToken(
  request: FastifyRequest,
  provider: ResourceProvider,
): string | undefined {
  const header = {
    anthropic: "x-api-key",
    azure: "api-key",
    gemini: "x-goog-api-key",
  }[provider as string];
  const value = header ? singleHeader(request, header) : undefined;
  if (value) return value.trim();
  if (provider !== "gemini") return undefined;
  const url = request.raw.url ?? "";
  const keys = new URLSearchParams(
    url.includes("?") ? url.slice(url.indexOf("?") + 1) : "",
  ).getAll("key");
  if (keys.length > 1)
    throw new ApiError(400, "Ambiguous resource authentication headers.");
  return keys[0];
}

async function assertResourceUserAccess(
  userId: string,
  agent: GatewayAgent,
): Promise<void> {
  if (!(await MemberModel.getByUserId(userId, agent.organizationId)))
    throw new ApiError(
      403,
      "Resource user is no longer a member of this organization.",
    );
  if (await softDeletedUsers.isSoftDeleted(userId))
    throw new ApiError(
      403,
      "Your account was deactivated in your identity provider",
    );
  await assertMayUseAgent({ agent, userId });
}

function singleHeader(
  request: FastifyRequest,
  name: string,
): string | undefined {
  const value = request.raw.headers[name];
  let count = 0;
  for (let index = 0; index < request.raw.rawHeaders.length; index += 2)
    if (request.raw.rawHeaders[index].toLowerCase() === name) count++;
  if (Array.isArray(value) || count > 1 || value?.includes(","))
    throw new ApiError(400, "Ambiguous resource authentication headers.");
  return value;
}
