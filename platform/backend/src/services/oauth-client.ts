import {
  checkNameOnSave,
  credentialRequiresPerUserScope,
  PaginationQuerySchema,
  parseLabelsParam,
  perUserCredentialLabel,
  providerRequiresPerUserCredential,
  RESOURCE_NAME_RULES,
  ResourceAccessQuerySchema,
  ResourceOwnerQuerySchema,
  ResourcePermissionGrantSchema,
  ResourceSharedWithQuerySchema,
  resolveResourceNameUpdate,
  resourceNameSchema,
  SupportedProvidersSchema,
} from "@archestra/shared";
import {
  A2A_OAUTH_SCOPE,
  getRedirectUriProblem,
  LLM_PROXY_OAUTH_SCOPE,
  MCP_GATEWAY_OAUTH_SCOPE,
  OAuthClientScopeSchema,
} from "@archestra/shared/oauth";
import { z } from "zod";
import { requireOauthClientAccess } from "@/auth/oauth-client-permissions";
import {
  LlmProviderApiKeyModel,
  ManagedOauthClientModel,
  OauthClientLabelModel,
} from "@/models";
import {
  type NameClaim,
  nameClaimAfterCheck,
} from "@/models/_shared/name-claim";
import AgentModel from "@/models/agent";
import ResourcePermissionSubjectModel from "@/models/resource-permission-subject";
import { getSecretValueForLlmProviderApiKey } from "@/secrets-manager";
import { assertCanGrantAutoRouters } from "@/services/auto-router-grants";
import { credentialBilling } from "@/services/credential-billing";
import { assertCanGrantModelPools } from "@/services/model-pool-grants";
import { validateOauthServiceAccountBinding } from "@/services/oauth-service-account";
import { ResourcePermissions } from "@/services/resource-permissions";
import {
  ApiError,
  CredentialSpendCapInputSchema,
  LabelWithDetailsSchema,
  LlmOauthClientGrantTypeSchema,
  ModelPoolIdsInputSchema,
} from "@/types";
import {
  isResourceNameClaimViolation,
  saveWithNameCheck,
} from "@/utils/name-conflict";
import { assertValidProviderKeyMappings } from "@/utils/provider-key-mappings";

/**
 * Managed OAuth clients, for the OAuth client routes and the built-in tools
 * alike: who sees and may change each client, and the checks a change runs
 * (sign-in mode, name, redirect URIs, gateways, provider keys, billing, model
 * pools, auto routers, service account). Nothing here returns a secret; only
 * the create and rotate routes do.
 */
const LlmOauthClientProviderKeyBodySchema = z.object({
  provider: SupportedProvidersSchema,
  providerApiKeyId: z.string().uuid(),
});

/**
 * Both grant types share one body shape. `grantType` defaults to
 * `client_credentials` so existing callers keep working unchanged.
 * - client_credentials: a shared application credential scoped to the
 *   organization; requires selected `providerApiKeys` or current-and-future
 *   provider access when LLM Proxy is enabled. `redirectUris` is ignored.
 * - authorization_code: requires `redirectUris`; its tokens are user-bound, so
 *   the proxy resolves the acting user's own provider keys, cost limits, and
 *   policies. `providerApiKeys` never apply — the acting user's own keys
 *   resolve at call time.
 *
 * Who can see and manage the client is its grants, edited on its Permissions
 * tab; they never change what its tokens can reach.
 */
/** An uploaded image is stored inline as a data URL, as an app's icon is. */
const OAUTH_CLIENT_ICON_MAX_LENGTH = 1024 * 1024;

