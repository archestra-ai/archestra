import type {
  IdentityProviderOidcConfig,
  IdpRoleMappingConfig,
} from "@archestra/shared";
import {
  hasSamlSignOnTarget,
  MEMBER_ROLE_NAME,
  preserveIdentityProviderSecrets,
  TimeInMs,
} from "@archestra/shared";
import type { SSOOptions } from "@better-auth/sso";
import { APIError } from "better-auth";
import { and, eq } from "drizzle-orm";
import { jwtDecode } from "jwt-decode";
import { z } from "zod";
import {
  cacheIdpGroups,
  extractGroupsFromClaims,
} from "@/auth/idp-team-sync-cache.ee";
import { isServiceAccountUserId } from "@/auth/service-account-user-id";
import { LRUCacheManager } from "@/cache-manager";
import db, { schema, withDbTransaction } from "@/database";
import logger from "@/logging";
import { registerProcessLocalCache } from "@/process-local-cache-registry";
import { evaluateRoleMappingTemplate } from "@/templating";
import type {
  IdentityProvider,
  InsertIdentityProvider,
  PublicIdentityProvider,
  UpdateIdentityProvider,
} from "@/types";
import { ApiError } from "@/types";
import { validateOutboundUrl } from "@/utils/outbound-url";
import AccountModel from "./account";
import MemberModel from "./member";
import OrganizationModel from "./organization";

interface RoleMappingContext {
  token?: Record<string, unknown>;
  provider: {
    id: string;
    providerId: string;
  };
}

interface RoleMappingResult {
  /** The resolved role (or null if strict mode and no match) */
  role: string | null;
  /** Whether a rule explicitly matched */
  matched: boolean;
  /** Error message if login should be denied (strict mode) */
  error?: string;
}

export type IdpGetRoleData = Parameters<
  NonNullable<NonNullable<SSOOptions["organizationProvisioning"]>["getRole"]>
>[0];

class IdentityProviderModel {
  /**
   * Process-local cache for {@link findAllPublic}. Backs the unauthenticated
   * SSO-provider list the login page fetches on every render, so without a
   * cache each login-page view costs a database query for a list that only
   * changes when an admin edits identity providers. Writes in this process
   * clear it immediately; other pods converge within the TTL.
   */
  private static readonly publicProvidersCache = registerProcessLocalCache(
    new LRUCacheManager<PublicIdentityProvider[]>({
      maxSize: 1,
      defaultTtl: TimeInMs.Minute,
    }),
  );

  /**
   * Evaluates role mapping rules against SSO user data using Handlebars templates.
   *
   * @example
   * // Map users with "admin" in their groups array to admin role
   * { expression: "{{#includes groups \"admin\"}}true{{/includes}}", role: "admin" }
   *
   * @example
   * // Map users with specific department
   * { expression: "{{#equals department \"Engineering\"}}true{{/equals}}", role: "member" }
   *
   * @example
   * // Map users with specific role in roles array
   * { expression: "{{#each roles}}{{#equals this \"archestra-admin\"}}true{{/equals}}{{/each}}", role: "admin" }
   */
  static evaluateRoleMapping(
    config: IdpRoleMappingConfig | undefined,
    context: RoleMappingContext,
    fallbackRole: string = MEMBER_ROLE_NAME,
  ): RoleMappingResult {
    // No rules configured - use default
    if (!config?.rules?.length) {
      return {
        role: config?.defaultRole || fallbackRole,
        matched: false,
      };
    }

    // Use ID token claims for role mapping
    const data = context.token || {};

    logger.debug(
      { providerId: context.provider.providerId, dataKeys: Object.keys(data) },
      "[evaluateRoleMapping] Evaluating role mapping rules against ID token claims",
    );

    // Evaluate rules in order, first match wins
    for (const rule of config.rules) {
      try {
        // Use Handlebars template evaluation
        const matches = evaluateRoleMappingTemplate(rule.expression, data);

        if (matches) {
          logger.info(
            {
              providerId: context.provider.providerId,
              expression: rule.expression,
              role: rule.role,
            },
            "[evaluateRoleMapping] Role mapping rule matched",
          );
          return {
            role: rule.role,
            matched: true,
          };
        }
      } catch (error) {
        logger.warn(
          {
            err: error,
            providerId: context.provider.providerId,
            expression: rule.expression,
          },
          "[evaluateRoleMapping] Error evaluating role mapping expression",
        );
        // Continue to next rule on error
      }
    }

    // No rules matched - check strict mode
    if (config.strictMode) {
      logger.warn(
        { providerId: context.provider.providerId },
        "[evaluateRoleMapping] Strict mode enabled and no rules matched - denying login",
      );
      return {
        role: null,
        matched: false,
        error:
          "Access denied: Your account does not match any role mapping rules configured for this identity provider.",
      };
    }

    // Use default role
    const resolvedRole = config.defaultRole || fallbackRole;
    logger.debug(
      { providerId: context.provider.providerId, role: resolvedRole },
      "[evaluateRoleMapping] No role mapping rules matched, using default",
    );

    return {
      role: resolvedRole,
      matched: false,
    };
  }

