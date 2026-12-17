import {
  hasArchestraTokenPrefix,
  resolveClaudeContextVariant,
  type SupportedProvider,
  stripClaudeContextVariantSuffix,
} from "@archestra/shared";
import type { FastifyRequest } from "fastify";
import { z } from "zod";
import { serviceAccountUserId } from "@/auth/service-account-user-id";
import { LlmProviderApiKeyModel, ModelModel, ModelPoolModel } from "@/models";
import type { ModelInfo } from "@/routes/chat/model-fetchers/types";
import { githubCopilotCatalogModelId } from "@/services/github-copilot-model";
import { assertSubscriptionCredentialForProvider } from "@/services/subscription-credential-guard";
import { ApiError } from "@/types";
import {
  createPassthroughAuthenticator,
  resolveAgent,
  validateVirtualApiKey,
  virtualKeyRateLimiter,
} from "../llm-proxy-auth";
import { type ModelPoolCaller, mayUseModelPool } from "../model-pool-failover";
import { canReachMember, type PoolWire } from "../model-pool-transport";

import { checkModelTeamAccess } from "../utils/model-team-access";

export const AnthropicModelsHeadersSchema = z.object({
  "x-api-key": z.string().optional(),
  authorization: z.string().optional(),
  "anthropic-version": z.string().optional(),
});

export const OpenAiModelsHeadersSchema = z.object({
  authorization: z.string().optional(),
});

export const AnthropicModelsListResponseSchema = z.object({
  data: z.array(
    z.object({
      type: z.literal("model"),
      id: z.string(),
      display_name: z.string(),
      created_at: z.string().optional(),
    }),
  ),
  has_more: z.boolean(),
});

export const OpenAiModelsListResponseSchema = z.object({
  object: z.literal("list"),
  data: z.array(
    z.object({
      id: z.string(),
      object: z.literal("model"),
      created: z.number(),
      owned_by: z.string(),
    }),
  ),
});

export interface ResolvedProxyModelsKey {
  apiKey: string;
  baseUrl: string | undefined;
  extraHeaders: Record<string, string> | null;
  /** The stored provider key a virtual key maps to; none for a raw key. */
  providerApiKeyId?: string;
  /**
   * Set instead of a key when the caller has no key of this provider and
   * reaches it only through model pools (see `allowModelPool`).
   */
  modelPoolCaller?: { organizationId: string; caller: ModelPoolCaller };
}

/**
 * Resolve the upstream provider key for a `GET /models` request: an `arch_*`
 * virtual key is validated (rate limited per IP) and swapped for its mapped
 * provider key; any other token is used as a raw provider key, which needs a
 * platform credential beside it exactly like an inference request.
 */
