// This file contains Enterprise regions licensed under LICENSE_ENTERPRISE.
import {
  ADMIN_ROLE_NAME,
  API_KEY_MAX_EXPIRATION_DAYS,
  API_KEY_MAX_NAME_LENGTH,
  API_KEY_MIN_EXPIRATION_DAYS,
  ARCHESTRA_TOKEN_PREFIX,
  AUTO_PROVISIONED_INVITATION_STATUS,
  DEFAULT_APP_NAME,
  emailMatchesAllowedIdentityProviderDomains,
  getEmailDomain,
  OAUTH_PAGES,
  OAUTH_SCOPES,
  OWNER_ROLE_NAME,
} from "@archestra/shared";
import {
  allAvailableActions,
  editorPermissions,
  memberPermissions,
  platformAdminPermissions,
  withDerivedPermissions,
} from "@archestra/shared/access-control";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { fixedRoles } from "@archestra/shared/fixed-roles";
// SPDX-SnippetEnd
import { apiKey } from "@better-auth/api-key";
import type {
  GenericEndpointContext,
  HookEndpointContext,
} from "@better-auth/core";
import {
  getCurrentAdapter,
  tryGetCurrentAuthEndpointContext,
} from "@better-auth/core/context";
import { oauthProvider } from "@better-auth/oauth-provider";
import { sso } from "@better-auth/sso";
import { APIError, betterAuth } from "better-auth";
import { drizzleAdapter } from "better-auth/adapters/drizzle";
import { createAuthMiddleware } from "better-auth/api";
import { setCookieCache } from "better-auth/cookies";
import { admin, jwt, organization, twoFactor } from "better-auth/plugins";
import { createAccessControl } from "better-auth/plugins/access";
import type { Jwk } from "better-auth/plugins/jwt";
import type { User } from "better-auth/types";
import { and, eq, ne } from "drizzle-orm";
import { z } from "zod";
import { withInheritedRoleAuthorization } from "@/auth/role-composition";
import { syncSystemRoleWithOrgPermissions } from "@/auth/system-role-sync";
import config, { resolveAllowedOrigins } from "@/config";
import db, { schema, withDbTransaction } from "@/database";
import { enterpriseTier } from "@/enterprise-tier";
import logger from "@/logging";
import { LOG_LEVEL } from "@/logging/log-level";
// Import directly from files to avoid circular dependency through barrel export
import AccountModel from "@/models/account";
import AgentModel from "@/models/agent";
import AgentRuntimeTemplateModel from "@/models/agent-runtime-template";
import AuditLogModel from "@/models/audit-log";
import InvitationModel from "@/models/invitation";
import McpServerModel from "@/models/mcp-server";
import MemberModel from "@/models/member";
import { nocturneEvidence } from "@/models/nocturne-evidence";
import OrganizationRoleModel from "@/models/organization-role";
import { port } from "@/models/ports";
import SessionModel from "@/models/session";
import SkillModel from "@/models/skill";
import UserModel from "@/models/user";
import { reportAuditWriteFailure } from "@/observability/metrics/audit";
import { openappaBatteriesService } from "@/openappa/batteries";
import { purgePersonalAppsForUser } from "@/services/apps/app-mcp-backing";
import { cleanupAfterMembershipRemoval } from "@/services/member-removal";
import { purgeOrganizationBlobProviderFiles } from "@/services/organization-stored-files";
import { ResourcePermissions } from "@/services/resource-permissions";
import { ApiError } from "@/types";
import type { AuditEventName } from "@/types/audit-log";
import { devAutoLoginPlugin } from "./dev-auto-login";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SSO config is always loaded. The middleware in src/middleware.ts and the
// runtime checks below gate access via enterpriseTier so the small-team free
// tier can enable SSO without the license env var.
// oxlint-disable-next-line no-restricted-imports -- dual-licensed at request time
import { ssoConfig, syncSsoRole, syncSsoTeams } from "./idp.ee";
import { linkedIdentityProviderPlugin } from "./linked-idp";
import { hashOauthClientSecret } from "./oauth-client-secret";
// oxlint-disable-next-line no-restricted-imports -- runtime-gated EE callback adapter
import { withSsoEmailReconciliation } from "./sso-email-reconciliation.ee";
// oxlint-disable-next-line no-restricted-imports -- runtime-gated EE callback adapter
import { withSsoSoftDeletedBlock } from "./sso-soft-deleted.ee";
// oxlint-disable-next-line no-restricted-imports -- runtime-gated EE callback adapter
import { withSsoSubjectBinding } from "./sso-subject-binding.ee";
// oxlint-disable-next-line no-restricted-imports -- runtime-gated EE callback adapter
import { withSsoTierAdmission } from "./sso-tier-admission.ee";

// SPDX-SnippetEnd

const APP_NAME = DEFAULT_APP_NAME;
const {
  api: { apiKeyAuthorizationHeaderName },
  frontendBaseUrl,
  auth: {
    secret,
    cookieDomain,
    cookiePrefix,
    trustedOrigins: staticTrustedOrigins,
  },
} = config;

/**
 * Options for the JWT plugin, which owns the JWKS keypair that signs OIDC
 * id_tokens.
 *
 * Extracted so the startup JWKS guard can mint a replacement key with exactly
 * the same key-pair configuration as the plugin itself — a guard that minted a
 * key under different options would hand better-auth a keypair it never agreed
 * to sign with. See `auth/jwks-signing-key-guard.ts`.
 *
 * @public — shared with the JWKS startup guard
 */
export const JWT_PLUGIN_OPTIONS = {
  jwt: {
    // The issuer identifier for tokens we sign. Deliberately slash-free: the
    // oauth-provider plugin derives the RFC 9207 `iss` authorization-response
    // parameter from this value with any trailing slash stripped, and strict
    // clients (Claude Code, MCP TS SDK) abort authorization unless that
    // parameter byte-matches the issuer in
    // /.well-known/oauth-authorization-server (served by oauth-server.ts) —
    // so all three must stay the exact same slash-free string
    // (frontendBaseUrl is normalized in config).
    issuer: frontendBaseUrl,
  },
  jwks: {
    keyPairConfig: { alg: "RS256", modulusLength: 2048 },
  },
  adapter: {
    createJwk: async ({ alg, crv, ...key }, ctx) => {
      // This deployment signs only RS256. Keep the existing key schema: the
      // JWT plugin treats rows without algorithm metadata as the configured
      // default. Other algorithms require persisted metadata before use.
      if (alg !== "RS256" || crv != null) {
        throw new Error("Only RS256 signing keys are supported");
      }
      const adapter = await getCurrentAdapter(ctx.context.adapter);
      return adapter.create<Jwk>({
        model: "jwks",
        data: { ...key, createdAt: new Date() },
      });
    },
  },
  // Without this, the plugin's /get-session after-hook mints a JWT — a
  // jwks table read plus an RS256 signature — on EVERY authenticated
  // request (the auth middleware calls getSession per request) just to
  // set a `set-auth-jwt` response header nothing consumes. The /token
  // and /jwks endpoints (used by the OAuth/OIDC flows) are unaffected.
  disableSettingJwtHeader: true,
} as const satisfies Parameters<typeof jwt>[0];

const ac = createAccessControl(allAvailableActions);

const adminRole = ac.newRole(allAvailableActions);
const platformAdminRole = ac.newRole(platformAdminPermissions);
const editorRole = ac.newRole(editorPermissions);
const memberRole = ac.newRole(memberPermissions);
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// Fixed roles live in code, not in `organization_role`, so Better Auth only
// knows them from this map: without it, its own endpoints (invitations,
// member role changes) would reject a fixed role as unknown and authorize a
// holder as if they lacked it.
const fixedAcRoles = Object.fromEntries(
  fixedRoles.map((fixed) => [
    fixed.role,
    ac.newRole(withDerivedPermissions(fixed.permission)),
  ]),
);
// SPDX-SnippetEnd

