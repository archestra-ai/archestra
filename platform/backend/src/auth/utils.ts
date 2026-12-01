import type { IncomingHttpHeaders } from "node:http";
import {
  type Action,
  ADMIN_ROLE_NAME,
  isPermissionActionGranted,
  type Permissions,
  PLATFORM_ADMIN_ROLE_NAME,
  type Resource,
} from "@archestra/shared";
import { buildForbiddenErrorMessage } from "@archestra/shared/access-control";
import { requestScope } from "@/auth/request-scope";
import {
  isServiceAccountUserId,
  SERVICE_ACCOUNT_USER_ID_PREFIX,
} from "@/auth/service-account-user-id";
import logger from "@/logging";
import { port } from "@/models/ports";
import RoleCompositionModel from "@/models/role-composition";
import ServiceAccountModel from "@/models/service-account";
import UserModel from "@/models/user";
import type { SelectServiceAccount } from "@/types";

/**
 * Result of a permission check. On failure, `missingPermissions` names the
 * exact `resource:action` pairs the caller lacks (when the check got far
 * enough to know), so 403 responses can say why access was denied.
 */
type PermissionCheckResult = {
  success: boolean;
  error: Error | null;
  missingPermissions?: Permissions;
};

export const hasPermission = async (
  permissions: Permissions,
  requestHeaders: IncomingHttpHeaders,
  serviceAccount?: SelectServiceAccount,
  /**
   * DB-fresh caller identity (request.user.id / request.organizationId) when
   * the auth middleware already resolved it — skips re-deriving the identity
   * from the session.
   */
  userContext?: { userId: string; organizationId: string },
): Promise<PermissionCheckResult> => {
  const headers = new Headers(requestHeaders as HeadersInit);
  logger.trace(
    { permissionCount: Object.keys(permissions).length },
    "[hasPermission] Checking permissions",
  );
  // Outside the try below, which reads any failure as "no session": an
  // unbound port or a Better Auth instance that fails to load is a fault.
  const authSessions = await port("authSessions");

  try {
    if (serviceAccount) {
      return await checkServiceAccountPermissions({
        serviceAccount,
        permissions,
      });
    }

    // Authorization is evaluated against the database (member role + custom
    // roles), NOT via better-auth's session-resolved hasPermission: the
    // session cookie cache (see session.cookieCache in better-auth config)
    // can carry a stale activeOrganizationId snapshot — e.g. a session
    // created by sign-up-with-invitation caches `null` until the TTL lapses,
    // denying every org-scoped request for that window. The cookie is only
    // trusted for IDENTITY (user id, which sign-in/sign-up always rewrite);
    // role and organization come from the DB on every check, matching the
    // request.organizationId the route handler will execute under.
    if (userContext) {
      return await checkUserPermissions({ ...userContext, permissions });
    }

    const session = await authSessions.getSession({ headers });
    if (!session?.user?.id) {
      throw new Error("No session");
    }
    const { organizationId } = await UserModel.getById(session.user.id);
    if (!organizationId) {
      return { success: false, error: new Error("Forbidden") };
    }
    const result = await checkUserPermissions({
      userId: session.user.id,
      organizationId,
      permissions,
    });
    logger.trace(
      { success: result.success },
      "[hasPermission] Session-based permission check result",
    );
    return result;
  } catch (error) {
    logger.trace(
      { error: error instanceof Error ? error.message : "unknown" },
      "[hasPermission] Session permission check failed, trying token auth fallback",
    );

    const authHeader = headers.get("authorization");
    if (!authHeader) {
      logger.trace("[hasPermission] No valid API key provided");
      return { success: false, error: new Error("No API key provided") };
    }

    const apiKeyPermissionResult = await checkApiKeyPermissions({
      apiKey: authHeader,
      permissions,
    });
    if (apiKeyPermissionResult) {
      return apiKeyPermissionResult;
    }

    /**
     * Session permission checks can throw when no session is present. At this
     * point the Authorization header may be either a personal API key or a
     * service account token, so the service-account fallback is intentional.
     */
    const serviceAccountPermissionResult =
      await checkServiceAccountTokenPermissions({
        token: authHeader,
        permissions,
      });
    if (serviceAccountPermissionResult) {
      return serviceAccountPermissionResult;
    }

    return { success: false, error: new Error("Invalid API key") };
  }
};

