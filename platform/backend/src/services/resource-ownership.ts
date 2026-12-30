import {
  ARCHESTRA_MCP_CATALOG_ID,
  type ScopedResource,
} from "@archestra/shared";
import { assertPermissionPolicyWritable } from "@/auth/iac-managed-lock";
import { isServiceAccountUserId } from "@/auth/service-account-user-id";
import {
  A2aRemoteAgentModel,
  AppAccessModel,
  AppModel,
  InternalMcpCatalogModel,
  MemberModel,
  PluginModel,
  ProjectModel,
  SkillModel,
} from "@/models";
import CreatedByModel from "@/models/created-by";
import { catalogNameAudienceOf } from "@/models/internal-mcp-catalog";
import SkillTeamModel from "@/models/skill-team";
import { isBuiltInSkillSourceRef } from "@/skills/built-in-skills";
import { ApiError } from "@/types";
import { isUniqueConstraintError } from "@/utils/db";
import { assertNoStaticPinsBrokenByTargetChange } from "./mcp-server-assignability";
import { ResourcePermissions } from "./resource-permissions";

type TransferableKind =
  | "skill"
  | "plugin"
  | "project"
  | "app"
  | "catalog"
  | "remoteAgent";

export async function transferResourceOwnership(params: {
  kind: TransferableKind;
  id: string;
  ownerId: string;
  userId: string;
  organizationId: string;
}): Promise<void> {
  const { kind, id, ownerId, userId, organizationId } = params;
  const scoped = SCOPED_RESOURCE_KINDS[kind];
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  // A 403 before the row is loaded would disclose nothing; the scoped check
  // itself answers 404 for a foreign or missing object.
  await ResourcePermissions.authorizeOwnershipTransfer({
    organizationId,
    userId,
    resource: scoped,
    scope: id,
    ownerId,
  });
  // SPDX-SnippetEnd
  // A transfer rewrites the object's grants, which code owns on a managed one.
  // Not in `handOffResourceOwnership`: a member leaving must not strand it.
  await assertPermissionPolicyWritable({
    organizationId,
    resource: scoped,
    scope: id,
  });
  await handOffResourceOwnership({ kind, id, ownerId, organizationId });
}

/**
 * Give a resource to a new owner without checking who asked: the caller
 * already decided the handoff (a member leaving the organization). Every
 * other transfer rule still applies.
 */
export async function handOffResourceOwnership(params: {
  kind: TransferableKind;
  id: string;
  ownerId: string;
  organizationId: string;
}): Promise<void> {
  const { kind, id, ownerId, organizationId } = params;
  const scoped = SCOPED_RESOURCE_KINDS[kind];
  const entry = await loadResource(params);
  if (!entry || entry.row.organizationId !== organizationId)
    throw new ApiError(404, "Resource not found");
  const { row, authorId, teamIds, scope } = entry;
  if (entry.managed)
    throw new ApiError(
      400,
      "Platform-managed resources cannot be transferred. Transfer apps from the Apps page.",
    );
  if (authorId === ownerId) throw new ApiError(400, "Choose a different owner");
  if (
    isServiceAccountUserId(ownerId) ||
    !(await MemberModel.getByUserId(ownerId, organizationId))
  )
    throw new ApiError(
      400,
      "The new owner must be a user in this organization",
    );
  if (kind === "app") {
    const target = { organizationId, scope, authorId, teamIds };
    await assertNoStaticPinsBrokenByTargetChange({
      appId: id,
      currentTarget: target,
      nextTarget: { ...target, authorId: ownerId },
    });
  }
  if (kind === "catalog") {
    // Two members can each have a personal server of one name. A transfer
    // would give both to one author, which the name rule does not allow.
    const catalog = await InternalMcpCatalogModel.findNameCheckTarget(id);
    if (
      catalog &&
      catalog.parentCatalogItemId === null &&
      (await catalogNameAudienceOf(catalog)).kind === "personal"
    )
      await InternalMcpCatalogModel.assertRootNameAvailable({
        name: catalog.name,
        organizationId,
        environmentId: catalog.environmentId,
        sharedEnvironmentIds: catalog.sharedEnvironmentIds,
        audience: { kind: "personal", authorId: ownerId },
        excludeId: id,
        toolPrefix: catalog.toolPrefix,
      });
  }
  try {
    const transferred = await entry.transfer({
      id,
      organizationId,
      previousOwnerId: authorId,
      updatedAt: row.updatedAt,
      ownerId,
    });
    if (!transferred)
      throw new ApiError(409, "The resource changed. Refresh and try again.");
  } catch (error) {
    if (isUniqueConstraintError(error))
      throw new ApiError(
        409,
        "The new owner already has a resource with this name. Rename it before transferring ownership.",
      );
    throw error;
  }
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  await ResourcePermissions.transferOwnerGrant({
    organizationId,
    resource: scoped,
    scope: id,
    // A service account that created the resource holds the owner's grant.
    previousOwnerId: CreatedByModel.id(row, authorId) ?? null,
    ownerId,
  });
  // SPDX-SnippetEnd
}