export const auth = betterAuth({
  appName: APP_NAME,
  baseURL: frontendBaseUrl,
  secret,
  logger: {
    disabled: LOG_LEVEL === "silent",
    level: getBetterAuthLogLevel(LOG_LEVEL),
    log(level, message, ...args) {
      const formattedMessage = `[Better Auth] ${message}`;
      const payload = args.length > 0 ? { args } : {};

      if (level === "error") {
        logger.error(payload, formattedMessage);
        return;
      }

      if (level === "warn") {
        logger.warn(payload, formattedMessage);
        return;
      }

      logger.info(payload, formattedMessage);
    },
  },
  disabledPaths: [
    // Prevent JWT plugin's /token endpoint from conflicting with OAuth provider's /oauth2/token
    "/token",
    // The dynamic-access-control plugin mounts role CRUD over HTTP whenever
    // it is enabled. Those endpoints are a second, unsupervised door onto the
    // same table as `/api/roles`, and they skip everything that surface adds:
    // the enterprise licence gate, the permissions-cache invalidation, the
    // `member:impersonate` system-role resync, and the audit trail. Close the
    // door. Role writes go through `/api/roles`, which owns authorization
    // (the no-privilege-escalation rule in `findUngrantablePermissions`) and
    // writes the row itself; the plugin's own role CRUD is unused. Reads stay
    // mounted, and `dynamicAccessControl.enabled` must stay on so
    // better-auth's `hasPermission` still resolves custom roles from the
    // database.
    "/organization/create-role",
    "/organization/update-role",
    "/organization/delete-role",
  ],
  ...(config.authRateLimitDisabled ? { rateLimit: { enabled: false } } : {}),
  plugins: [
    organization({
      requireEmailVerificationOnInvitation: false,
      allowUserToCreateOrganization: false, // Disable organization creation by users
      // better-auth defaults this to "owner", which is not one of our
      // predefined roles and left creators with an empty permission map.
      creatorRole: ADMIN_ROLE_NAME,
      // The member roster follows who belongs to an organization.
      organizationHooks: {
        afterAddMember: recomposeOrganizationOf,
        afterAcceptInvitation: recomposeOrganizationOf,
        afterCancelInvitation: async ({ invitation, cancelledBy }) => {
          const deleted = await InvitationModel.deleteCanceled(invitation);
          if (!deleted) return;

          const request = tryGetCurrentAuthEndpointContext()?.request;
          try {
            await AuditLogModel.create({
              organizationId: deleted.organizationId,
              actorId: cancelledBy.id,
              actorType: "user",
              actorName: cancelledBy.name,
              actorEmail: cancelledBy.email,
              action: "invitation.deleted",
              outcome: "success",
              resourceType: "invitation",
              resourceId: deleted.id,
              before: {
                email: deleted.email,
                role: deleted.role,
                status: deleted.status,
              },
              after: null,
              httpMethod: "POST",
              httpPath: "/organization/cancel-invitation",
              httpRoute: null,
              httpStatus: null,
              requestId: null,
              sourceIp: resolveAuthClientIp(request),
              userAgent: request?.headers.get("user-agent") ?? null,
              occurredAt: new Date(),
            });
          } catch (err) {
            logger.error(
              { err },
              "[auth:audit] failed to write cancel-invitation audit row",
            );
            reportAuditWriteFailure({
              source: "auth",
              resourceType: "invitation",
            });
          }
        },
        beforeDeleteOrganization: async ({ organization }) => {
          await purgeOrganizationBlobProviderFiles(organization.id);
        },
        // Once the row is gone, concurrent template saves cannot recreate its settings.
        afterDeleteOrganization: async ({ organization }) => {
          await AgentRuntimeTemplateModel.deleteForOrganization(
            organization.id,
          );
        },
      },
      ac,
      dynamicAccessControl: {
        enabled: true,
        /**
         * By default, the maximum number of roles that can be created for an organization is infinite
         * You can also pass a function that returns a number.
         * https://better-auth.com/docs/plugins/organization#maximumrolesperorganization
         */
        // maximumRolesPerOrganization: 50,
      },
      roles: {
        admin: adminRole,
        platform_admin: platformAdminRole,
        editor: editorRole,
        member: memberRole,
        ...fixedAcRoles,
      },
      schema: {
        organizationRole: {
          additionalFields: {
            name: {
              type: "string",
              required: true,
            },
            description: {
              type: "string",
              required: false,
            },
          },
        },
      },
      features: {
        team: {
          enabled: true,
          ac,
          roles: {
            admin: adminRole,
            platform_admin: platformAdminRole,
            editor: editorRole,
            member: memberRole,
            ...fixedAcRoles,
          },
        },
      },
    }),
    // Anyone with member:impersonate is synced to better-auth system
    // role "admin". Without this flag, viewing-as another admin (the
    // role debugger's job) is rejected as YOU_CANNOT_IMPERSONATE_ADMINS.
    admin({ allowImpersonatingAdmins: true }),
    // Developer-only auto-login endpoint (self-guards to non-production + env var).
    devAutoLoginPlugin(),
    /**
     * Linked downstream identity provider auth must live inside Better Auth,
     * rather than regular Fastify routes, because completing the flow has to
     * restore the original browser session cookie. Better Auth owns the secure
     * cookie name, signing format, and attributes, and they vary with baseURL
     * and deployment settings.
     */
    linkedIdentityProviderPlugin(),
    apiKey({
      enableSessionForAPIKeys: true,
      apiKeyHeaders: [apiKeyAuthorizationHeaderName],
      defaultPrefix: ARCHESTRA_TOKEN_PREFIX,
      startingCharactersConfig: {
        shouldStore: true,
        // Store enough characters to show `archestra_8594...` style previews.
        charactersLength: 14,
      },
      rateLimit: {
        enabled: false,
      },
      // Pin the plugin's validation limits so they match the constraints the
      // API schema and the frontend form advertise, regardless of plugin
      // default changes.
      maximumNameLength: API_KEY_MAX_NAME_LENGTH,
      keyExpiration: {
        minExpiresIn: API_KEY_MIN_EXPIRATION_DAYS,
        maxExpiresIn: API_KEY_MAX_EXPIRATION_DAYS,
      },
      permissions: {
        /**
         * Better Auth applies these defaults to new API keys and uses them
         * when `verifyApiKey` is called with a `permissions` body. Archestra
         * route authorization does not rely on the stored key permissions;
         * API-key requests are checked against the key owner's current RBAC
         * permissions in hasPermission.
         *
         * Docs:
         * - https://better-auth.com/docs/plugins/api-key/reference#permissions
         * - https://better-auth.com/docs/plugins/api-key/advanced#sessions-from-api-keys
         */
        defaultPermissions: allAvailableActions,
      },
    }),
    twoFactor({
      issuer: APP_NAME,
    }),
    ...(ssoConfig ? [sso(ssoConfig)] : []),
    jwtWithExistingSchema(),
    oauthProvider({
      loginPage: OAUTH_PAGES.login,
      consentPage: OAUTH_PAGES.consent,
      allowDynamicClientRegistration:
        config.auth.dynamicClientRegistrationEnabled,
      allowUnauthenticatedClientRegistration:
        config.auth.dynamicClientRegistrationEnabled,
      // Confidential MCP OAuth clients (authorization_code grant) are verified by
      // better-auth at the token endpoint. It hashes the presented secret and
      // compares it to the stored value, so the value the McpOauthClient model
      // stores must be exactly this hash.
      storeClientSecret: {
        hash: (clientSecret) => hashOauthClientSecret(clientSecret),
      },
      scopes: [...OAUTH_SCOPES],
      silenceWarnings: {
        oauthAuthServerConfig: true,
        openidConfig: true,
      },
    }),
  ],

  user: {
    deleteUser: {
      enabled: true,
      // Before better-auth deletes anything: a failure leaves the account
      // whole. The user hook below takes the evidence again with the row.
      beforeDelete: async (user) => {
        await nocturneEvidence.retractUser(user.id);
      },
    },
  },

  trustedOrigins: getTrustedOriginsForAuthRequest,

  database: drizzleAdapter(db, {
    provider: "pg", // or "mysql", "sqlite"
    schema: {
      apikey: schema.apikeysTable,
      user: schema.usersTable,
      session: schema.sessionsTable,
      organization: schema.organizationsTable,
      organizationRole: schema.organizationRolesTable,
      member: schema.membersTable,
      invitation: schema.invitationsTable,
      account: schema.accountsTable,
      team: schema.teamsTable,
      teamMember: schema.teamMembersTable,
      twoFactor: schema.twoFactorsTable,
      verification: schema.verificationsTable,
      ssoProvider: schema.identityProvidersTable,
      jwks: schema.jwksTable,
      oauthClient: schema.oauthClientsTable,
      oauthAccessToken: schema.oauthAccessTokensTable,
      oauthRefreshToken: schema.oauthRefreshTokensTable,
      oauthConsent: schema.oauthConsentsTable,
      oauthResource: schema.oauthResourcesTable,
      oauthClientResource: schema.oauthClientResourcesTable,
      oauthClientAssertion: schema.oauthClientAssertionsTable,
    },
  }),

  emailAndPassword: {
    enabled: true,
  },

  account: {
    /**
     * See better-auth docs here for more information on this:
     * https://www.better-auth.com/docs/reference/options#accountlinking
     */
    accountLinking: {
      enabled: true,
      // Do not add SSO provider IDs to `trustedProviders`. Better Auth reserves
      // every ID in that option and refuses to register an SSO provider with
      // the same ID. SSO callbacks pass `trustProviderByName: false` and use
      // the provider's `domainVerified` value instead.
      /**
       * Don't allow linking accounts with different emails. From the better-auth typescript
       * annotations they mention for this attribute:
       *
       * ⚠️ Warning: enabling allowDifferentEmails might lead to account takeovers
       */
      allowDifferentEmails: false,
      allowUnlinkingAll: true,
      /**
       * Let an SSO/social sign-in implicitly link onto an existing local
       * account whose email was never marked verified.
       *
       * better-auth's default (true) guards against pre-registration account
       * takeover: an attacker self-registers an unverified password account
       * at the victim's email and waits for the victim's first SSO login to
       * link onto it, keeping the planted password. That attack needs open
       * self-registration, which Archestra does not have — accounts are only
       * created by operators or through admin-issued invitations that fix the
       * email address — and no verification email is ever sent, so every
       * password-created user stays emailVerified=false forever. Under the
       * default, switching an instance to SSO sign-in (especially with
       * ARCHESTRA_AUTH_DISABLE_BASIC_AUTH) permanently locks those users out
       * with "Account Not Linked" on their first SSO login.
       *
       * Linking still requires an email-verified assertion from the IdP (or a
       * domain-verified provider) and an exact email match
       * (allowDifferentEmails: false).
       */
      requireLocalEmailVerified: false,
    },
  },

  session: {
    // Cache the resolved session in a short-lived signed cookie so the common
    // case — an authenticated API request — can validate the session without a
    // database round-trip. The session table stays the source of truth; the
    // cookie just front-runs the lookup for up to `maxAge` seconds.
    //
    // RBAC role/permission decisions are NOT affected: populateUserInfo still
    // re-reads the user from the database on every request (request.user), so
    // role changes apply immediately. Only session-level facts embedded in the
    // cookie (e.g. a freshly banned user or a revoked session) can lag by up to
    // `maxAge`. 60s is a deliberate trade of that small staleness window for
    // removing a per-request session lookup.
    cookieCache: {
      enabled: true,
      maxAge: 60,
    },
  },

  advanced: {
    cookiePrefix,
    // The session's IP comes from the header the auth routes inject from
    // Fastify's `request.ip` (see `resolveAuthClientIp`). Better Auth's default,
    // `x-forwarded-for`, is dropped whenever it lists more than one hop, so
    // behind a load balancer every session was stored with an empty IP.
    ipAddress: {
      ipAddressHeaders: ["x-archestra-client-ip", "x-forwarded-for"],
    },
    defaultCookieAttributes: {
      ...(cookieDomain ? { domain: cookieDomain } : {}),
      // "lax" is required for OAuth/SSO flows because the callback is a cross-site top-level navigation
      // "strict" would prevent the state cookie from being sent with the callback request
      sameSite: "lax",
    },
  },

  databaseHooks: {
    user: {
      // The member roster maps GitHub accounts to each member's email. An
      // update hook sees only the new values, so a change is an email no user
      // holds yet; emails are unique.
      update: {
        before: async (data: { email?: unknown }) => {
          if (
            typeof data.email === "string" &&
            !(await UserModel.findByEmail(data.email))
          )
            changingEmails.add(data.email);
        },
        after: async (user: { id: string; email: string }) => {
          if (changingEmails.delete(user.email))
            await recomposeOrganizationsOf(user.id);
        },
      },
      delete: {
        before: async (user: { id: string }) => {
          // Shared resources go to an admin before anything below deletes the
          // personal ones and `author_id` nulls on the rest.
          try {
            const handoff = await port("ownedResourceHandoff");
            for (const organizationId of await MemberModel.findOrganizationIdsByUserId(
              user.id,
            ))
              await handoff.handOffSharedResources({
                userId: user.id,
                organizationId,
              });
          } catch (error) {
            logger.error(
              { err: error, userId: user.id },
              "[databaseHooks:user] Failed to hand off shared resources",
            );
          }
          // The agents.author_id FK uses ON DELETE SET NULL so non-personal agents
          // keep their authorship history. Personal MCP gateways must NOT survive
          // the user — the deletion guard in routes/agent.ts blocks DELETE while
          // is_personal_gateway = true, so an orphaned row would be undeletable.
          // Swallow errors so a transient cleanup failure doesn't block the
          // user-deletion flow; an admin can still clean up manually if needed.
          try {
            await AgentModel.deletePersonalMcpGatewaysForUser(user.id);
          } catch (error) {
            logger.error(
              { err: error, userId: user.id },
              "[databaseHooks:user] Failed to delete personal MCP gateways",
            );
          }
          try {
            await AgentModel.deletePersonalAgentsForUser({ userId: user.id });
          } catch (error) {
            logger.error(
              { err: error, userId: user.id },
              "[databaseHooks:user] Failed to delete personal agents",
            );
          }
          // Personal skills must not outlive their author either: author_id
          // is `set null`, and a personal row without an author can be named
          // by no `skill://` URI, seen by no one, and edited by no one.
          try {
            await SkillModel.deletePersonalSkillsForUser(user.id);
          } catch (error) {
            logger.error(
              { err: error, userId: user.id },
              "[databaseHooks:user] Failed to delete personal skills",
            );
          }
          // Personal apps first: purging their backing install without
          // deleting the app leaves the app detached with a live catalog and
          // launch tool (`apps.mcp_server_id` only nulls). Handled here rather
          // than in UserModel.delete because the app teardown is a service the
          // model layer cannot import; the raw UserModel.delete callers only
          // ever delete pending/shell users, who cannot own apps.
          try {
            await purgePersonalAppsForUser({ userId: user.id });
          } catch (error) {
            logger.error(
              { err: error, userId: user.id },
              "[databaseHooks:user] Failed to purge personal apps",
            );
          }
          // Mirrors UserModel.delete — the app-driven deletion paths are raw
          // Drizzle deletes that bypass this hook, while better-auth's
          // self-service delete-user endpoint reaches ONLY this hook. The
          // purge is idempotent, so both paths calling it is harmless.
          try {
            await McpServerModel.purgePersonalServersForUser(user.id);
          } catch (error) {
            logger.error(
              { err: error, userId: user.id },
              "[databaseHooks:user] Failed to purge personal MCP credentials",
            );
          }
          // Mirrors UserModel.delete: grants are JSON in the permission
          // policies, so no foreign key takes them with the user.
          try {
            await UserModel.removeGrants({ userId: user.id });
          } catch (error) {
            logger.error(
              { err: error, userId: user.id },
              "[databaseHooks:user] Failed to remove permission grants",
            );
          }
          organizationsOfDeletedUser.set(
            user.id,
            await MemberModel.findOrganizationIdsByUserId(user.id),
          );
          // Their nocturne evidence leaves every proposal and label in the
          // transaction that deletes the row, as `UserModel.delete` does;
          // better-auth's own delete then finds no row. Not swallowed: a
          // failure stops the deletion.
          try {
            await UserModel.deleteRowWithNocturneEvidence(user.id);
          } catch (error) {
            organizationsOfDeletedUser.delete(user.id);
            throw error;
          }
        },
        // The deleted member leaves the member rosters of their organizations.
        after: async (user: { id: string }) => {
          const organizationIds = organizationsOfDeletedUser.get(user.id) ?? [];
          organizationsOfDeletedUser.delete(user.id);
          await openappaBatteriesService.recompileOrganizations(
            organizationIds,
          );
        },
      },
    },
    session: {
      create: {
        before: async (session) => {
          // A user the identity provider deactivated (SCIM) cannot sign in by
          // any method: password, SSO or impersonation.
          if (await UserModel.getSoftDeleted(session.userId)) {
            throw new APIError("FORBIDDEN", {
              message: ACCOUNT_DEACTIVATED_MESSAGE,
            });
          }
          // If activeOrganizationId is not set, find the user's first organization
          if (!session.activeOrganizationId) {
            const membership = await MemberModel.getFirstMembershipForUser(
              session.userId,
            );

            if (membership) {
              logger.info(
                {
                  userId: session.userId,
                  organizationId: membership.organizationId,
                },
                "Auto-setting active organization for new session",
              );
              return {
                data: {
                  ...session,
                  activeOrganizationId: membership.organizationId,
                },
              };
            }
          }
          return { data: session };
        },
      },
    },
    account: {
      update: {
        // Better Auth leaves out of the update any value the token response
        // lacks. A new refresh token without an expiry (Keycloak names the
        // field `refresh_expires_in`, which Better Auth does not read) would
        // keep the expiry of the token it replaces and never be used.
        before: async (data) => {
          if (data.refreshToken && !data.refreshTokenExpiresAt) {
            return { data: { ...data, refreshTokenExpiresAt: null } };
          }
        },
      },
    },
    member: {
      create: {
        before: async (member: {
          id: string;
          userId: string;
          organizationId: string;
          role: string;
          createdAt: Date;
        }) => {
          // When a member is created via invitation acceptance, ensure the role
          // matches the invitation's custom role (not better-auth's default)
          try {
            // Use a single JOIN query to find pending invitation for this user
            // This combines user email lookup and invitation lookup into one query
            const [result] = await db
              .select({ invitationRole: schema.invitationsTable.role })
              .from(schema.usersTable)
              .innerJoin(
                schema.invitationsTable,
                and(
                  eq(
                    schema.invitationsTable.email,
                    schema.usersTable.email, // Emails are stored lowercase in both tables
                  ),
                  eq(
                    schema.invitationsTable.organizationId,
                    member.organizationId,
                  ),
                  eq(schema.invitationsTable.status, "pending"),
                ),
              )
              .where(eq(schema.usersTable.id, member.userId))
              .limit(1);

            // No pending invitation found - skip role override
            if (!result) {
              return { data: member };
            }

            if (
              result.invitationRole &&
              result.invitationRole !== member.role
            ) {
              logger.info(
                {
                  userId: member.userId,
                  organizationId: member.organizationId,
                  originalRole: member.role,
                  invitationRole: result.invitationRole,
                },
                "[databaseHooks:member] Overriding role with invitation's custom role",
              );
              return {
                data: {
                  ...member,
                  role: result.invitationRole,
                },
              };
            }
          } catch (error) {
            logger.error(
              { err: error, userId: member.userId },
              "[databaseHooks:member] Error checking invitation role",
            );
          }

          return { data: member };
        },
      },
    },
  },

  hooks: {
    before: createAuthMiddleware(async (ctx) => {
      await handleBeforeHook(ctx);
      const adapter = await withInheritedRoleAuthorization({
        ctx,
        getUserId: async () => {
          const session = await auth.api.getSession({
            headers: ctx.headers ?? new Headers(ctx.request?.headers),
          });
          return session?.user.id;
        },
      });
      const emailReconciliation = withSsoEmailReconciliation(ctx);
      const subjectBinding =
        withSsoSubjectBinding(
          ctx,
          emailReconciliation ?? ctx.context.internalAdapter,
        ) ?? emailReconciliation;
      const tierAdmission =
        withSsoTierAdmission(
          ctx,
          (subjectBinding ??
            ctx.context.internalAdapter) as typeof ctx.context.internalAdapter,
          getSsoCallbackProviderId({
            path: ctx.path,
            requestUrl: ctx.request?.url,
          }),
        ) ?? subjectBinding;
      // Outermost, so a deactivated user is refused before any other check.
      const internalAdapter =
        withSsoSoftDeletedBlock(
          ctx,
          (tierAdmission ??
            ctx.context.internalAdapter) as typeof ctx.context.internalAdapter,
        ) ?? tierAdmission;
      if (adapter || internalAdapter)
        return {
          context: {
            context: {
              ...ctx.context,
              ...(adapter ? { adapter } : {}),
              ...(internalAdapter ? { internalAdapter } : {}),
            },
          },
        };
    }),
    after: createAuthMiddleware(async (ctx) => handleAfterHook(ctx)),
  },
});

