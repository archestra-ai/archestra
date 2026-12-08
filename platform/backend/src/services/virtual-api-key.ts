import { randomUUID } from "node:crypto";
import type {
  ResourceAccessQuerySchema,
  ResourceOwnerQuerySchema,
  ResourceSharedWithQuerySchema,
} from "@archestra/shared";
import {
  credentialRequiresPerUserScope,
  parseLabelsParam,
  perUserCredentialLabel,
  ResourcePermissionGrantSchema,
  type SupportedProvider,
  SupportedProvidersSchema,
} from "@archestra/shared";
import { z } from "zod";
import {
  assertLabelsWritable,
  assertNotManaged,
} from "@/auth/iac-managed-lock";
import { isServiceAccountUserId } from "@/auth/service-account-user-id";
import {
  CreatedByModel,
  LlmProviderApiKeyModel,
  MemberModel,
  ModelPoolModel,
  TeamModel,
  VirtualApiKeyLabelModel,
  VirtualApiKeyModel,
} from "@/models";
import AutoRouterModel from "@/models/auto-router";
import ResourcePermissionSubjectModel from "@/models/resource-permission-subject";
import { getSecretValueForLlmProviderApiKey } from "@/secrets-manager";
import { assertCanGrantAutoRouters } from "@/services/auto-router-grants";
import { credentialBilling } from "@/services/credential-billing";
import { CredentialResourcePermissions } from "@/services/credential-resource-permissions";
import { assertCanGrantModelPools } from "@/services/model-pool-grants";
import { ResourcePermissions } from "@/services/resource-permissions";
import type { ResourceVisibilityScopeSchema } from "@/types";
import {
  ApiError,
  CredentialSpendCapInputSchema,
  type LabelWithDetails,
  LabelWithDetailsSchema,
  ModelPoolIdsInputSchema,
  VirtualApiKeyTypeSchema,
  VirtualApiKeyWithValueSchema,
} from "@/types";
import { assertValidProviderKeyMappings } from "@/utils/provider-key-mappings";

/**
 * Virtual API key reads and writes, for the REST routes and the built-in
 * tools alike: who sees which keys, the provider key, model pool and auto
 * router grants a key may carry, and who may change or delete it all live
 * here. A key's value is returned only by `createVirtualApiKey` and the
 * value route; the built-in tools drop it.
 */

export const UpdateVirtualApiKeyResponseSchema =
  VirtualApiKeyWithValueSchema.omit({
    value: true,
  });

const VirtualApiKeyBodyObjectSchema = z.object({
  name: z.string().min(1, "Name is required").max(256),
  keyType: VirtualApiKeyTypeSchema.default("standard"),
  expiresAt: z.coerce.date().nullable().optional(),
  includeFutureProviders: z.boolean().optional(),
  providerApiKeys: z
    .array(
      z.object({
        provider: SupportedProvidersSchema,
        providerApiKeyId: z.string().uuid(),
      }),
    )
    .default([]),
  labels: z.array(LabelWithDetailsSchema).optional(),
  /**
   * Team the key's spend is charged to. Omit to keep the current team; `null`
   * stops billing a team.
   */
  billingTeamId: z.string().nullable().optional(),
  /**
   * The key's spend cap, stored as a `token_cost` limit on the key. Omit to
   * keep it; `null` removes it.
   */
  spendCap: CredentialSpendCapInputSchema.nullable().optional(),
  /**
   * Model pools the key may call by name even when it maps none of their
   * members. Omit to keep the key's current pools. Needs model pools on.
   */
  modelPoolIds: ModelPoolIdsInputSchema,
  /**
   * Auto routers the key may call by name; it then runs on their tiers' keys.
   * Omit to keep the key's current routers. Needs auto routing on.
   */
  autoRouterIds: z.array(z.string().uuid()).max(500).optional(),
});

const NO_KEY_ACCESS_MESSAGE =
  "At least one provider API key, model pool or auto router is required";

/**
 * Contextual validation: which fields are accepted depends on the key type.
 * Standard keys map provider API keys or model pools; passthrough keys never
 * carry provider credentials.
 */