const OauthClientFields = z
  .object({
    name: resourceNameSchema(RESOURCE_NAME_RULES.oauthClient),
    icon: z
      .string()
      .max(OAUTH_CLIENT_ICON_MAX_LENGTH)
      .nullable()
      .optional()
      .describe(
        "An emoji, a logo id or an image data URL shown beside the name. " +
          "Omit on update to keep it; null clears it.",
      ),
    serviceAccountId: z.string().uuid().nullable().optional(),
    scopes: z
      .array(OAuthClientScopeSchema)
      .min(1)
      .max(3)
      .refine(
        (scopes) => new Set(scopes).size === scopes.length,
        "Duplicate scopes are not allowed",
      ),
    allowedGatewayIds: z.array(z.string().uuid()).optional(),
    grantType: LlmOauthClientGrantTypeSchema.default("client_credentials"),
    providerApiKeys: z.array(LlmOauthClientProviderKeyBodySchema).optional(),
    modelPoolIds: ModelPoolIdsInputSchema.describe(
      "Model pools the client may call by name without mapping one of their members. " +
        "Omit on update to keep them. Only applies to client_credentials clients.",
    ),
    autoRouterIds: z
      .array(z.string().uuid())
      .max(500)
      .optional()
      .describe(
        "Auto routers the client may call by name, on the routers' own provider keys. " +
          "Omit on update to keep them. Only applies to client_credentials clients.",
      ),
    includeFutureProviders: z
      .boolean()
      .optional()
      .describe(
        "Use current and future shared primary provider keys, with selected keys as overrides. " +
          "Defaults to false on creation; omit on update to preserve the mode. " +
          "Only valid for client_credentials with LLM Proxy access.",
      ),
    // Checked by assertRedirectUrisUsable: one rule, with its own sentences.
    redirectUris: z.array(z.string().trim().min(1)).optional(),
    labels: z
      .array(LabelWithDetailsSchema)
      .optional()
      .describe(
        "Key/value labels. Omit to leave existing labels untouched; pass [] " +
          "to clear them.",
      ),
    billingTeamId: z
      .string()
      .nullable()
      .optional()
      .describe(
        "Team a client_credentials client's spend is charged to. Omit to " +
          "keep it; null stops billing a team. Signed-in users of an " +
          "authorization_code client pay for themselves.",
      ),
    spendCap: CredentialSpendCapInputSchema.nullable()
      .optional()
      .describe(
        "Spend cap for the whole client, stored as a token_cost limit on it. " +
          "Omit to keep it; null removes it.",
      ),
  })
  .strict();

const validateOauthClientBody = (
  value: z.infer<typeof OauthClientFields>,
  ctx: z.RefinementCtx,
) => {
  if (
    value.includeFutureProviders &&
    (value.grantType !== "client_credentials" ||
      !value.scopes.includes(LLM_PROXY_OAUTH_SCOPE))
  )
    ctx.addIssue({
      code: "custom",
      path: ["includeFutureProviders"],
      message:
        "Current and future providers require a client_credentials client with LLM Proxy access.",
    });
  if (value.grantType === "authorization_code") {
    if (value.serviceAccountId)
      ctx.addIssue({
        code: "custom",
        path: ["serviceAccountId"],
        message:
          "Only client_credentials clients can act as a service account.",
      });
    if (!value.redirectUris || value.redirectUris.length === 0) {
      ctx.addIssue({
        code: "custom",
        path: ["redirectUris"],
        message:
          "At least one redirect URI is required for authorization_code clients",
      });
    }
    if (value.billingTeamId) {
      ctx.addIssue({
        code: "custom",
        path: ["billingTeamId"],
        message:
          "authorization_code clients cannot bill a team: each signed-in user pays for their own usage",
      });
    }
    return;
  }
  if (
    value.scopes.some(
      (scope) => scope === MCP_GATEWAY_OAUTH_SCOPE || scope === A2A_OAUTH_SCOPE,
    ) &&
    !value.allowedGatewayIds?.length
  )
    ctx.addIssue({
      code: "custom",
      path: ["allowedGatewayIds"],
      message: "Select at least one gateway or agent",
    });
  if (
    value.scopes.includes(LLM_PROXY_OAUTH_SCOPE) &&
    !value.includeFutureProviders &&
    (!value.providerApiKeys || value.providerApiKeys.length === 0)
  ) {
    ctx.addIssue({
      code: "custom",
      path: ["providerApiKeys"],
      message:
        "At least one provider API key is required for client_credentials clients",
    });
  }
};