/**
 * Per-request stashes used to ferry data from the `before` hook to the
 * `after` hook (prior member role, removed-member identity, sign-out session).
 *
 * Keyed by the better-auth `Request`. We use WeakMap so that if the `after`
 * hook never fires (client abort, throw inside better-auth, etc.) the stash
 * is reclaimed once the request object is GC'd — no manual cleanup needed.
 */

type SignOutAuditStash = {
  user: { id: string; email: string; name?: string | null };
  session: { id: string; activeOrganizationId?: string | null };
};

const signOutAuditSessionByRequest = new WeakMap<Request, SignOutAuditStash>();

type MemberRoleUpdateStash = {
  memberId: string;
  priorRole: string;
};

const memberRoleUpdateByRequest = new WeakMap<Request, MemberRoleUpdateStash>();

type MemberRemoveStash = {
  memberId: string;
  userId: string;
  organizationId: string;
  role: string;
  email: string;
  name: string | null;
};

const memberRemoveByRequest = new WeakMap<Request, MemberRemoveStash>();

/** When an SSO callback (OIDC or SAML) began, to tell the memberships it provisioned. */
const ssoCallbackStartedAt = new WeakMap<Request, Date>();

/** Organizations of users being deleted, recomposed once the deletion commits. */
const organizationsOfDeletedUser = new Map<string, string[]>();

/** Emails users are moving to, recomposed once the update commits. */
const changingEmails = new Set<string>();

/**
 * Same shape for `/organization/leave` — the self-service twin of
 * remove-member, which better-auth mounts unconditionally. Stashed separately
 * so each after-hook consumes only its own path's snapshot.
 */
const memberLeaveByRequest = new WeakMap<Request, MemberRemoveStash>();

type ImpersonationStash = {
  impersonatorId: string;
  impersonatorName: string | null;
  impersonatorEmail: string | null;
  organizationId: string;
  targetUserId: string;
};

/** Start attempts, stashed once the RBAC gate passes (target from the body). */
const impersonationStartByRequest = new WeakMap<Request, ImpersonationStash>();
/**
 * Stop attempts, stashed in the before-hook because the impersonated session
 * (the only place `impersonatedBy` lives) is deleted by the time the
 * after-hook runs.
 */
const impersonationStopByRequest = new WeakMap<Request, ImpersonationStash>();

/**
 * Audit writer for the impersonation lifecycle. Actor is always the real
 * human (the impersonator); the impersonated member is the resource.
 */
async function writeImpersonationAuditLog(params: {
  stash: ImpersonationStash;
  action: "auth.impersonation_started" | "auth.impersonation_stopped";
  outcome: "success" | "denied";
  path: string;
  request?: Request;
  reason?: string;
}): Promise<void> {
  const { stash, action, outcome, path, request, reason } = params;
  let targetName: string | null = null;
  let targetEmail: string | null = null;
  try {
    const target = await UserModel.getById(stash.targetUserId);
    targetName = target?.name ?? null;
    targetEmail = target?.email ?? null;
  } catch {
    // Target lookup is best-effort display data; the id is what matters.
  }
  try {
    await AuditLogModel.create({
      organizationId: stash.organizationId,
      actorId: stash.impersonatorId,
      actorType: "user",
      actorName: stash.impersonatorName,
      actorEmail: stash.impersonatorEmail,
      action,
      outcome,
      resourceType: "member",
      resourceId: stash.targetUserId,
      resourceName: targetName,
      before: null,
      after: {
        targetUserId: stash.targetUserId,
        ...(targetEmail ? { targetEmail } : {}),
        ...(reason ? { reason } : {}),
      },
      httpMethod: "POST",
      httpPath: path,
      httpRoute: null,
      httpStatus: null,
      requestId: null,
      sourceIp: resolveAuthClientIp(request),
      userAgent: request?.headers.get("user-agent") ?? null,
      occurredAt: new Date(),
    });
  } catch (err) {
    logger.error(
      { err, action, outcome },
      "[auth:audit] failed to write impersonation audit row",
    );
    reportAuditWriteFailure({ source: "auth", resourceType: "member" });
  }
}

function isAuthSignOutPath(path: string | undefined): boolean {
  if (!path) return false;
  const p = path.split("?")[0] ?? path;
  if (p === "/sign-out" || p === "sign-out") return true;
  if (p.endsWith("/sign-out")) return true;
  if (p.includes("/sign-out/")) return true;
  return false;
}

async function stashSignOutSessionForAudit(
  ctx: HookEndpointContext,
): Promise<void> {
  const { path, request, context } = ctx;
  if (!isAuthSignOutPath(path) || !request) return;

  type SessionBundle = {
    user: { id: string; email: string; name?: string | null };
    session: { id: string; activeOrganizationId?: string | null };
  };

  const bundle = context?.session as Partial<SessionBundle> | undefined;
  let user = bundle?.user;
  let session = bundle?.session;

  if (!user || !session) {
    try {
      const headers = new Headers(request.headers as HeadersInit);
      const resolved = await auth.api.getSession({ headers });
      if (resolved?.user && resolved?.session) {
        user = resolved.user as SessionBundle["user"];
        session = resolved.session as SessionBundle["session"];
      }
    } catch (err) {
      logger.debug(
        { err },
        "[auth:audit] sign-out stash: getSession fallback failed",
      );
    }
  }

  if (!user || !session) return;
  signOutAuditSessionByRequest.set(request, { user, session });
}

function consumeStashedSignOutSession(
  request: Request | undefined,
): SignOutAuditStash | undefined {
  if (!request) return undefined;
  const v = signOutAuditSessionByRequest.get(request);
  if (v) signOutAuditSessionByRequest.delete(request);
  return v;
}

/**
 * Org-level RBAC gate for starting impersonation. better-auth's own admin
 * plugin check (system `users.role === "admin"`) still runs after this; an
 * unauthenticated call is left for better-auth to reject so the error shape
 * stays consistent.
 */