function refineVirtualApiKeyBody(
  value: RefinedBodyFields,
  ctx: z.RefinementCtx,
): void {
  if (value.keyType === "passthrough") {
    if (value.providerApiKeys.length > 0 || value.includeFutureProviders) {
      ctx.addIssue({
        code: "custom",
        path: ["providerApiKeys"],
        message: "Passthrough virtual keys cannot map provider API keys",
      });
    }
    if (value.modelPoolIds?.length) {
      ctx.addIssue({
        code: "custom",
        path: ["modelPoolIds"],
        message: "Passthrough virtual keys cannot use model pools",
      });
    }
    if (value.autoRouterIds?.length) {
      ctx.addIssue({
        code: "custom",
        path: ["autoRouterIds"],
        message: "Passthrough virtual keys cannot use auto routers",
      });
    }
    return;
  }

  if (
    value.providerApiKeys.length === 0 &&
    !value.includeFutureProviders &&
    !value.modelPoolIds?.length &&
    !value.autoRouterIds?.length
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["providerApiKeys"],
      message: NO_KEY_ACCESS_MESSAGE,
    });
  }
}

/** The fields the body refinements read; the expiry is not one of them. */
type RefinedBodyFields = Omit<
  z.infer<typeof VirtualApiKeyBodyObjectSchema>,
  "expiresAt"
>;

/**
 * The create and update bodies around one way of reading the expiry. The
 * routes coerce it to a date; a tool's arguments, which are JSON Schema,
 * carry it as ISO text.
 */
function virtualApiKeyBodies<Expiry extends z.ZodType>(expiresAt: Expiry) {
  const { name, keyType, ...rest } = VirtualApiKeyBodyObjectSchema.omit({
    expiresAt: true,
  }).shape;
  const body = z.object({ name, keyType, expiresAt, ...rest });
  return {
    update: body.superRefine((value, ctx) => {
      // An omitted pool or router list retains existing grants, checked after
      // loading the key. Passthrough restrictions always apply.
      if (
        value.keyType === "passthrough" ||
        (value.modelPoolIds !== undefined && value.autoRouterIds !== undefined)
      ) {
        refineVirtualApiKeyBody(value, ctx);
      }
    }),
    create: body
      .extend({
        /**
         * Owner the key is created on behalf of. Defaults to the creator.
         * Setting it to a different user requires llmVirtualKey:admin and
         * that user must belong to the organization.
         */
        ownerId: z.string().optional(),
        initialGrants: z
          .array(ResourcePermissionGrantSchema)
          .max(200)
          .optional(),
      })
      // Strict: the retired scope/teams fields are refused, not silently
      // dropped. Access is set with initialGrants.
      .strict()
      .superRefine(refineVirtualApiKeyBody),
  };
}

const routeBodies = virtualApiKeyBodies(z.coerce.date().nullable().optional());
export const UpdateVirtualApiKeyBodySchema = routeBodies.update;
export const CreateVirtualApiKeyBodySchema = routeBodies.create;

/** The same bodies with the expiry as ISO text, for the built-in tools. */
export const VirtualApiKeyToolBodies = virtualApiKeyBodies(
  z.iso
    .datetime()
    .nullable()
    .optional()
    .describe("When the key stops working (ISO 8601), or null for never."),
);

/** The virtual keys the caller can see, a page at a time. */
export async function listVirtualApiKeys(params: {
  organizationId: string;
  user: { id: string };
  query: {
    limit: number;
    offset: number;
    search?: string;
    providerApiKeyId?: string;
    keyType?: z.infer<typeof VirtualApiKeyTypeSchema>;
    scope?: z.infer<typeof ResourceVisibilityScopeSchema>;
    labels?: string;
    access?: z.infer<typeof ResourceAccessQuerySchema>;
    sharedWith?: z.infer<typeof ResourceSharedWithQuerySchema>;
    owner?: z.infer<typeof ResourceOwnerQuerySchema>;
  };
}) {
  const { organizationId, user } = params;
  const {
    limit,
    offset,
    search,
    providerApiKeyId,
    keyType,
    scope,
    labels,
    access: relations,
    sharedWith,
    owner,
  } = params.query;
  const [userTeamIds, isVirtualKeyAdmin, access] = await Promise.all([
    TeamModel.getUserTeamIds(user.id),
    ResourcePermissions.allows({
      userId: user.id,
      organizationId: organizationId,
      resource: "llmVirtualKey",
      scope: "*",
      action: "update",
    }),
    ResourcePermissionSubjectModel.resolveAccessFilter({
      userId: user.id,
      organizationId,
      relations,
      sharedWith,
      ownerIds: owner,
    }),
  ]);

  const result = await VirtualApiKeyModel.findAllByOrganization({
    organizationId,
    pagination: { limit, offset },
    userId: user.id,
    userTeamIds,
    isAdmin: isVirtualKeyAdmin,
    search,
    providerApiKeyId,
    keyType,
    scope,
    labels: parseLabelsParam(labels),
    access,
  });
  return result;
}