  /**
   * Dynamic role assignment based on identity provider role mapping configuration.
   * Uses Handlebars templates to evaluate user attributes from the IdP.
   *
   * Supports:
   * - Handlebars-based role mapping rules
   * - Strict mode: Deny login if no rules match
   * - Skip role sync: Only set role on first login
   *
   * @param data - SSO user data from the identity provider
   * @returns The resolved role ("member" | "admin" | custom role)
   * @throws APIError with FORBIDDEN if strict mode is enabled and no rules match
   */
  static async resolveSsoRole(data: IdpGetRoleData): Promise<string> {
    const { user, token, provider } = data;

    logger.debug(
      {
        providerId: provider?.providerId,
        userId: user?.id,
        userEmail: user?.email,
        hasToken: !!token,
        tokenKeys: token ? Object.keys(token) : [],
      },
      "[resolveSsoRole] Starting IdP role resolution",
    );

    // Better-auth passes the raw OAuth token response, not decoded JWT claims.
    // We need to decode the idToken to get claims like 'groups' for role mapping.
    const idTokenJwt = token?.idToken;
    let idTokenClaims: Record<string, unknown> | null = null;
    if (idTokenJwt) {
      try {
        idTokenClaims = jwtDecode<Record<string, unknown>>(idTokenJwt);
        logger.debug(
          {
            providerId: provider?.providerId,
            idTokenClaimKeys: Object.keys(idTokenClaims),
          },
          "[resolveSsoRole] Decoded idToken JWT claims",
        );
      } catch (decodeError) {
        logger.warn(
          { err: decodeError, providerId: provider?.providerId },
          "[resolveSsoRole] Failed to decode idToken JWT for role mapping",
        );
      }
    } else {
      logger.debug(
        { providerId: provider?.providerId },
        "[resolveSsoRole] No idToken JWT present in token response",
      );
    }

    // Captured outside the try so the terminal fallback below can still resolve
    // the organization's default role after an evaluation error.
    let idpOrganizationId: string | null = null;

    try {
      // Fetch the identity provider configuration to get role mapping rules
      logger.debug(
        { providerId: provider.providerId },
        "[resolveSsoRole] Fetching identity provider configuration",
      );
      const idpProvider = await IdentityProviderModel.findByProviderId(
        provider.providerId,
      );
      idpOrganizationId = idpProvider?.organizationId ?? null;

      logger.debug(
        {
          providerId: provider.providerId,
          idpProviderFound: !!idpProvider,
          hasRoleMapping: !!idpProvider?.roleMapping,
          roleMappingRuleCount: idpProvider?.roleMapping?.rules?.length ?? 0,
          teamSyncEnabled: idpProvider?.teamSyncConfig?.enabled !== false,
          organizationId: idpProvider?.organizationId,
        },
        "[resolveSsoRole] Identity provider configuration retrieved",
      );

      if (idpProvider?.roleMapping) {
        const roleMapping = idpProvider.roleMapping;

        // Handle skipRoleSync: If enabled and user already has a membership in this organization, keep their current role
        logger.debug(
          {
            providerId: provider.providerId,
            skipRoleSync: roleMapping.skipRoleSync,
            userId: user?.id,
            organizationId: idpProvider.organizationId,
          },
          "[resolveSsoRole] Checking skipRoleSync configuration",
        );

        if (roleMapping.skipRoleSync && user?.id) {
          const existingMember = idpProvider.organizationId
            ? await MemberModel.getByUserId(user.id, idpProvider.organizationId)
            : null;

          logger.debug(
            {
              providerId: provider.providerId,
              userId: user.id,
              existingMemberFound: !!existingMember,
              existingRole: existingMember?.role,
            },
            "[resolveSsoRole] Checked existing membership for skipRoleSync",
          );

          if (existingMember) {
            logger.info(
              {
                providerId: provider.providerId,
                userId: user.id,
                organizationId: idpProvider.organizationId,
                currentRole: existingMember.role,
              },
              "[resolveSsoRole] Skip role sync enabled - keeping existing role",
            );

            // Cache IdP groups for team sync before returning (even when skipping role sync)
            if (user.email && idpProvider.organizationId) {
              const tokenClaims =
                idTokenClaims || (token as Record<string, unknown>) || {};
              const groups = extractGroupsFromClaims(
                tokenClaims,
                idpProvider.teamSyncConfig,
              );
              logger.info(
                {
                  providerId: provider.providerId,
                  email: user.email,
                  groupCount: groups.length,
                  claimKeys: Object.keys(tokenClaims),
                },
                "[resolveSsoRole] SSO group claims extracted during role resolution",
              );
              if (groups.length > 0) {
                await cacheIdpGroups(
                  provider.providerId,
                  user.email,
                  idpProvider.organizationId,
                  groups,
                );
                logger.debug(
                  {
                    providerId: provider.providerId,
                    email: user.email,
                    groupCount: groups.length,
                  },
                  "[resolveSsoRole] Cached IdP groups for team sync in skipRoleSync path",
                );
              }
            }

            return existingMember.role;
          }
        }

        // Evaluate role mapping rules using ID token claims
        const tokenClaims =
          idTokenClaims || (token as Record<string, unknown>) || {};

        logger.debug(
          {
            providerId: provider.providerId,
            tokenClaimsKeys: Object.keys(tokenClaims),
            roleMappingRuleCount: roleMapping.rules?.length ?? 0,
          },
          "[resolveSsoRole] Evaluating role mapping rules with token claims",
        );

        const result = IdentityProviderModel.evaluateRoleMapping(
          roleMapping,
          {
            token: tokenClaims,
            provider: {
              id: provider.providerId,
              providerId: provider.providerId,
            },
          },
          await IdentityProviderModel.resolveDefaultRole(
            idpProvider.organizationId,
          ),
        );

        logger.debug(
          {
            providerId: provider.providerId,
            result,
          },
          "[resolveSsoRole] Role mapping evaluation completed",
        );

        // Handle strict mode: Deny login if no rules matched
        if (result.error) {
          logger.warn(
            {
              providerId: provider.providerId,
              email: user?.email,
            },
            "[resolveSsoRole] IdP login denied due to strict mode",
          );
          throw new APIError("FORBIDDEN", {
            message: result.error,
          });
        }

        logger.info(
          {
            providerId: provider.providerId,
            assignedRole: result.role,
            matched: result.matched,
          },
          "[resolveSsoRole] IdP role mapping evaluated",
        );

        // Cache IdP groups for team sync (if user email is available)
        if (user?.email && idpProvider.organizationId) {
          const groups = extractGroupsFromClaims(
            tokenClaims,
            idpProvider.teamSyncConfig,
          );
          logger.info(
            {
              providerId: provider.providerId,
              email: user.email,
              groupCount: groups.length,
              claimKeys: Object.keys(tokenClaims),
            },
            "[resolveSsoRole] SSO group claims extracted during role resolution",
          );
          if (groups.length > 0) {
            await cacheIdpGroups(
              provider.providerId,
              user.email,
              idpProvider.organizationId,
              groups,
            );
          }
        }

        return result.role as string;
      }

      // If no role mapping is configured but we still have groups, cache them for team sync
      if (idpProvider?.organizationId && user?.email) {
        const tokenClaimsForCache =
          idTokenClaims || (token as Record<string, unknown>) || {};
        const groups = extractGroupsFromClaims(
          tokenClaimsForCache,
          idpProvider.teamSyncConfig,
        );
        logger.info(
          {
            providerId: provider.providerId,
            email: user.email,
            groupCount: groups.length,
            claimKeys: Object.keys(tokenClaimsForCache),
          },
          "[resolveSsoRole] SSO group claims extracted during role resolution",
        );
        if (groups.length > 0) {
          await cacheIdpGroups(
            provider.providerId,
            user.email,
            idpProvider.organizationId,
            groups,
          );
          logger.debug(
            {
              providerId: provider.providerId,
              email: user.email,
              groupCount: groups.length,
            },
            "[resolveSsoRole] Cached IdP groups for team sync with no role mapping configured",
          );
        }
      }
    } catch (error) {
      // Re-throw APIError (for strict mode)
      if (error instanceof APIError) {
        logger.debug(
          {
            providerId: provider?.providerId,
            errorMessage: error.message,
          },
          "[resolveSsoRole] Re-throwing APIError for strict mode denial",
        );
        throw error;
      }
      logger.error(
        { err: error, providerId: provider?.providerId },
        "[resolveSsoRole] Error evaluating IdP role mapping",
      );
    }

    // Fallback to default role when no role mapping is configured
    const fallbackRole =
      await IdentityProviderModel.resolveDefaultRole(idpOrganizationId);
    logger.debug(
      {
        providerId: provider?.providerId,
        fallbackRole,
      },
      "[resolveSsoRole] Using fallback role because no mapping was configured or evaluation failed",
    );
    return fallbackRole;
  }