export async function resolveProxyModelsApiKey(params: {
  request: FastifyRequest;
  /** The agent in the URL, if any; the platform check resolves it. */
  agentId: string | undefined;
  provider: SupportedProvider;
  token: string | undefined;
  allowKeyless?: boolean;
  /** Model-scoped auxiliary operations enforce model and target-agent access. */
  requestedModel?: string;
  /**
   * Set by a listing whose wire model pools serve. A virtual key that maps no
   * key of this provider but was given pools, or an identity provider's
   * token, then resolves to `modelPoolCaller` instead of a key.
   */
  allowModelPool?: boolean;
}): Promise<ResolvedProxyModelsKey> {
  const { request, agentId, provider, token, allowKeyless = false } = params;

  if (!token) {
    throw new ApiError(
      401,
      `Authentication required. Provide an API key for ${provider}.`,
    );
  }

  // Match inference: context-window hints are not distinct catalog models,
  // and a Copilot Claude id is checked under its catalog spelling.
  const requestedModel = params.requestedModel
    ? githubCopilotCatalogModelId(
        provider,
        stripClaudeContextVariantSuffix(params.requestedModel),
      )
    : undefined;
  const agent = requestedModel ? await resolveAgent(agentId) : undefined;
  const assertModelAccess = async (authenticatedUserId?: string) => {
    if (!requestedModel || !agent) return;
    await ModelModel.assertAvailable({
      provider,
      modelId: requestedModel,
    });
    const access = await checkModelTeamAccess({
      provider,
      modelId: requestedModel,
      organizationId: agent.organizationId,
      authenticatedUserId,
    });
    if (!access.allowed) throw new ApiError(403, access.message);
  };

  // Raw keys carry no per-key extra headers, matching the inference path's
  // raw-bearer branch (no parent provider-key row to read them from).
  if (!hasArchestraTokenPrefix(token)) {
    // A raw provider key is the caller's own upstream credential, not a
    // platform credential: the same check as the catch-all routes applies.
    const identity = await createPassthroughAuthenticator(provider)({
      request,
      agentId,
    });
    // An identity provider's token is no provider key: it must not be sent
    // upstream. Like inference, it reaches the pools its user's keys are in.
    if (
      params.allowModelPool &&
      !requestedModel &&
      identity?.authMethod === "jwks"
    ) {
      const organizationId = identity.agent.organizationId;
      const providerApiKeyIds = identity.userId
        ? (
            await LlmProviderApiKeyModel.findUsableKeys({
              organizationId,
              userId: identity.userId,
            })
          ).keys.map(({ id }) => id)
        : [];
      return {
        apiKey: "",
        baseUrl: undefined,
        extraHeaders: null,
        modelPoolCaller: {
          organizationId,
          caller: { userId: identity.userId, providerApiKeyIds },
        },
      };
    }
    await assertModelAccess(
      identity?.serviceAccountId
        ? serviceAccountUserId(identity.serviceAccountId)
        : identity?.userId,
    );
    assertSubscriptionCredentialForProvider({ apiKey: token, provider });
    return { apiKey: token, baseUrl: undefined, extraHeaders: null };
  }

  await virtualKeyRateLimiter.check({ ip: request.ip, credential: token });
  try {
    const resolved = await validateVirtualApiKey({
      tokenValue: token,
      expectedProvider: provider,
      expectedOrganizationId: agent?.organizationId ?? null,
      requestedModel,
      agentId,
      allowModelPoolListing: params.allowModelPool && !requestedModel,
    });
    if (resolved.modelPoolsOrganizationId && resolved.virtualKeyId) {
      await virtualKeyRateLimiter.recordSuccess({ credential: token });
      return {
        apiKey: "",
        baseUrl: undefined,
        extraHeaders: null,
        modelPoolCaller: {
          organizationId: resolved.modelPoolsOrganizationId,
          caller: {
            virtualKeyId: resolved.virtualKeyId,
            providerApiKeyIds: [],
          },
        },
      };
    }
    await assertModelAccess(
      resolved.serviceAccountId
        ? serviceAccountUserId(resolved.serviceAccountId)
        : resolved.virtualKeyIsPersonal
          ? (resolved.virtualKeyAuthorId ?? undefined)
          : undefined,
    );
    if (!resolved.apiKey && !allowKeyless) {
      throw new ApiError(401, `Could not resolve an API key for ${provider}.`);
    }
    assertSubscriptionCredentialForProvider({
      apiKey: resolved.apiKey ?? "",
      provider,
    });
    await virtualKeyRateLimiter.recordSuccess({ credential: token });
    // Per-key extra headers (e.g. gateway RBAC headers) live on the parent
    // provider key, applied here the same way the inference path applies them.
    const providerKey = resolved.chatApiKeyId
      ? await LlmProviderApiKeyModel.findById(resolved.chatApiKeyId)
      : null;
    // Model discovery targets the provider's canonical base URL, not the
    // inference override: `resolved.baseUrl` is coalesce(inferenceBaseUrl,
    // baseUrl), and a custom inference gateway may not serve `/models`. Fall
    // back to the provider default (undefined) when no base is configured.
    return {
      apiKey: resolved.apiKey ?? "",
      baseUrl: params.requestedModel
        ? resolved.baseUrl
        : (providerKey?.baseUrl ??
          (resolved.passthroughVirtualKeyId ? resolved.baseUrl : undefined)),
      extraHeaders: providerKey?.extraHeaders ?? null,
      providerApiKeyId: providerKey?.id,
    };
  } catch (error) {
    if (error instanceof ApiError && error.statusCode === 401) {
      // Best-effort: a failure to record must never mask the underlying 401.
      await virtualKeyRateLimiter
        .recordFailure({ ip: request.ip, credential: token })
        .catch(() => {});
    }
    throw error;
  }
}

/**
 * The pools a caller may use whose enabled members can all serve requests on
 * `wire`, by the names it sends as the model, the same ones inference accepts.
 */