/** One virtual key the caller can see, or 404. */
export async function getVirtualApiKey(params: {
  id: string;
  organizationId: string;
  user: { id: string };
}) {
  const virtualKey = await VirtualApiKeyModel.findVisibleById({
    id: params.id,
    organizationId: params.organizationId,
    userId: params.user.id,
  });
  if (!virtualKey) {
    throw new ApiError(404, "Virtual API key not found");
  }
  return virtualKey;
}

export async function createVirtualApiKey(params: {
  body: z.infer<typeof CreateVirtualApiKeyBodySchema>;
  organizationId: string;
  user: { id: string };
}): Promise<z.infer<typeof VirtualApiKeyWithValueSchema>> {
  const { body, organizationId, user } = params;

  if (body.expiresAt && body.expiresAt <= new Date()) {
    throw new ApiError(400, "Expiration date must be in the future");
  }
  await assertLabelsWritable({
    organizationId,
    kind: "llmVirtualKey",
    currentIds: [],
    nextLabels: body.labels,
  });

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  if (body.includeFutureProviders) {
    await ResourcePermissions.require({
      organizationId,
      userId: user.id,
      resource: "llmProviderApiKey",
      scope: "*",
      action: "use",
    });
  }
  // SPDX-SnippetEnd

  const isVirtualKeyAdmin = await ResourcePermissions.allows({
    userId: user.id,
    organizationId: organizationId,
    resource: "llmVirtualKey",
    scope: "*",
    action: "update",
  });
  const ownerId = await resolveKeyOwner({
    requestedOwnerId: body.ownerId,
    creatorId: user.id,
    organizationId,
    isAdmin: isVirtualKeyAdmin,
    billingTeamId: body.billingTeamId,
  });
  const mayRevealValue = isVirtualKeyAdmin || ownerId === user.id;
  if (!isVirtualKeyAdmin && ownerId !== user.id && body.initialGrants?.length) {
    throw new ApiError(
      403,
      "Team admins cannot share a key created for another member.",
    );
  }
  await credentialBilling.assertCanSetBillingTeam({
    organizationId,
    userId: user.id,
    teamId: body.billingTeamId,
  });

  // Passthrough keys are always personal and carry no provider keys; they only
  // authenticate the acting user.
  if (body.keyType === "passthrough") {
    await validateVirtualKeyInitialGrants({
      body,
      organizationId,
      userId: user.id,
      ownerId,
    });
    const created = await VirtualApiKeyModel.create({
      organizationId,
      name: body.name,
      keyType: "passthrough",
      expiresAt: body.expiresAt ?? null,
      scope: "personal",
      authorId: ownerId,
      billingTeamId: body.billingTeamId ?? null,
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      initialPermissionGrants: body.initialGrants ?? [],
      // SPDX-SnippetEnd
    });
    await credentialBilling.applySpendCap({
      entityType: "virtual_key",
      entityId: created.virtualKey.id,
      cap: body.spendCap,
    });

    return {
      ...created.virtualKey,
      ...(await readBilling(created.virtualKey)),
      ...(mayRevealValue && { value: created.value }),
      teams: created.teams,
      authorName: created.authorName,
      createdBy: await CreatedByModel.resolveOne(created.virtualKey.authorId),
      providerApiKeys: created.providerApiKeys,
      labels: await syncAndReadLabels(created.virtualKey.id, body.labels),
    };
  }

  await validateProviderApiKeys({
    mappings: body.providerApiKeys,
    organizationId,
    userId: user.id,
    ownerId,
  });

  await validateVirtualKeyInitialGrants({
    body,
    organizationId,
    userId: user.id,
    ownerId,
  });
  await assertCanGrantModelPools({
    modelPoolIds: body.modelPoolIds,
    organizationId,
    userId: user.id,
  });
  await assertCanGrantAutoRouters({
    autoRouterIds: body.autoRouterIds,
    organizationId,
    userId: user.id,
  });

  const { virtualKey, value, teams, authorName, providerApiKeys } =
    await VirtualApiKeyModel.create({
      organizationId,
      name: body.name,
      keyType: "standard",
      includeFutureProviders: body.includeFutureProviders,
      expiresAt: body.expiresAt ?? null,
      // The retired visibility column; the grants decide who reaches the key.
      scope: "personal",
      authorId: ownerId,
      providerApiKeys: body.providerApiKeys,
      billingTeamId: body.billingTeamId ?? null,
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      initialPermissionGrants: body.initialGrants ?? [],
      // SPDX-SnippetEnd
    });
  await credentialBilling.applySpendCap({
    entityType: "virtual_key",
    entityId: virtualKey.id,
    cap: body.spendCap,
  });
  await setModelPools({
    modelPoolIds: body.modelPoolIds,
    organizationId,
    virtualApiKeyId: virtualKey.id,
  });
  await setAutoRouters(virtualKey.id, body.autoRouterIds);

  return {
    ...virtualKey,
    ...(await readBilling(virtualKey)),
    ...(mayRevealValue && { value }),
    teams,
    authorName,
    createdBy: await CreatedByModel.resolveOne(
      CreatedByModel.id(virtualKey, virtualKey.authorId),
    ),
    providerApiKeys,
    labels: await syncAndReadLabels(virtualKey.id, body.labels),
  };
}