/** The grant policy that decides who may transfer each kind. */
const SCOPED_RESOURCE_KINDS: Record<TransferableKind, ScopedResource> = {
  skill: "skill",
  app: "app",
  catalog: "mcpRegistry",
  plugin: "plugin",
  // A project's owner holds a direct grant on it like any scoped object, so
  // a transfer gives the new owner that grant too.
  project: "project",
  remoteAgent: "externalAgent",
};

async function loadResource(params: {
  kind: TransferableKind;
  id: string;
  organizationId: string;
}) {
  const { kind, id, organizationId } = params;
  switch (kind) {
    case "skill": {
      const row = await SkillModel.findById(id);
      return (
        row && {
          row,
          authorId: row.authorId,
          scope: row.scope,
          teamIds: await SkillTeamModel.getTeamsForSkill(id),
          managed: !!row.sourceRef && isBuiltInSkillSourceRef(row.sourceRef),
          transfer: SkillModel.transferOwnership,
        }
      );
    }
    case "plugin": {
      const row = await PluginModel.findById({ id, organizationId });
      return (
        row && {
          row,
          authorId: row.authorId,
          scope: row.scope,
          teamIds: row.teams.map((t) => t.id),
          managed: false,
          transfer: PluginModel.transferOwnership,
        }
      );
    }
    case "project": {
      const row = await ProjectModel.findById(id);
      return (
        row && {
          row,
          authorId: row.userId,
          scope: "personal" as const,
          teamIds: [],
          managed: false,
          transfer: ProjectModel.transferOwnership,
        }
      );
    }
    case "app": {
      const row = await AppModel.findByIdInOrg(id, organizationId);
      return (
        row && {
          row,
          authorId: row.authorId,
          scope: row.scope,
          teamIds: await AppAccessModel.getTeamsForApp(id),
          managed: false,
          transfer: AppModel.transferOwnership,
        }
      );
    }
    case "catalog": {
      const row = await InternalMcpCatalogModel.findById(id, {
        organizationId,
        expandSecrets: false,
      });
      return (
        row && {
          row,
          authorId: row.authorId,
          scope: row.scope,
          teamIds: row.teams.map((t) => t.id),
          managed: id === ARCHESTRA_MCP_CATALOG_ID || row.serverType === "app",
          transfer: InternalMcpCatalogModel.transferOwnership,
        }
      );
    }
    case "remoteAgent": {
      const result = await A2aRemoteAgentModel.findByIdForOrganization({
        id,
        organizationId,
      });
      const row = result?.remoteAgent;
      return (
        row && {
          row,
          authorId: row.authorId,
          scope: row.scope,
          teamIds: [],
          managed: false,
          transfer: A2aRemoteAgentModel.transferOwnership,
        }
      );
    }
  }
}