export async function listUsableModelPools(params: {
  organizationId: string;
  caller: ModelPoolCaller;
  wire: PoolWire;
}): Promise<ModelInfo[]> {
  const pools = await ModelPoolModel.list(params.organizationId);
  return pools
    .filter((pool) => {
      const enabled = pool.members.filter((member) => member.enabled);
      return (
        enabled.length > 0 &&
        enabled.every((member) =>
          canReachMember(params.wire, member.provider),
        ) &&
        mayUseModelPool({ pool, caller: params.caller })
      );
    })
    .map((pool) => ({
      id: pool.name,
      displayName: pool.name,
      provider: pool.members[0].provider,
      createdAt: pool.createdAt.toISOString(),
    }));
}

function headerValue(value: string | string[] | undefined): string | undefined {
  return Array.isArray(value) ? value[0] : value;
}

export function extractBearerToken(
  authorization: string | string[] | undefined,
): string | undefined {
  return headerValue(authorization)?.match(/^Bearer\s+(\S.*)$/i)?.[1];
}

/**
 * Token for an Anthropic-style request: `x-api-key` takes precedence (what the
 * Anthropic SDK and Archestra's own model fetcher send), falling back to a
 * Bearer token.
 */
export function extractAnthropicToken(headers: {
  "x-api-key"?: string | string[];
  authorization?: string | string[];
}): string | undefined {
  return (
    headerValue(headers["x-api-key"]) ??
    extractBearerToken(headers.authorization)
  );
}

/**
 * Interleave a `[1m]` long-context sibling after each Claude model whose
 * catalog row records a 1M-token window.
 *
 * Anthropic's own `/v1/models` never lists the bracketed variant ids — the
 * marker is a client convention — but Claude Code populates its model picker
 * from this endpoint when gateway model discovery is enabled, keeping only the
 * ids the gateway returns. Passing the upstream list through unchanged
 * therefore made a Claude Code configured with e.g. `claude-opus-5[1m]`
 * switch to the base id — and the 200K window it assumes behind a gateway —
 * the first time it connected. A model the catalog records no 1M window for
 * gets no sibling, so nothing is advertised that the model may not serve.
 */
export async function appendClaudeContextVariants(
  models: ModelInfo[],
): Promise<ModelInfo[]> {
  const variantCandidates = models.filter(
    (model) =>
      /claude/i.test(model.id) &&
      stripClaudeContextVariantSuffix(model.id) === model.id,
  );
  if (variantCandidates.length === 0) {
    return models;
  }

  const catalogRows = await ModelModel.findByProviderModelIds(
    variantCandidates.map((model) => ({
      provider: "anthropic" as const,
      modelId: model.id,
    })),
  );
  const listedIds = new Set(models.map((model) => model.id));

  const withVariants: ModelInfo[] = [];
  for (const model of models) {
    withVariants.push(model);
    // Resolved, not raw: an admin-set window is a statement about what this
    // model's endpoint actually serves, and it is what the rest of the
    // platform sizes against.
    const catalogRow = catalogRows.get(`anthropic:${model.id}`);
    const contextLength = catalogRow
      ? ModelModel.resolveArchitecturalContextLength(catalogRow)
      : null;
    const variantId = resolveClaudeContextVariant({
      modelId: model.id,
      contextLength,
    });
    if (variantId !== model.id && !listedIds.has(variantId)) {
      withVariants.push({
        ...model,
        id: variantId,
        displayName: `${model.displayName} (1M context)`,
      });
    }
  }
  return withVariants;
}

export function toAnthropicModelsList(models: ModelInfo[]) {
  return {
    data: models.map((model) => ({
      type: "model" as const,
      id: model.id,
      // ModelInfo types displayName as required, but rows built from
      // non-Anthropic-shaped upstream listings can leave it undefined at
      // runtime — the response schema requires a string, so a single bare
      // row used to fail the whole listing with a serialization 500.
      display_name: model.displayName ?? model.id,
      created_at: model.createdAt,
    })),
    has_more: false,
  };
}

/**
 * `ownedBy` is the provider actually serving the models. It used to be
 * hardcoded to "openai" — right on the OpenAI route by coincidence, wrong on
 * the GitHub Copilot and Microsoft 365 Copilot routes, and contradicting the
 * unified model API, which reports `owned_by: <provider>` for the same models.
 */
export function toOpenAiModelsList(
  models: ModelInfo[],
  ownedBy: SupportedProvider,
) {
  return {
    object: "list" as const,
    data: models.map((model) => ({
      id: model.id,
      object: "model" as const,
      created: model.createdAt
        ? Math.floor(new Date(model.createdAt).getTime() / 1000)
        : 0,
      owned_by: ownedBy,
    })),
  };
}