async function assertCallerCanImpersonate(
  ctx: HookEndpointContext,
): Promise<void> {
  const { request, context } = ctx;

  type SessionUser = { id: string };
  type SessionData = { impersonatedBy?: string | null };
  type SessionBundle = { user: SessionUser; session: SessionData };
  const contextSession = context?.session as Partial<SessionBundle> | undefined;
  let user = contextSession?.user;
  let session = contextSession?.session;

  if ((!user || !session) && request) {
    try {
      const headers = new Headers(request.headers as HeadersInit);
      const resolved = await auth.api.getSession({ headers });
      user ??= resolved?.user as SessionUser | undefined;
      session ??= resolved?.session as SessionData | undefined;
    } catch (err) {
      logger.debug(
        { err },
        "[auth:beforeHook] impersonation gate: getSession failed",
      );
    }
  }

  if (!user?.id) return;

  const forbidden = () =>
    new APIError("FORBIDDEN", {
      message: "You do not have permission to impersonate users",
    });

  const userRecord = await UserModel.getById(user.id);
  if (!userRecord?.organizationId) {
    throw forbidden();
  }

  const targetUserId =
    typeof ctx.body?.userId === "string" ? ctx.body.userId : "";
  const stash: ImpersonationStash = {
    impersonatorId: user.id,
    impersonatorName: userRecord.name ?? null,
    impersonatorEmail: userRecord.email ?? null,
    organizationId: userRecord.organizationId,
    targetUserId,
  };

  if (config.auth.disableImpersonation) {
    await writeImpersonationAuditLog({
      stash,
      action: "auth.impersonation_started",
      outcome: "denied",
      path: "/admin/impersonate-user",
      request,
      reason: "impersonation is disabled on this deployment",
    });
    throw new APIError("FORBIDDEN", {
      message: "User impersonation is disabled on this deployment",
    });
  }

  const permissions = await UserModel.getUserPermissions(
    user.id,
    userRecord.organizationId,
  );
  if (!permissions.member?.includes("impersonate")) {
    await writeImpersonationAuditLog({
      stash,
      action: "auth.impersonation_started",
      outcome: "denied",
      path: "/admin/impersonate-user",
      request,
      reason: "caller lacks the member:impersonate permission",
    });
    throw forbidden();
  }

  const denyTarget = async (reason: string) => {
    await writeImpersonationAuditLog({
      stash,
      action: "auth.impersonation_started",
      outcome: "denied",
      path: "/admin/impersonate-user",
      request,
      reason,
    });
    throw forbidden();
  };

  if (session?.impersonatedBy) {
    await denyTarget(
      "an impersonated session cannot start another impersonation",
    );
  }

  if (targetUserId === user.id) {
    await denyTarget("a user cannot impersonate themselves");
  }

  if (targetUserId) {
    const targetUserRecord = await UserModel.getById(targetUserId);
    if (targetUserRecord?.organizationId !== userRecord.organizationId) {
      await denyTarget("target user is not in the caller's organization");
    }
  }

  // The org-level permission is the source of truth, but better-auth's own
  // admin-plugin check (system `users.role === "admin"`) still runs after
  // this hook. Keep the column in lockstep so members whose org role grants
  // impersonation aren't rejected by the legacy system-level gate.
  await syncSystemRoleWithOrgPermissions(user.id, userRecord.organizationId);

  if (request) {
    impersonationStartByRequest.set(request, stash);
  }
}

/**
 * Org-RBAC gate for the rest of better-auth's `/admin/*` surface (ban,
 * set-role, remove-user, list-users, …). These endpoints are not used by the
 * product UI, but the system-level `users.role = "admin"` that the
 * impersonation sync maintains would otherwise unlock all of them for anyone
 * whose org role merely grants `member:impersonate`. Full member-management
 * permissions are required instead.
 */
async function assertCallerCanUseAdminEndpoints(
  ctx: HookEndpointContext,
): Promise<void> {
  const { request, context } = ctx;

  type SessionUser = { id: string };
  let user = (context?.session as { user?: SessionUser } | undefined)?.user;

  if (!user && request) {
    try {
      const headers = new Headers(request.headers as HeadersInit);
      const resolved = await auth.api.getSession({ headers });
      user = resolved?.user as SessionUser | undefined;
    } catch (err) {
      logger.debug(
        { err },
        "[auth:beforeHook] admin-endpoint gate: getSession failed",
      );
    }
  }

  // Unauthenticated calls are left for better-auth to reject.
  if (!user?.id) return;

  const forbidden = () =>
    new APIError("FORBIDDEN", {
      message: "You do not have permission to use admin user management",
    });

  const userRecord = await UserModel.getById(user.id);
  if (!userRecord?.organizationId) {
    throw forbidden();
  }

  const permissions = await UserModel.getUserPermissions(
    user.id,
    userRecord.organizationId,
  );
  const memberActions = permissions.member ?? [];
  const requiredActions = ["create", "update", "delete"] as const;
  if (!requiredActions.every((action) => memberActions.includes(action))) {
    throw forbidden();
  }
}

/**
 * No-privilege-escalation gate for putting a member INTO a role: the caller
 * must already hold every permission the target role grants. Role authoring
 * (custom-role routes), the org default role, and service-account roles all
 * enforce this same subset rule — without it here, `member:update` (or
 * `invitation:create`) alone would be enough to grant admin, read what a
 * deliberately-restricted role withholds, and switch back.
 *
 * better-auth also accepts its own default creator role, `owner`, which
 * means Admin while no custom role has taken the name, so granting it takes
 * what granting Admin takes. A role that resolves to nothing is refused
 * here: better-auth validates names against its own list, not ours.
 *
 * An unauthenticated caller is left for better-auth to reject so error
 * shapes stay consistent.
 */
async function assertCallerCanGrantMemberRole(
  ctx: HookEndpointContext,
  roleName: string | string[],
): Promise<void> {
  if (Array.isArray(roleName) || roleName.includes(",")) {
    const roles = (Array.isArray(roleName) ? roleName : [roleName])
      .flatMap((role) => role.split(","))
      .map((role) => role.trim())
      .filter(Boolean);
    for (const role of new Set(roles))
      await assertCallerCanGrantMemberRole(ctx, role);
    return;
  }
  const { request, context } = ctx;

  type SessionUser = { id: string };
  let user = (context?.session as { user?: SessionUser } | undefined)?.user;

  if (!user && request) {
    try {
      const headers = new Headers(request.headers as HeadersInit);
      const resolved = await auth.api.getSession({ headers });
      user = resolved?.user as SessionUser | undefined;
    } catch (err) {
      logger.debug(
        { err },
        "[auth:beforeHook] grant-role gate: getSession failed",
      );
    }
  }

  if (!user?.id) return;

  const userRecord = await UserModel.getById(user.id);
  if (!userRecord?.organizationId) {
    throw new APIError("FORBIDDEN", {
      message: "You do not have permission to assign roles",
    });
  }

  const targetRole =
    (await OrganizationRoleModel.getByIdentifier(
      roleName,
      userRecord.organizationId,
    )) ??
    (roleName === OWNER_ROLE_NAME
      ? await OrganizationRoleModel.getByIdentifier(
          ADMIN_ROLE_NAME,
          userRecord.organizationId,
        )
      : null);
  if (!targetRole) {
    throw new APIError("BAD_REQUEST", { message: "Role not found" });
  }

  try {
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    await ResourcePermissions.validateSubjectAssignment({
      organizationId: userRecord.organizationId,
      userId: user.id,
      subjects: [{ type: "role", id: targetRole.id }],
    });
    // SPDX-SnippetEnd
  } catch (error) {
    // The refusal names the objects that blocked it; keep that for the UI.
    if (error instanceof ApiError && error.details) {
      throw new APIError("FORBIDDEN", {
        message: error.message,
        code: error.internalCode,
        details: error.details,
      });
    }
    throw new APIError("FORBIDDEN", {
      message:
        "You cannot assign a role whose scoped permissions you cannot grant",
    });
  }

  const callerPermissions = await UserModel.getUserPermissions(
    user.id,
    userRecord.organizationId,
  );
  const { valid, missingPermissions } =
    OrganizationRoleModel.validateRolePermissions(
      callerPermissions,
      targetRole.permission,
    );
  if (!valid) {
    throw new APIError("FORBIDDEN", {
      message:
        `Assigning the "${targetRole.name}" role would grant permissions ` +
        `you don't have yourself: ${missingPermissions.join(", ")}. ` +
        "Roles can only be granted by someone who already holds every " +
        "permission they carry.",
    });
  }
}

function getBetterAuthLogLevel(
  logLevel: string,
): "debug" | "info" | "warn" | "error" | undefined {
  if (logLevel === "trace") {
    return "debug";
  }

  if (logLevel === "fatal") {
    return "error";
  }

  if (
    logLevel === "debug" ||
    logLevel === "info" ||
    logLevel === "warn" ||
    logLevel === "error"
  ) {
    return logLevel;
  }

  return undefined;
}

/**
 * Better Auth applies `trustedOrigins` to OIDC discovery during SSO provider
 * registration, which means custom IdP setup can fail before the provider is
 * saved unless the discovery origin is already trusted:
 * https://better-auth.com/docs/plugins/sso#trusted-origins
 *
 * Archestra admins are explicitly configuring their own IdPs, so we widen
 * origin trust only for provider registration instead of requiring per-IdP
 * allowlisting. Better Auth also invokes this callback with `request`
 * undefined during internal `auth.api` calls, which is one registration path
 * used by `IdentityProviderModel.create()`. In practice, the same flow can
 * also inherit the outer `/api/identity-providers` request, so that route
 * needs the same treatment during provider creation.
 */
async function getTrustedOriginsForAuthRequest(request?: Request) {
  const trustedOrigins = resolveAllowedOrigins({
    configuredOrigins: staticTrustedOrigins,
    forwardedHost: request?.headers.get("x-forwarded-host"),
    host: request ? new URL(request.url).host : undefined,
  });

  if (!shouldTrustAllOriginsForIdentityProviderRegistration(request)) {
    return trustedOrigins;
  }

  return [
    ...new Set([
      ...trustedOrigins,
      "http://*:*",
      "https://*:*",
      "http://*",
      "https://*",
    ]),
  ];
}

/**
 * Keep the wildcard expansion scoped to identity-provider registration so
 * every other auth request still uses the configured trusted origins
 * unchanged.
 */
function shouldTrustAllOriginsForIdentityProviderRegistration(
  request?: Request,
) {
  if (!request) {
    return true;
  }

  try {
    const { pathname } = new URL(request.url);
    return (
      pathname.endsWith("/sso/register") ||
      pathname === "/api/identity-providers"
    );
  } catch {
    return false;
  }
}

const ACCOUNT_DEACTIVATED_MESSAGE =
  "Your account was deactivated in your identity provider. Contact your administrator.";

/**
 * Refuse a request to better-auth's own endpoints from a user the identity
 * provider deactivated (SCIM, `user.soft_deleted`).
 *
 * The session hook already refuses a new session, and the API middleware
 * refuses every other route. These endpoints need their own check because an
 * API key acts here without a stored session, and the cookie of a deleted
 * session stays valid until its cache expires.
 */
async function refuseSoftDeletedCaller(ctx: HookEndpointContext) {
  const { path } = ctx;
  const request = ctx.request as Request | undefined;
  // A request from outside only: an in-process `auth.api` call, such as the
  // session lookup below, carries no request.
  if (!request || !path) return;
  // These start or end a session. The session hook covers the ones that start
  // one, and a stale cookie must not stop the next person from signing in.
  if (
    path.startsWith("/sign-in") ||
    path.startsWith("/sign-up") ||
    path.startsWith("/callback/") ||
    isSsoCallbackPath(path) ||
    isAuthSignOutPath(path)
  )
    return;
  if (!request.headers.get("cookie") && !request.headers.get("authorization"))
    return;

  let userId: string | undefined;
  try {
    userId = (await auth.api.getSession({ headers: request.headers }))?.user.id;
  } catch {
    // Not a session or an API key, such as an OAuth client's own credentials.
    return;
  }
  if (!userId || !(await UserModel.getSoftDeleted(userId))) return;
  logger.info(
    { userId, path },
    "[auth:beforeHook] Request refused: the identity provider deactivated this user",
  );
  throw new APIError("FORBIDDEN", {
    code: "ACCOUNT_DEACTIVATED",
    message: ACCOUNT_DEACTIVATED_MESSAGE,
  });
}

/**
 * Validates requests before they are processed by better-auth.
 *
 * Handles:
 * - Refusing users the identity provider deactivated
 * - Blocking invitations when disabled via environment variable
 * - Email validation for invitation requests
 * - Invitation-only sign-up enforcement
 * @public — exported for testability
 */