/** The key is the creator's to share, but it is owned by `ownerId`. */
async function validateVirtualKeyInitialGrants(params: {
  body: z.infer<typeof CreateVirtualApiKeyBodySchema>;
  organizationId: string;
  userId: string;
  ownerId: string;
}): Promise<void> {
  await CredentialResourcePermissions.validateVirtual({
    keyType: params.body.keyType,
    ownerId: params.ownerId,
    grants: params.body.initialGrants ?? [],
    providerApiKeyIds: params.body.providerApiKeys.map(
      (mapping) => mapping.providerApiKeyId,
    ),
  });
  if (!params.body.initialGrants?.length) return;
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  await ResourcePermissions.validateInitialGrants({
    organizationId: params.organizationId,
    userId: params.userId,
    resource: "llmVirtualKey",
    grants: params.body.initialGrants,
    target: {
      id: randomUUID(),
      name: params.body.name,
      authorId: params.ownerId,
    },
  });
  // SPDX-SnippetEnd
}

export async function updateVirtualApiKey(params: {
  id: string;
  body: z.infer<typeof UpdateVirtualApiKeyBodySchema>;
  organizationId: string;
  user: { id: string };
}): Promise<z.infer<typeof UpdateVirtualApiKeyResponseSchema>> {
  const { id, body, organizationId, user } = params;

  const accessContext = await VirtualApiKeyModel.findAccessContextById(id);

  if (!accessContext || accessContext.organizationId !== organizationId) {
    throw new ApiError(404, "Virtual API key not found");
  }

  if (body.expiresAt && body.expiresAt <= new Date()) {
    throw new ApiError(400, "Expiration date must be in the future");
  }

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  if (
    body.includeFutureProviders &&
    !(await VirtualApiKeyModel.findById(id))?.includeFutureProviders
  ) {
    await ResourcePermissions.require({
      organizationId,
      userId: user.id,
      resource: "llmProviderApiKey",
      scope: "*",
      action: "use",
    });
  }
  // SPDX-SnippetEnd

  await requireVirtualKeyModifyPermission({
    virtualKey: accessContext,
    userId: user.id,
    organizationId,
  });
  await assertLabelsWritable({
    organizationId,
    kind: "llmVirtualKey",
    currentIds: [id],
    nextLabels: body.labels,
  });

  // The key type is fixed at creation; only its own configuration is editable.
  if (body.keyType !== accessContext.keyType) {
    throw new ApiError(400, "Virtual key type cannot be changed");
  }

  await credentialBilling.assertCanSetBillingTeam({
    organizationId,
    userId: user.id,
    teamId: body.billingTeamId,
    currentTeamId: accessContext.billingTeamId,
  });
  await credentialBilling.assertCanSetSpendCap({
    organizationId,
    userId: user.id,
    cap: body.spendCap,
    canManageTeamKey: (
      await VirtualApiKeyModel.getTeamManagedIds({
        organizationId,
        userId: user.id,
      })
    ).includes(id),
    current: await credentialBilling.getSpendCap({
      entityType: "virtual_key",
      entityId: id,
    }),
  });

  let updatedVirtualKey: Awaited<ReturnType<typeof VirtualApiKeyModel.update>>;
  if (accessContext.keyType === "passthrough") {
    updatedVirtualKey = await VirtualApiKeyModel.update({
      id,
      name: body.name,
      expiresAt: body.expiresAt ?? null,
      scope: "personal",
      // Preserve the key's owner; an edit must not transfer it to the editor.
      authorId: accessContext.authorId,
      teamIds: [],
      providerApiKeys: [],
      billingTeamId: body.billingTeamId,
    });
  } else {
    if (
      body.providerApiKeys.length === 0 &&
      !body.includeFutureProviders &&
      !(
        body.modelPoolIds?.length ||
        (body.modelPoolIds === undefined &&
          (await ModelPoolModel.hasVirtualApiKeyGrant(id)))
      ) &&
      !(
        body.autoRouterIds?.length ||
        (body.autoRouterIds === undefined &&
          (await AutoRouterModel.hasAnyVirtualApiKeyGrant(id)))
      )
    ) {
      throw new ApiError(400, NO_KEY_ACCESS_MESSAGE);
    }
    // An edit changes the key itself, never who can reach it. Access lives in
    // the key's permission policy, which the permissions editor writes on its
    // own. The stored sharing columns are carried through untouched.
    await validateProviderApiKeys({
      retainedProviderApiKeyIds: (
        await VirtualApiKeyModel.getProviderApiKeys(id)
      ).map((key) => key.providerApiKeyId),
      canManageTeamKey: (
        await VirtualApiKeyModel.getTeamManagedIds({
          organizationId,
          userId: user.id,
        })
      ).includes(id),
      mappings: body.providerApiKeys,
      organizationId,
      userId: user.id,
      ownerId: accessContext.authorId,
    });
    await assertCanGrantModelPools({
      modelPoolIds: body.modelPoolIds,
      organizationId,
      userId: user.id,
    });
    await assertCanGrantAutoRouters({
      autoRouterIds: body.autoRouterIds,
      organizationId,
      userId: user.id,
    });
    await CredentialResourcePermissions.validateVirtual({
      keyType: accessContext.keyType,
      ownerId: accessContext.authorId,
      grants: await CredentialResourcePermissions.currentGrants({
        organizationId,
        resource: "llmVirtualKey",
        scope: id,
      }),
      providerApiKeyIds: body.providerApiKeys.map(
        (mapping) => mapping.providerApiKeyId,
      ),
    });
    updatedVirtualKey = await VirtualApiKeyModel.update({
      id,
      name: body.name,
      expiresAt: body.expiresAt ?? null,
      includeFutureProviders: body.includeFutureProviders,
      scope: accessContext.scope,
      // Preserve the key's owner; an edit must not transfer it to the editor
      // (e.g. an admin editing a key minted on behalf of another user).
      authorId: accessContext.authorId,
      teamIds: accessContext.teamIds,
      providerApiKeys: body.providerApiKeys,
      billingTeamId: body.billingTeamId,
    });
  }

  if (!updatedVirtualKey) {
    throw new ApiError(404, "Virtual API key not found");
  }
  await credentialBilling.applySpendCap({
    entityType: "virtual_key",
    entityId: id,
    cap: body.spendCap,
  });
  if (accessContext.keyType === "standard") {
    await setModelPools({
      modelPoolIds: body.modelPoolIds,
      organizationId,
      virtualApiKeyId: id,
    });
    await setAutoRouters(id, body.autoRouterIds);
  }

  const visibilityMetadata =
    await VirtualApiKeyModel.getVisibilityForVirtualApiKeyIds([id]);
  const providerApiKeys = await VirtualApiKeyModel.getProviderApiKeys(id);

  return {
    ...updatedVirtualKey,
    ...(await readBilling(updatedVirtualKey)),
    teams: visibilityMetadata.teams.get(id) ?? [],
    authorName: visibilityMetadata.authorName.get(id) ?? null,
    createdBy: await CreatedByModel.resolveOne(
      CreatedByModel.id(updatedVirtualKey, updatedVirtualKey.authorId),
    ),
    providerApiKeys,
    labels: await syncAndReadLabels(id, body.labels),
  };
}

