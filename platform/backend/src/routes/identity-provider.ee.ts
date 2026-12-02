import { RouteId, redactIdentityProviderSecrets } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { jwtDecode } from "jwt-decode";
import { z } from "zod";
import { auth } from "@/auth/better-auth";
import config from "@/config";
import {
  CREDENTIAL_PROVIDER_ID,
  IDENTITY_PROVIDERS_API_PREFIX,
} from "@/constants";
import logger from "@/logging";
import AccountModel from "@/models/account";
import IdentityProviderModel from "@/models/identity-provider.ee";
import { resolveSessionExternalIdpToken } from "@/services/identity-providers/session-token";
import { isParseableTemplate } from "@/templating";
import {
  ApiError,
  constructResponseSchema,
  IdentityProviderLatestIdTokenClaimsSchema,
  InsertIdentityProviderSchema,
  PublicIdentityProviderSchema,
  RedactedIdentityProviderSchema,
  TeamSyncIdentityProviderOptionSchema,
  type UpdateIdentityProvider,
  UpdateIdentityProviderSchema,
} from "@/types";
import type { IdentityProvider } from "@/types/identity-provider";

const identityProviderRoutes: FastifyPluginAsyncZod = async (fastify) => {
  /**
   * Public endpoint for login page - returns only minimal provider info.
   * Does NOT expose any sensitive configuration data like client secrets.
   * Auth is skipped for this endpoint in middleware.
   */
  fastify.get(
    `${IDENTITY_PROVIDERS_API_PREFIX}/public`,
    {
      schema: {
        operationId: RouteId.GetPublicIdentityProviders,
        description:
          "Get public identity provider list for login page (no secrets exposed)",
        tags: ["Identity Providers"],
        response: constructResponseSchema(
          z.array(PublicIdentityProviderSchema),
        ),
      },
    },
    async (_request, reply) => {
      return reply.send(await IdentityProviderModel.findAllPublic());
    },
  );

  /**
   * Admin endpoint - returns provider config with every credential redacted.
   * Requires authentication and identityProvider:read permission.
   */
  fastify.get(
    IDENTITY_PROVIDERS_API_PREFIX,
    {
      schema: {
        operationId: RouteId.GetIdentityProviders,
        description:
          "Get all identity providers with configuration (admin only, secrets redacted)",
        tags: ["Identity Providers"],
        response: constructResponseSchema(
          z.array(RedactedIdentityProviderSchema),
        ),
      },
    },
    async ({ organizationId }, reply) => {
      const providers = await IdentityProviderModel.findAll(organizationId);
      return reply.send(providers.map(redactIdentityProviderSecrets));
    },
  );

  /**
   * Minimal provider projection for the team Team Sync section:
   * lets team admins pick a provider and see how group identifiers are
   * extracted without holding identityProvider:read. Exposes no provider
   * configuration or secrets (gated on team:read in the permission map).
   */
  fastify.get(
    `${IDENTITY_PROVIDERS_API_PREFIX}/team-sync-options`,
    {
      schema: {
        operationId: RouteId.GetIdentityProviderTeamSyncOptions,
        description:
          "Get identity providers as minimal team-sync options (id, name, and " +
          "groups extraction template) for linking external groups to teams",
        tags: ["Identity Providers"],
        response: constructResponseSchema(
          z.array(TeamSyncIdentityProviderOptionSchema),
        ),
      },
    },
    async ({ organizationId }, reply) => {
      const providers = await IdentityProviderModel.findAll(organizationId);
      return reply.send(
        providers.map((provider) => ({
          id: provider.id,
          providerId: provider.providerId,
          groupsExpression: provider.teamSyncConfig?.groupsExpression ?? null,
        })),
      );
    },
  );

  /**
   * Returns the IdP logout URL for the current user's identity provider.
   * Used during sign-out to also terminate the IdP session (RP-Initiated Logout).
   */
  fastify.get(
    `${IDENTITY_PROVIDERS_API_PREFIX}/idp-logout-url`,
    {
      schema: {
        operationId: RouteId.GetIdentityProviderIdpLogoutUrl,
        description:
          "Get the IdP logout URL for the current user's identity provider",
        tags: ["Identity Providers"],
        response: constructResponseSchema(
          z.object({ url: z.string().nullable() }),
        ),
      },
    },
    async ({ user }, reply) => {
      const url = await getIdpLogoutUrl(user.id);
      return reply.send({ url });
    },
  );

  fastify.get(
    `${IDENTITY_PROVIDERS_API_PREFIX}/:id/link-status`,
    {
      schema: {
        operationId: RouteId.GetIdentityProviderLinkStatus,
        description:
          "Get whether the current user has a usable token for this identity provider",
        tags: ["Identity Providers"],
        params: z.object({
          id: z.string(),
        }),
        response: constructResponseSchema(
          z.object({
            providerId: z.string(),
            connected: z.boolean(),
          }),
        ),
      },
    },
    async ({ params: { id }, organizationId, user }, reply) => {
      const provider = await IdentityProviderModel.findById(id, organizationId);
      if (!provider) {
        throw new ApiError(404, "Identity provider not found");
      }

      const token = await resolveSessionExternalIdpToken({
        identityProviderId: provider.id,
        userId: user.id,
      });

      return reply.send({
        providerId: provider.providerId,
        connected:
          token !== null &&
          isUsableEnterpriseSubjectToken({
            provider,
            rawToken: token.rawToken,
          }),
      });
    },
  );

  fastify.get(
    `${IDENTITY_PROVIDERS_API_PREFIX}/:id/latest-id-token-claims`,
    {
      schema: {
        operationId: RouteId.GetIdentityProviderLatestIdTokenClaims,
        description:
          "Get decoded claims from the current user's latest identity-provider tokens",
        tags: ["Identity Providers"],
        params: z.object({
          id: z.string(),
        }),
        response: constructResponseSchema(
          IdentityProviderLatestIdTokenClaimsSchema,
        ),
      },
    },
    async ({ params: { id }, organizationId, user }, reply) => {
      const provider = await IdentityProviderModel.findById(id, organizationId);
      if (!provider) {
        throw new ApiError(404, "Identity provider not found");
      }

      const account =
        await AccountModel.getLatestSsoAccountByUserIdAndProviderId(
          user.id,
          provider.providerId,
        );
      if (!account) {
        return reply.send({
          providerId: provider.providerId,
          claims: null,
          accessTokenClaims: null,
          accessTokenExpiresAt: null,
          updatedAt: null,
        });
      }

      return reply.send({
        providerId: provider.providerId,
        claims: decodeStoredTokenClaims({
          rawToken: account.idToken,
          tokenName: "id_token",
          providerId: provider.providerId,
          userId: user.id,
        }),
        accessTokenClaims: decodeStoredTokenClaims({
          rawToken: account.accessToken,
          tokenName: "access_token",
          providerId: provider.providerId,
          userId: user.id,
        }),
        accessTokenExpiresAt: account.accessTokenExpiresAt ?? null,
        updatedAt: account.updatedAt,
      });
    },
  );

  fastify.get(
    `${IDENTITY_PROVIDERS_API_PREFIX}/:id`,
    {
      schema: {
        operationId: RouteId.GetIdentityProvider,
        description: "Get identity provider by ID (secrets redacted)",
        tags: ["Identity Providers"],
        params: z.object({
          id: z.string(),
        }),
        response: constructResponseSchema(RedactedIdentityProviderSchema),
      },
    },
    async ({ params, organizationId }, reply) => {
      const provider = await IdentityProviderModel.findById(
        params.id,
        organizationId,
      );
      if (!provider) {
        throw new ApiError(404, "Identity provider not found");
      }
      return reply.send(redactIdentityProviderSecrets(provider));
    },
  );

  fastify.post(
    IDENTITY_PROVIDERS_API_PREFIX,
    {
      schema: {
        operationId: RouteId.CreateIdentityProvider,
        description: "Create a new identity provider (secrets redacted)",
        tags: ["Identity Providers"],
        body: InsertIdentityProviderSchema,
        response: constructResponseSchema(RedactedIdentityProviderSchema),
      },
    },
    async ({ body, organizationId, user, headers }, reply) => {
      assertTemplatesParse({ incoming: body, stored: null });
      const provider = await IdentityProviderModel.create(
        {
          ...body,
          userId: user.id,
        },
        organizationId,
        headers as HeadersInit,
        auth,
      );
      return reply.send(redactIdentityProviderSecrets(provider));
    },
  );

  fastify.put(
    `${IDENTITY_PROVIDERS_API_PREFIX}/:id`,
    {
      schema: {
        operationId: RouteId.UpdateIdentityProvider,
        description: "Update identity provider (secrets redacted)",
        tags: ["Identity Providers"],
        params: z.object({
          id: z.string(),
        }),
        body: UpdateIdentityProviderSchema,
        response: constructResponseSchema(RedactedIdentityProviderSchema),
      },
    },
    async ({ params: { id }, body, organizationId }, reply) => {
      if (body.roleMapping || body.teamSyncConfig) {
        const stored = await IdentityProviderModel.findById(id, organizationId);
        // A provider that does not exist is the first thing wrong with the
        // request; its templates are not judged.
        if (!stored) {
          throw new ApiError(404, "Identity provider not found");
        }
        assertTemplatesParse({ incoming: body, stored });
      }
      const provider = await IdentityProviderModel.update(
        id,
        body,
        organizationId,
      );
      if (!provider) {
        throw new ApiError(404, "Identity provider not found");
      }
      return reply.send(redactIdentityProviderSecrets(provider));
    },
  );

  fastify.delete(
    `${IDENTITY_PROVIDERS_API_PREFIX}/:id`,
    {
      schema: {
        operationId: RouteId.DeleteIdentityProvider,
        description: "Delete identity provider",
        tags: ["Identity Providers"],
        params: z.object({
          id: z.string(),
        }),
        response: constructResponseSchema(z.object({ success: z.boolean() })),
      },
    },
    async ({ params, organizationId }, reply) => {
      const success = await IdentityProviderModel.delete(
        params.id,
        organizationId,
      );
      if (!success) {
        throw new ApiError(404, "Identity provider not found");
      }
      return reply.send({ success: true });
    },
  );
};

