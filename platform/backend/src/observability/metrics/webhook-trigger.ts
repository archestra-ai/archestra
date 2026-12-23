/**
 * Prometheus metrics for webhook triggers.
 *
 * Refused deliveries (a sender with the wrong secret, or a probe):
 * sum by (outcome) (rate(webhook_trigger_requests_total{outcome=~"unauthorized|not_found"}[5m]))
 *
 * Runs that failed to start:
 * sum (rate(webhook_trigger_deliveries_total{status=~"failed|uncertain"}[15m]))
 */

import client from "prom-client";
import logger from "@/logging";
import type { WebhookTriggerDeliveryStatus } from "@/types/webhook-trigger";

/** What the ingress answered. Trigger ids stay out of labels: unbounded. */
export type WebhookTriggerRequestOutcome =
  | "accepted"
  | "duplicate"
  | "ignored_filter"
  | "ignored_cooldown"
  | "not_found"
  | "unauthorized"
  | "rate_limited"
  | "invalid_payload"
  | "unavailable";

let requestsTotal: client.Counter<string>;
let deliveriesTotal: client.Counter<string>;
let initialized = false;

export function initializeWebhookTriggerMetrics(): void {
  if (initialized) return;
  initialized = true;

  requestsTotal = new client.Counter({
    name: "webhook_trigger_requests_total",
    help: "Webhook trigger requests by outcome",
    labelNames: ["outcome"],
  });
  deliveriesTotal = new client.Counter({
    name: "webhook_trigger_deliveries_total",
    help: "Webhook trigger deliveries by the status a worker left them in",
    labelNames: ["status"],
  });

  logger.debug("Webhook trigger metrics initialized");
}

export function reportWebhookTriggerRequest(
  outcome: WebhookTriggerRequestOutcome,
): void {
  requestsTotal?.inc({ outcome });
}

export function reportWebhookTriggerDelivery(
  status: Exclude<WebhookTriggerDeliveryStatus, "queued" | "dispatching">,
  count = 1,
): void {
  deliveriesTotal?.inc({ status }, count);
}
