/**
 * Finding a skill and deciding who may change or delete it, for the skill
 * routes and the built-in tools alike.
 */
import { assertNotManaged } from "@/auth/iac-managed-lock";
import {
  getSkillPermissionChecker,
  requireSkillModifyPermission,
} from "@/auth/skill-permissions";
import { SkillModel, SkillTeamModel } from "@/models";
import { assertCanAssignEnvironment } from "@/services/environments/environment";
import { ResourcePermissions } from "@/services/resource-permissions";
import { ApiError, type Skill } from "@/types";

/** A live skill of the organization, or 404. */
export async function findSkillOrThrow(id: string, organizationId: string) {
  const skill = await SkillModel.findById(id);
  if (!skill || skill.organizationId !== organizationId) {
    throw new ApiError(404, "Skill not found");
  }
  return skill;
}

/**
 * Authorize a modify (update/delete/reset) on an existing skill: the caller
 * must be able to see it — else 404, not 403, so scope is not leaked to users
 * who cannot see the skill — and hold the action on it through a grant.
 */
export async function authorizeSkillModify(params: {
  skill: Skill;
  userId: string;
  organizationId: string;
  action?: "update" | "delete";
}): Promise<void> {
  const { skill, userId, organizationId } = params;

  const checker = await getSkillPermissionChecker({ userId, organizationId });

  if (!skill.deletedAt) {
    // SPDX-SnippetBegin
    // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
    // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
    const effective = await ResourcePermissions.getEffective({
      organizationId,
      userId,
      resource: "skill",
      scope: skill.id,
    });
    // SPDX-SnippetEnd
    if (
      !effective.grants.some(
        (grant) =>
          grant.action === "read" ||
          grant.action === (params.action ?? "update"),
      )
    )
      throw new ApiError(404, "Skill not found");
    if (
      !effective.grants.some(
        (grant) => grant.action === (params.action ?? "update"),
      )
    )
      throw new ApiError(
        403,
        "You do not have permission to modify this skill",
      );
  } else {
    const visible = await SkillTeamModel.userHasSkillAccess({
      organizationId,
      userId,
      skill,
    });
    if (
      !visible &&
      !checker.allowsScoped?.(skill.id, params.action ?? "update")
    )
      throw new ApiError(404, "Skill not found");
    requireSkillModifyPermission({
      checker,
      skillId: skill.id,
      action: params.action,
    });
  }
}

/**
 * Soft-delete a skill the caller may delete. The trash keeps its versions
 * and resource files.
 */
export async function deleteSkill(params: {
  id: string;
  organizationId: string;
  userId: string;
}): Promise<void> {
  const skill = await findSkillOrThrow(params.id, params.organizationId);
  await authorizeSkillModify({
    skill,
    userId: params.userId,
    organizationId: params.organizationId,
    action: "delete",
  });
  await assertNotManaged({
    organizationId: params.organizationId,
    kind: "skill",
    ids: [skill.id],
  });
  const success = await SkillModel.delete(params.id);
  if (!success) {
    throw new ApiError(404, "Skill not found");
  }
}

/**
 * Assigning a skill to restricted environments asks for a `use` grant on each
 * environment, the same question the agent and MCP-catalog assignment paths
 * ask. An empty set (skill available in every environment, including the org
 * default) is gated like assigning the default environment. Throws 403/404 if
 * the caller may not assign an environment.
 */
export async function assertSkillEnvironmentsAssignable(params: {
  userId: string;
  organizationId: string;
  environmentIds: string[];
}): Promise<void> {
  const { userId, organizationId, environmentIds } = params;
  if (environmentIds.length === 0) {
    await assertCanAssignEnvironment({
      environmentId: null,
      organizationId,
      userId,
      resource: "skill",
    });
    return;
  }
  for (const environmentId of environmentIds) {
    await assertCanAssignEnvironment({
      environmentId,
      organizationId,
      userId,
      resource: "skill",
    });
  }
}