export default identityProviderRoutes;

// === Internal helpers ===

/**
 * Refuses a role-mapping rule or a groups template that Handlebars cannot
 * parse: saved, it would silently never match. A template the provider
 * already stores may be sent back unchanged, so a provider saved before this
 * check stays editable; only a new or changed template has to parse.
 */
function assertTemplatesParse(params: {
  incoming: Pick<UpdateIdentityProvider, "roleMapping" | "teamSyncConfig">;
  stored: Pick<IdentityProvider, "roleMapping" | "teamSyncConfig"> | null;
}): void {
  const storedRules = new Set(
    (params.stored?.roleMapping?.rules ?? []).map((rule) => rule.expression),
  );
  for (const [index, rule] of (
    params.incoming.roleMapping?.rules ?? []
  ).entries()) {
    if (
      !storedRules.has(rule.expression) &&
      !isParseableTemplate(rule.expression)
    ) {
      throw new ApiError(
        400,
        `Role mapping rule ${index + 1} is not a valid Handlebars template.`,
      );
    }
  }

  const groupsExpression = params.incoming.teamSyncConfig?.groupsExpression;
  if (
    groupsExpression &&
    groupsExpression !== params.stored?.teamSyncConfig?.groupsExpression &&
    !isParseableTemplate(groupsExpression)
  ) {
    throw new ApiError(
      400,
      "The team sync groups template is not a valid Handlebars template.",
    );
  }
}