/** Saves the pools a create/update body names; undefined keeps the current ones. */
async function setModelPools(params: {
  modelPoolIds: string[] | undefined;
  organizationId: string;
  virtualApiKeyId: string;
}): Promise<void> {
  if (params.modelPoolIds === undefined) return;
  await ModelPoolModel.setPoolsForVirtualApiKey({
    organizationId: params.organizationId,
    virtualApiKeyId: params.virtualApiKeyId,
    poolIds: params.modelPoolIds,
  });
}

/** Saves the auto routers a create/update body names; undefined keeps the current ones. */
async function setAutoRouters(
  virtualApiKeyId: string,
  autoRouterIds: string[] | undefined,
): Promise<void> {
  if (autoRouterIds === undefined) return;
  await AutoRouterModel.setRoutersForVirtualApiKey(
    virtualApiKeyId,
    autoRouterIds,
  );
}

async function readBilling(virtualKey: {
  id: string;
  billingTeamId: string | null;
}) {
  const billing = await VirtualApiKeyModel.getBillingMetadata([virtualKey]);
  return billing.get(virtualKey.id) ?? { billingTeam: null, spendCap: null };
}

/**
 * Write the labels a create/update body carried, then read back the key's
 * labels for the response.
 *
 * An omitted `labels` leaves existing labels untouched, so a client that does
 * not know about labels cannot erase them; an empty array clears them.
 */
