import { randomUUID } from "node:crypto";
import {
  checkNameOnSave,
  type ResourcePermissionGrant,
} from "@archestra/shared";
import type { z } from "zod";
import { getPermissionsForUserContext, userHasPermission } from "@/auth/utils";
import {
  type NameClaim,
  nameClaimAfterCheck,
} from "@/models/_shared/name-claim";
import OrganizationRoleModel from "@/models/organization-role";
import ServiceAccountModel, {
  ServiceAccountNameTakenError,
} from "@/models/service-account";
import TeamModel from "@/models/team";
import { ResourcePermissions } from "@/services/resource-permissions";
import { requireServiceAccountAccess } from "@/services/service-account-access";
import { canManageTeamMembers } from "@/services/team-authorization";
import {
  ApiError,
  type CreateServiceAccountBodySchema,
  ServiceAccountIdParamsSchema,
  type UpdateServiceAccountBodySchema,
} from "@/types";
import { saveWithNameCheck } from "@/utils/name-conflict";

/**
 * Service account reads and writes, for the REST routes and the built-in
 * tools alike: which accounts a caller reaches, the rule that nobody hands an
 * account a role that outranks their own, the team-link rule and the name
 * rule all live here. Keys are minted by the routes only.
 */

type ServiceAccountCaller = { userId: string; organizationId: string };

export async function listServiceAccounts(params: {
  caller: ServiceAccountCaller;
  labels?: Record<string, string[]>;
}) {
  return ServiceAccountModel.listByOrganizationId(
    params.caller.organizationId,
    params.labels,
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    { userId: params.caller.userId },
    // SPDX-SnippetEnd
  );
}

export async function getServiceAccount(params: {
  caller: ServiceAccountCaller;
  id: string;
}) {
  const { organizationId, userId } = params.caller;
  if (!ServiceAccountIdParamsSchema.safeParse({ id: params.id }).success) {
    throw new ApiError(404, "Service account not found");
  }
  await requireServiceAccountAccess({
    organizationId,
    userId,
    id: params.id,
    action: "read",
  });
  const serviceAccount = await ServiceAccountModel.findById(
    params.id,
    organizationId,
  );
  if (!serviceAccount) {
    throw new ApiError(404, "Service account not found");
  }
  return serviceAccount;
}

export async function createServiceAccount(params: {
  caller: ServiceAccountCaller;
  input: z.infer<typeof CreateServiceAccountBodySchema> & {
    initialGrants?: ResourcePermissionGrant[];
  };
}) {
  const { organizationId, userId } = params.caller;
  const { input } = params;
  const checkName = () =>
    assertServiceAccountNameIsFree({ organizationId, name: input.name });
  const nameClaim = await checkName();
  await validateRoleOrThrow({ role: input.role, organizationId, userId });
  await validateTeamLinkOrThrow({
    teamId: input.teamId,
    organizationId,
    userId,
  });
  if (input.initialGrants?.length) {
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    await ResourcePermissions.validateInitialGrants({
      organizationId,
      userId,
      resource: "serviceAccount",
      grants: input.initialGrants,
      target: { id: randomUUID(), name: input.name, authorId: userId },
    });
    // SPDX-SnippetEnd
  }
  return saveWithNameCheck({
    checked: nameClaim,
    recheck: checkName,
    write: (nameClaim) =>
      ServiceAccountModel.create({
        organizationId,
        name: input.name,
        description: input.description,
        icon: input.icon,
        role: input.role,
        teamId: input.teamId,
        labels: input.labels,
        createdBy: userId,
        // SPDX-SnippetBegin
        // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
        // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
        initialPermissionGrants: input.initialGrants,
        // SPDX-SnippetEnd
        nameClaim,
      }),
    isNameViolation: isLostNameRace,
    taken: () => new ServiceAccountNameTakenError(input.name),
  });
}

export async function updateServiceAccount(params: {
  caller: ServiceAccountCaller;
  id: string;
  input: z.infer<typeof UpdateServiceAccountBodySchema>;
}) {
  const { organizationId, userId } = params.caller;
  const { id, input } = params;
  await requireServiceAccountAccess({
    organizationId,
    userId,
    id,
    action: "update",
  });
  const { name } = input;
  const checkName = async () =>
    name === undefined
      ? undefined
      : assertServiceAccountNameIsFree({ organizationId, name, editingId: id });
  const nameClaim = await checkName();
  if (input.role) {
    await validateRoleOrThrow({ role: input.role, organizationId, userId });
  }
  await validateTeamLinkOrThrow({
    teamId: input.teamId,
    organizationId,
    userId,
  });

  const serviceAccount = await saveWithNameCheck({
    checked: nameClaim,
    recheck: checkName,
    write: (nameClaim) =>
      ServiceAccountModel.update(id, organizationId, { ...input, nameClaim }),
    isNameViolation: isLostNameRace,
    taken: () => new ServiceAccountNameTakenError(name),
  });
  if (!serviceAccount) {
    throw new ApiError(404, "Service account not found");
  }
  return serviceAccount;
}

export async function deleteServiceAccount(params: {
  caller: ServiceAccountCaller;
  id: string;
}): Promise<void> {
  const { organizationId, userId } = params.caller;
  await requireServiceAccountAccess({
    organizationId,
    userId,
    id: params.id,
    action: "delete",
  });
  if (!(await ServiceAccountModel.delete(params.id, organizationId))) {
    throw new ApiError(404, "Service account not found");
  }
}

// === Internal helpers

/**
 * Account names are unique in the organization as a person reads them: case
 * and spacing do not tell two names apart. The database index only refuses an
 * exact repeat, so the wider check runs here. An account saved before this
 * rule keeps its name until it is renamed.
 */
async function assertServiceAccountNameIsFree(params: {
  organizationId: string;
  name: string;
  editingId?: string;
}): Promise<NameClaim> {
  const check = checkNameOnSave({
    rows: await ServiceAccountModel.listNames(params.organizationId),
    name: params.name,
    editingId: params.editingId,
  });
  if (check.conflict) {
    throw new ServiceAccountNameTakenError(check.conflict.name);
  }
  return nameClaimAfterCheck(check);
}

/**
 * The model answers a refused name with this error. Thrown by the write, it
 * means another save took the name after the check passed.
 */
function isLostNameRace(error: unknown): boolean {
  return error instanceof ServiceAccountNameTakenError;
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
async function validateRoleOrThrow(params: {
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
    throw new ApiError(
      403,
      `You cannot grant permissions you don't have: ${missingPermissions.join(", ")}`,
    );
  }
}

/**
 * Linking an account to a team hands every holder of its keys the team's
 * grants and the team's MCP connections, so it takes the same standing that
 * managing the team's membership does: an organization-level team manager, or
 * an admin of that team. Unlinking (`null`) takes nothing beyond the update
 * permission already checked.
 */
async function validateTeamLinkOrThrow(params: {
  teamId: string | null | undefined;
  organizationId: string;
  userId: string;
}) {
  if (!params.teamId) return;
  const team = await TeamModel.findById(params.teamId, {
    includeMembers: false,
  });
  if (!team || team.organizationId !== params.organizationId) {
    throw new ApiError(400, "Team not found");
  }
  const isOrgTeamManager = await userHasPermission(
    params.userId,
    params.organizationId,
    "team",
    "update",
  );
  if (
    !(await canManageTeamMembers({
      isOrgTeamManager,
      userId: params.userId,
      teamId: params.teamId,
    }))
  ) {
    throw new ApiError(
      403,
      "You must be a team admin to link a service account to this team",
    );
  }
}
