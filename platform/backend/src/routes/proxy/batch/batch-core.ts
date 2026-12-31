import type {
  SupportedProvider,
  SupportedProviderDiscriminator,
} from "@archestra/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import { z } from "zod";
import { serviceAccountUserId } from "@/auth/service-account-user-id";
import logger from "@/logging";
import { AgentTeamModel, ModelModel, TeamModel } from "@/models";
import { LimitValidationService } from "@/models/limit";
import LlmThroughputModel from "@/models/llm-throughput";
import ProxyProviderBatchModel, {
  type ProxyBatchScope,
} from "@/models/proxy-provider-batch";
import { resolveRequestAttributionLabels } from "@/services/request-attribution-labels";
import type { AzureIdentity, VertexAiSettings } from "@/types";
import { ApiError } from "@/types/api";
import type { UsageView } from "@/types/llm-provider";
import type {
  ProxyBatchAttribution,
  ProxyProviderBatch,
} from "@/types/proxy-provider-batch";
import type { BillingAttribution } from "@/utils/billable-usage";
import { clientDisconnectSignal } from "@/utils/client-disconnect-signal";
import {
  type KeylessIdentity,
  type ProxyResourceCredential,
  resolveProxyResourceCredential,
} from "../llm-proxy-resource-auth";
import { checkModelTeamAccess } from "../utils/model-team-access";

const HANDLE_PREFIX = "batch-archestra-";
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

/** The id a client sees for a batch: never the provider's own id. */
export const BatchHandleSchema = z
  .string()
  .regex(new RegExp(`^${HANDLE_PREFIX}${UUID}$`, "i"));

export function batchHandle(row: Pick<ProxyProviderBatch, "id">): string {
  return HANDLE_PREFIX + row.id;
}

/** The ledger id inside a handle that {@link BatchHandleSchema} accepted. */
export function batchRowId(handle: string): string {
  return handle.slice(HANDLE_PREFIX.length);
}

/** One request of a batch, as far as admission needs to know it. */
export type BatchRequestItem = { customId: string; model: string };

/** One processed request of a finished batch. */
export type BatchResultItem =
  | { customId: string; outcome: "succeeded"; model: string; usage: UsageView }
  // A request the provider rejected ran no model and is not billed.
  | { customId: string; outcome: "errored"; error: string };

/** How to reach the provider account a batch lives in. */
export type BatchUpstream = {
  baseUrl: string;
  /** Absent for an account that signs in with an identity instead of a key. */
  apiKey?: string;
  defaultHeaders: Record<string, string>;
  /** The Entra identity an Azure account without an API key signs in as. */
  azureIdentity?: AzureIdentity | null;
  /** Set for an account that signs in as the deployment's cloud identity. */
  keylessIdentity?: KeylessIdentity | null;
  vertexAiSettings?: VertexAiSettings | null;
};

/** What settlement needs from a provider's batch API. */
export interface BatchSettlementAdapter {
  provider: SupportedProvider;
  api: string;
  interactionType: SupportedProviderDiscriminator;
  /**
   * Set when callers know a batch by the provider's own name rather than by
   * a handle of the proxy, so its log rows carry that name.
   */
  providerNamed?: boolean;
  /**
   * The batch's current state at the provider. `gone` means the account the
   * stored key now points at has no such batch.
   */
  status(params: {
    upstream: BatchUpstream;
    batch: ProxyProviderBatch;
  }): Promise<"running" | "finished" | "gone">;
  /** Every request the provider processed. Unprocessed requests are left out. */
  results(params: {
    upstream: BatchUpstream;
    batch: ProxyProviderBatch;
  }): AsyncIterable<BatchResultItem>;
  /** Best-effort cancel, for a batch the proxy could not record. */
  cancel(params: {
    upstream: BatchUpstream;
    upstreamBatchId: string;
  }): Promise<void>;
}

export type BatchContext = {
  credential: ProxyResourceCredential;
  upstream: BatchUpstream;
  scope: ProxyBatchScope;
  signal: AbortSignal;
};

/** Authenticate a batch request and name the account and owner it acts for. */
export async function batchContext(params: {
  request: FastifyRequest;
  reply: FastifyReply;
  provider: SupportedProvider;
}): Promise<BatchContext> {
  const { request, reply, provider } = params;
  const signal = clientDisconnectSignal({ request, reply });
  const credential = await resolveProxyResourceCredential({
    request,
    provider,
    agentId: (request.params as { agentId?: string }).agentId,
    signal,
  });
  return {
    credential,
    upstream: {
      baseUrl: credential.providerAccount.baseUrl,
      apiKey: credential.apiKey,
      defaultHeaders: credential.defaultHeaders ?? {},
      azureIdentity: credential.azureIdentity,
      keylessIdentity: credential.keylessIdentity,
      vertexAiSettings: credential.vertexAiSettings,
    },
    scope: {
      organizationId: credential.agent.organizationId,
      principalKind: credential.principal.kind,
      principalId: credential.principal.id,
      provider,
      accountBinding: credential.providerAccount.credentialBinding,
    },
    signal,
  };
}