async function syncAndReadLabels(
  virtualApiKeyId: string,
  labels: LabelWithDetails[] | undefined,
): Promise<LabelWithDetails[]> {
  if (labels !== undefined) {
    await VirtualApiKeyLabelModel.syncLabels(virtualApiKeyId, labels);
  }
  return VirtualApiKeyLabelModel.getLabelsFor(virtualApiKeyId);
}

export async function deleteVirtualApiKey(params: {
  id: string;
  organizationId: string;
  user: { id: string };
}): Promise<{ success: boolean }> {
  const { id, organizationId, user } = params;

  const accessContext = await VirtualApiKeyModel.findAccessContextById(id);

  if (!accessContext || accessContext.organizationId !== organizationId) {
    throw new ApiError(404, "Virtual API key not found");
  }

  await requireVirtualKeyModifyPermission({
    action: "delete",
    virtualKey: accessContext,
    userId: user.id,
    organizationId,
  });

  await VirtualApiKeyModel.delete(id);
  return { success: true };
}

async function resolveKeyOwner(params: {
  requestedOwnerId: string | undefined;
  creatorId: string;
  organizationId: string;
  isAdmin: boolean;
  billingTeamId?: string | null;
}): Promise<string> {
  const { requestedOwnerId, creatorId, organizationId, isAdmin } = params;

  if (!requestedOwnerId || requestedOwnerId === creatorId) {
    return creatorId;
  }

  const canManageTeamOwner =
    params.billingTeamId &&
    (
      await TeamModel.getAdministeredTeamIds(creatorId, organizationId)
    ).includes(params.billingTeamId) &&
    (await TeamModel.getUserTeamIds(requestedOwnerId)).includes(
      params.billingTeamId,
    );
  if (!isAdmin && !canManageTeamOwner) {
    throw new ApiError(
      403,
      "You need llmVirtualKey:admin permission to create a virtual key for another user",
    );
  }

  const member = await MemberModel.getByUserId(
    requestedOwnerId,
    organizationId,
  );
  if (!member) {
    throw new ApiError(404, "User is not a member of this organization");
  }

  return requestedOwnerId;
}

