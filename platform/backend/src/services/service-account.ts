import { randomUUID } from "node:crypto";
import type { ResourcePermissionGrant } from "@archestra/shared";
import type { z } from "zod";
import { assertLabelsWritable } from "@/auth/iac-managed-lock";
import { serviceAccountUserId } from "@/auth/service-account-user-id";
import { getPermissionsForUserContext, userHasPermission } from "@/auth/utils";
import OrganizationRoleModel from "@/models/organization-role";
import OwnedResourceModel from "@/models/owned-resource";
import ProjectModel from "@/models/project";
import ServiceAccountModel from "@/models/service-account";
import TeamModel from "@/models/team";
import {
  assertEligibleNewOwner,
  describeOwnedResources,
  handOffSharedResources,
} from "@/services/owned-resource-handoff";
import { ResourcePermissions } from "@/services/resource-permissions";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import { validateServiceAccountTeamLink } from "@/services/role-assignment";
// SPDX-SnippetEnd
import { requireServiceAccountAccess } from "@/services/service-account-access";
// SPDX-SnippetBegin
// SPDX-SnippetCopyrightText: 2026 Archestra Inc.
// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
import {
  describeOnBehalfOf,
  setOnBehalfOf,
  validateOnBehalfOf,
} from "@/services/service-account-delegation";
// SPDX-SnippetEnd
import { canManageTeam } from "@/services/team-authorization";
import {
  ApiError,
  type CreateServiceAccountBodySchema,
  type SelectServiceAccount,
  type UpdateServiceAccountBodySchema,
} from "@/types";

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
  return withOnBehalfOf(serviceAccount, organizationId);
}

export async function createServiceAccount(params: {
  caller: ServiceAccountCaller;
  input: z.infer<typeof CreateServiceAccountBodySchema> & {
    initialGrants?: ResourcePermissionGrant[];
  };
}) {
  const { organizationId, userId } = params.caller;
  const { input } = params;
  await assertLabelsWritable({
    organizationId,
    kind: "serviceAccount",
    currentIds: [],
    nextLabels: input.labels,
  });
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
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  if (input.onBehalfOf) {
    await validateOnBehalfOf({ organizationId, input: input.onBehalfOf });
  }
  // SPDX-SnippetEnd
  const created = await ServiceAccountModel.create({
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
  });
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  if (input.onBehalfOf) {
    await setOnBehalfOf({
      caller: params.caller,
      serviceAccountId: created.id,
      input: input.onBehalfOf,
    });
  }
  // SPDX-SnippetEnd
  return withOnBehalfOf(created, organizationId);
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
  await assertLabelsWritable({
    organizationId,
    kind: "serviceAccount",
    currentIds: [id],
    nextLabels: input.labels,
  });
  const current = await ServiceAccountModel.findAccount(id, organizationId);
  if (input.role) {
    await validateRoleOrThrow({ role: input.role, organizationId, userId });
  }
  // Enabling a disabled account puts its keys back to work.
  if (current?.disabled && input.disabled === false) {
    await validateActingAuthority({ account: current, organizationId, userId });
  }
  await validateTeamLinkOrThrow({
    teamId: input.teamId,
    linkedTeamId: input.teamId ? current?.teamId : null,
    organizationId,
    userId,
  });

  const { onBehalfOf, ...accountInput } = input;
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  if (onBehalfOf) {
    await validateOnBehalfOf({ organizationId, input: onBehalfOf });
  }
  // SPDX-SnippetEnd
  const serviceAccount = await ServiceAccountModel.update(
    id,
    organizationId,
    accountInput,
  );
  if (!serviceAccount) {
    throw new ApiError(404, "Service account not found");
  }
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  if (onBehalfOf !== undefined) {
    await setOnBehalfOf({
      caller: params.caller,
      serviceAccountId: id,
      input: onBehalfOf,
    });
  }
  // SPDX-SnippetEnd
  return withOnBehalfOf(serviceAccount, organizationId);
}

/**
 * A credential acts as the account, so issuing or reviving one takes what
 * handing out everything the account holds takes, on top of editing it.
 */
export async function requireCredentialAuthority(
  params: ServiceAccountCaller & {
    id: string;
  },
) {
  const { organizationId, userId, id } = params;
  await requireServiceAccountAccess({ ...params, action: "update" });
  const account = await ServiceAccountModel.findAccount(id, organizationId);
  if (!account) throw new ApiError(404, "Service account not found");
  await validateActingAuthority({ account, organizationId, userId });
}

/**
 * What deleting the account does to what it made, as the delete dialog shows
 * it: what moves to a new owner, and how much is deleted with the account.
 */
export async function describeServiceAccountOwnedResources(params: {
  caller: ServiceAccountCaller;
  id: string;
}) {
  const { organizationId, userId } = params.caller;
  await requireServiceAccountAccess({
    organizationId,
    userId,
    id: params.id,
    action: "read",
  });
  if (!(await ServiceAccountModel.findAccount(params.id, organizationId)))
    throw new ApiError(404, "Service account not found");
  const [{ shared }, counts] = await Promise.all([
    describeOwnedResources({
      userId: serviceAccountUserId(params.id),
      organizationId,
    }),
    ServiceAccountModel.countDeletedWith(params.id),
  ]);
  return {
    shared,
    deleted: Object.entries(counts)
      .filter(([, count]) => count > 0)
      .map(([kind, count]) => ({
        kind: kind as keyof typeof counts,
        count,
      })),
  };
}