export async function getIdpLogoutUrl(userId: string): Promise<string | null> {
  // Find the user's SSO account (non-credential provider)
  const accounts = await AccountModel.getAllByUserId(userId);
  const ssoAccount = accounts.find(
    (a) => a.providerId !== CREDENTIAL_PROVIDER_ID,
  );
  if (!ssoAccount) {
    return null;
  }

  // Find the SSO provider configuration
  const idpProvider = await IdentityProviderModel.findByProviderId(
    ssoAccount.providerId,
  );
  if (!idpProvider?.oidcConfig?.discoveryEndpoint) {
    return null;
  }

  // Fetch the OIDC discovery document to get the end_session_endpoint
  let endSessionEndpoint: string | undefined;
  try {
    const response = await fetch(idpProvider.oidcConfig.discoveryEndpoint, {
      signal: AbortSignal.timeout(5000),
    });
    if (!response.ok) {
      logger.warn(
        {
          providerId: ssoAccount.providerId,
          status: response.status,
        },
        "Failed to fetch OIDC discovery document for IdP logout",
      );
      return null;
    }
    const discoveryDoc = (await response.json()) as Record<string, unknown>;
    endSessionEndpoint = discoveryDoc.end_session_endpoint as
      | string
      | undefined;
  } catch (error) {
    logger.warn(
      { err: error, providerId: ssoAccount.providerId },
      "Error fetching OIDC discovery document for IdP logout",
    );
    return null;
  }

  if (!endSessionEndpoint) {
    return null;
  }

  // Construct the logout URL with id_token_hint, client_id, and post_logout_redirect_uri
  const logoutUrl = new URL(endSessionEndpoint);
  if (ssoAccount.idToken) {
    logoutUrl.searchParams.set("id_token_hint", ssoAccount.idToken);
  }
  if (idpProvider.oidcConfig.clientId) {
    logoutUrl.searchParams.set("client_id", idpProvider.oidcConfig.clientId);
  }
  if (idpProvider.oidcConfig.enableRpInitiatedLogout !== false) {
    logoutUrl.searchParams.set(
      "post_logout_redirect_uri",
      `${config.frontendBaseUrl}/auth/sign-in`,
    );
  }
  return logoutUrl.toString();
}