/** The caller's batch, or 404: another caller's batch is indistinguishable from none. */
export async function ownedBatch(
  handle: unknown,
  context: BatchContext,
  api: string,
): Promise<ProxyProviderBatch & { upstreamBatchId: string }> {
  const parsed = BatchHandleSchema.safeParse(handle);
  const row = parsed.success
    ? await ProxyProviderBatchModel.findOwned(
        batchRowId(parsed.data),
        context.scope,
      )
    : null;
  if (!row || row.api !== api || !row.upstreamBatchId)
    throw new ApiError(404, "Batch not found.");
  return { ...row, upstreamBatchId: row.upstreamBatchId };
}

/** A provider's own refusal, relayed to the client as the provider sent it. */
export class UpstreamBatchError extends Error {
  constructor(
    readonly status: number,
    readonly body: string,
    readonly contentType: string,
  ) {
    super(`Provider batch request failed with status ${status}`);
  }
}

/** Throw the provider's response as an {@link UpstreamBatchError} unless it succeeded. */
export async function assertUpstreamOk(response: Response): Promise<Response> {
  if (response.ok) return response;
  throw new UpstreamBatchError(
    response.status,
    await response.text(),
    response.headers.get("content-type") ?? "application/json",
  );
}

/**
 * Run a batch route handler, answering a provider refusal with the provider's
 * own status and body, so the client's SDK reads the error it expects.
 */
export async function relayUpstreamErrors<T>(
  reply: FastifyReply,
  handler: () => Promise<T>,
): Promise<T> {
  try {
    return await handler();
  } catch (error) {
    if (!(error instanceof UpstreamBatchError)) throw error;
    // The reply is sent here; Fastify takes the returned reply as "handled".
    return reply
      .code(error.status)
      .type(error.contentType)
      .send(error.body) as never;
  }
}

/**
 * A listed batch as the provider holds it, or null once the provider has
 * dropped it, so one expired batch does not fail the caller's whole list.
 */
export async function unlessGone<T>(read: () => Promise<T>): Promise<T | null> {
  try {
    return await read();
  } catch (error) {
    if (error instanceof UpstreamBatchError && error.status === 404)
      return null;
    throw error;
  }
}

/**
 * Admit a batch and create it at the provider.
 *
 * Every item's model is checked, hard budgets and period quotas are enforced,
 * and the request quota is charged for all items before the provider sees the
 * batch. The ledger row commits with that charge, so a crash never leaves a
 * charge the proxy does not know about.
 *
 * @throws ApiError 400 for a batch the proxy cannot govern, 402 or 429 for a limit
 * @throws UpstreamBatchError when the provider refuses the batch
 */
export async function admitAndCreateBatch<T>(params: {
  context: BatchContext;
  adapter: BatchSettlementAdapter;
  items: BatchRequestItem[];
  create: () => Promise<{
    upstreamBatchId: string;
    metadata: Record<string, unknown>;
    object: T;
  }>;
}): Promise<{ row: ProxyProviderBatch; object: T }> {
  const { context, adapter, items } = params;
  const { credential } = context;
  if (credential.callerSuppliedCredential)
    throw new ApiError(
      400,
      "Batches need a provider key stored in the platform: the batch is metered after this request ends, which a provider credential sent only with the request cannot do. Use a virtual key mapped to a stored provider key.",
    );
  if (!items.length)
    throw new ApiError(400, "A batch needs at least one request.");
  const requestsByModel: Record<string, number> = {};
  const seen = new Set<string>();
  for (const item of items) {
    if (seen.has(item.customId))
      throw new ApiError(
        400,
        `Batch request ids must be unique: "${item.customId}" appears more than once.`,
      );
    seen.add(item.customId);
    requestsByModel[item.model] = (requestsByModel[item.model] ?? 0) + 1;
  }
  for (const model of Object.keys(requestsByModel)) {
    await ModelModel.assertAvailable({
      provider: adapter.provider,
      modelId: model,
    });
    const access = await checkModelTeamAccess({
      provider: adapter.provider,
      modelId: model,
      organizationId: credential.agent.organizationId,
      authenticatedUserId:
        credential.principal.kind === "user"
          ? credential.principal.id
          : credential.principal.kind === "service_account"
            ? serviceAccountUserId(credential.principal.id)
            : undefined,
    });
    if (!access.allowed) throw new ApiError(403, access.message);
    const violation = await LimitValidationService.checkLimitsBeforeRequest({
      ...credential.limitContext,
      model,
      allowUnattributed: credential.principal.kind === "service_account",
      agentId: credential.agent.id,
      agent: credential.agent,
    });
    if (violation) throw new ApiError(402, violation[1]);
  }
  const attribution = await batchAttribution(credential);
  const admission = await LlmThroughputModel.chargeBatchAdmission({
    entities: attribution.billing.entities,
    requestsByModel,
    afterCharge: (tx) =>
      ProxyProviderBatchModel.create(
        {
          ...context.scope,
          api: adapter.api,
          providerApiKeyId: credential.providerAccount.providerApiKeyId,
          agentId: credential.agent.id,
          state: "creating",
          requestCount: items.length,
          requestsByModel,
          attribution,
          metadata: {},
        },
        tx,
      ),
  });
  if ("denied" in admission)
    throw new ApiError(
      429,
      `This batch was blocked by the ${admission.denied.entityType.replace(/_/g, " ")}-level ${admission.denied.limitType === "tokens" ? "token" : "request"} limit: usage is ${Math.round(admission.denied.usage).toLocaleString()} of ${Math.round(admission.denied.limitValue).toLocaleString()} and the batch holds ${items.length.toLocaleString()} requests.`,
    );
  const pending = admission.result;
  const undo = () =>
    LlmThroughputModel.refundBatchAdmission({
      charges: admission.charges,
      afterRefund: (tx) => ProxyProviderBatchModel.delete(pending.id, tx),
    });
  let created: Awaited<ReturnType<typeof params.create>>;
  try {
    created = await params.create();
  } catch (error) {
    // Only a refusal the provider stated outright means no batch exists.
    // After a timeout, a dropped connection or a provider failure the batch
    // may be running, so the charge stays and the row is closed as never
    // confirmed rather than refunded.
    const status =
      error instanceof UpstreamBatchError
        ? error.status
        : error instanceof ApiError
          ? error.statusCode
          : 500;
    if (status >= 400 && status < 500) await undo();
    throw error;
  }
  try {
    const row = await ProxyProviderBatchModel.markSubmitted({
      id: pending.id,
      upstreamBatchId: created.upstreamBatchId,
      metadata: created.metadata,
    });
    return { row, object: created.object };
  } catch (error) {
    // The provider holds a batch the proxy could not record. Stop it rather
    // than leave unmetered work running, then release what was charged.
    await adapter
      .cancel({
        upstream: context.upstream,
        upstreamBatchId: created.upstreamBatchId,
      })
      .catch((cancelError) => {
        logger.error(
          { err: cancelError, provider: adapter.provider, batchId: pending.id },
          "Could not cancel a provider batch that failed to register; cancel it at the provider",
        );
      });
    await undo();
    throw error;
  }
}