/**
 * Check if a user has a specific permission based on their role.
 */
export const userHasPermission = async (
  userId: string,
  organizationId: string,
  resource: Resource,
  action: Action,
): Promise<boolean> => {
  const permissions = await getPermissionsForUserContext({
    userId,
    organizationId,
  });

  return isPermissionActionGranted({
    resource,
    grantedActions: permissions[resource] ?? [],
    requiredAction: action,
  });
};

/**
 * Whether the caller holds one of the organization's built-in admin roles.
 *
 * This is a ROLE check, deliberately not a permission check: it is the gate for
 * irreversible actions (permanent deletion) where "someone was granted this
 * capability" is not enough — a custom role carrying, say, `project:admin` is
 * an oversight role, not an owner of the deployment. Both built-in admin roles
 * qualify; every custom role, however broad, does not.
 *
 * Membership is read from the database on every call, matching the rest of
 * authorization here (never the session cookie, which can carry a stale
 * organization snapshot). A service account has no member row, so it is never a
 * global admin — automation cannot destroy data past the point of recovery.
 */
export const isGlobalAdmin = async (
  userId: string,
  organizationId: string,
): Promise<boolean> => {
  const sources = await RoleCompositionModel.getUserSources({
    userId,
    organizationId,
  });
  return sources.some(
    (source) =>
      source.role === ADMIN_ROLE_NAME ||
      source.role === PLATFORM_ADMIN_ROLE_NAME,
  );
};

/**
 * Whether the caller holds one of the organization's built-in admin roles, a
 * service account included.
 *
 * For organization settings an administrator can change and change back, such
 * as the runtime tiers, which automation (Terraform under a service account)
 * manages. A custom role never qualifies, as in {@link isGlobalAdmin}.
 * Irreversible actions keep to `isGlobalAdmin`, which no service account
 * passes.
 */
export const holdsBuiltInAdminRole = async (
  userId: string,
  organizationId: string,
): Promise<boolean> => {
  const serviceAccount = await getServiceAccountFromSyntheticUserId({
    userId,
    organizationId,
  });
  if (serviceAccount) {
    return (
      serviceAccount.role === ADMIN_ROLE_NAME ||
      serviceAccount.role === PLATFORM_ADMIN_ROLE_NAME
    );
  }
  return isGlobalAdmin(userId, organizationId);
};

export const getPermissionsForUserContext = async (params: {
  userId: string;
  organizationId: string;
}): Promise<Permissions> =>
  requestScope.memo(
    `permissions\0${params.organizationId}\0${params.userId}`,
    async () => {
      const serviceAccount = await getServiceAccountFromSyntheticUserId(params);
      if (serviceAccount) {
        return ServiceAccountModel.getPermissions(serviceAccount);
      }
      return UserModel.getUserPermissions(params.userId, params.organizationId);
    },
  );

// === Internal helpers