export const CreateOauthClientBodySchema = OauthClientFields.extend({
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  initialGrants: z
    .array(ResourcePermissionGrantSchema)
    .max(200)
    .optional()
    .describe(
      "Who else starts with access, beside the creator who always gets full access.",
    ),
  // SPDX-SnippetEnd
}).superRefine(validateOauthClientBody);
// Validate the merged configuration after loading the client: omitted access
// fields preserve its mode and explicit mappings. The name rule applies to a
// name that changes (the route resolves it with the stored one), so a client
// saved before the rule can send its name back with its other fields.
export const UpdateOauthClientBodySchema = OauthClientFields.extend({
  name: z
    .string()
    .describe(
      "The client's name: trimmed, required, at most 256 characters. The stored name sent back keeps it as it is.",
    ),
});

export const ListOauthClientsQuerySchema = PaginationQuerySchema.extend({
  search: z.string().trim().min(1).optional(),
  capability: OAuthClientScopeSchema.optional().describe(
    "Include clients that grant this API capability, including clients with other capabilities.",
  ),
  providerApiKeyId: z.string().uuid().optional(),
  grantType: LlmOauthClientGrantTypeSchema.optional(),
  applicableTo: z
    .string()
    .uuid()
    .optional()
    .describe(
      "Only clients that can reach this agent or MCP gateway: authorization-code clients, and client-credentials clients that list it, with the target's protocol (MCP for a gateway, A2A for an agent).",
    ),
  labels: z
    .string()
    .optional()
    .describe(
      "Filter by labels. Format: key1:val1|val2;key2:val3. AND across keys, OR within values.",
    ),
  access: ResourceAccessQuerySchema,
  sharedWith: ResourceSharedWithQuerySchema,
  owner: ResourceOwnerQuerySchema,
});

type ListOauthClientsQuery = z.infer<typeof ListOauthClientsQuerySchema>;

/**
 * Client names are unique among the organization's managed clients as a
 * person reads them: case and spacing do not tell two names apart. A client
 * saved before this rule keeps its name until it is renamed.
 */
export async function assertOauthClientNameIsFree(params: {
  organizationId: string;
  name: string;
  editingId?: string;
}): Promise<NameClaim> {
  const check = checkNameOnSave({
    rows: await ManagedOauthClientModel.listNames(params.organizationId),
    name: params.name,
    editingId: params.editingId,
  });
  if (check.conflict) throw oauthClientNameTaken(check.conflict.name);
  return nameClaimAfterCheck(check);
}

/** The answer of the name check, also given when a save loses a race for a name. */
export function oauthClientNameTaken(name: string): ApiError {
  return new ApiError(409, `An OAuth client named "${name}" already exists`);
}

/** A save that lost a race for an OAuth client name at the database. */
export const isOauthClientNameViolation = isResourceNameClaimViolation;

/**
 * A client only stores redirect URIs a sign-in can use: the rule is the one
 * the authorization endpoint applies to a request's `redirect_uri`.
 */
export function assertRedirectUrisUsable(params: {
  redirectUris: string[] | undefined;
  alreadyStored?: readonly string[];
}): void {
  for (const uri of params.redirectUris ?? []) {
    if (params.alreadyStored?.includes(uri)) continue;
    const problem = getRedirectUriProblem(uri);
    if (problem) {
      throw new ApiError(
        400,
        `Redirect URI "${uri}" is not accepted. ${problem}.`,
      );
    }
  }
}

export async function validateLlmOauthClientConfig(params: {
  organizationId: string;
  providerApiKeys: Array<{
    provider: z.infer<typeof SupportedProvidersSchema>;
    providerApiKeyId: string;
  }>;
}) {
  assertValidProviderKeyMappings(params.providerApiKeys);

  for (const mapping of params.providerApiKeys) {
    const apiKey = await LlmProviderApiKeyModel.findById(
      mapping.providerApiKeyId,
    );
    if (!apiKey || apiKey.organizationId !== params.organizationId) {
      throw new ApiError(404, "LLM provider API key not found");
    }
    if (apiKey.provider !== mapping.provider) {
      throw new ApiError(
        400,
        `Provider API key "${apiKey.name}" is for ${apiKey.provider}, not ${mapping.provider}`,
      );
    }
    // OAuth client credentials are a shared service credential with no acting
    // user. Resolve credential-level markers as well as provider-level cases:
    // OpenAI/xAI may contain either a normal API key or one person's subscription.
    const secret =
      apiKey.secretId && !providerRequiresPerUserCredential(mapping.provider)
        ? ((await getSecretValueForLlmProviderApiKey(apiKey.secretId)) as
            | string
            | undefined)
        : undefined;
    if (
      credentialRequiresPerUserScope({
        provider: mapping.provider,
        apiKey: secret,
      })
    ) {
      throw new ApiError(
        400,
        `${perUserCredentialLabel({ provider: mapping.provider, apiKey: secret })} is per-user and cannot be mapped to an OAuth client; each user connects their own account.`,
      );
    }
  }
}

