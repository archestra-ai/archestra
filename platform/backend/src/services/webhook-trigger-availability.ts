// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import config from "@/config";
import { enterpriseTier } from "@/enterprise-tier";
import { ApiError } from "@/types";

/**
 * Webhook triggers are an enterprise feature behind an operator flag. Read
 * on every request, so a license that lapses turns them off without a restart.
 */
export function webhookTriggersAvailable(): boolean {
  return config.webhookTriggers.enabled && enterpriseTier.isCoreActive();
}

export function requireWebhookTriggersAvailable(): void {
  if (!config.webhookTriggers.enabled) {
    throw new ApiError(
      404,
      "Webhook triggers are not enabled on this deployment (ARCHESTRA_WEBHOOK_TRIGGERS_ENABLED).",
    );
  }
  if (!enterpriseTier.isCoreActive()) {
    throw new ApiError(
      403,
      "Webhook triggers are an enterprise feature. Please contact sales@archestra.ai to enable it.",
    );
  }
}
