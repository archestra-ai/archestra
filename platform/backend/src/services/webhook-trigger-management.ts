// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { hasAnyAgentTypeAdminPermission } from "@/auth";
import { serviceAccountIdFromUserId } from "@/auth/service-account-user-id";
import config from "@/config";
import logger from "@/logging";
import {
  AgentTeamModel,
  WebhookTriggerDeliveryModel,
  WebhookTriggerModel,
} from "@/models";
import type { WebhookTriggerSecretColumns } from "@/models/webhook-trigger";
import { WEBHOOK_TRIGGERS_PREFIX } from "@/routes/route-paths";
import { secretManager } from "@/secrets-manager";
import {
  ApiError,
  type CreateWebhookTriggerBody,
  type UpdateWebhookTriggerBody,
  type WebhookSignatureScheme,
  type WebhookTriggerHmac,
  type WebhookTrigger,
  type WebhookTriggerDeliveryResponse,
  type WebhookTriggerFields,
  type WebhookTriggerResponse,
} from "@/types";
import { requireAgentAccess } from "./agent-access";
import {
  requireMayChangeActorRun,
  requireServiceAccountActor,
} from "./trigger-actor";
import { requireWebhookTriggersAvailable } from "./webhook-trigger-availability";
import { validateWebhookSecret } from "./webhook-trigger-signature";

type Caller = { userId: string; organizationId: string };

export async function listWebhookTriggers(
  params: Caller & { agentId: string },
): Promise<WebhookTriggerResponse[]> {
  requireWebhookTriggersAvailable();
  await requireAgentAccess({ ...params, action: "read" });
  const triggers = await WebhookTriggerModel.list({
    organizationId: params.organizationId,
    agentIds: [params.agentId],
  });
  return triggers.map(toResponse);
}

export async function getWebhookTrigger(
  params: Caller & { id: string },
): Promise<WebhookTriggerResponse> {
  return toResponse(await findReadable(params));
}

export async function listWebhookTriggerDeliveries(
  params: Caller & { id: string; limit: number },
): Promise<WebhookTriggerDeliveryResponse[]> {
  const trigger = await findReadable(params);
  return WebhookTriggerDeliveryModel.listForTrigger({
    triggerId: trigger.id,
    limit: params.limit,
  });
}

export async function createWebhookTrigger(
  params: Caller & { body: CreateWebhookTriggerBody },
): Promise<WebhookTriggerResponse> {
  requireWebhookTriggersAvailable();
  const { userId, organizationId, body } = params;
  const agent = await requireAgentAccess({
    agentId: body.agentId,
    organizationId,
    userId,
    action: "update",
  });
  if (agent.agentType !== "agent") {
    throw new ApiError(400, "Webhook triggers require an internal agent");
  }
  validateConfiguration(body);
  const enabled = body.enabled ?? body.secret !== undefined;
  if (enabled && body.secret === undefined) {
    throw new ApiError(400, "Set a secret before enabling the trigger.");
  }
  const hmac = requireHmacForScheme(body.signatureScheme, body.hmac ?? null);
  if (body.secret !== undefined) {
    requireValidSecret(body.signatureScheme, body.secret);
  }
  const actorUserId = body.serviceAccountId
    ? await requireServiceAccountActor({
        userId,
        organizationId,
        serviceAccountId: body.serviceAccountId,
        agentId: agent.id,
      })
    : await requireCallerCanUseAgent({
        userId,
        organizationId,
        agentId: agent.id,
      });

  const secretId =
    body.secret === undefined
      ? null
      : await storeSecret(body.secret, body.name);
  try {
    const trigger = await WebhookTriggerModel.create({
      organizationId,
      actorUserId,
      secretId,
      name: body.name,
      agentId: agent.id,
      enabled,
      signatureScheme: body.signatureScheme,
      hmac,
      instructions: body.instructions,
      fields: body.fields,
      filters: body.filters,
      dedupWindowSeconds: body.dedupWindowSeconds ?? null,
      groupFields: body.groupFields,
      cooldownSeconds: body.cooldownSeconds ?? null,
    });
    return toResponse(trigger);
  } catch (error) {
    if (secretId) await discardSecret(secretId);
    throw error;
  }
}

