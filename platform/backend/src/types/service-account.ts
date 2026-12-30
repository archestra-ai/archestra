import { CreatedByNullableSchema } from "@archestra/shared";
import { createInsertSchema, createSelectSchema } from "drizzle-zod";
import { z } from "zod";
import { schema } from "@/database/schema";
import { LabelWithDetailsSchema } from "./label";
import {
  HandoffBlockedReasonSchema,
  HandoffMissingPermissionsSchema,
  MovingOwnedResourceSchema,
} from "./owned-resource";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import {
  OnBehalfOfInputSchema,
  OnBehalfOfResponseSchema,
} from "./service-account-delegation";
// SPDX-SnippetEnd

export const SelectServiceAccountSchema = createSelectSchema(
  schema.serviceAccountsTable,
);
export const InsertServiceAccountSchema = createInsertSchema(
  schema.serviceAccountsTable,
);
export const SelectServiceAccountTokenSchema = createSelectSchema(
  schema.serviceAccountTokensTable,
);

export const ServiceAccountTokenResponseSchema = z.object({
  id: z.string().uuid(),
  name: z.string(),
  tokenStart: z.string(),
  disabled: z.boolean(),
  lastUsedAt: z.coerce.date().nullable(),
  expiresAt: z.coerce.date().nullable(),
  createdAt: z.coerce.date(),
});

export const ServiceAccountResponseSchema = z.object({
  id: z.string().uuid(),
  /** Who added this account, for "who do I ask about this automation". */
  createdBy: CreatedByNullableSchema,
  organizationId: z.string(),
  name: z.string(),
  /** What the account is for; null when nobody wrote it down. */
  description: z.string().nullable(),
  icon: z.string().nullable(),
  role: z.string(),
  /**
   * Team the account acts for: the team's grants reach it, and MCP
   * credentials resolved at call time prefer the team's installs.
   */
  teamId: z.string().nullable(),
  disabled: z.boolean(),
  createdAt: z.coerce.date(),
  updatedAt: z.coerce.date(),
  labels: z.array(LabelWithDetailsSchema),
  tokenCount: z.number().int().nonnegative(),
  /**
   * Keys that would actually pass authentication right now: not disabled and
   * not past their expiry. `tokenCount` alone cannot distinguish a working
   * automation from one whose only key expired last week.
   */
  activeTokenCount: z.number().int().nonnegative(),
  /** Most recent use across all of this account's keys; null if never used. */
  lastUsedAt: z.coerce.date().nullable(),
  /**
   * Earliest expiry among the keys that still work, so the list can warn
   * before a key lapses instead of after. Null when nothing is expiring:
   * either no key works, or every working key is open-ended.
   */
  soonestExpiryAt: z.coerce.date().nullable(),
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  /**
   * Trust policies that let an external workload exchange its OIDC token for
   * a short-lived token of this account. An account with one can authenticate
   * without any API key.
   */
  federatedCredentialCount: z.number().int().nonnegative(),
  // SPDX-SnippetEnd
});

export const ServiceAccountDetailResponseSchema =
  ServiceAccountResponseSchema.extend({
    tokens: z.array(ServiceAccountTokenResponseSchema),
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    /**
     * The person the account acts on behalf of, for the agents named, and
     * whether they approved it. Null when it acts only as itself.
     */
    onBehalfOf: OnBehalfOfResponseSchema.nullable().optional(),
    // SPDX-SnippetEnd
  });

export const ServiceAccountTokenWithValueResponseSchema =
  ServiceAccountTokenResponseSchema.extend({
    token: z.string(),
  });

/**
 * Optional free text. A blank value clears it, so the form can send what the
 * field holds without a separate "remove" control.
 */
const ServiceAccountDescriptionSchema = z
  .string()
  .trim()
  .max(1000)
  .nullable()
  .optional()
  .transform((value) => (value === "" ? null : value));