// Audiences Entra uses for Microsoft Graph access tokens (public + national
// clouds). Graph tokens carry a proprietary nonce-transformed signature, so
// they can never pass signature validation as an Entra OBO assertion
// (AADSTS50013). Report such links as not connected so the install preflight
// sends the user back through the link flow with the provider's current
// scopes instead of letting the exchange fail.
const MICROSOFT_GRAPH_AUDIENCES = new Set([
  "00000003-0000-0000-c000-000000000000",
  "https://graph.microsoft.com",
  "https://graph.microsoft.us",
  "https://dod-graph.microsoft.us",
  "https://graph.microsoft.de",
  "https://microsoftgraph.chinacloudapi.cn",
]);

function isUsableEnterpriseSubjectToken(params: {
  provider: {
    oidcConfig?: {
      enterpriseManagedCredentials?: {
        exchangeStrategy?: string;
      };
    } | null;
  };
  rawToken: string;
}): boolean {
  const exchangeStrategy =
    params.provider.oidcConfig?.enterpriseManagedCredentials?.exchangeStrategy;
  if (exchangeStrategy !== "entra_obo") {
    return true;
  }

  let audiences: string[];
  try {
    const claims = jwtDecode<{ aud?: string | string[] }>(params.rawToken);
    audiences = Array.isArray(claims.aud)
      ? claims.aud
      : claims.aud
        ? [claims.aud]
        : [];
  } catch {
    // Not a decodable JWT — keep prior behavior and let the exchange surface
    // its own error rather than forcing a reconnect loop.
    return true;
  }

  return !audiences.some((audience) =>
    MICROSOFT_GRAPH_AUDIENCES.has(audience.replace(/\/$/, "")),
  );
}

function decodeStoredTokenClaims(params: {
  rawToken: string | null;
  tokenName: "access_token" | "id_token";
  providerId: string;
  userId: string;
}): Record<string, unknown> | null {
  if (!params.rawToken) {
    return null;
  }

  try {
    return jwtDecode<Record<string, unknown>>(params.rawToken);
  } catch (error) {
    logger.warn(
      {
        err: error,
        providerId: params.providerId,
        tokenName: params.tokenName,
        userId: params.userId,
      },
      "Failed to decode latest IdP token claims",
    );
    return null;
  }
}