export async function updateWebhookTrigger(
  params: Caller & { id: string; body: UpdateWebhookTriggerBody },
): Promise<WebhookTriggerResponse> {
  const { userId, organizationId, body } = params;
  const existing = await findWritable(params);
  const agentId = body.agentId ?? existing.agentId;
  if (agentId !== existing.agentId) {
    const agent = await requireAgentAccess({
      agentId,
      organizationId,
      userId,
      action: "update",
    });
    if (agent.agentType !== "agent") {
      throw new ApiError(400, "Webhook triggers require an internal agent");
    }
    if (!(await canUseAgent(existing.actorUserId, organizationId, agentId))) {
      throw new ApiError(
        400,
        "The trigger's actor must have access to the selected agent",
      );
    }
  }
  const merged = {
    fields: body.fields ?? existing.fields,
    groupFields: body.groupFields ?? existing.groupFields,
  };
  validateConfiguration(merged);

  // A trigger runs as its actor, so anything that can make it run, or run
  // differently, takes authority over that actor: a new secret, enabling it,
  // or loosening its filters or cooldown as much as changing what it runs.
  // Renaming or disabling it does not.
  const onlyRestricts = Object.entries(body).every(
    ([key, value]) => key === "name" || (key === "enabled" && value === false),
  );
  if (!onlyRestricts) {
    await requireMayChangeActorRun({
      userId,
      organizationId,
      actorUserId: existing.actorUserId,
      agentId,
      kind: "webhook trigger",
    });
  }

  const scheme = body.signatureScheme ?? existing.signatureScheme;
  if (scheme !== existing.signatureScheme && body.secret === undefined) {
    throw new ApiError(
      400,
      "Changing the signature scheme needs a new secret in the same request.",
    );
  }
  if (
    scheme !== existing.signatureScheme &&
    (body.previousSecretValidSeconds ?? 0) > 0
  ) {
    throw new ApiError(
      400,
      "A replaced secret cannot keep verifying after the signature scheme changes: its sender signs the old way.",
    );
  }
  if (body.previousSecretValidSeconds !== undefined && !body.secret) {
    throw new ApiError(
      400,
      "previousSecretValidSeconds applies only together with a new secret.",
    );
  }
  if (body.secret !== undefined) requireValidSecret(scheme, body.secret);
  // Switching to Standard Webhooks clears the HMAC headers; otherwise they
  // are kept unless the request sets them.
  const hmac = requireHmacForScheme(
    scheme,
    body.hmac !== undefined
      ? body.hmac
      : scheme === "standard_webhooks"
        ? null
        : existing.hmac,
  );
  const willHaveSecret =
    body.secret !== undefined || existing.secretId !== null;
  if (body.enabled === true && !willHaveSecret) {
    throw new ApiError(400, "Set a secret before enabling the trigger.");
  }

  const { secret, previousSecretValidSeconds, hmac: _hmac, ...rest } = body;
  const values = {
    ...rest,
    ...(body.hmac !== undefined || scheme !== existing.signatureScheme
      ? { hmac }
      : {}),
  };
  let secretColumns: WebhookTriggerSecretColumns | undefined;
  const discarded: string[] = [];
  if (secret !== undefined) {
    const overlap = previousSecretValidSeconds ?? 0;
    // The old previous secret is replaced either way.
    if (existing.previousSecretId) discarded.push(existing.previousSecretId);
    const keepOld = overlap > 0 && existing.secretId !== null;
    if (existing.secretId && !keepOld) discarded.push(existing.secretId);
    secretColumns = {
      secretId: await storeSecret(secret, body.name ?? existing.name),
      previousSecretId: keepOld ? existing.secretId : null,
      previousSecretExpiresAt: keepOld
        ? new Date(Date.now() + overlap * 1000)
        : null,
    };
  }
  let updated: WebhookTrigger | null;
  try {
    updated = await WebhookTriggerModel.update(
      existing.id,
      organizationId,
      { ...values, ...secretColumns },
      // A rotation applies only over the secret it replaced, so two at once
      // cannot leave a secret no trigger references.
      secretColumns ? { secretId: existing.secretId } : undefined,
    );
  } catch (error) {
    if (secretColumns?.secretId) await discardSecret(secretColumns.secretId);
    throw error;
  }
  if (!updated) {
    if (secretColumns?.secretId) await discardSecret(secretColumns.secretId);
    if (secretColumns && (await WebhookTriggerModel.findById(existing.id))) {
      throw new ApiError(
        409,
        "The trigger's secret was changed at the same time; retry.",
      );
    }
    throw new ApiError(404, "Webhook trigger not found");
  }
  for (const id of discarded) await discardSecret(id);
  return toResponse(updated);
}

/**
 * Deletes replaced secrets whose grace period is over. Returns how many.
 */
export async function dropExpiredPreviousSecrets(): Promise<number> {
  const secretIds = await WebhookTriggerModel.clearExpiredPreviousSecrets();
  for (const id of secretIds) await discardSecret(id);
  return secretIds.length;
}

export async function setWebhookTriggerEnabled(
  params: Caller & { id: string; enabled: boolean },
): Promise<WebhookTriggerResponse> {
  return updateWebhookTrigger({ ...params, body: { enabled: params.enabled } });
}