export async function handleBeforeHook(ctx: HookEndpointContext) {
  const { path, method, body } = ctx;
  const beforeRequest = ctx.request as Request | undefined;

  if (!path) {
    return ctx;
  }

  await refuseSoftDeletedCaller(ctx);

  logger.trace({ path, method }, "[auth:beforeHook] Processing auth request");
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  if (path === "/sso/register" && method === "POST" && !body.organizationId) {
    throw new APIError("FORBIDDEN", {
      message: "An organization is required for identity provider registration",
    });
  }
  if (isSsoCallbackPath(path)) {
    if (beforeRequest) ssoCallbackStartedAt.set(beforeRequest, new Date());
    const providerId = getSsoCallbackProviderId({
      path,
      requestUrl: beforeRequest?.url,
    });
    if (providerId) {
      const { default: IdentityProviderModel } =
        // oxlint-disable-next-line no-restricted-imports -- runtime-gated EE model import
        await import("@/models/identity-provider.ee");
      const provider = await IdentityProviderModel.findByProviderId(providerId);
      if (provider && !provider.organizationId) {
        throw new APIError("FORBIDDEN", {
          message: "Identity provider is not associated with an organization",
        });
      }
    }
  }
  // SPDX-SnippetEnd
  if (
    (path === "/organization/update-member-role" ||
      path === "/organization/invite-member") &&
    (typeof body.role === "string" || Array.isArray(body.role))
  ) {
    const rawRoles = Array.isArray(body.role) ? body.role : [body.role];
    if (!rawRoles.every((role: unknown) => typeof role === "string")) {
      throw new APIError("BAD_REQUEST", { message: "Roles must be strings" });
    }
    body.role = [
      ...new Set(
        (rawRoles as string[])
          .flatMap((role) => role.split(","))
          .map((role) => role.trim())
          .filter(Boolean),
      ),
    ].join(",");
    if (!body.role) {
      throw new APIError("BAD_REQUEST", {
        message: "At least one role is required",
      });
    }
  }

  if (isAuthSignOutPath(path)) {
    await stashSignOutSessionForAudit(ctx);
  }

  // better-auth's admin plugin only checks the system-level `users.role`
  // before impersonating; layer the org-level RBAC permission on top so
  // roles without member:impersonate cannot start an impersonated session.
  // (/admin/stop-impersonating stays ungated — exiting must always work.)
  // Two-factor authentication is enterprise-licensed (small-team allowance
  // applies): gate ENROLLMENT server-side, not just the settings card —
  // better-auth mounts these routes unconditionally. Verification and
  // disabling stay open so already-enrolled users are never locked out by a
  // lapsed license.
  if (path === "/two-factor/enable" && method === "POST") {
    if (!enterpriseTier.isCoreActive()) {
      throw new APIError("FORBIDDEN", {
        message:
          "Two-factor authentication is an enterprise feature. Please " +
          "contact sales@archestra.ai to enable it.",
      });
    }
  }

  if (path === "/admin/impersonate-user" && method === "POST") {
    await assertCallerCanImpersonate(ctx);
  } else if (path === "/admin/stop-impersonating" && method === "POST") {
    // Stash the impersonated session's identities now: the after-hook (which
    // writes the audit row) runs after better-auth has already deleted the
    // session that carries `impersonatedBy`.
    if (beforeRequest) {
      try {
        const headers = new Headers(beforeRequest.headers as HeadersInit);
        const resolved = await auth.api.getSession({ headers });
        const impersonatedBy = (
          resolved?.session as { impersonatedBy?: string | null } | undefined
        )?.impersonatedBy;
        if (resolved?.user && impersonatedBy) {
          const impersonator = await UserModel.getById(impersonatedBy);
          const organizationId =
            impersonator?.organizationId ??
            (await MemberModel.getFirstMembershipForUser(resolved.user.id))
              ?.organizationId;
          if (organizationId) {
            impersonationStopByRequest.set(beforeRequest, {
              impersonatorId: impersonatedBy,
              impersonatorName: impersonator?.name ?? null,
              impersonatorEmail: impersonator?.email ?? null,
              organizationId,
              targetUserId: resolved.user.id,
            });
          }
        }
      } catch (err) {
        logger.debug(
          { err },
          "[auth:audit] stop-impersonating stash: getSession failed",
        );
      }
    }
  } else if (path.startsWith("/admin/")) {
    await assertCallerCanUseAdminEndpoints(ctx);
  }

  // Subset-check the target role BEFORE the audit stash: better-auth's own
  // gate is only `member:update`, which must not be enough to hand out a
  // role more powerful than the caller's own (grant admin -> read what your
  // role withholds -> switch back). The endpoint better-auth serves is
  // /organization/update-member-role (verified live — the bare
  // /organization/update-member path 404s).
  if (path === "/organization/update-member-role" && method === "POST") {
    const role = body.role;
    if ((typeof role === "string" || Array.isArray(role)) && role.length > 0) {
      await assertCallerCanGrantMemberRole(ctx, role);
    }
  }

  if (
    path === "/organization/update-member-role" &&
    method === "POST" &&
    beforeRequest
  ) {
    const memberId = body.memberId as string | undefined;
    if (memberId) {
      const [existing] = await db
        .select({ id: schema.membersTable.id, role: schema.membersTable.role })
        .from(schema.membersTable)
        .where(eq(schema.membersTable.id, memberId))
        .limit(1);
      if (existing) {
        memberRoleUpdateByRequest.set(beforeRequest, {
          memberId,
          priorRole: existing.role,
        });
      }
    }
  }

  if (
    path === "/organization/remove-member" &&
    method === "POST" &&
    beforeRequest
  ) {
    const memberIdOrEmail = body.memberIdOrEmail as string | undefined;
    // Resolve the organization the way the endpoint itself does (explicit
    // body value, else the caller's active organization) and scope the
    // snapshot to it — an unscoped lookup could stash a same-email membership
    // from a different organization than the one the removal targets.
    let requestOrganizationId = body.organizationId as string | undefined;
    if (memberIdOrEmail && !requestOrganizationId) {
      try {
        const resolved = await auth.api.getSession({
          headers: new Headers(beforeRequest.headers as HeadersInit),
        });
        requestOrganizationId =
          resolved?.session?.activeOrganizationId ?? undefined;
      } catch (err) {
        logger.error(
          { err },
          "[auth] failed to resolve organization before member removal",
        );
      }
    }
    if (memberIdOrEmail && requestOrganizationId) {
      const [existing] = await db
        .select({
          id: schema.membersTable.id,
          userId: schema.membersTable.userId,
          organizationId: schema.membersTable.organizationId,
          role: schema.membersTable.role,
          email: schema.usersTable.email,
          name: schema.usersTable.name,
        })
        .from(schema.membersTable)
        .innerJoin(
          schema.usersTable,
          eq(schema.membersTable.userId, schema.usersTable.id),
        )
        .where(
          and(
            memberIdOrEmail.includes("@")
              ? eq(schema.usersTable.email, memberIdOrEmail)
              : eq(schema.membersTable.id, memberIdOrEmail),
            eq(schema.membersTable.organizationId, requestOrganizationId),
          ),
        )
        .limit(1);
      if (existing) {
        memberRemoveByRequest.set(beforeRequest, {
          memberId: existing.id,
          userId: existing.userId,
          organizationId: existing.organizationId,
          role: existing.role,
          email: existing.email,
          name: existing.name ?? null,
        });
      }
    }
  }

  if (path === "/organization/leave" && method === "POST" && beforeRequest) {
    const organizationId = body.organizationId as string | undefined;
    if (organizationId) {
      try {
        const resolved = await auth.api.getSession({
          headers: new Headers(beforeRequest.headers as HeadersInit),
        });
        if (resolved?.user) {
          const [existing] = await db
            .select({
              id: schema.membersTable.id,
              userId: schema.membersTable.userId,
              organizationId: schema.membersTable.organizationId,
              role: schema.membersTable.role,
              email: schema.usersTable.email,
              name: schema.usersTable.name,
            })
            .from(schema.membersTable)
            .innerJoin(
              schema.usersTable,
              eq(schema.membersTable.userId, schema.usersTable.id),
            )
            .where(
              and(
                eq(schema.membersTable.userId, resolved.user.id),
                eq(schema.membersTable.organizationId, organizationId),
              ),
            )
            .limit(1);
          if (existing) {
            memberLeaveByRequest.set(beforeRequest, {
              memberId: existing.id,
              userId: existing.userId,
              organizationId: existing.organizationId,
              role: existing.role,
              email: existing.email,
              name: existing.name ?? null,
            });
          }
        }
      } catch (err) {
        logger.error(
          { err },
          "[auth] failed to snapshot membership before organization leave",
        );
      }
    }
  }

  if (path === "/organization/list-invitations") {
    const session = await getInvitationSession(ctx);
    if (!session) throw new APIError("UNAUTHORIZED");
    const organizationId =
      ctx.query?.organizationId || session.session.activeOrganizationId;
    if (!organizationId || typeof organizationId !== "string") {
      throw new APIError("BAD_REQUEST", {
        message: "Organization ID is required",
      });
    }
    if (!(await canManageInvitations(session.user.id, organizationId))) {
      throw new APIError("FORBIDDEN", {
        message: "You do not have permission to list invitations",
      });
    }
  }

  // Block invitation creation when invitations are disabled
  if (path === "/organization/invite-member" && method === "POST") {
    logger.debug(
      { email: body.email, disableInvitations: config.auth.disableInvitations },
      "[auth:beforeHook] Processing invitation request",
    );
    if (config.auth.disableInvitations) {
      logger.debug(
        "[auth:beforeHook] Invitations are disabled, blocking request",
      );
      throw new APIError("FORBIDDEN", {
        message: "User invitations are disabled",
      });
    }

    if (!z.email().safeParse(body.email).success) {
      logger.debug(
        { email: body.email },
        "[auth:beforeHook] Invalid email format",
      );
      throw new APIError("BAD_REQUEST", {
        message: "Invalid email format",
      });
    }

    // Same no-escalation subset rule as update-member: the invited role is
    // applied verbatim on acceptance, so inviting (even yourself, via another
    // address) into a stronger role is the same escalation.
    const invitedRole = body.role;
    if (
      (typeof invitedRole === "string" || Array.isArray(invitedRole)) &&
      invitedRole.length > 0
    ) {
      await assertCallerCanGrantMemberRole(ctx, invitedRole);
    }

    return ctx;
  }

  // Block invitation cancellation when invitations are disabled
  if (path === "/organization/cancel-invitation" && method === "POST") {
    logger.debug(
      {
        invitationId: body.invitationId,
        disableInvitations: config.auth.disableInvitations,
      },
      "[auth:beforeHook] Processing invitation cancellation",
    );
    if (config.auth.disableInvitations) {
      logger.debug(
        "[auth:beforeHook] Invitations are disabled, blocking cancellation",
      );
      throw new APIError("FORBIDDEN", {
        message: "User invitations are disabled",
      });
    }
  }

  // Close every password-based entry point when basic auth is disabled.
  // The frontend already hides the sign-in form, but hiding a form is not a
  // control — without this the endpoints still accept valid credentials, so
  // "SSO only" would hold for the UI and not for the API.
  //
  // Sign-out is deliberately NOT blocked: people already holding a session
  // must always be able to end it. Sessions belonging to users who have no
  // federated account are revoked at boot by revokeBasicAuthOnlySessions().
  if (config.auth.disableBasicAuth) {
    // Verified against better-auth 1.6.22: api/routes/password.mjs declares
    // /request-password-reset, /reset-password and /verify-password.
    // "/forget-password" is NOT a route — it appears only in the rate-limiter's
    // path list — so blocking it matched nothing and left reset-initiation open.
    //
    // /admin/create-user is deliberately absent: creating users stays valid on
    // an SSO-only deployment, and its optional password is inert while
    // /sign-in/email is closed.
    const passwordPaths = [
      "/sign-in/email",
      "/sign-up/email",
      "/request-password-reset",
      "/reset-password",
      "/verify-password",
      "/change-password",
      "/admin/set-user-password",
    ];
    if (passwordPaths.some((blocked) => path.startsWith(blocked))) {
      logger.warn(
        { path, method },
        "[auth:beforeHook] blocked password endpoint — basic auth is disabled on this deployment",
      );
      throw new APIError("FORBIDDEN", {
        message:
          "Password sign-in is disabled on this deployment. Sign in with your identity provider.",
      });
    }
  }

  // Block direct sign-up without invitation (invitation-only registration)
  if (path.startsWith("/sign-up/email") && method === "POST") {
    const callbackURL = body.callbackURL as string | undefined;
    const invitationId = getInvitationIdFromSignUpBody(body, callbackURL);

    logger.debug(
      { email: body.email, hasInvitationId: !!invitationId },
      "[auth:beforeHook] Processing sign-up request",
    );

    if (!invitationId) {
      logger.debug("[auth:beforeHook] Sign-up without invitation ID blocked");
      throw new APIError("FORBIDDEN", {
        message:
          "Direct sign-up is disabled. You need an invitation to create an account.",
      });
    }

    // Validate the invitation exists and is pending
    const invitation = await InvitationModel.getById(invitationId);

    if (!invitation) {
      logger.debug({ invitationId }, "[auth:beforeHook] Invitation not found");
      throw new APIError("BAD_REQUEST", {
        message: "Invalid invitation ID",
      });
    }

    const { status, expiresAt } = invitation;
    logger.debug(
      { invitationId, status, expiresAt },
      "[auth:beforeHook] Invitation found, validating",
    );

    if (
      status !== "pending" &&
      !status?.startsWith(AUTO_PROVISIONED_INVITATION_STATUS)
    ) {
      logger.debug(
        { invitationId, status },
        "[auth:beforeHook] Invitation not pending",
      );
      throw new APIError("BAD_REQUEST", {
        message: `This invitation has already been ${status}`,
      });
    }

    // Check if invitation is expired
    if (expiresAt && expiresAt < new Date()) {
      logger.debug(
        { invitationId, expiresAt },
        "[auth:beforeHook] Invitation expired",
      );
      throw new APIError("BAD_REQUEST", {
        message:
          "The invitation link has expired, please contact your admin for a new invitation",
      });
    }

    // Validate email matches invitation
    if (body.email && invitation.email !== body.email) {
      logger.debug(
        { invitationEmail: invitation.email, bodyEmail: body.email },
        "[auth:beforeHook] Email mismatch",
      );
      throw new APIError("BAD_REQUEST", {
        message:
          "Email address does not match the invitation. You must use the invited email address.",
      });
    }

    // Handle auto-provisioned users: they already have a user record but no account.
    // Delete the placeholder user and re-create the invitation as "pending" so
    // better-auth can proceed with normal sign-up (creates fresh user + account).
    if (status?.startsWith(AUTO_PROVISIONED_INVITATION_STATUS)) {
      const [existingUser] = await db
        .select({
          id: schema.usersTable.id,
          softDeleted: schema.usersTable.softDeleted,
        })
        .from(schema.usersTable)
        .where(eq(schema.usersTable.email, invitation.email))
        .limit(1);

      // Replacing the placeholder would bring back a user the identity
      // provider deactivated (SCIM), as a new user with no `soft_deleted`.
      if (existingUser?.softDeleted) {
        logger.info(
          { userId: existingUser.id },
          "[auth:beforeHook] Sign-up refused: the identity provider deactivated this user",
        );
        throw new APIError("FORBIDDEN", {
          code: "ACCOUNT_DEACTIVATED",
          message: ACCOUNT_DEACTIVATED_MESSAGE,
        });
      }

      if (existingUser) {
        // Find another user for inviterId FK (the original will be cascade-deleted)
        const [inviterUser] = await db
          .select({ id: schema.usersTable.id })
          .from(schema.usersTable)
          .where(ne(schema.usersTable.id, existingUser.id))
          .limit(1);

        if (!inviterUser) {
          throw new APIError("BAD_REQUEST", {
            message: "Cannot complete signup",
          });
        }

        logger.info(
          { userId: existingUser.id, email: invitation.email },
          "[auth:beforeHook] Removing auto-provisioned placeholder for sign-up",
        );

        // Save invitation data before cascade delete removes it
        const savedInvitation = {
          id: invitation.id,
          organizationId: invitation.organizationId,
          email: invitation.email,
          role: invitation.role,
          expiresAt: invitation.expiresAt,
        };

        // Delete placeholder user (cascades to member, invitation, user tokens).
        // Through the model, not a raw delete: membership seeded the
        // placeholder a personal MCP gateway, and `agents.author_id` is
        // `set null`, so a raw delete would leave that gateway ownerless.
        await UserModel.delete(existingUser.id);

        // Re-create invitation as "pending" for better-auth's normal sign-up flow
        await db.insert(schema.invitationsTable).values({
          id: savedInvitation.id,
          organizationId: savedInvitation.organizationId,
          email: savedInvitation.email,
          role: savedInvitation.role,
          status: "pending",
          expiresAt: savedInvitation.expiresAt,
          inviterId: inviterUser.id,
        });

        logger.debug(
          { invitationId: savedInvitation.id },
          "[auth:beforeHook] Re-created invitation as pending for sign-up",
        );
      }
    }

    logger.debug(
      { invitationId },
      "[auth:beforeHook] Invitation validated successfully",
    );
    return ctx;
  }

  return ctx;
}