  /**
   * Find all identity providers with minimal public info only.
   * Use this for public/unauthenticated endpoints (e.g., login page SSO buttons).
   * Does NOT expose any sensitive configuration data.
   */
  static async findAllPublic(): Promise<PublicIdentityProvider[]> {
    const cached = IdentityProviderModel.publicProvidersCache.get(
      PUBLIC_PROVIDERS_CACHE_KEY,
    );
    if (cached) {
      return cached;
    }

    const idpProviders = await db
      .select({
        id: schema.identityProvidersTable.id,
        providerId: schema.identityProvidersTable.providerId,
      })
      .from(schema.identityProvidersTable)
      .where(eq(schema.identityProvidersTable.ssoLoginEnabled, true));

    IdentityProviderModel.publicProvidersCache.set(
      PUBLIC_PROVIDERS_CACHE_KEY,
      idpProviders,
    );
    return idpProviders;
  }

  /**
   * Find all identity providers with full configuration including secrets.
   * Use this only for authenticated admin endpoints.
   * Filters by organizationId to enforce multi-tenant isolation.
   */
  static async findAll(organizationId: string): Promise<IdentityProvider[]> {
    const idpProviders = await db
      .select()
      .from(schema.identityProvidersTable)
      .where(eq(schema.identityProvidersTable.organizationId, organizationId));

    return idpProviders.map((provider) => ({
      ...provider,
      oidcConfig: provider.oidcConfig
        ? JSON.parse(provider.oidcConfig as unknown as string)
        : undefined,
      samlConfig: provider.samlConfig
        ? JSON.parse(provider.samlConfig as unknown as string)
        : undefined,
      roleMapping: provider.roleMapping
        ? JSON.parse(provider.roleMapping as unknown as string)
        : undefined,
      teamSyncConfig: provider.teamSyncConfig
        ? JSON.parse(provider.teamSyncConfig as unknown as string)
        : undefined,
    }));
  }