async function checkApiKeyPermissions(params: {
  apiKey: string;
  permissions: Permissions;
}): Promise<{ success: boolean; error: Error | null } | null> {
  let apiKeyUserId: string | null = null;
  // Outside the try below, which reads any failure as an invalid key.
  const authSessions = await port("authSessions");

  try {
    logger.trace("[hasPermission] Verifying API key for permission check");
    const apiKeyResult = await authSessions.verifyApiKey({
      body: { key: params.apiKey },
    });
    apiKeyUserId =
      apiKeyResult?.valid && apiKeyResult.key?.referenceId
        ? apiKeyResult.key.referenceId
        : null;
  } catch (_apiKeyError) {
    logger.trace("[hasPermission] API key verification failed");
  }

  if (!apiKeyUserId) {
    logger.trace("[hasPermission] API key verification returned invalid");
    return null;
  }

  logger.trace(
    { apiKeyUserId },
    "[hasPermission] Valid API key found, checking owner permissions",
  );

  const apiKeyOwner = await UserModel.getById(apiKeyUserId);
  const organizationId = apiKeyOwner?.organizationId;
  if (!organizationId) {
    logger.trace("[hasPermission] API key missing organization context");
    return { success: false, error: new Error("Forbidden") };
  }

  return checkUserPermissions({
    userId: apiKeyUserId,
    organizationId,
    permissions: params.permissions,
  });
}

async function checkUserPermissions(params: {
  userId: string;
  organizationId: string;
  permissions: Permissions;
}): Promise<PermissionCheckResult> {
  // The read the route makes too, so a read request resolves it once.
  const userPermissions = await getPermissionsForUserContext(params);
  return buildPermissionCheckResult(userPermissions, params.permissions);
}

async function checkServiceAccountTokenPermissions(params: {
  token: string;
  permissions: Permissions;
}): Promise<{ success: boolean; error: Error | null } | null> {
  const serviceAccountResult = await ServiceAccountModel.verifyToken(
    params.token,
  );
  if (!serviceAccountResult) {
    return null;
  }

  return checkServiceAccountPermissions({
    serviceAccount: serviceAccountResult.serviceAccount,
    permissions: params.permissions,
  });
}

async function checkServiceAccountPermissions(params: {
  serviceAccount: SelectServiceAccount;
  permissions: Permissions;
}): Promise<PermissionCheckResult> {
  const serviceAccountPermissions = await ServiceAccountModel.getPermissions(
    params.serviceAccount,
  );
  return buildPermissionCheckResult(
    serviceAccountPermissions,
    params.permissions,
  );
}

function buildPermissionCheckResult(
  grantedPermissions: Permissions,
  requiredPermissions: Permissions,
): PermissionCheckResult {
  const missingPermissions = getMissingPermissions(
    grantedPermissions,
    requiredPermissions,
  );
  const success = Object.keys(missingPermissions).length === 0;
  return {
    success,
    error: success
      ? null
      : new Error(buildForbiddenErrorMessage({ missingPermissions })),
    ...(success ? {} : { missingPermissions }),
  };
}

function getMissingPermissions(
  grantedPermissions: Permissions,
  requiredPermissions: Permissions,
): Permissions {
  const missing: Permissions = {};
  for (const [resource, actions] of Object.entries(requiredPermissions)) {
    const grantedActions = grantedPermissions[resource as Resource] ?? [];
    for (const action of actions) {
      if (
        !isPermissionActionGranted({
          resource: resource as Resource,
          grantedActions,
          requiredAction: action as Action,
        })
      ) {
        const missingActions = missing[resource as Resource] ?? [];
        missingActions.push(action as Action);
        missing[resource as Resource] = missingActions;
      }
    }
  }
  return missing;
}

async function getServiceAccountFromSyntheticUserId(params: {
  userId: string;
  organizationId: string;
}): Promise<Pick<
  SelectServiceAccount,
  "organizationId" | "role" | "disabled"
> | null> {
  if (!isServiceAccountUserId(params.userId)) return null;

  const serviceAccountId = params.userId.slice(
    SERVICE_ACCOUNT_USER_ID_PREFIX.length,
  );
  const serviceAccount = await requestScope.memo(
    `service-account-auth-context:${serviceAccountId}:${params.organizationId}`,
    () =>
      ServiceAccountModel.findAuthContext(
        serviceAccountId,
        params.organizationId,
      ),
  );

  if (serviceAccount?.disabled) return null;
  return serviceAccount;
}