export async function deleteWebhookTrigger(
  params: Caller & { id: string },
): Promise<void> {
  const existing = await findWritable(params);
  const deleted = await WebhookTriggerModel.delete(
    existing.id,
    params.organizationId,
  );
  if (!deleted) throw new ApiError(404, "Webhook trigger not found");
  for (const id of [deleted.secretId, deleted.previousSecretId]) {
    if (id) await discardSecret(id);
  }
}

/** Where senders post: the provider-facing base URL when one is set. */
function webhookTriggerUrl(id: string): string {
  const base = (
    config.chatops.webhookBaseUrl ?? config.frontendBaseUrl
  ).replace(/\/+$/, "");
  return `${base}${WEBHOOK_TRIGGERS_PREFIX}${id}`;
}

// === Internal helpers

async function findReadable(
  params: Caller & { id: string },
): Promise<WebhookTrigger> {
  return findWithAccess(params, "read");
}

async function findWritable(
  params: Caller & { id: string },
): Promise<WebhookTrigger> {
  return findWithAccess(params, "update");
}

async function findWithAccess(
  params: Caller & { id: string },
  action: "read" | "update",
): Promise<WebhookTrigger> {
  requireWebhookTriggersAvailable();
  const trigger = await WebhookTriggerModel.findById(
    params.id,
    params.organizationId,
  );
  if (!trigger) throw new ApiError(404, "Webhook trigger not found");
  try {
    await requireAgentAccess({
      agentId: trigger.agentId,
      organizationId: params.organizationId,
      userId: params.userId,
      action,
    });
  } catch (error) {
    // Unreadable reads as missing, like any object one cannot see.
    if (action === "read" && error instanceof ApiError) {
      throw new ApiError(404, "Webhook trigger not found");
    }
    throw error;
  }
  return trigger;
}

function validateConfiguration(params: {
  fields: WebhookTriggerFields;
  groupFields: string[];
}): void {
  const unknown = params.groupFields.filter(
    (name) => !Object.hasOwn(params.fields, name),
  );
  if (unknown.length > 0) {
    throw new ApiError(
      400,
      `Group fields must be fields of the trigger: ${unknown.join(", ")}.`,
    );
  }
}

/** HMAC headers are set exactly when the scheme is `hmac_sha256`. */
function requireHmacForScheme(
  scheme: WebhookSignatureScheme,
  hmac: WebhookTriggerHmac | null,
): WebhookTriggerHmac | null {
  if (scheme === "hmac_sha256" && !hmac) {
    throw new ApiError(
      400,
      "An HMAC-SHA256 trigger needs its signature header.",
    );
  }
  if (scheme === "standard_webhooks" && hmac) {
    throw new ApiError(
      400,
      "Standard Webhooks headers are fixed; leave hmac unset for this scheme.",
    );
  }
  return hmac;
}

function requireValidSecret(
  scheme: WebhookSignatureScheme,
  secret: string,
): void {
  const problem = validateWebhookSecret(scheme, secret);
  if (problem) throw new ApiError(400, problem);
}

async function requireCallerCanUseAgent(
  params: Caller & { agentId: string },
): Promise<string> {
  if (
    !(await canUseAgent(params.userId, params.organizationId, params.agentId))
  ) {
    throw new ApiError(403, "You cannot run the selected agent");
  }
  return params.userId;
}

async function canUseAgent(
  actorUserId: string,
  organizationId: string,
  agentId: string,
): Promise<boolean> {
  return AgentTeamModel.userHasAgentAccess({
    userId: actorUserId,
    agentId,
    action: "use",
    isAgentAdmin: await hasAnyAgentTypeAdminPermission({
      userId: actorUserId,
      organizationId,
    }),
  });
}

async function storeSecret(
  value: string,
  triggerName: string,
): Promise<string> {
  const secret = await secretManager().createSecret(
    { signingSecret: value },
    `webhook-trigger-${triggerName}`.slice(0, 256),
  );
  return secret.id;
}

async function discardSecret(id: string): Promise<void> {
  try {
    await secretManager().deleteSecret(id);
  } catch (error) {
    // The trigger no longer references it; an orphaned row is not a leak of
    // access, so the request still succeeds.
    logger.error(
      { err: error, secretId: id },
      "Failed to delete a webhook trigger secret",
    );
  }
}

function toResponse(trigger: WebhookTrigger): WebhookTriggerResponse {
  const {
    secretId,
    previousSecretId,
    actingUserId: _actingUserId,
    actingServiceAccountId: _actingServiceAccountId,
    ...rest
  } = trigger;
  return {
    ...rest,
    serviceAccountId: serviceAccountIdFromUserId(trigger.actorUserId),
    hasSecret: secretId !== null,
    hasPreviousSecret:
      previousSecretId !== null &&
      trigger.previousSecretExpiresAt !== null &&
      trigger.previousSecretExpiresAt.getTime() > Date.now(),
    url: webhookTriggerUrl(trigger.id),
  };
}