  static async findById(
    id: string,
    organizationId: string,
  ): Promise<IdentityProvider | null> {
    const [idpProvider] = await db
      .select()
      .from(schema.identityProvidersTable)
      .where(
        and(
          eq(schema.identityProvidersTable.id, id),
          eq(schema.identityProvidersTable.organizationId, organizationId),
        ),
      );

    if (!idpProvider) {
      return null;
    }

    return {
      ...idpProvider,
      oidcConfig: idpProvider.oidcConfig
        ? JSON.parse(idpProvider.oidcConfig as unknown as string)
        : undefined,
      samlConfig: idpProvider.samlConfig
        ? JSON.parse(idpProvider.samlConfig as unknown as string)
        : undefined,
      roleMapping: idpProvider.roleMapping
        ? JSON.parse(idpProvider.roleMapping as unknown as string)
        : undefined,
      teamSyncConfig: idpProvider.teamSyncConfig
        ? JSON.parse(idpProvider.teamSyncConfig as unknown as string)
        : undefined,
    };
  }

  /**
   * Find identity provider by providerId (the user-facing unique identifier).
   * Used by role mapping during SSO authentication.
   */
  static async findByProviderId(
    providerId: string,
  ): Promise<IdentityProvider | null> {
    const [idpProvider] = await db
      .select()
      .from(schema.identityProvidersTable)
      .where(eq(schema.identityProvidersTable.providerId, providerId));

    if (!idpProvider) {
      return null;
    }

    return {
      ...idpProvider,
      oidcConfig: idpProvider.oidcConfig
        ? JSON.parse(idpProvider.oidcConfig as unknown as string)
        : undefined,
      samlConfig: idpProvider.samlConfig
        ? JSON.parse(idpProvider.samlConfig as unknown as string)
        : undefined,
      roleMapping: idpProvider.roleMapping
        ? JSON.parse(idpProvider.roleMapping as unknown as string)
        : undefined,
      teamSyncConfig: idpProvider.teamSyncConfig
        ? JSON.parse(idpProvider.teamSyncConfig as unknown as string)
        : undefined,
    };
  }

  static async create(
    data: Omit<InsertIdentityProvider, "id">,
    organizationId: string,
    headers: HeadersInit,
    auth: SsoProviderRegistrar,
  ): Promise<IdentityProvider> {
    assertSamlSignOnTarget(data.samlConfig);
    const { betterAuthRegistrationData, body } =
      await buildSsoProviderRegistration(data, organizationId);

    /**
     * Better Auth's registration endpoint needs a Better Auth session for a
     * user who is an owner or admin member of the organization. A
     * service-account caller (for example Terraform or Crossplane signed in
     * through workload identity) has neither: its bearer token is not an API
     * key, so the api-key hook rejects it with "Invalid API key", and its
     * synthetic user id has no `users` or `member` row. The route already
     * checked the caller's `identityProvider:create` permission, so write the
     * row here instead, after the checks Better Auth would have made.
     */
    if (data.userId && isServiceAccountUserId(data.userId)) {
      await insertSsoProviderForServiceAccount(body);
    } else {
      try {
        await auth.api.registerSSOProvider({
          body,
          headers: new Headers(headers),
        });
      } catch (error) {
        if (
          error instanceof APIError &&
          error.body?.message ===
            "SSO provider with this providerId already exists"
        ) {
          throw duplicateProviderId();
        }
        throw error;
      }
    }

    // Better Auth automatically creates the database record, so we need to find it
    // The provider ID should be unique, so we can find by providerId and organizationId
    const createdProvider = await db
      .select()
      .from(schema.identityProvidersTable)
      .where(
        and(
          eq(schema.identityProvidersTable.providerId, data.providerId),
          eq(schema.identityProvidersTable.organizationId, organizationId),
        ),
      );

    const [provider] = createdProvider;
    if (!provider) {
      throw new Error("Failed to create identity provider");
    }

    /**
     * Better Auth trusts an SSO provider for implicit account linking only
     * when its configured domain is verified and matches the returned email.
     * Archestra administrators explicitly configure these allowed domains, so
     * mark the provider domain as verified without Better Auth's DNS flow.
     */
    // Also store roleMapping and teamSyncConfig if provided (Better Auth doesn't handle these fields)
    // Note: These are stored as JSON text but typed as objects in Drizzle schema
    const oidcConfigJson = serializeConfigValue(
      betterAuthRegistrationData.oidcConfig,
    );
    const samlConfigJson = serializeConfigValue(data.samlConfig);
    const roleMappingJson = serializeConfigValue(data.roleMapping);
    const teamSyncConfigJson = serializeConfigValue(data.teamSyncConfig);
    const [updatedProvider] = await db
      .update(schema.identityProvidersTable)
      .set({
        domain: data.domain,
        domainVerified: true,
        ssoLoginEnabled: data.ssoLoginEnabled ?? true,
        ...(oidcConfigJson !== undefined && {
          oidcConfig: oidcConfigJson as unknown as typeof data.oidcConfig,
        }),
        ...(samlConfigJson !== undefined && {
          samlConfig: samlConfigJson as unknown as typeof data.samlConfig,
        }),
        ...(roleMappingJson !== undefined && {
          roleMapping: roleMappingJson as unknown as typeof data.roleMapping,
        }),
        ...(teamSyncConfigJson !== undefined && {
          teamSyncConfig:
            teamSyncConfigJson as unknown as typeof data.teamSyncConfig,
        }),
      })
      .where(eq(schema.identityProvidersTable.id, provider.id))
      .returning();

    if (!updatedProvider) {
      throw new Error("Failed to update identity provider after creation");
    }

    IdentityProviderModel.publicProvidersCache.clear();

    return {
      ...updatedProvider,
      domainVerified: true,
      oidcConfig: updatedProvider.oidcConfig
        ? JSON.parse(updatedProvider.oidcConfig as unknown as string)
        : undefined,
      samlConfig: updatedProvider.samlConfig
        ? JSON.parse(updatedProvider.samlConfig as unknown as string)
        : undefined,
      roleMapping: updatedProvider.roleMapping
        ? JSON.parse(updatedProvider.roleMapping as unknown as string)
        : undefined,
      teamSyncConfig: updatedProvider.teamSyncConfig
        ? JSON.parse(updatedProvider.teamSyncConfig as unknown as string)
        : undefined,
    };
  }

