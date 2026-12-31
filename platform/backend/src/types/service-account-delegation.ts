// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { createSelectSchema } from "drizzle-zod";
import { z } from "zod";
import { schema } from "@/database/schema";
import { FederatedCredentialClaimConditionsSchema } from "./service-account-federated-credential";

/**
 * What a person approved when they let a service account act on their behalf:
 * the version of every allowed agent, every federated credential the account
 * can be signed in with, and every schedule that runs as it. Comparing it with
 * the live values is how a delegation notices that the agent it runs, or who
 * or what can make the account act, changed after approval.
 */
export const DelegationScopeSchema = z.object({
  /** Agent id -> the agent's version when approved. */
  agentVersions: z.record(z.string(), z.number().int()),
  federatedCredentials: z.array(
    z.object({
      id: z.string(),
      providerId: z.string(),
      audience: z.string(),
      subject: z.string(),
      claimConditions: FederatedCredentialClaimConditionsSchema,
    }),
  ),
  /** Absent from approvals made before schedules were part of the scope. */
  schedules: z
    .array(
      z.object({
        id: z.string(),
        agentId: z.string(),
        messageTemplate: z.string(),
      }),
    )
    .optional(),
  /**
   * Webhook triggers that run as the account: what each runs, and which
   * payload values reach it. Absent from approvals made before them.
   */
  webhookTriggers: z
    .array(
      z.object({
        id: z.string(),
        agentId: z.string(),
        instructions: z.string(),
        fields: z.record(z.string(), z.string()),
      }),
    )
    .optional(),
});
export type DelegationScope = z.infer<typeof DelegationScopeSchema>;

export const SelectServiceAccountDelegationSchema = createSelectSchema(
  schema.serviceAccountDelegationsTable,
  { approvedScope: DelegationScopeSchema.nullable() },
);
export type SelectServiceAccountDelegation = z.infer<
  typeof SelectServiceAccountDelegationSchema
>;

/** The most agents one delegation can name. */
export const MAX_DELEGATED_AGENTS = 50;

export const OnBehalfOfInputSchema = z
  .object({
    userId: z
      .string()
      .min(1)
      .describe("The person whose connections the account may use."),
    agentIds: z
      .array(z.string().uuid())
      .min(1)
      .max(MAX_DELEGATED_AGENTS)
      .describe(
        "The only agents whose runs by this account may use them. Other agents the account runs use its own connections.",
      ),
  })
  .strict();
export type OnBehalfOfInput = z.infer<typeof OnBehalfOfInputSchema>;

export const DelegationStatusSchema = z.enum([
  /** Proposed; waiting for the person to approve it. */
  "pending_approval",
  /** Approved, and nothing it was approved for has changed. */
  "active",
  /** Approved, but something changed since: see `pausedReasons`. */
  "paused",
]);
export type DelegationStatus = z.infer<typeof DelegationStatusSchema>;

export const DelegationPausedReasonSchema = z.enum([
  /** An allowed agent's prompt, tools or other settings changed. */
  "agent_changed",
  /** A federated credential was added, changed or removed. */
  "federated_credentials_changed",
  /** A schedule that runs as the account was added, or what it runs changed. */
  "schedules_changed",
  /** A webhook trigger that runs as the account was added, or what it runs changed. */
  "webhook_triggers_changed",
  /** The account has an API key, which signs in without a workload identity. */
  "service_account_has_api_keys",
  /** The person can no longer use an allowed agent. */
  "user_lost_agent_access",
  /** The person left the organization or was deactivated. */
  "user_inactive",
]);
export type DelegationPausedReason = z.infer<
  typeof DelegationPausedReasonSchema
>;

export const OnBehalfOfResponseSchema = z.object({
  userId: z.string(),
  userName: z.string().nullable(),
  agentIds: z.array(z.string()),
  status: DelegationStatusSchema,
  pausedReasons: z.array(DelegationPausedReasonSchema),
  approvedAt: z.coerce.date().nullable(),
});
export type OnBehalfOfResponse = z.infer<typeof OnBehalfOfResponseSchema>;

/** A delegation as the person it names sees it, to decide on it. */
export const MyDelegationResponseSchema = OnBehalfOfResponseSchema.extend({
  serviceAccount: z.object({
    id: z.string(),
    name: z.string(),
    description: z.string().nullable(),
  }),
  agents: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      version: z.number(),
      /**
       * The person's own subscription the account's runs of this agent use,
       * by name, such as "Claude"; null when they run on a company key.
       */
      subscription: z.string().nullable(),
    }),
  ),
  /** Who can sign in as the account, and so act for the person. */
  federatedCredentials: z.array(
    z.object({
      name: z.string(),
      issuer: z.string(),
      audience: z.string(),
      subject: z.string(),
    }),
  ),
  /** Schedules that run as the account, and so act for the person. */
  schedules: z.array(
    z.object({
      id: z.string(),
      name: z.string(),
      /** Where its runs are listed; null for a schedule outside any project. */
      projectId: z.string().nullable(),
      cronExpression: z.string(),
      timezone: z.string(),
    }),
  ),
  /** Webhook triggers that run as the account, and so act for the person. */
  webhookTriggers: z.array(
    z.object({ id: z.string(), name: z.string(), agentId: z.string() }),
  ),
});
export type MyDelegationResponse = z.infer<typeof MyDelegationResponseSchema>;