/**
 * Handles post-processing after better-auth operations.
 *
 * Handles:
 * - Filtering invitations in organization details
 * - Invalidating sessions when users are deleted
 * - Accepting invitations after sign-up
 * - Auto-accepting pending invitations on sign-in
 * - Setting active organization for new sessions
 * @public — exported for testability
 */
export async function handleAfterHook(ctx: HookEndpointContext) {
  const { path, method, body, context, request } = ctx;

  if (!path) {
    return ctx;
  }

  logger.trace({ path, method }, "[auth:afterHook] Processing post-auth hook");

  // SSO provisioning may have made the user a member during this callback.
  const ssoStartedAt = request && ssoCallbackStartedAt.get(request);
  if (request) ssoCallbackStartedAt.delete(request);
  if (ssoStartedAt && context?.newSession?.user)
    await openappaBatteriesService.recompileOrganizations(
      await MemberModel.findOrganizationIdsJoinedSince({
        userId: context.newSession.user.id,
        since: ssoStartedAt,
      }),
    );

  // The full organization response also embeds the invitation list. Keep the
  // member roster available independently of invitation management.
  if (path === "/organization/get-full-organization") {
    const organization = context.returned;
    if (
      organization &&
      typeof organization === "object" &&
      "id" in organization &&
      typeof organization.id === "string" &&
      "invitations" in organization
    ) {
      const session = await getInvitationSession(ctx);
      if (
        !session ||
        !(await canManageInvitations(session.user.id, organization.id))
      ) {
        return { ...organization, invitations: [] };
      }
    }
  }

  // Audit invitation sent
  if (path === "/organization/invite-member" && method === "POST" && request) {
    const email = body.email as string | undefined;
    const role = body.role as string | undefined;
    const orgId = body.organizationId as string | undefined;
    if (email && orgId) {
      try {
        const headers = new Headers(request.headers as HeadersInit);
        const resolved = await auth.api.getSession({ headers });
        if (resolved?.user && resolved?.session) {
          // Find the invitation that was just created so we have its id.
          // The same email may have older canceled/expired rows, so narrow to
          // the org + pending status and prefer the most recent.
          const invitation = await InvitationModel.findByEmail(email).then(
            (rows) =>
              rows
                .filter(
                  (r) => r.organizationId === orgId && r.status === "pending",
                )
                .sort(
                  (a, b) =>
                    (b.createdAt?.getTime() ?? 0) -
                    (a.createdAt?.getTime() ?? 0),
                )[0] ?? null,
          );
          await AuditLogModel.create({
            organizationId: orgId,
            actorId: resolved.user.id,
            actorType: "user",
            actorName: resolved.user.name ?? null,
            actorEmail: resolved.user.email,
            action: "invitation.created",
            outcome: "success",
            resourceType: "invitation",
            resourceId: invitation?.id ?? null,
            before: null,
            after: { email, role: role ?? null },
            httpMethod: "POST",
            httpPath: path,
            httpRoute: null,
            httpStatus: null,
            requestId: null,
            sourceIp: resolveAuthClientIp(request),
            userAgent: request.headers.get("user-agent") ?? null,
            occurredAt: new Date(),
          });
        }
      } catch (err) {
        logger.error(
          { err },
          "[auth:audit] failed to write invite-member audit row",
        );
        reportAuditWriteFailure({ source: "auth", resourceType: "invitation" });
      }
    }
  }

  // Audit invitation accepted by an already-authenticated user
  if (
    path === "/organization/accept-invitation" &&
    method === "POST" &&
    request
  ) {
    const invitationId = body.invitationId as string | undefined;
    if (invitationId) {
      try {
        const headers = new Headers(request.headers as HeadersInit);
        const resolved = await auth.api.getSession({ headers });
        if (resolved?.user && resolved?.session) {
          const invitation = await InvitationModel.getById(invitationId);
          if (invitation) {
            await AuditLogModel.create({
              organizationId: invitation.organizationId,
              actorId: resolved.user.id,
              actorType: "user",
              actorName: resolved.user.name ?? null,
              actorEmail: resolved.user.email,
              action: "member.created",
              outcome: "success",
              resourceType: "member",
              resourceId: invitationId,
              before: null,
              after: {
                email: invitation.email,
                role: invitation.role ?? null,
                invitationId,
              },
              httpMethod: "POST",
              httpPath: path,
              httpRoute: null,
              httpStatus: null,
              requestId: null,
              sourceIp: resolveAuthClientIp(request),
              userAgent: request.headers.get("user-agent") ?? null,
              occurredAt: new Date(),
            });
          }
        }
      } catch (err) {
        logger.error(
          { err },
          "[auth:audit] failed to write accept-invitation audit row",
        );
        reportAuditWriteFailure({ source: "auth", resourceType: "member" });
      }
      // Membership may have been created by better-auth's adapter rather
      // than MemberModel; resync the system-level user.role.
      try {
        const headers = new Headers(request.headers as HeadersInit);
        const resolved = await auth.api.getSession({ headers });
        const invitation = await InvitationModel.getById(invitationId);
        if (resolved?.user && invitation) {
          await syncSystemRoleWithOrgPermissions(
            resolved.user.id,
            invitation.organizationId,
          );
        }
      } catch (err) {
        logger.error(
          { err },
          "[auth] failed to sync system role after invitation accept",
        );
      }
    }
  }

  // Audit the impersonation lifecycle. The start row is written only when
  // better-auth actually minted the impersonated session (newSession); the
  // stop stash only exists when the caller really was impersonating.
  if (path === "/admin/impersonate-user" && method === "POST" && request) {
    const stash = impersonationStartByRequest.get(request);
    impersonationStartByRequest.delete(request);
    if (stash && context?.newSession) {
      await writeImpersonationAuditLog({
        stash,
        action: "auth.impersonation_started",
        outcome: "success",
        path,
        request,
      });
    }
  }
  if (path === "/admin/stop-impersonating" && method === "POST" && request) {
    const stash = impersonationStopByRequest.get(request);
    impersonationStopByRequest.delete(request);
    if (stash) {
      await writeImpersonationAuditLog({
        stash,
        action: "auth.impersonation_stopped",
        outcome: "success",
        path,
        request,
      });
    }
  }

  // Audit member role changes
  if (
    path === "/organization/update-member-role" &&
    method === "POST" &&
    request
  ) {
    const stash = memberRoleUpdateByRequest.get(request);
    memberRoleUpdateByRequest.delete(request);
    const newRole = body.role as string | undefined;
    if (stash && newRole && stash.priorRole !== newRole) {
      try {
        const headers = new Headers(request.headers as HeadersInit);
        const resolved = await auth.api.getSession({ headers });
        if (resolved?.user && resolved?.session) {
          const [member] = await db
            .select({
              userId: schema.membersTable.userId,
              organizationId: schema.membersTable.organizationId,
            })
            .from(schema.membersTable)
            .where(eq(schema.membersTable.id, stash.memberId))
            .limit(1);
          if (member) {
            await AuditLogModel.create({
              organizationId: member.organizationId,
              actorId: resolved.user.id,
              actorType: "user",
              actorName: resolved.user.name ?? null,
              actorEmail: resolved.user.email,
              action: "member.role_updated",
              outcome: "success",
              resourceType: "member",
              resourceId: stash.memberId,
              before: { role: stash.priorRole },
              after: { role: newRole },
              httpMethod: "POST",
              httpPath: path,
              httpRoute: null,
              httpStatus: null,
              requestId: null,
              sourceIp: resolveAuthClientIp(request),
              userAgent: request.headers.get("user-agent") ?? null,
              occurredAt: new Date(),
            });
          }
        }
      } catch (err) {
        logger.error(
          { err },
          "[auth:audit] failed to write member role update audit row",
        );
        reportAuditWriteFailure({ source: "auth", resourceType: "member" });
      }
    }
    // better-auth's adapter wrote the member row directly (bypassing
    // MemberModel), so resync the system-level user.role here.
    const changedMemberId = body.memberId as string | undefined;
    if (changedMemberId) {
      try {
        const [member] = await db
          .select({
            userId: schema.membersTable.userId,
            organizationId: schema.membersTable.organizationId,
          })
          .from(schema.membersTable)
          .where(eq(schema.membersTable.id, changedMemberId))
          .limit(1);
        if (member) {
          await syncSystemRoleWithOrgPermissions(
            member.userId,
            member.organizationId,
          );
        }
      } catch (err) {
        logger.error(
          { err },
          "[auth] failed to sync system role after member role update",
        );
      }
    }
  }

  // Audit member removal
  if (path === "/organization/remove-member" && method === "POST" && request) {
    const stash = memberRemoveByRequest.get(request);
    memberRemoveByRequest.delete(request);
    // After-hooks also run when better-auth REJECTED the operation (it turns
    // the endpoint's APIError into a response before dispatching them), so the
    // stash alone doesn't prove a removal happened. Re-check the membership —
    // otherwise a failed removal would still write a member.deleted audit row
    // and purge a member's personal resources.
    if (stash && !(await membershipStillExists(stash))) {
      // The admin who removed the member receives their shared resources.
      let actorUserId: string | null = null;
      try {
        const headers = new Headers(request.headers as HeadersInit);
        const resolved = await auth.api.getSession({ headers });
        actorUserId = resolved?.user?.id ?? null;
        if (resolved?.user && resolved?.session) {
          await AuditLogModel.create({
            organizationId: stash.organizationId,
            actorId: resolved.user.id,
            actorType: "user",
            actorName: resolved.user.name ?? null,
            actorEmail: resolved.user.email,
            action: "member.deleted",
            outcome: "success",
            resourceType: "member",
            resourceId: stash.memberId,
            before: {
              email: stash.email,
              name: stash.name,
              role: stash.role,
            },
            after: null,
            httpMethod: "POST",
            httpPath: path,
            httpRoute: null,
            httpStatus: null,
            requestId: null,
            sourceIp: resolveAuthClientIp(request),
            userAgent: request.headers.get("user-agent") ?? null,
            occurredAt: new Date(),
          });
        }
      } catch (err) {
        logger.error(
          { err },
          "[auth:audit] failed to write remove-member audit row",
        );
        reportAuditWriteFailure({ source: "auth", resourceType: "member" });
      }
      // Membership is gone; strip any synced system-level admin role.
      try {
        await syncSystemRoleWithOrgPermissions(
          stash.userId,
          stash.organizationId,
        );
      } catch (err) {
        logger.error(
          { err },
          "[auth] failed to sync system role after member removal",
        );
      }
      await cleanupAfterMembershipRemoval({
        ...stash,
        recipientId: actorUserId,
        actorId: actorUserId,
      });
      await openappaBatteriesService.recompileOrganizations([
        stash.organizationId,
      ]);
    }
  }

  // Self-service leave: better-auth mounts this endpoint unconditionally, and
  // it removes the membership exactly like remove-member — audit it and clean
  // up the same way.
  if (path === "/organization/leave" && method === "POST" && request) {
    const stash = memberLeaveByRequest.get(request);
    memberLeaveByRequest.delete(request);
    // Same rejected-operation guard as remove-member above.
    if (stash && !(await membershipStillExists(stash))) {
      try {
        await AuditLogModel.create({
          organizationId: stash.organizationId,
          actorId: stash.userId,
          actorType: "user",
          actorName: stash.name,
          actorEmail: stash.email,
          action: "member.deleted",
          outcome: "success",
          resourceType: "member",
          resourceId: stash.memberId,
          before: {
            email: stash.email,
            name: stash.name,
            role: stash.role,
          },
          after: null,
          httpMethod: "POST",
          httpPath: path,
          httpRoute: null,
          httpStatus: null,
          requestId: null,
          sourceIp: resolveAuthClientIp(request),
          userAgent: request.headers.get("user-agent") ?? null,
          occurredAt: new Date(),
        });
      } catch (err) {
        logger.error(
          { err },
          "[auth:audit] failed to write organization-leave audit row",
        );
        reportAuditWriteFailure({ source: "auth", resourceType: "member" });
      }
      try {
        await syncSystemRoleWithOrgPermissions(
          stash.userId,
          stash.organizationId,
        );
      } catch (err) {
        logger.error(
          { err },
          "[auth] failed to sync system role after organization leave",
        );
      }
      await cleanupAfterMembershipRemoval(stash);
      await openappaBatteriesService.recompileOrganizations([
        stash.organizationId,
      ]);
    }
  }

  // Invalidate all sessions when user is deleted
  if (path === "/admin/remove-user" && method === "POST") {
    const userId = body.userId as string | undefined;

    if (userId) {
      // Delete all sessions for this user
      logger.debug(
        { userId },
        "[auth:afterHook] Invalidating all sessions for removed user",
      );
      try {
        await SessionModel.deleteAllByUserId(userId);
        logger.info(`✅ All sessions for user ${userId} invalidated`);
      } catch (error) {
        logger.error({ err: error }, "❌ Failed to invalidate user sessions:");
      }
    }
  }

  // NOTE: User deletion on member removal is handled in routes/auth.ts
  // Better-auth handles member deletion, we just clean up orphaned users

  // Capture sign-out audit event (session is often cleared before/without
  // reliable context in the after hook — see stashSignOutSessionForAudit).
  //
  // This block MUST return nothing (never `return ctx`). better-auth serializes
  // an after-hook's return value as the HTTP response body, so returning `ctx`
  // ships the entire AuthContext — including `secret` (ARCHESTRA_AUTH_SECRET) —
  // to the (unauthenticated) sign-out caller. Return undefined to keep the
  // endpoint's own `{ success: true }` body.
  if (isAuthSignOutPath(path)) {
    const fromBefore = consumeStashedSignOutSession(request);
    if (fromBefore) {
      void writeAuthAuditLog({
        user: fromBefore.user,
        session: fromBefore.session,
        action: "auth.signed_out",
        path,
        request,
      }).catch((err) =>
        logger.error(
          { err },
          "[auth:audit] failed to write sign-out audit row (pre-hook capture)",
        ),
      );
      return;
    }

    const sessionCtx = context?.session as
      | {
          user?: { id: string; email: string; name?: string | null };
          session?: { id: string; activeOrganizationId?: string | null };
        }
      | undefined;
    if (sessionCtx?.user && sessionCtx?.session) {
      void writeAuthAuditLog({
        user: sessionCtx.user,
        session: sessionCtx.session,
        action: "auth.signed_out",
        path,
        request,
      }).catch((err) =>
        logger.error(
          { err },
          "[auth:audit] failed to write sign-out audit row",
        ),
      );
    } else {
      // better-auth may not always populate context.session on sign-out
      // (e.g. revoke-session or token-based flows).  Try to resolve the
      // actor from the incoming request headers so we still capture the event.
      logger.debug(
        { path, hasContext: !!context, hasSession: !!sessionCtx },
        "[auth:afterHook] sign-out: context.session not populated, attempting header-based resolution",
      );
      try {
        const headers = new Headers(
          request?.headers as HeadersInit | undefined,
        );
        const resolved = await auth.api.getSession({ headers });
        if (resolved?.user && resolved?.session) {
          void writeAuthAuditLog({
            user: resolved.user,
            session: resolved.session,
            action: "auth.signed_out",
            path,
            request,
          }).catch((err) =>
            logger.error(
              { err },
              "[auth:audit] failed to write sign-out audit row (fallback)",
            ),
          );
        } else {
          logger.debug(
            "[auth:afterHook] sign-out: could not resolve session from headers either, skipping audit",
          );
        }
      } catch (err) {
        logger.debug(
          { err },
          "[auth:afterHook] sign-out: header-based session resolution failed, skipping audit",
        );
      }
    }
    return;
  }

  if (path.startsWith("/sign-up")) {
    const newSession = context?.newSession;

    if (newSession) {
      const { user, session } = newSession;

      logger.debug(
        { userId: user.id, email: user.email },
        "[auth:afterHook] Processing sign-up completion",
      );

      // Check if this is an invitation sign-up
      const callbackURL = body.callbackURL as string | undefined;
      const invitationId = getInvitationIdFromSignUpBody(body, callbackURL);

      if (invitationId) {
        logger.debug(
          { invitationId, userId: user.id },
          "[auth:afterHook] Accepting invitation after sign-up",
        );
        // Accept first so the membership row exists when writeAuthAuditLog
        // falls back to MemberModel.getFirstMembershipForUser for the org.
        await InvitationModel.accept(session, user, invitationId);
        await refreshSessionCookieCache(ctx, newSession);
      } else {
        logger.debug(
          { userId: user.id },
          "[auth:afterHook] Direct sign-up (no invitation id)",
        );
      }

      // Audit every completed sign-up (invitation-based or direct).  For
      // direct sign-ups the org resolves via getFirstMembershipForUser inside
      // writeAuthAuditLog; if the user has no membership yet the audit row
      // is skipped (logged as debug) instead of throwing.
      void writeAuthAuditLog({
        user,
        session,
        action: "auth.signed_up",
        path,
        request,
      }).catch((err) =>
        logger.error({ err }, "[auth:audit] failed to write sign-up audit row"),
      );
      return;
    }
  }

  // Handle both regular sign-in and SSO callback
  if (path.startsWith("/sign-in") || path.startsWith("/sso/callback")) {
    const newSession = context?.newSession;

    if (newSession?.user && newSession?.session) {
      const sessionId = newSession.session.id;
      const userId = newSession.user.id;
      const { user, session } = newSession;

      logger.debug(
        { userId, email: user.email, path },
        "[auth:afterHook] Processing sign-in/SSO callback",
      );

      const providerIdHint = path.startsWith("/sso/callback")
        ? getSsoCallbackProviderId({
            path,
            requestUrl: request?.url,
          })
        : undefined;

      if (providerIdHint) {
        await assertSsoEmailDomainAllowed({
          providerId: providerIdHint,
          userEmail: user.email,
          userId,
          sessionId,
        });
      }

      // Audit: successful sign-in or SSO callback (fires after domain check so
      // rejected SSO logins that throw above never produce a row)
      const authAction: AuditEventName = path.startsWith("/sso/callback")
        ? "auth.sso_callback"
        : "auth.signed_in";
      void writeAuthAuditLog({
        user,
        session,
        action: authAction,
        path,
        request,
        ...(providerIdHint ? { providerId: providerIdHint } : {}),
      }).catch((err) =>
        logger.error({ err }, "[auth:audit] failed to write sign-in audit row"),
      );

      // Auto-accept any pending invitations for this user's email
      try {
        const pendingInvitation = await InvitationModel.findPendingByEmail(
          user.email,
        );

        if (pendingInvitation) {
          logger.info(
            `🔗 Auto-accepting pending invitation ${pendingInvitation.id} for user ${user.email}`,
          );
          await InvitationModel.accept(session, user, pendingInvitation.id);
          await refreshSessionCookieCache(ctx, newSession);
          await openappaBatteriesService.recompileOrganizations([
            pendingInvitation.organizationId,
          ]);
        } else {
          logger.debug(
            { email: user.email },
            "[auth:afterHook] No pending invitation found for user",
          );
        }
      } catch (error) {
        logger.error({ err: error }, "❌ Failed to auto-accept invitation:");
      }

      try {
        if (!newSession.session.activeOrganizationId) {
          logger.debug(
            { userId },
            "[auth:afterHook] No active organization, looking up first membership",
          );
          const userMembership =
            await MemberModel.getFirstMembershipForUser(userId);

          if (userMembership) {
            logger.debug(
              { userId, organizationId: userMembership.organizationId },
              "[auth:afterHook] Setting active organization from membership",
            );
            await SessionModel.patch(sessionId, {
              activeOrganizationId: userMembership.organizationId,
            });
            await refreshSessionCookieCache(ctx, newSession);

            logger.info(
              `✅ Active organization set for user ${newSession.user.email}`,
            );
          } else {
            logger.debug(
              { userId },
              "[auth:afterHook] No membership found for user",
            );
          }
        }
      } catch (error) {
        logger.error({ err: error }, "❌ Failed to set active organization:");
      }

      // Ensure user has a personal default chat agent (idempotent)
      const orgId =
        newSession.session.activeOrganizationId ||
        (await MemberModel.getFirstMembershipForUser(userId))?.organizationId;
      if (orgId) {
        try {
          await AgentModel.ensurePersonalChatAgent({
            userId,
            organizationId: orgId,
          });
        } catch (error) {
          logger.error(
            { err: error },
            "Failed to ensure personal chat agent on sign-in",
          );
        }
        try {
          await AgentModel.ensurePersonalMcpGateway({
            userId,
            organizationId: orgId,
          });
        } catch (error) {
          logger.error(
            { err: error },
            "Failed to ensure personal MCP gateway on sign-in",
          );
        }
      }

      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      // SSO Role & Team Sync: Synchronize role and team memberships based on SSO claims
      // Only applies to SSO logins (not regular email/password logins)
      if (path.startsWith("/sso/callback")) {
        logger.debug(
          { userId, email: user.email, providerIdHint },
          "[auth:afterHook] Processing SSO role and team sync",
        );

        // Sync role first (based on role mapping rules)
        await syncSsoRole(userId, user.email, providerIdHint);

        // Then sync teams (based on SSO groups)
        await syncSsoTeams(userId, user.email, providerIdHint);
      }
      // SPDX-SnippetEnd
    }
  }
}

