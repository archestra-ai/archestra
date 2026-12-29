// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { enterpriseTier } from "@/enterprise-tier";
import { ApiError } from "@/types";

/**
 * Webhook triggers are an enterprise feature. Read on every request, so a
 * license that lapses turns them off without a restart.
 */
export function webhookTriggersAvailable(): boolean {
  return enterpriseTier.isCoreActive();
}

export function requireWebhookTriggersAvailable(): void {
  if (!webhookTriggersAvailable()) {
    throw new ApiError(
      403,
      "Webhook triggers are an enterprise feature. Please contact sales@archestra.ai to enable it.",
    );
  }
}