async function validateProviderApiKeys(params: {
  retainedProviderApiKeyIds?: string[];
  canManageTeamKey?: boolean;
  mappings: Array<{ provider: SupportedProvider; providerApiKeyId: string }>;
  organizationId: string;
  userId: string;
  ownerId: string | null;
}): Promise<void> {
  const { mappings, organizationId, userId } = params;
  if (mappings.length === 0) {
    return;
  }

  assertValidProviderKeyMappings(mappings);
  const apiKeys = await LlmProviderApiKeyModel.findByIds(
    mappings.map((mapping) => mapping.providerApiKeyId),
  );
  const apiKeysById = new Map(apiKeys.map((apiKey) => [apiKey.id, apiKey]));
  // Resolve secrets so a ChatGPT-subscription (Codex) key — encoded in the
  // secret, not the provider — gets the same per-user governance as the
  // per-user-credential providers below.
  const secretsById = new Map(
    await Promise.all(
      apiKeys.map(
        async (key) =>
          [
            key.id,
            key.secretId
              ? ((await getSecretValueForLlmProviderApiKey(key.secretId)) as
                  | string
                  | undefined)
              : undefined,
          ] as const,
      ),
    ),
  );

  for (const mapping of mappings) {
    const apiKey = apiKeysById.get(mapping.providerApiKeyId);
    if (!apiKey || apiKey.organizationId !== organizationId) {
      throw new ApiError(404, "LLM provider API key not found");
    }
    if (apiKey.provider !== mapping.provider) {
      throw new ApiError(
        400,
        `Provider API key "${apiKey.name}" is for provider "${apiKey.provider}", not "${mapping.provider}".`,
      );
    }

    // Per-user credentials (GitHub/Microsoft Copilot, or a ChatGPT-subscription
    // key on `openai`) are one individual's token, so a virtual key may only
    // wrap one when it is the user's OWN key inside a virtual key nobody else
    // is granted (CredentialResourcePermissions.validateVirtual). The number of
    // mappings does not matter, so a per-user credential may sit alongside
    // other providers in an own model-router key. Ownership is re-checked per
    // mapping at request time in `llm-proxy-auth`.
    const secret = secretsById.get(mapping.providerApiKeyId);
    let delegatedCopilotMapping = false;
    if (
      credentialRequiresPerUserScope({
        provider: mapping.provider,
        apiKey: secret,
      })
    ) {
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      delegatedCopilotMapping =
        mapping.provider === "github-copilot" &&
        isServiceAccountUserId(userId) &&
        params.ownerId != null &&
        apiKey.userId === params.ownerId &&
        !!(await MemberModel.getByUserId(params.ownerId, organizationId)) &&
        (await ResourcePermissions.allows({
          organizationId,
          userId,
          resource: "llmVirtualKey",
          scope: "*",
          action: "update",
        }));
      // SPDX-SnippetEnd
      const label = perUserCredentialLabel({
        provider: mapping.provider,
        apiKey: secret,
      });
      const retainedOwnerCredential =
        params.canManageTeamKey &&
        params.ownerId === apiKey.userId &&
        params.retainedProviderApiKeyIds?.includes(apiKey.id);
      if (
        apiKey.userId !== userId &&
        !delegatedCopilotMapping &&
        !retainedOwnerCredential
      ) {
        throw new ApiError(
          403,
          `You can only map your own personal ${label} key.`,
        );
      }
    }
    if (
      !delegatedCopilotMapping &&
      !params.retainedProviderApiKeyIds?.includes(apiKey.id) &&
      !(await LlmProviderApiKeyModel.canUseKey(
        apiKey,
        userId,
        await TeamModel.getUserTeamIds(userId),
      ))
    ) {
      throw new ApiError(
        403,
        "You do not have permission to use this provider API key",
      );
    }
  }
}

/**
 * Authorize modifying a virtual key: the caller needs the action on the key
 * through a grant (on the key itself or at `*`).
 */
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
export async function requireVirtualKeyModifyPermission(params: {
  action?: "update" | "delete";
  virtualKey: { id: string };
  userId: string;
  organizationId: string;
}): Promise<void> {
  if (
    !(await VirtualApiKeyModel.getTeamManagedIds(params)).includes(
      params.virtualKey.id,
    )
  ) {
    await ResourcePermissions.require({
      organizationId: params.organizationId,
      userId: params.userId,
      resource: "llmVirtualKey",
      scope: params.virtualKey.id,
      action: params.action ?? "update",
    });
  }
  await assertNotManaged({
    organizationId: params.organizationId,
    kind: "llmVirtualKey",
    ids: [params.virtualKey.id],
  });
}
// SPDX-SnippetEnd