/**
 * Re-issue the session cookie cache from the stored session.
 *
 * Better Auth writes the cache when it creates the session, before the
 * after-hook accepts an invitation or picks the first membership and stores
 * the active organization. Without this the browser holds a session without
 * an organization until the cache expires, and every organization-scoped
 * screen reads as empty for that window. When two-factor sign-in is still
 * pending, the two-factor plugin's after-hook runs later and expires this
 * cookie again, so this never hands out a session that 2FA withholds.
 */
async function refreshSessionCookieCache(
  ctx: HookEndpointContext,
  newSession: { session: { id: string }; user: User },
): Promise<void> {
  try {
    const [session] = await SessionModel.getById(newSession.session.id);
    if (!session) return;
    // The hook receives the endpoint's own context; HookEndpointContext only
    // marks `method` optional (the two-factor plugin sets cookies on it too).
    await setCookieCache(
      ctx as GenericEndpointContext,
      { session, user: newSession.user },
      false,
    );
  } catch (err) {
    logger.error(
      { err, sessionId: newSession.session.id },
      "[auth:afterHook] Failed to refresh the session cookie cache",
    );
  }
}

function isSsoCallbackPath(path: string): boolean {
  return ["/sso/callback/", "/sso/saml2/callback/", "/sso/saml2/sp/acs/"].some(
    (prefix) => path.startsWith(prefix),
  );
}