  static async update(
    id: string,
    data: Partial<UpdateIdentityProvider>,
    organizationId: string,
  ): Promise<IdentityProvider | null> {
    // First check if the provider exists
    const existingProvider = await IdentityProviderModel.findById(
      id,
      organizationId,
    );
    if (!existingProvider) {
      return null;
    }

    /**
     * The CRUD API redacts credentials on read, so an edit that only renames a
     * provider comes back with blank secrets. Both config blobs are written
     * whole, so taking that literally would wipe `clientSecret` (and the SAML
     * private keys) and break SSO on an unrelated change. Restore any secret
     * the caller left blank from the row we just loaded before serializing.
     *
     * This sits in the model rather than the route on purpose: `update` is the
     * only writer of these columns and already holds the existing row, so
     * guarding here means no future caller can blank a credential by accident.
     */
    const { oidcConfig, samlConfig, roleMapping, teamSyncConfig, ...restData } =
      preserveIdentityProviderSecrets({
        incoming: data,
        existing: existingProvider,
      });
    assertSamlSignOnTarget(samlConfig, existingProvider.samlConfig?.entryPoint);
    const oidcConfigJson = serializeConfigValue(oidcConfig);
    const samlConfigJson = serializeConfigValue(samlConfig);
    const roleMappingJson = serializeConfigValue(roleMapping);
    const teamSyncConfigJson = serializeConfigValue(teamSyncConfig);
    const nextDomain = restData.domain ?? existingProvider.domain;

    // Update in database
    // Keep administrator-configured domains trusted for implicit account linking.
    const [updatedProvider] = await db
      .update(schema.identityProvidersTable)
      .set({
        ...restData,
        domain: nextDomain,
        domainVerified: true,
        // These columns are `text` typed as their parsed config, so the
        // serialized JSON is cast to the column type rather than to the
        // (redaction-tolerant) request type the payload was destructured from.
        ...(oidcConfigJson !== undefined && {
          oidcConfig:
            oidcConfigJson as unknown as StoredIdentityProviderConfigs["oidcConfig"],
        }),
        ...(samlConfigJson !== undefined && {
          samlConfig:
            samlConfigJson as unknown as StoredIdentityProviderConfigs["samlConfig"],
        }),
        ...(roleMappingJson !== undefined && {
          roleMapping: roleMappingJson as unknown as typeof roleMapping,
        }),
        ...(teamSyncConfigJson !== undefined && {
          teamSyncConfig:
            teamSyncConfigJson as unknown as typeof teamSyncConfig,
        }),
      })
      .where(
        and(
          eq(schema.identityProvidersTable.id, id),
          eq(schema.identityProvidersTable.organizationId, organizationId),
        ),
      )
      .returning();

    if (!updatedProvider) return null;

    IdentityProviderModel.publicProvidersCache.clear();

    return {
      ...updatedProvider,
      oidcConfig: updatedProvider.oidcConfig
        ? JSON.parse(updatedProvider.oidcConfig as unknown as string)
        : undefined,
      samlConfig: updatedProvider.samlConfig
        ? JSON.parse(updatedProvider.samlConfig as unknown as string)
        : undefined,
      roleMapping: updatedProvider.roleMapping
        ? JSON.parse(updatedProvider.roleMapping as unknown as string)
        : undefined,
      teamSyncConfig: updatedProvider.teamSyncConfig
        ? JSON.parse(updatedProvider.teamSyncConfig as unknown as string)
        : undefined,
    };
  }

  static async delete(id: string, organizationId: string): Promise<boolean> {
    // First check if the provider exists
    const existingProvider = await IdentityProviderModel.findById(
      id,
      organizationId,
    );
    if (!existingProvider) {
      return false;
    }

    // Wrap deletions in a transaction to ensure atomicity
    await withDbTransaction(async (tx) => {
      /**
       * Clean up associated SSO accounts to prevent orphaned records
       * This is important because orphaned accounts can cause issues with future IdP logins
       * (e.g., the syncSsoRole/syncSsoTeams functions might pick up the wrong account)
       */
      const deletedAccounts = await AccountModel.deleteByProviderId(
        existingProvider.providerId,
        tx,
      );
      if (deletedAccounts > 0) {
        logger.info(
          { providerId: existingProvider.providerId, deletedAccounts },
          "Cleaned up SSO accounts for deleted identity provider",
        );
      }

      // Delete from database
      const deleted = await tx
        .delete(schema.identityProvidersTable)
        .where(
          and(
            eq(schema.identityProvidersTable.id, id),
            eq(schema.identityProvidersTable.organizationId, organizationId),
          ),
        )
        .returning({ id: schema.identityProvidersTable.id });

      if (deleted.length === 0) {
        // Rollback if provider wasn't deleted (though it existed in check above)
        throw new Error("Failed to delete identity provider");
      }
    });

    IdentityProviderModel.publicProvidersCache.clear();

    return true;
  }