/** Who a batch is billed to, resolved once at creation and kept for settlement. */
async function batchAttribution(
  credential: ProxyResourceCredential,
): Promise<ProxyBatchAttribution> {
  const { agent, limitContext, principal } = credential;
  const teamIds = limitContext.billingTeamId
    ? await TeamModel.getBillingAncestorIds(limitContext.billingTeamId)
    : await AgentTeamModel.getCallerTeamsForAgent({
        agentId: agent.id,
        userId: limitContext.userId ?? null,
      });
  const entities: BillingAttribution["entities"] = [
    { entityType: "organization", entityId: agent.organizationId },
    { entityType: "agent", entityId: agent.id },
    ...teamIds.map((entityId) => ({ entityType: "team" as const, entityId })),
  ];
  for (const [entityType, entityId] of [
    ["user", limitContext.billingTeamId ? undefined : limitContext.userId],
    ["virtual_key", limitContext.virtualKeyId],
    ["virtual_key", limitContext.passthroughVirtualKeyId],
    ["llm_oauth_client", limitContext.llmOauthClientId],
    ["environment", agent.environmentId],
  ] as const)
    if (entityId) entities.push({ entityType, entityId });
  const unique = new Map(
    entities.map((entity) => [
      `${entity.entityType}:${entity.entityId}`,
      entity,
    ]),
  );
  return {
    billing: {
      organizationId: agent.organizationId,
      environmentId: agent.environmentId,
      entities: [...unique.values()],
    },
    authMethod: credential.authMethod,
    userId: limitContext.userId,
    serviceAccountId:
      principal.kind === "service_account" ? principal.id : undefined,
    virtualKeyId: limitContext.virtualKeyId,
    passthroughVirtualKeyId: limitContext.passthroughVirtualKeyId,
    authenticatedApp: credential.authenticatedApp,
    billingTeamId: limitContext.billingTeamId,
    attributionLabels: await resolveRequestAttributionLabels({
      organizationId: agent.organizationId,
      authMethod: credential.authMethod,
      virtualKeyId: limitContext.virtualKeyId,
      passthroughVirtualKeyId: limitContext.passthroughVirtualKeyId,
      oauthClientId: limitContext.llmOauthClientId,
      billingTeamId: limitContext.billingTeamId,
    }),
  };
}

/**
 * Split an object storage URI (`gs://bucket/key`, `s3://bucket/key`) into its
 * bucket and key, or null when it is not one. The key is empty for a bare
 * bucket. Plain string work: the URI comes from the caller.
 */
export function parseStorageUri(
  uri: string,
  scheme: "gs" | "s3",
): { bucket: string; key: string } | null {
  const prefix = `${scheme}://`;
  if (!uri.startsWith(prefix)) return null;
  const rest = uri.slice(prefix.length);
  const slash = rest.indexOf("/");
  const bucket = slash < 0 ? rest : rest.slice(0, slash);
  if (!bucket) return null;
  return { bucket, key: slash < 0 ? "" : rest.slice(slash + 1) };
}
