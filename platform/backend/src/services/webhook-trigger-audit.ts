// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { actorFromUserId } from "@/auth/service-account-user-id";
import logger from "@/logging";
import {
  AuditLogModel,
  ServiceAccountModel,
  UserModel,
  WebhookTriggerModel,
} from "@/models";
import { reportAuditWriteFailure } from "@/observability/metrics/audit";
import type { WebhookTriggerDelivery } from "@/types/webhook-trigger";

type DeliveryResult = "started" | "completed" | "failed" | "uncertain";

/**
 * Records a delivery that started a run, or failed to start one, in the
 * audit log, as the account the trigger runs as. Ignored, duplicate and
 * refused requests are not recorded: senders decide how many arrive, and
 * the webhook trigger metrics count them. A failed write is logged and
 * counted, never raised: the run's own outcome stands.
 */
export async function auditWebhookTriggerDelivery(
  delivery: WebhookTriggerDelivery,
  result: DeliveryResult,
  details: { taskId?: string | null; error?: string | null } = {},
): Promise<void> {
  try {
    const actor = actorFromUserId(delivery.actorUserId);
    const [user, account, trigger] = await Promise.all([
      actor.kind === "user" ? UserModel.getById(actor.id) : null,
      actor.kind === "serviceAccount"
        ? ServiceAccountModel.findById(actor.id, delivery.organizationId)
        : null,
      WebhookTriggerModel.findById(delivery.triggerId),
    ]);
    await AuditLogModel.create({
      organizationId: delivery.organizationId,
      actorId: actor.kind === "user" ? actor.id : null,
      actorType: actor.kind === "user" ? "user" : "service_account",
      actorName: user?.name ?? account?.name ?? null,
      actorEmail: user?.email ?? null,
      action: "webhookTrigger.delivered",
      outcome:
        result === "failed" || result === "uncertain" ? "failure" : "success",
      resourceType: "webhookTrigger",
      resourceId: delivery.triggerId,
      resourceName: trigger?.name ?? null,
      before: null,
      after: {
        result,
        deliveryId: delivery.id,
        agentId: delivery.agentId,
        fields: delivery.reference,
        ...(actor.kind === "serviceAccount"
          ? { serviceAccountId: actor.id }
          : {}),
        ...(details.taskId ? { taskId: details.taskId } : {}),
        ...(details.error ? { error: details.error } : {}),
      },
      httpMethod: null,
      httpPath: "task:webhook_trigger_delivery",
      httpRoute: null,
      httpStatus: null,
      requestId: null,
      sourceIp: null,
      userAgent: null,
      occurredAt: new Date(),
    });
  } catch (err) {
    logger.error(
      { err, deliveryId: delivery.id, triggerId: delivery.triggerId },
      "audit: failed to record webhook trigger delivery",
    );
    reportAuditWriteFailure({ source: "http", resourceType: "webhookTrigger" });
  }
}