  /**
   * Sets domainVerified flag directly (TEST ONLY)
   * Used to verify that updating a provider restores the trusted state for
   * its administrator-configured allowed domains.
   */
  static async setDomainVerifiedForTesting(
    id: string,
    domainVerified: boolean,
  ): Promise<void> {
    logger.debug(
      { id, domainVerified },
      "IdentityProviderModel.setDomainVerifiedForTesting: setting domainVerified",
    );
    await db
      .update(schema.identityProvidersTable)
      .set({ domainVerified })
      .where(eq(schema.identityProvidersTable.id, id));
    logger.debug(
      { id, domainVerified },
      "IdentityProviderModel.setDomainVerifiedForTesting: completed",
    );
  }

  static async findByIdForAudit(
    id: string,
    organizationId: string,
  ): Promise<Record<string, unknown> | null> {
    const [row] = await db
      .select()
      .from(schema.identityProvidersTable)
      .where(
        and(
          eq(schema.identityProvidersTable.id, id),
          eq(schema.identityProvidersTable.organizationId, organizationId),
        ),
      )
      .limit(1);

    if (!row) return null;

    // REDACTED: oidcConfig (clientSecret), samlConfig (x509Certificate/privateKey),
    // roleMapping, and teamSyncConfig are omitted — they contain credentials and secrets.
    return {
      id: row.id,
      organizationId: row.organizationId ?? null,
      issuer: row.issuer,
      providerId: row.providerId,
      domain: row.domain,
      domainVerified: row.domainVerified ?? null,
      ssoLoginEnabled: row.ssoLoginEnabled,
    };
  }

  /**
   * Terminal fallback role for a first-time SSO login: the organization's
   * configured default role for new users, which itself falls back to
   * "member". This keeps SSO in step with the other provisioning paths —
   * invitation acceptance and ChatOps auto-provisioning both already honour
   * the org setting.
   *
   * Only reached when the IdP has no role mapping at all, or its rules
   * produced no match and it defines no `defaultRole` of its own; an explicit
   * per-IdP default still wins over the org-wide one.
   *
   * Never throws: a failure to read the setting degrades to "member" rather
   * than blocking the login.
   */
  private static async resolveDefaultRole(
    organizationId: string | null,
  ): Promise<string> {
    if (!organizationId) {
      return MEMBER_ROLE_NAME;
    }

    try {
      return await OrganizationModel.getDefaultMemberRole(organizationId);
    } catch (error) {
      logger.error(
        { err: error, organizationId },
        "[resolveSsoRole] Failed to read the organization default role, falling back to the member role",
      );
      return MEMBER_ROLE_NAME;
    }
  }
}

export default IdentityProviderModel;

const OIDC_DISCOVERY_TIMEOUT_MS = 10_000;
const SSO_REGISTRATION_PLACEHOLDER_DOMAIN = "sso-placeholder.example.com";
const PUBLIC_PROVIDERS_CACHE_KEY = "public-providers";

function serializeConfigValue(
  value: string | object | null | undefined,
): string | null | undefined {
  if (value === undefined) {
    return undefined;
  }

  if (typeof value === "string" || value === null) {
    return value;
  }

  return JSON.stringify(value);
}

function duplicateProviderId(): ApiError {
  return new ApiError(
    422,
    "An identity provider with this provider ID already exists.",
    "idp_duplicate_provider_id",
  );
}

function assertSamlSignOnTarget(
  config: Parameters<typeof hasSamlSignOnTarget>[0] | null | undefined,
  storedEntryPoint?: string,
): void {
  if (!config || (config.entryPoint && config.entryPoint === storedEntryPoint))
    return;
  if (!hasSamlSignOnTarget(config)) {
    throw new ApiError(
      400,
      "Enter an HTTP or HTTPS SSO entry point URL, or supply the IdP metadata.",
    );
  }
}

/**
 * The registration Better Auth gets for a new SSO provider, and the data it is
 * built from: JSON configs parsed, OIDC mapping defaults filled in, discovery
 * hydrated, and a blank discovery endpoint dropped.
 */
async function buildSsoProviderRegistration(
  data: Omit<InsertIdentityProvider, "id">,
  organizationId: string,
) {
  // Parse JSON configs if they exist
  const parsedData = {
    providerId: data.providerId,
    issuer: data.issuer,
    domain: data.domain || SSO_REGISTRATION_PLACEHOLDER_DOMAIN,
    ssoLoginEnabled: data.ssoLoginEnabled ?? true,
    organizationId,
    ...(data.oidcConfig && {
      oidcConfig:
        typeof data.oidcConfig === "string"
          ? JSON.parse(data.oidcConfig)
          : data.oidcConfig,
    }),
    ...(data.samlConfig && {
      samlConfig:
        typeof data.samlConfig === "string"
          ? JSON.parse(data.samlConfig)
          : data.samlConfig,
    }),
  };

  // Ensure required mapping fields for OIDC
  if (parsedData.oidcConfig?.mapping) {
    parsedData.oidcConfig.mapping = {
      id: parsedData.oidcConfig.mapping.id || "sub",
      email: parsedData.oidcConfig.mapping.email || "email",
      name: parsedData.oidcConfig.mapping.name || "name",
      ...parsedData.oidcConfig.mapping,
    };
  }

  const registrationData = await hydrateOidcConfigForRegistration(parsedData);
  const { ssoLoginEnabled: _ssoLoginEnabled, ...betterAuthRegistrationData } =
    registrationData;

  return {
    betterAuthRegistrationData,
    body: {
      ...betterAuthRegistrationData,
      ...(betterAuthRegistrationData.oidcConfig && {
        oidcConfig: withoutBlankDiscoveryEndpoint(
          betterAuthRegistrationData.oidcConfig,
        ),
      }),
    },
  };
}