/**
 * Delete an account. What it created, and the projects it owns, move to
 * `newOwnerId`; see {@link handOffAndDeleteServiceAccount} for who takes over
 * without one.
 */
export async function deleteServiceAccount(params: {
  caller: ServiceAccountCaller;
  id: string;
  newOwnerId?: string;
}): Promise<void> {
  const { organizationId, userId } = params.caller;
  await requireServiceAccountAccess({
    organizationId,
    userId,
    id: params.id,
    action: "delete",
  });
  const account = await ServiceAccountModel.findAccount(
    params.id,
    organizationId,
  );
  if (!account) throw new ApiError(404, "Service account not found");
  // The new owner gets full access to what the account created. Being allowed
  // to delete the account is not being allowed to act as it, so the handoff
  // asks for what minting one of its keys asks for.
  const handedOver = await OwnedResourceModel.findSharedByOwner({
    userId: serviceAccountUserId(params.id),
    organizationId,
  });
  if (handedOver.length > 0) {
    try {
      await validateActingAuthority({ account, organizationId, userId });
    } catch (error) {
      if (!(error instanceof ApiError) || error.statusCode !== 403) throw error;
      throw new ApiError(
        403,
        `${account.name} created things that would move to a new owner, who gets full access to them. Deleting it needs the access ${account.name} itself has. Ask an administrator to delete it.`,
      );
    }
  }
  if (params.newOwnerId)
    await assertEligibleNewOwner({
      candidateId: params.newOwnerId,
      organizationId,
    });
  await handOffAndDeleteServiceAccount({
    id: params.id,
    organizationId,
    recipientId: params.newOwnerId,
    actorId: userId,
  });
}

/**
 * Delete an account the caller was already allowed to delete, the way a
 * member is removed: what it created (agents, MCP gateways, skills, plugins,
 * MCP registry entries, apps, remote agents, teams), the projects it owns and
 * the scheduled tasks and webhook triggers that run as it (paused) move to
 * `recipientId` when that is an active member; else to the
 * organization's configured new owner; else to `actorId` when that is a
 * person; else to its longest-standing admin.
 *
 * Deleting the row deletes the projects the account still owns, so the
 * deletion is refused when one of them could not be moved.
 */
export async function handOffAndDeleteServiceAccount(params: {
  id: string;
  organizationId: string;
  /** The new owner the caller named, if any. */
  recipientId?: string;
  /** Who deletes it: the new owner of last resort, and the audit log's actor. */
  actorId: string;
}): Promise<void> {
  const { id, organizationId } = params;
  const principal = serviceAccountUserId(id);
  await handOffSharedResources({
    userId: principal,
    organizationId,
    recipientId: params.recipientId,
    actorId: params.actorId,
    reason: "Service account deletion",
  });
  if ((await ProjectModel.findNamesByOwners([principal])).size > 0)
    throw new ApiError(
      409,
      "The projects this service account owns could not be moved to a new owner. Transfer or delete them, then try again.",
    );
  if (!(await ServiceAccountModel.delete(id, organizationId)))
    throw new ApiError(404, "Service account not found");
}

// === Internal helpers

/** The account as the detail routes return it, with its delegation. */
async function withOnBehalfOf<T extends { id: string }>(
  serviceAccount: T,
  organizationId: string,
): Promise<
  T & { onBehalfOf?: Awaited<ReturnType<typeof describeOnBehalfOf>> }
> {
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  return {
    ...serviceAccount,
    onBehalfOf: await describeOnBehalfOf({
      serviceAccountId: serviceAccount.id,
      organizationId,
    }),
  };
  // SPDX-SnippetEnd
}

/**
 * An account acts with its role, the grants made to it, and the grants of its
 * team and that team's ancestors.
 */
async function validateActingAuthority(params: {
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
 * an admin of that team. A new link also delegates the team's grants, which
 * takes the authority adding a member to the team does. Unlinking (`null`)
 * takes nothing beyond the update permission already checked.
 */
async function validateTeamLinkOrThrow(params: {
  teamId: string | null | undefined;
  /** The team the account is linked to already; keeping it delegates nothing. */
  linkedTeamId?: string | null;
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
    !(await canManageTeam({
      isOrgTeamManager,
      userId: params.userId,
      organizationId: params.organizationId,
      teamId: params.teamId,
    }))
  ) {
    throw new ApiError(
      403,
      "You need edit access to this team to link a service account to it",
    );
  }
  if (params.teamId === params.linkedTeamId) return;
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  await validateServiceAccountTeamLink({
    teamId: params.teamId,
    organizationId: params.organizationId,
    userId: params.userId,
  });
  // SPDX-SnippetEnd
}