async function recomposeOrganizationsOf(userId: string): Promise<void> {
  await openappaBatteriesService.recompileOrganizations(
    await MemberModel.findOrganizationIdsByUserId(userId),
  );
}

async function recomposeOrganizationOf(params: {
  member: { organizationId: string };
}): Promise<void> {
  await openappaBatteriesService.recompileOrganizations([
    params.member.organizationId,
  ]);
}

// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
function getSsoCallbackProviderId(params: {
  path: string;
  requestUrl?: string;
}): string | undefined {
  const callbackPrefixes = [
    "/sso/callback/",
    "/sso/saml2/callback/",
    "/sso/saml2/sp/acs/",
  ];

  const providerFromPath = (pathname: string) => {
    for (const prefix of callbackPrefixes) {
      const callbackIndex = pathname.indexOf(prefix);
      if (callbackIndex < 0) continue;
      const providerId = pathname
        .slice(callbackIndex + prefix.length)
        .split("/")[0];
      if (providerId && !providerId.startsWith(":")) return providerId;
    }
    return undefined;
  };

  if (params.requestUrl) {
    try {
      const providerId = providerFromPath(new URL(params.requestUrl).pathname);
      if (providerId) return providerId;
    } catch {
      // Fall back to the normalized route path below.
    }
  }

  return providerFromPath(params.path);
}

async function assertSsoEmailDomainAllowed(params: {
  providerId: string;
  userEmail: string;
  userId: string;
  sessionId: string;
}) {
  const { default: IdentityProviderModel } =
    // oxlint-disable-next-line no-restricted-imports -- runtime-gated EE model import
    await import("@/models/identity-provider.ee");
  const provider = await IdentityProviderModel.findByProviderId(
    params.providerId,
  );

  if (!provider) return;
  if (
    provider.organizationId &&
    (!provider.domain ||
      emailMatchesAllowedIdentityProviderDomains(
        params.userEmail,
        provider.domain,
      ))
  ) {
    return;
  }

  await cleanupRejectedSsoLogin({
    providerId: params.providerId,
    organizationId: provider.organizationId,
    userId: params.userId,
    sessionId: params.sessionId,
  });
  logger.warn(
    {
      providerId: params.providerId,
      emailDomain: getEmailDomain(params.userEmail),
      providerDomain: provider.domain,
    },
    "[auth:afterHook] SSO login denied because user email domain does not match identity provider domain",
  );

  throw new APIError("FORBIDDEN", {
    message: "Your email domain is not allowed for this identity provider.",
  });
}

/**
 * Whether the stashed membership still exists — the discriminator between a
 * removal that succeeded and one better-auth rejected after the before-hook
 * had already stashed its snapshot.
 */
async function membershipStillExists(params: {
  userId: string;
  organizationId: string;
}): Promise<boolean> {
  return (
    (await MemberModel.getByUserId(params.userId, params.organizationId)) !=
    null
  );
}

async function cleanupRejectedSsoLogin(params: {
  providerId: string;
  organizationId: string | null;
  userId: string;
  sessionId: string;
}) {
  await withDbTransaction(async (tx) => {
    await SessionModel.deleteById(params.sessionId, tx);
    await AccountModel.deleteByUserIdAndProviderId({
      userId: params.userId,
      providerId: params.providerId,
      tx,
    });

    const accounts = await AccountModel.getAllByUserId(params.userId, tx);

    if (accounts.length === 0 && params.organizationId) {
      await MemberModel.deleteByMemberOrUserId(
        params.userId,
        params.organizationId,
        tx,
      );
    }

    const hasMembership = await MemberModel.hasAnyMembership(params.userId, tx);

    if (accounts.length === 0 && !hasMembership) {
      await UserModel.delete(params.userId, tx);
    }
  });
}
// SPDX-SnippetEnd

/**
 * Writes a single auth-event row to audit_logs.
 * Always called with `void … .catch(logger.error)` so it never blocks or throws.
 */
async function writeAuthAuditLog(params: {
  user: { id: string; name?: string | null; email: string };
  session: { id: string; activeOrganizationId?: string | null };
  action: AuditEventName;
  path: string;
  request?: Request;
  providerId?: string;
}): Promise<void> {
  const { user, session, action, path, request, providerId } = params;

  const organizationId =
    session.activeOrganizationId ??
    (await MemberModel.getFirstMembershipForUser(user.id))?.organizationId;

  if (!organizationId) {
    logger.debug(
      { userId: user.id, action },
      "[auth:audit] skipping: no organization found for actor",
    );
    return;
  }

  const sourceIp = resolveAuthClientIp(request);
  const userAgent = request?.headers.get("user-agent") ?? null;

  // SSO callbacks are actor_type="sso"; all other auth events are actor_type="user".
  const actorType = action === "auth.sso_callback" ? "sso" : "user";

  let after: Record<string, unknown> | null = null;
  if (action === "auth.signed_in" || action === "auth.sso_callback") {
    after = { sessionId: session.id };
    if (providerId) {
      after.providerId = providerId;
    }
  } else if (action === "auth.signed_out") {
    after = { sessionId: session.id, ended: true };
  } else if (action === "auth.signed_up") {
    after = { sessionId: session.id, userId: user.id };
  }

  try {
    await AuditLogModel.create({
      organizationId,
      actorId: user.id,
      actorType,
      actorName: user.name ?? null,
      actorEmail: user.email,
      action,
      outcome: "success",
      resourceType: "auth",
      resourceId: user.id,
      before: null,
      after,
      httpMethod: "POST",
      httpPath: path,
      httpRoute: null,
      httpStatus: null,
      // better-auth operates on Web Request objects; Fastify's request.id is not
      // accessible here. requestId is null for all auth-surface audit rows.
      requestId: null,
      sourceIp,
      userAgent,
      occurredAt: new Date(),
    });
  } catch (err) {
    reportAuditWriteFailure({ source: "auth", resourceType: "auth" });
    throw err;
  }
}

function getInvitationSession(ctx: HookEndpointContext) {
  return auth.api.getSession({
    headers: ctx.headers ?? new Headers(ctx.request?.headers),
  });
}

async function canManageInvitations(userId: string, organizationId: string) {
  const permissions = await UserModel.getUserPermissions(
    userId,
    organizationId,
  );
  return permissions.invitation?.includes("create") ?? false;
}

/**
 * Resolve the client IP for auth audit events. Better-auth hands us a Web
 * `Request` with no socket-level remote address.
 *
 * Priority:
 * 1. `x-archestra-client-ip` — injected by the Fastify auth route handlers
 *    from `request.ip` after stripping any client-supplied copy. When present
 *    this is the most trustworthy source because Fastify has already applied
 *    the `trustProxy` / `ARCHESTRA_TRUST_PROXY` setting.
 * 2. `x-forwarded-for` — forwarded verbatim from the Fastify request. Used as
 *    a fallback for deployments where `socket.remoteAddress` is unavailable
 *    (e.g. Unix-socket listeners) or where `ARCHESTRA_TRUST_PROXY` has not
 *    been configured. Note: without a trusted-proxy config this value can be
 *    set by clients; IPs here are informational and not used for access control.
 */
function resolveAuthClientIp(request: Request | undefined): string | null {
  if (!request) return null;
  const injected = request.headers.get("x-archestra-client-ip");
  if (injected) return injected;
  const forwardedFor = request.headers.get("x-forwarded-for");
  if (forwardedFor) {
    const first = forwardedFor.split(",")[0]?.trim();
    if (first) return first;
  }
  return null;
}

function getInvitationIdFromSignUpBody(
  body: Record<string, unknown>,
  callbackURL: string | undefined,
): string | undefined {
  const bodyInvitationId = body.invitationId;
  if (typeof bodyInvitationId === "string" && bodyInvitationId.trim()) {
    return bodyInvitationId.trim();
  }

  if (!callbackURL) {
    return undefined;
  }

  try {
    const url = new URL(callbackURL, "http://localhost");
    return url.searchParams.get("invitationId") ?? undefined;
  } catch {
    return undefined;
  }
}

function jwtWithExistingSchema() {
  const plugin = jwt(JWT_PLUGIN_OPTIONS);
  // Declare the four fields the RS256 adapter persists. Other algorithms need
  // stored algorithm metadata before they can be enabled.
  const { publicKey, privateKey, createdAt, expiresAt } =
    plugin.schema.jwks.fields;
  return {
    ...plugin,
    schema: {
      ...plugin.schema,
      jwks: {
        ...plugin.schema.jwks,
        fields: { publicKey, privateKey, createdAt, expiresAt },
      },
    },
  };
}