/**
 * Provider ids Better Auth refuses for an SSO provider: its built-in account
 * providers. Archestra configures no social or trusted providers, so these are
 * the only reserved ids.
 */
const RESERVED_SSO_PROVIDER_IDS = new Set([
  "credential",
  "email-otp",
  "magic-link",
  "phone-number",
  "anonymous",
  "siwe",
]);

/**
 * Inserts the SSO provider row Better Auth's `registerSSOProvider` would have
 * created, for a caller that cannot hold a Better Auth session. It makes the
 * same checks on the fields Better Auth stores (issuer, provider id, SAML entry
 * point); `create` then writes every config column itself, as it does after a
 * Better Auth registration. The owner stays empty because a service account has
 * no `users` row for the foreign key.
 */
async function insertSsoProviderForServiceAccount(
  body: SsoProviderRegistrationBody,
): Promise<void> {
  if (!z.url().safeParse(body.issuer).success) {
    throw new ApiError(400, "Invalid issuer. Must be a valid URL");
  }
  if (RESERVED_SSO_PROVIDER_IDS.has(body.providerId)) {
    throw new ApiError(
      422,
      "This providerId is reserved and cannot be used for an SSO provider",
    );
  }

  const [existing] = await db
    .select({ id: schema.identityProvidersTable.id })
    .from(schema.identityProvidersTable)
    .where(eq(schema.identityProvidersTable.providerId, body.providerId));
  if (existing) {
    throw duplicateProviderId();
  }

  await db.insert(schema.identityProvidersTable).values({
    id: crypto.randomUUID(),
    providerId: body.providerId,
    issuer: body.issuer,
    domain: body.domain,
    domainVerified: false,
    organizationId: body.organizationId,
    userId: null,
  });
}

async function hydrateOidcConfigForRegistration<
  T extends {
    providerId: string;
    issuer: string;
    domain: string;
    oidcConfig?: IdentityProviderOidcConfig;
    samlConfig?: InsertIdentityProvider["samlConfig"];
  },
>(data: T): Promise<T> {
  if (!data.oidcConfig || data.samlConfig) {
    return data;
  }

  const hydratedOidcConfig = await discoverOidcConfig({
    ...data.oidcConfig,
    issuer: data.issuer,
  });

  logger.info(
    {
      providerId: data.providerId,
      issuer: data.issuer,
      discoveryEndpoint: hydratedOidcConfig.discoveryEndpoint,
    },
    "Hydrated OIDC configuration before Better Auth registration",
  );

  return {
    ...data,
    oidcConfig: hydratedOidcConfig,
  };
}

/**
 * Drops a blank `discoveryEndpoint` from the config handed to Better Auth.
 *
 * Better Auth validates every OIDC endpoint on the registration body with
 * `z.url()`, so it rejects an empty string outright rather than reading it as
 * "not configured". A provider that skips discovery legitimately has none —
 * GitHub publishes no OpenID discovery document, so its preset sets
 * `skipDiscovery` and points the authorization/token/userinfo endpoints at
 * GitHub's OAuth URLs directly — and would otherwise fail registration with
 * "Invalid URL".
 *
 * Only the outbound body is trimmed. The stored config keeps the empty string,
 * which is the shape both the API schema and the admin form expect.
 */
function withoutBlankDiscoveryEndpoint<
  T extends { discoveryEndpoint?: string },
>(oidcConfig: T): T | Omit<T, "discoveryEndpoint"> {
  if (oidcConfig.discoveryEndpoint) {
    return oidcConfig;
  }

  const { discoveryEndpoint: _discoveryEndpoint, ...rest } = oidcConfig;
  return rest;
}