export async function validateGatewayConfig(params: {
  organizationId: string;
  userId: string;
  scopes: Array<"mcp" | "a2a" | "llm:proxy">;
  ids: string[];
}) {
  for (const id of params.ids) {
    const agent = await AgentModel.findById(id, params.userId, true);
    if (
      !agent ||
      agent.organizationId !== params.organizationId ||
      (agent.agentType !== "mcp_gateway" && agent.agentType !== "agent")
    )
      throw new ApiError(404, "Gateway or agent not found");
    if (
      (agent.agentType === "mcp_gateway" &&
        !params.scopes.includes(MCP_GATEWAY_OAUTH_SCOPE)) ||
      (agent.agentType === "agent" &&
        !params.scopes.includes(A2A_OAUTH_SCOPE) &&
        !params.scopes.includes(MCP_GATEWAY_OAUTH_SCOPE))
    )
      throw new ApiError(
        400,
        "Enable the scope for every selected gateway or agent",
      );
  }
}

/** The OAuth clients the caller can see, a page at a time. */
export async function listOauthClients(params: {
  query: ListOauthClientsQuery;
  organizationId: string;
  userId: string;
}) {
  const { query, organizationId, userId } = params;
  const result = await ManagedOauthClientModel.findPageByOrganization({
    organizationId,
    pagination: { limit: query.limit, offset: query.offset },
    search: query.search,
    capabilities: query.capability ? [query.capability] : undefined,
    providerApiKeyId: query.providerApiKeyId,
    grantType: query.grantType,
    applicableTo: query.applicableTo,
    labels: parseLabelsParam(query.labels),
    viewer: { userId: userId },
    access: await ResourcePermissionSubjectModel.resolveAccessFilter({
      userId,
      organizationId,
      relations: query.access,
      sharedWith: query.sharedWith,
      ownerIds: query.owner,
    }),
  });
  return result;
}

/** One OAuth client the caller may read, or 404. */
export async function getOauthClient(params: {
  id: string;
  organizationId: string;
  userId: string;
}) {
  const { organizationId, userId } = params;
  await requireOauthClientAccess({
    organizationId,
    userId,
    resource: "oauthClient",
    id: params.id,
    action: "read",
  });
  const oauthClient = await ManagedOauthClientModel.findById({
    id: params.id,
    organizationId,
  });
  if (!oauthClient) throw new ApiError(404, "OAuth client not found");
  return oauthClient;
}

