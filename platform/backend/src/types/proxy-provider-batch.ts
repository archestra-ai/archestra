import { z } from "zod";
import type proxyProviderBatchesTable from "@/database/schemas/proxy-provider-batch";
import type { AttributionLabels } from "@/types/attribution-label";
import type { InteractionAuthMethod } from "@/types/interaction";
import type { BillingAttribution } from "@/utils/billable-usage";

/**
 * `creating`: admitted and charged, the provider has not confirmed it yet.
 * `submitted`: running at the provider, or finished and not settled yet.
 * `settled`: every processed item is recorded and charged.
 * `settlement_failed`: usage could not be read; `failureReason` says why.
 */
export const ProxyBatchStateSchema = z.enum([
  "creating",
  "submitted",
  "settled",
  "settlement_failed",
]);
export type ProxyBatchState = z.infer<typeof ProxyBatchStateSchema>;

/** Who pays for the batch, fixed when it was created. */
export type ProxyBatchAttribution = {
  billing: BillingAttribution;
  authMethod?: InteractionAuthMethod;
  userId?: string;
  serviceAccountId?: string;
  virtualKeyId?: string;
  passthroughVirtualKeyId?: string;
  authenticatedApp?: { id: string; name: string };
  billingTeamId?: string;
  attributionLabels?: AttributionLabels | null;
};

export type ProxyProviderBatch = typeof proxyProviderBatchesTable.$inferSelect;
export type InsertProxyProviderBatch =
  typeof proxyProviderBatchesTable.$inferInsert;

/**
 * The log row of one batch item. Item prompts and completions stay with the
 * provider; the row carries the item's identity and outcome only.
 */
export const BatchItemRequestSchema = z.object({
  batch_id: z.string(),
  custom_id: z.string(),
});
/** An item the provider failed is stored as the common `{ error }` response. */
export const BatchItemResponseSchema = z.object({
  status: z.literal("succeeded"),
});
export type BatchItemRequest = z.infer<typeof BatchItemRequestSchema>;
export type BatchItemResponse = z.infer<typeof BatchItemResponseSchema>;