async function discoverOidcConfig(
  oidcConfig: IdentityProviderOidcConfig,
): Promise<IdentityProviderOidcConfig> {
  if (oidcConfig.skipDiscovery) {
    return oidcConfig;
  }

  const discoveryEndpoint =
    oidcConfig.discoveryEndpoint ||
    `${normalizeIssuer(oidcConfig.issuer)}/.well-known/openid-configuration`;
  assertValidOidcDiscoveryEndpoint(discoveryEndpoint);

  try {
    const response = await fetch(discoveryEndpoint, {
      headers: {
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(OIDC_DISCOVERY_TIMEOUT_MS),
    });
    if (!response.ok) {
      logger.error(
        { discoveryEndpoint, status: response.status },
        "OIDC discovery fetch failed during IdP registration",
      );
      throw new ApiError(
        400,
        `Could not load the sign-in settings for issuer "${oidcConfig.issuer}" (HTTP ${response.status}). Check the issuer and discovery endpoint.`,
        "idp_discovery_unavailable",
      );
    }

    const discoveryDocument = (await response.json()) as Partial<OidcDiscovery>;
    const validationError = getOidcDiscoveryValidationError(
      discoveryDocument,
      oidcConfig.issuer,
    );
    if (validationError) {
      logger.error(
        {
          discoveryEndpoint,
          issuer: oidcConfig.issuer,
          validationError,
        },
        "OIDC discovery document was incomplete or issuer mismatched during IdP registration",
      );
      throw new ApiError(400, validationError);
    }

    const discoveredIssuer = discoveryDocument.issuer as string;

    return {
      ...oidcConfig,
      issuer: oidcConfig.issuer.trim() || discoveredIssuer,
      skipDiscovery: true,
      /**
       * Record where the document was actually fetched from. Callers may leave
       * this blank and let it be derived from the issuer, and the derived URL is
       * the one that answered — persisting it keeps RP-initiated logout (which
       * re-reads the document for `end_session_endpoint`) working, and keeps a
       * blank string out of the Better Auth registration body.
       */
      discoveryEndpoint,
      authorizationEndpoint: discoveryDocument.authorization_endpoint,
      tokenEndpoint: discoveryDocument.token_endpoint,
      jwksEndpoint: discoveryDocument.jwks_uri,
      /**
       * Entra On-Behalf-Of signs in with the app's own API scope, so the
       * access token is not one Graph's userinfo endpoint accepts: sign-in
       * reads the ID token instead, unless a userinfo endpoint was set.
       */
      userInfoEndpoint:
        oidcConfig.enterpriseManagedCredentials?.exchangeStrategy ===
        "entra_obo"
          ? oidcConfig.userInfoEndpoint
          : (discoveryDocument.userinfo_endpoint ??
            oidcConfig.userInfoEndpoint),
      tokenEndpointAuthentication:
        oidcConfig.tokenEndpointAuthentication ||
        selectTokenEndpointAuthentication(
          discoveryDocument.token_endpoint_auth_methods_supported,
        ),
    };
  } catch (error) {
    if (error instanceof ApiError) {
      throw error;
    }

    logger.error(
      {
        discoveryEndpoint,
        error: error instanceof Error ? error.message : String(error),
      },
      "OIDC discovery request failed during IdP registration",
    );
    throw new ApiError(
      400,
      `Could not load the sign-in settings for issuer "${oidcConfig.issuer}". Check the issuer and discovery endpoint.`,
      "idp_discovery_unavailable",
    );
  }
}

function getOidcDiscoveryValidationError(
  document: Partial<OidcDiscovery>,
  configuredIssuer: string,
): string | null {
  if (
    typeof document.issuer !== "string" ||
    typeof document.authorization_endpoint !== "string" ||
    typeof document.token_endpoint !== "string" ||
    typeof document.jwks_uri !== "string"
  ) {
    return "OIDC discovery document is missing one or more required endpoints.";
  }

  if (
    configuredIssuer.trim().length > 0 &&
    normalizeIssuer(document.issuer) !== normalizeIssuer(configuredIssuer)
  ) {
    return `OIDC discovery issuer "${document.issuer}" did not match configured issuer "${configuredIssuer}".`;
  }

  return null;
}

function normalizeIssuer(issuer: string): string {
  return issuer.replace(/\/$/, "");
}

function selectTokenEndpointAuthentication(
  methods: string[] | undefined,
): IdentityProviderOidcConfig["tokenEndpointAuthentication"] | undefined {
  if (!methods?.length) {
    return undefined;
  }

  if (methods.includes("client_secret_basic")) {
    return "client_secret_basic";
  }

  if (methods.includes("client_secret_post")) {
    return "client_secret_post";
  }

  return undefined;
}

function assertValidOidcDiscoveryEndpoint(discoveryEndpoint: string): void {
  const validated = validateOutboundUrl(discoveryEndpoint);
  if (validated.ok) {
    return;
  }

  switch (validated.reason) {
    case "not_a_url":
      throw new ApiError(
        400,
        `OIDC discovery endpoint "${discoveryEndpoint}" is not a valid URL.`,
      );
    case "scheme_not_https":
      throw new ApiError(400, "OIDC discovery endpoint must use HTTPS.");
    case "private_or_loopback_host":
      throw new ApiError(400, `OIDC discovery endpoint host is not allowed.`);
  }
}

interface OidcDiscovery {
  issuer: string;
  authorization_endpoint: string;
  token_endpoint: string;
  jwks_uri: string;
  userinfo_endpoint?: string;
  token_endpoint_auth_methods_supported?: string[];
}

/** Column types for the two JSON-as-text config blobs on the providers table. */
type StoredIdentityProviderConfigs =
  typeof schema.identityProvidersTable.$inferInsert;

/**
 * The Better Auth call the identity provider model makes. The identity provider
 * route, which composes Better Auth into the server, passes the instance in.
 * The compiler checks there that the call accepts this body's typed fields; the
 * OIDC and SAML configs are parsed JSON, so they are not checked, as before.
 */
interface SsoProviderRegistrar {
  api: {
    registerSSOProvider: (params: {
      body: SsoProviderRegistrationBody;
      headers: Headers;
    }) => Promise<unknown>;
  };
}

type SsoProviderRegistrationBody = Awaited<
  ReturnType<typeof buildSsoProviderRegistration>
>["body"];
