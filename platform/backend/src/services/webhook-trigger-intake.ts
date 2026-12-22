// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import type { IncomingHttpHeaders } from "node:http";
import logger from "@/logging";
import { WebhookTriggerDeliveryModel, WebhookTriggerModel } from "@/models";
import { metrics } from "@/observability";
import type { WebhookTriggerRequestOutcome } from "@/observability/metrics/webhook-trigger";
import { secretManager } from "@/secrets-manager";
import { ApiError } from "@/types";
import type { WebhookTrigger } from "@/types/webhook-trigger";
import { webhookTriggersAvailable } from "./webhook-trigger-availability";
import {
  buildWebhookMessage,
  extractReference,
  groupKeyOf,
  matchesFilters,
  referenceHashOf,
} from "./webhook-trigger-payload";
import { verifyWebhookSignature } from "./webhook-trigger-signature";

export type WebhookIntakeResult = {
  statusCode: 200 | 202;
  body: {
    status: "queued" | "duplicate" | "ignored";
    deliveryId?: string;
  };
};

/**
 * Handles one request to a trigger's URL. An unknown, disabled or
 * secretless trigger is the same 404, so a probe cannot tell them apart. A
 * live trigger answers a bad signature with 401, so a misconfigured sender
 * can tell its secret is wrong; its id is a random UUID.
 */
export async function receiveWebhookDelivery(
  params: IntakeParams,
): Promise<WebhookIntakeResult> {
  try {
    const result = await receive(params);
    report(result.outcome);
    return { statusCode: result.statusCode, body: result.body };
  } catch (error) {
    report(error instanceof IntakeRefusal ? error.outcome : "unavailable");
    if (error instanceof IntakeRefusal) {
      throw new ApiError(error.statusCode, error.message);
    }
    logger.error(
      { err: error, triggerId: params.triggerId },
      "Webhook trigger delivery could not be recorded",
    );
    throw new ApiError(503, "The delivery could not be recorded; retry it.");
  }
}

class IntakeRefusal extends Error {
  constructor(
    readonly statusCode: number,
    readonly outcome: WebhookTriggerRequestOutcome,
    message: string,
  ) {
    super(message);
  }
}

const notFound = () =>
  new IntakeRefusal(404, "not_found", "Webhook trigger not found");

type IntakeParams = {
  triggerId: string;
  rawBody: Buffer;
  headers: IncomingHttpHeaders;
  /** Counts a verified delivery against the trigger's rate limit. */
  verifiedDeliveryRateLimited: () => Promise<boolean>;
};

async function receive(
  params: IntakeParams,
): Promise<WebhookIntakeResult & { outcome: WebhookTriggerRequestOutcome }> {
  if (!webhookTriggersAvailable()) throw notFound();
  const trigger = await WebhookTriggerModel.findById(params.triggerId);
  if (!trigger || !trigger.enabled || !trigger.secretId) throw notFound();

  const verification = await verify(trigger, params);
  if (!verification.ok) {
    logger.info(
      { triggerId: trigger.id, reason: verification.reason },
      "Webhook trigger delivery refused",
    );
    throw new IntakeRefusal(401, "unauthorized", "Invalid webhook signature");
  }
  if (await params.verifiedDeliveryRateLimited()) {
    throw new IntakeRefusal(429, "rate_limited", "Too many requests");
  }

  let payload: unknown;
  try {
    payload = JSON.parse(params.rawBody.toString("utf8"));
  } catch {
    throw new IntakeRefusal(400, "invalid_payload", "The body is not JSON");
  }
  if (!matchesFilters(payload, trigger.filters)) {
    return {
      statusCode: 200,
      body: { status: "ignored" },
      outcome: "ignored_filter",
    };
  }
  const extracted = extractReference(payload, trigger.fields);
  if (!extracted.ok) {
    throw new IntakeRefusal(400, "invalid_payload", extracted.error);
  }

  const admission = await WebhookTriggerDeliveryModel.admit({
    triggerId: trigger.id,
    organizationId: trigger.organizationId,
    deliveryId: verification.deliveryId,
    signedDigest: verification.signedDigest,
    reference: extracted.reference,
    referenceHash: referenceHashOf(extracted.reference),
    groupKey: groupKeyOf(extracted.reference, trigger.groupFields),
    dedupWindowSeconds: trigger.dedupWindowSeconds,
    cooldownSeconds: trigger.cooldownSeconds,
    actorUserId: trigger.actorUserId,
    agentId: trigger.agentId,
    message: buildWebhookMessage({
      instructions: trigger.instructions,
      scheme: trigger.signatureScheme,
      reference: extracted.reference,
    }),
  });
  switch (admission.outcome) {
    case "queued":
      return {
        statusCode: 202,
        body: { status: "queued", deliveryId: admission.deliveryId },
        outcome: "accepted",
      };
    case "ignored_cooldown":
      return {
        statusCode: 200,
        body: { status: "ignored", deliveryId: admission.deliveryId },
        outcome: "ignored_cooldown",
      };
    case "duplicate":
      return {
        statusCode: 200,
        body: { status: "duplicate" },
        outcome: "duplicate",
      };
  }
}

/** Tries the current secret, then a replaced one that has not expired. */
async function verify(
  trigger: WebhookTrigger,
  params: { rawBody: Buffer; headers: IncomingHttpHeaders },
) {
  const secretIds = [trigger.secretId];
  if (
    trigger.previousSecretId &&
    trigger.previousSecretExpiresAt &&
    trigger.previousSecretExpiresAt.getTime() > Date.now()
  ) {
    secretIds.push(trigger.previousSecretId);
  }
  let result: ReturnType<typeof verifyWebhookSignature> = {
    ok: false,
    reason: "no_secret",
  };
  for (const secretId of secretIds) {
    if (!secretId) continue;
    const secret = await readSigningSecret(secretId);
    if (!secret) continue;
    result = verifyWebhookSignature({
      scheme: trigger.signatureScheme,
      secret,
      rawBody: params.rawBody,
      headers: params.headers,
    });
    if (result.ok) return result;
  }
  return result;
}

async function readSigningSecret(secretId: string): Promise<string | null> {
  const secret = await secretManager().getSecret(secretId);
  const value = (secret?.secret as Record<string, unknown> | undefined)
    ?.signingSecret;
  return typeof value === "string" ? value : null;
}

function report(outcome: WebhookTriggerRequestOutcome): void {
  metrics.webhookTrigger.reportWebhookTriggerRequest(outcome);
}