export const CreateServiceAccountBodySchema = z.object({
  name: z.string().trim().min(1).max(256),
  description: ServiceAccountDescriptionSchema,
  icon: z.string().nullable().optional(),
  role: z.string().trim().min(1).max(256),
  teamId: z.string().min(1).nullable().optional(),
  labels: z.array(LabelWithDetailsSchema).optional(),
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  /**
   * Act on behalf of a person: runs of these agents use the person's
   * connections once the person approves. Null removes it.
   */
  onBehalfOf: OnBehalfOfInputSchema.nullable().optional(),
  // SPDX-SnippetEnd
});

export const UpdateServiceAccountBodySchema = z
  .object({
    name: z.string().trim().min(1).max(256).optional(),
    description: ServiceAccountDescriptionSchema,
    icon: z.string().nullable().optional(),
    role: z.string().trim().min(1).max(256).optional(),
    teamId: z.string().min(1).nullable().optional(),
    disabled: z.boolean().optional(),
    labels: z.array(LabelWithDetailsSchema).optional(),
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    /**
     * Act on behalf of a person: runs of these agents use the person's
     * connections once the person approves. Null removes it.
     */
    onBehalfOf: OnBehalfOfInputSchema.nullable().optional(),
    // SPDX-SnippetEnd
  })
  .strict();

export const CreateServiceAccountTokenBodySchema = z
  .object({
    name: z.string().trim().min(1).max(256),
    expiresIn: z.number().int().positive().nullable().optional(),
  })
  .strict();

export const UpdateServiceAccountTokenBodySchema = z
  .object({
    name: z.string().trim().min(1).max(256).optional(),
    expiresAt: z.coerce.date().nullable().optional(),
    disabled: z.boolean().optional(),
  })
  .strict();

export const ServiceAccountIdParamsSchema = z.object({
  id: z.string().uuid(),
});

export const ServiceAccountTokenIdParamsSchema =
  ServiceAccountIdParamsSchema.extend({
    tokenId: z.string().uuid(),
  });

export const DeleteServiceAccountResponseSchema = z.object({
  success: z.boolean(),
});

export const ServiceAccountNewOwnerIdSchema = z
  .string()
  .min(1)
  .optional()
  .describe(
    "User ID of the active member who becomes the owner of what the service account created (agents, MCP gateways, skills, plugins, MCP registry entries, apps, remote agents, teams), of the projects it owns, and of the scheduled tasks and webhook triggers that run as it, which are paused. When left out, the organization's configured new owner takes over; with none configured, you; and when a service account makes the request, the organization's longest-standing admin.",
  );

/** What is deleted with a service account, by kind. */
export const ServiceAccountDeletedKindSchema = z.enum([
  "apiKey",
  "oauthClient",
  "federatedCredential",
  "file",
]);

export const ServiceAccountOwnedResourcesSchema = z.object({
  shared: z
    .array(MovingOwnedResourceSchema)
    .describe(
      "What the service account created, the projects it owns, and the scheduled tasks and webhook triggers that run as it. They move to the new owner; the tasks and triggers are paused. For a team, sharedWith.people counts its members.",
    ),
  blockedReason: HandoffBlockedReasonSchema,
  missingPermissions: HandoffMissingPermissionsSchema,
  deleted: z
    .array(
      z.object({
        kind: ServiceAccountDeletedKindSchema,
        count: z.number().int(),
      }),
    )
    .describe(
      "What is deleted with the service account, by kind: its API keys, its OAuth clients and federated credentials, and the files it wrote outside any project.",
    ),
});

export type SelectServiceAccount = z.infer<typeof SelectServiceAccountSchema>;
export type SelectServiceAccountToken = z.infer<
  typeof SelectServiceAccountTokenSchema
>;
export type ServiceAccountResponse = z.infer<
  typeof ServiceAccountResponseSchema
>;
export type ServiceAccountDetailResponse = z.infer<
  typeof ServiceAccountDetailResponseSchema
>;
export type ServiceAccountTokenResponse = z.infer<
  typeof ServiceAccountTokenResponseSchema
>;
