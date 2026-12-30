import type { RoleAssignmentBlockedDetails } from "@archestra/shared";
import { getPermissionsForUserContext } from "@/auth/utils";
import OrganizationRoleModel from "@/models/organization-role";
import { ResourcePermissions } from "@/services/resource-permissions";
import { validateServiceAccountTeamLink } from "@/services/role-assignment";
import { ApiError, type SelectServiceAccount } from "@/types";

/** Why a caller may not hand over what a principal has, to show and to refuse with. */
export type HandoffBlock = {
  reason: string;
  /** What the principal acts with that the caller lacks, as `resource:action`. */
  missingPermissions: string[];
};

/**
 * Why this caller may not delete or remove a principal that has things to
 * hand over, or null when they may. The new owner gets full access to what
 * moves, so being allowed to delete is not enough: the caller must hold what
 * the principal acts with. One rule for a service account and for a member,
 * read by the confirmation dialog before anything is deleted and enforced by
 * the deletion itself. Every check runs, so the answer names all that is
 * missing and not only the first.
 */
export async function findHandoffBlock(params: {
  organizationId: string;
  /** The caller. */
  userId: string;
  principal:
    | {
        kind: "serviceAccount";
        account: Pick<SelectServiceAccount, "id" | "name" | "role" | "teamId">;
      }
    | { kind: "member"; userId: string; name: string; role: string };
}): Promise<HandoffBlock | null> {
  const { principal, ...caller } = params;
  const missing = new Set<string>();
  let blocked = false;
  const attempt = async (check: () => Promise<unknown>) => {
    try {
      await check();
    } catch (error) {
      if (!(error instanceof ApiError) || error.statusCode !== 403) throw error;
      blocked = true;
      for (const permission of missingPermissionsOf(error))
        missing.add(permission);
    }
  };

  const role =
    principal.kind === "serviceAccount"
      ? principal.account.role
      : principal.role;
  for (const identifier of new Set(role.split(",").map((part) => part.trim())))
    await attempt(() => validateRoleOrThrow({ ...caller, role: identifier }));
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  await attempt(() =>
    ResourcePermissions.validateSubjectAssignment({
      ...caller,
      subjects: [
        principal.kind === "serviceAccount"
          ? { type: "serviceAccount", id: principal.account.id }
          : { type: "user", id: principal.userId },
      ],
    }),
  );
  if (principal.kind === "serviceAccount") {
    const { teamId } = principal.account;
    if (teamId)
      await attempt(() =>
        validateServiceAccountTeamLink({ ...caller, teamId }),
      );
  }
  // SPDX-SnippetEnd
  if (!blocked) return null;
  return {
    reason:
      principal.kind === "serviceAccount"
        ? `${principal.account.name} created things that move to a new owner, who gets full access to them. Only someone with the access ${principal.account.name} has can delete it. Ask an administrator.`
        : `${principal.name} shares things that move to a new owner, who gets full access to them. Only someone with the access ${principal.name} has can remove them. Ask an administrator.`,
    missingPermissions: [...missing],
  };
}

/** The permissions a refusal says the caller lacks, from either kind of check. */
function missingPermissionsOf(error: ApiError): string[] {
  const details = error.details as
    | { missingPermissions?: string[] }
    | Partial<RoleAssignmentBlockedDetails>
    | undefined;
  if (!details) return [];
  if ("missingPermissions" in details && details.missingPermissions)
    return details.missingPermissions;
  if ("items" in details && details.items)
    return details.items.flatMap((item) =>
      item.missing.map((action) => `${item.resource}:${action}`),
    );
  return [];
}

/**
 * An account acts with its role, the grants made to it, and the grants of its
 * team and that team's ancestors.
 */
export async function validateActingAuthority(params: {
  account: Pick<SelectServiceAccount, "id" | "role" | "teamId">;
  organizationId: string;
  userId: string;
}) {
  const { account, ...caller } = params;
  await validateRoleOrThrow({ ...caller, role: account.role });
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  await ResourcePermissions.validateSubjectAssignment({
    ...caller,
    subjects: [{ type: "serviceAccount", id: account.id }],
  });
  if (account.teamId) {
    await validateServiceAccountTeamLink({ ...caller, teamId: account.teamId });
  }
  // SPDX-SnippetEnd
}

/**
 * A service-account token authenticates with the full permission set of the
 * role stored on the account, so assigning a role is granting those
 * permissions to anyone holding a token. Existence alone is therefore not
 * enough to check: predefined roles resolve here too, so without the subset
 * rule below `serviceAccount:create` / `serviceAccount:update` would be enough
 * to mint a token that outranks the caller. The comparison uses the same
 * `validateRolePermissions` rule custom-role authoring uses, and resolves the
 * caller through `getPermissionsForUserContext` so a service-account caller is
 * measured against its own role rather than a synthetic user.
 */
export async function validateRoleOrThrow(params: {
  role: string;
  organizationId: string;
  userId: string;
}) {
  if (params.role.includes(",")) {
    for (const role of new Set(
      params.role.split(",").map((role) => role.trim()),
    )) {
      await validateRoleOrThrow({ ...params, role });
    }
    return;
  }
  const resolvedRole = await OrganizationRoleModel.getByIdentifier(
    params.role,
    params.organizationId,
  );
  if (!resolvedRole) {
    throw new ApiError(400, "Role not found");
  }

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  await ResourcePermissions.validateSubjectAssignment({
    organizationId: params.organizationId,
    userId: params.userId,
    subjects: [{ type: "role", id: resolvedRole.id }],
  });
  // SPDX-SnippetEnd
  const callerPermissions = await getPermissionsForUserContext({
    userId: params.userId,
    organizationId: params.organizationId,
  });
  const { valid, missingPermissions } =
    OrganizationRoleModel.validateRolePermissions(
      callerPermissions,
      resolvedRole.permission,
    );
  if (!valid) {
    const error = new ApiError(
      403,
      `You cannot grant permissions you don't have: ${missingPermissions.join(", ")}`,
    );
    error.details = { missingPermissions };
    throw error;
  }
}
