// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { executeA2AMessage } from "@/agents/a2a-executor";
import logger from "@/logging";
import {
  AgentModel,
  WebhookTriggerDeliveryModel,
  WebhookTriggerModel,
} from "@/models";
import { metrics } from "@/observability";
import { resolveAgentRuntime } from "@/services/agent-runtime/pod-run";
import { startDetachedAgentTask } from "@/services/agent-runtime/start-task";
import { auditWebhookTriggerDelivery } from "@/services/webhook-trigger-audit";
import { webhookTriggersAvailable } from "@/services/webhook-trigger-availability";
import { dropExpiredPreviousSecrets } from "@/services/webhook-trigger-management";
import { assertActorMayRun } from "@/task-queue/trigger-actor-check";
import type { WebhookTriggerDelivery } from "@/types/webhook-trigger";

const DELIVERY_RETENTION_DAYS = 30;

/**
 * Starts one accepted delivery's run, at most once: a delivery is claimed
 * before anything starts, a second attempt on a claimed delivery marks it
 * uncertain instead of starting it again, and a failure is recorded, never
 * retried. The sender already had its 202.
 */
export async function handleWebhookTriggerDelivery(
  payload: Record<string, unknown>,
): Promise<void> {
  const deliveryId =
    typeof payload.deliveryId === "string" ? payload.deliveryId : null;
  if (!deliveryId) {
    throw new Error("Missing deliveryId in webhook trigger delivery payload");
  }
  const claim = await WebhookTriggerDeliveryModel.claim(deliveryId);
  if (!claim.claimed) {
    if (claim.uncertain) {
      metrics.webhookTrigger.reportWebhookTriggerDelivery("uncertain");
      await auditWebhookTriggerDelivery(claim.uncertain, "uncertain", {
        error: claim.uncertain.error,
      });
    }
    logger.warn(
      { deliveryId, status: claim.status },
      "Webhook trigger delivery not started: already claimed",
    );
    return;
  }
  try {
    await startRun(claim.delivery);
  } catch (error) {
    if (error instanceof StartedRunError) {
      // The run began; recording it failed would let the cooldown start a
      // second one. Left started, and raised for the task queue to log.
      logger.error(
        { deliveryId, triggerId: claim.delivery.triggerId, err: error },
        "Webhook trigger run started, but its start did not finish",
      );
      throw error;
    }
    const message = error instanceof Error ? error.message : String(error);
    logger.warn(
      { deliveryId, triggerId: claim.delivery.triggerId, err: error },
      "Webhook trigger delivery failed",
    );
    await WebhookTriggerDeliveryModel.settle({
      id: deliveryId,
      from: ["dispatching", "started"],
      status: "failed",
      error: message,
    });
    metrics.webhookTrigger.reportWebhookTriggerDelivery("failed");
    await auditWebhookTriggerDelivery(claim.delivery, "failed", {
      error: message,
    });
  }
}

/**
 * Marks deliveries whose worker stopped mid-start uncertain, deletes
 * replaced secrets past their grace period, and drops deliveries past
 * retention. A delivery's signed digest refuses a replay only while the
 * delivery is kept.
 */
export async function handleWebhookTriggerDeliveryCleanup(): Promise<void> {
  const uncertain =
    await WebhookTriggerDeliveryModel.markStaleClaimsUncertain();
  if (uncertain.length > 0) {
    metrics.webhookTrigger.reportWebhookTriggerDelivery(
      "uncertain",
      uncertain.length,
    );
    logger.warn(
      { uncertain: uncertain.length },
      "Webhook trigger deliveries left by a stopped worker marked uncertain",
    );
    for (const delivery of uncertain) {
      await auditWebhookTriggerDelivery(delivery, "uncertain", {
        error: delivery.error,
      });
    }
  }
  const expired = await dropExpiredPreviousSecrets();
  if (expired > 0) {
    logger.info({ expired }, "Deleted expired webhook trigger secrets");
  }
  const cutoff = new Date(
    Date.now() - DELIVERY_RETENTION_DAYS * 24 * 60 * 60 * 1000,
  );
  const deleted = await WebhookTriggerDeliveryModel.deleteOlderThan(cutoff);
  if (deleted > 0) {
    logger.info({ deleted }, "Deleted old webhook trigger deliveries");
  }
}

/**
 * A run that began before its start finished: the delivery stays started
 * and is never retried or marked failed.
 */
class StartedRunError extends Error {
  constructor(cause: unknown) {
    super(
      `Run started, then: ${cause instanceof Error ? cause.message : String(cause)}`,
      { cause },
    );
  }
}

async function startRun(delivery: WebhookTriggerDelivery): Promise<void> {
  if (!webhookTriggersAvailable()) {
    throw new Error("Webhook triggers are turned off on this deployment");
  }
  const trigger = await WebhookTriggerModel.findById(delivery.triggerId);
  if (!trigger) throw new Error("Trigger no longer exists");
  if (!trigger.enabled) throw new Error("Trigger was disabled");
  // The run uses what the delivery froze when it was accepted. A trigger
  // since moved to another agent or actor does not redirect it.
  if (
    trigger.agentId !== delivery.agentId ||
    trigger.actorUserId !== delivery.actorUserId
  ) {
    throw new Error("Trigger's agent or actor changed after this delivery");
  }
  const principal = await assertActorMayRun({
    actorUserId: delivery.actorUserId,
    organizationId: delivery.organizationId,
    agentId: delivery.agentId,
    label: "Webhook trigger",
  });
  const agent = await AgentModel.findById(delivery.agentId);
  if (!agent) throw new Error("Webhook trigger target agent no longer exists");
  if (agent.agentType !== "agent") {
    throw new Error("Webhook trigger target must be an internal agent");
  }

  const sessionId = `webhook-${delivery.id}`;
  if (resolveAgentRuntime(agent)) {
    let started = false;
    try {
      await startDetachedAgentTask({
        actor: {
          kind: principal.kind,
          id: principal.id,
          organizationId: delivery.organizationId,
        },
        agentId: delivery.agentId,
        message: delivery.message,
        systemParams: {
          sessionId,
          source: "webhook-trigger",
          runtimeMode: "one_shot",
        },
        onTaskCreated: async (taskId) => {
          await WebhookTriggerDeliveryModel.settle({
            id: delivery.id,
            from: ["dispatching"],
            status: "started",
            taskId,
          });
          started = true;
          await auditWebhookTriggerDelivery(delivery, "started", { taskId });
        },
      });
    } catch (error) {
      throw started ? new StartedRunError(error) : error;
    }
    metrics.webhookTrigger.reportWebhookTriggerDelivery("started");
    return;
  }

  // An agent without a runtime answers within this task. Marked started
  // first, so a worker lost mid-answer leaves it started, never re-run.
  await WebhookTriggerDeliveryModel.settle({
    id: delivery.id,
    from: ["dispatching"],
    status: "started",
  });
  await executeA2AMessage({
    agentId: delivery.agentId,
    message: delivery.message,
    organizationId: delivery.organizationId,
    userId: delivery.actorUserId,
    sessionId,
    source: "webhook-trigger",
  });
  await WebhookTriggerDeliveryModel.settle({
    id: delivery.id,
    from: ["started"],
    status: "completed",
  });
  metrics.webhookTrigger.reportWebhookTriggerDelivery("completed");
  await auditWebhookTriggerDelivery(delivery, "completed");
}