/** Change an OAuth client the caller may update. Never its secret. */
export async function updateOauthClient(params: {
  id: string;
  body: z.infer<typeof UpdateOauthClientBodySchema>;
  organizationId: string;
  userId: string;
}) {
  const { body, organizationId, userId } = params;
  await requireOauthClientAccess({
    organizationId,
    userId,
    resource: "oauthClient",
    id: params.id,
    action: "update",
  });

  const existing = await ManagedOauthClientModel.findById({
    id: params.id,
    organizationId,
  });
  if (!existing) {
    throw new ApiError(404, "OAuth client not found");
  }
  if (body.grantType !== existing.grantType)
    throw new ApiError(400, "The sign-in mode cannot be changed");
  const rename = resolveResourceNameUpdate({
    rule: RESOURCE_NAME_RULES.oauthClient,
    name: body.name,
    storedName: existing.name,
  });
  if (rename.problem !== null) throw new ApiError(400, rename.problem);
  const checkName = async () =>
    rename.name === undefined
      ? undefined
      : assertOauthClientNameIsFree({
          organizationId,
          name: rename.name,
          editingId: existing.id,
        });
  const nameClaim = await checkName();
  // A URI the client already has may be sent back as it is.
  assertRedirectUrisUsable({
    redirectUris: body.redirectUris,
    alreadyStored: existing.redirectUris,
  });
  const config = UpdateOauthClientBodySchema.superRefine(
    validateOauthClientBody,
  ).safeParse({
    ...body,
    includeFutureProviders:
      body.includeFutureProviders ?? existing.includeFutureProviders,
    providerApiKeys:
      body.providerApiKeys ??
      existing.providerApiKeys.map(({ provider, providerApiKeyId }) => ({
        provider,
        providerApiKeyId,
      })),
    allowedGatewayIds: body.allowedGatewayIds ?? existing.allowedGatewayIds,
    redirectUris: body.redirectUris ?? existing.redirectUris,
  });
  if (!config.success)
    throw new ApiError(
      400,
      config.error.issues.map((issue) => issue.message).join("; "),
    );
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  if (body.includeFutureProviders && !existing.includeFutureProviders) {
    await ResourcePermissions.require({
      organizationId,
      userId,
      resource: "llmProviderApiKey",
      scope: "*",
      action: "use",
    });
  }
  // SPDX-SnippetEnd
  await validateGatewayConfig({
    organizationId,
    userId,
    scopes: body.scopes,
    ids: body.allowedGatewayIds ?? existing.allowedGatewayIds,
  });
  await validateLlmOauthClientConfig({
    organizationId,
    providerApiKeys:
      existing.grantType === "client_credentials"
        ? (body.providerApiKeys ?? existing.providerApiKeys)
        : [],
  });
  await credentialBilling.assertCanSetBillingTeam({
    organizationId,
    userId,
    teamId: body.billingTeamId,
    currentTeamId: existing.billingTeamId,
  });
  await credentialBilling.assertCanSetSpendCap({
    organizationId,
    userId,
    cap: body.spendCap,
    current: existing.spendCap,
  });
  await assertCanGrantModelPools({
    modelPoolIds: body.modelPoolIds,
    organizationId,
    userId,
  });
  await assertCanGrantAutoRouters({
    autoRouterIds: body.autoRouterIds,
    organizationId,
    userId,
  });
  const serviceAccountId = await validateOauthServiceAccountBinding({
    ...body,
    organizationId,
    userId,
  });
  const updated = await saveWithNameCheck({
    checked: nameClaim,
    recheck: checkName,
    write: (nameClaim) =>
      ManagedOauthClientModel.update({
        id: params.id,
        organizationId,
        name: rename.name,
        icon: body.icon,
        serviceAccountId,
        scopes: body.scopes,
        allowedGatewayIds: body.allowedGatewayIds,
        providerApiKeys: body.providerApiKeys,
        includeFutureProviders: body.includeFutureProviders,
        modelPoolIds: body.modelPoolIds,
        autoRouterIds: body.autoRouterIds,
        redirectUris: body.redirectUris,
        billingTeamId: body.billingTeamId,
        nameClaim,
      }),
    isNameViolation: isOauthClientNameViolation,
    taken: () => oauthClientNameTaken(rename.name ?? existing.name),
  });
  if (!updated) {
    throw new ApiError(404, "OAuth client not found");
  }
  await credentialBilling.applySpendCap({
    entityType: "llm_oauth_client",
    entityId: params.id,
    cap: body.spendCap,
  });
  const oauthClient =
    body.spendCap === undefined
      ? updated
      : ((await ManagedOauthClientModel.findById({
          id: params.id,
          organizationId,
        })) ?? updated);
  // Only touch labels when the caller sent them, so an update that omits
  // the field leaves existing labels alone.
  if (body.labels !== undefined) {
    await OauthClientLabelModel.syncLabels(params.id, body.labels);
    return {
      ...oauthClient,
      labels: await OauthClientLabelModel.getLabelsFor(params.id),
    };
  }
  return oauthClient;
}

/** Delete an OAuth client the caller may delete. */
export async function deleteOauthClient(params: {
  id: string;
  organizationId: string;
  userId: string;
}) {
  const { organizationId, userId } = params;
  await requireOauthClientAccess({
    organizationId,
    userId,
    resource: "oauthClient",
    id: params.id,
    action: "delete",
  });
  const success = await ManagedOauthClientModel.delete({
    id: params.id,
    organizationId,
  });
  if (!success) {
    throw new ApiError(404, "OAuth client not found");
  }
  return { success };
}
