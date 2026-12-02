import type { ScopedResource } from "@archestra/shared";
import { isServiceAccountUserId } from "@/auth/service-account-user-id";
import logger from "@/logging";
import AuditLogModel from "@/models/audit-log";
import MemberModel from "@/models/member";
import OrganizationModel from "@/models/organization";
import OwnedResourceModel, {
  type OwnedResourceKind,
} from "@/models/owned-resource";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import UserModel from "@/models/user";
import { reportAuditWriteFailure } from "@/observability/metrics/audit";
import { ApiError } from "@/types";
import { handOffAgentOwnership } from "./agent-ownership";
import { handOffResourceOwnership } from "./resource-ownership";

/**
 * Give a departing member's shared resources (agents, MCP gateways, skills,
 * plugins, MCP registry entries, apps, remote agents) to someone who stays, so
 * the teams using them keep an owner who can manage them. Resources only the
 * departing member could reach are left alone; they are personal and are
 * deleted with the member.
 *
 * The new owner is `recipientId` (the admin removing the member, or whom they
 * picked) when that is an active member other than the departing one; else
 * the organization's configured `departingMemberOwnerId` under the same rule;
 * else the organization's longest-standing active admin. The departing member keeps
 * their own grant on each resource, so restoring a deactivated user gives back
 * their access.
 *
 * Never throws: a resource that cannot change hands keeps its owner and is
 * logged, and the rest still move.
 */
export async function handOffSharedResources(params: {
  userId: string;
  organizationId: string;
  recipientId?: string | null;
}): Promise<{ ownerId: string | null; handedOff: number; skipped: number }> {
  const { userId, organizationId } = params;
  try {
    const resources = await OwnedResourceModel.findSharedByOwner({
      userId,
      organizationId,
    });
    if (resources.length === 0)
      return { ownerId: null, handedOff: 0, skipped: 0 };

    const explicit =
      params.recipientId &&
      (await isEligibleRecipient({
        candidateId: params.recipientId,
        userId,
        organizationId,
      }))
        ? params.recipientId
        : null;
    const configured = explicit
      ? null
      : (await OrganizationModel.getById(organizationId))
          ?.departingMemberOwnerId;
    const fallback =
      configured &&
      (await isEligibleRecipient({
        candidateId: configured,
        userId,
        organizationId,
      }))
        ? configured
        : null;
    if (configured && !fallback)
      logger.warn(
        { userId, organizationId, configured },
        "[owned-resource-handoff] the configured new owner cannot take over; using the longest-standing admin",
      );
    const ownerId =
      explicit ??
      fallback ??
      (await MemberModel.findLongestStandingAdmin({
        organizationId,
        excludeUserId: userId,
      }));
    if (!ownerId) {
      logger.warn(
        { userId, organizationId, count: resources.length },
        "[owned-resource-handoff] no admin left to receive shared resources",
      );
      return { ownerId: null, handedOff: 0, skipped: resources.length };
    }
    const actor = explicit ? await UserModel.getById(explicit) : null;

    let handedOff = 0;
    for (const resource of resources) {
      try {
        if (resource.kind === "agent" || resource.kind === "mcpGateway")
          await handOffAgentOwnership({
            agentId: resource.id,
            ownerId,
            organizationId,
          });
        else
          await handOffResourceOwnership({
            kind: resource.kind,
            id: resource.id,
            ownerId,
            organizationId,
          });
        handedOff++;
      } catch (err) {
        logger.warn(
          { err, userId, organizationId, ownerId, ...resource },
          "[owned-resource-handoff] resource kept its owner",
        );
        continue;
      }
      await writeAuditRow({
        organizationId,
        resource,
        previousOwnerId: userId,
        ownerId,
        actor,
      });
    }
    logger.info(
      { userId, organizationId, ownerId, handedOff, total: resources.length },
      "[owned-resource-handoff] handed off shared resources",
    );
    return { ownerId, handedOff, skipped: resources.length - handedOff };
  } catch (err) {
    logger.error(
      { err, userId, organizationId },
      "[owned-resource-handoff] failed to hand off shared resources",
    );
    return { ownerId: null, handedOff: 0, skipped: 0 };
  }
}

/**
 * What the given members own, as the Remove user dialog shows it: the
 * resources others use (which move to the new owner) with who uses each, and
 * the personal resources of each kind that are deleted with the members (with
 * up to {@link PERSONAL_PREVIEW_LIMIT} named items per kind so the admin can
 * inspect what gets deleted without unbounded payloads). Several members are
 * described together, in the same number of queries as one. Someone described
 * here leaves with the others, so they are not counted among the people who
 * use a resource: `people` are the ones who stay, and `leavingPeople` the ones
 * who go.
 */
export async function describeOwnedResources(params: {
  userIds: string[];
  organizationId: string;
}): Promise<{
  shared: Array<{
    id: string;
    kind: OwnedResourceKind;
    name: string;
    ownerId: string;
    sharedWith: {
      organization: boolean;
      teams: string[];
      people: number;
      leavingPeople: number;
    };
  }>;
  personal: Array<{
    kind: OwnedResourceKind;
    count: number;
    items: Array<{ id: string; name: string; ownerId: string }>;
  }>;
}> {
  const owned = await OwnedResourceModel.findByOwners(params);
  const shared = owned
    .filter((resource) => resource.shared)
    .sort((a, b) => a.name.localeCompare(b.name));
  const personalByKind = new Map<
    OwnedResourceKind,
    Array<{ id: string; name: string; ownerId: string }>
  >();
  for (const resource of owned) {
    if (!resource.shared && DELETED_WITH_OWNER.has(resource.kind)) {
      const items = personalByKind.get(resource.kind) ?? [];
      items.push({
        id: resource.id,
        name: resource.name,
        ownerId: resource.ownerId,
      });
      personalByKind.set(resource.kind, items);
    }
  }

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  const resources = [
    ...new Set(shared.map((resource) => SCOPED_RESOURCES[resource.kind])),
  ];
  const scopes = shared.map((resource) => resource.id);
  const policies = await ResourcePermissionPolicyModel.findObjectPolicies({
    resources,
    scopes,
  });
  const recipients =
    await ResourcePermissionPolicyModel.findReadRecipientDetails({
      resources,
      scopes,
      policies,
      // Each resource's own owner is not one of the people it is shared with.
      excludeUserIds: new Map(
        shared.map((resource) => [resource.id, resource.ownerId]),
      ),
    });
  const organizationWide = new Set(
    policies
      .filter(
        (policy) =>
          ResourcePermissionPolicyModel.audienceOfGrants(policy.grants)
            .audience === "org",
      )
      .map((policy) => policy.scope),
  );
  // SPDX-SnippetEnd

  const leaving = new Set(params.userIds);
  return {
    shared: shared.map((resource) => {
      const reach = recipients.get(resource.id);
      const people = reach?.users ?? [];
      const leavingPeople = people.filter((user) => leaving.has(user.id));
      return {
        id: resource.id,
        kind: resource.kind,
        name: resource.name,
        ownerId: resource.ownerId,
        sharedWith: {
          organization: organizationWide.has(resource.id),
          teams: (reach?.teams ?? []).map((team) => team.name),
          people: people.length - leavingPeople.length,
          leavingPeople: leavingPeople.length,
        },
      };
    }),
    personal: [...personalByKind].map(([kind, items]) => {
      items.sort((a, b) => a.name.localeCompare(b.name));
      return {
        kind,
        count: items.length,
        items: items.slice(0, PERSONAL_PREVIEW_LIMIT),
      };
    }),
  };
}

/**
 * Refuse a new owner who could not take over: someone outside the
 * organization, a service account, or a deactivated user. Returns their
 * membership id so a caller can refuse a new owner it is also removing.
 */
export async function assertEligibleNewOwner(params: {
  candidateId: string;
  organizationId: string;
}): Promise<string> {
  const member = isServiceAccountUserId(params.candidateId)
    ? undefined
    : await MemberModel.getByUserId(params.candidateId, params.organizationId);
  if (!member || (await UserModel.getSoftDeleted(params.candidateId)))
    throw new ApiError(
      400,
      "The new owner must be an active member of this organization",
    );
  return member.id;
}

// ===================================================================
// Internal helpers
// ===================================================================

/** Maximum personal items returned per kind so bulk previews stay bounded. */
const PERSONAL_PREVIEW_LIMIT = 100;

/** Personal resources of these kinds are deleted when their owner leaves. */
const DELETED_WITH_OWNER = new Set<OwnedResourceKind>([
  "agent",
  "mcpGateway",
  "skill",
  "app",
]);

const SCOPED_RESOURCES: Record<OwnedResourceKind, ScopedResource> = {
  agent: "agent",
  mcpGateway: "mcpGateway",
  skill: "skill",
  plugin: "plugin",
  catalog: "mcpRegistry",
  app: "app",
  remoteAgent: "externalAgent",
};

async function isEligibleRecipient(params: {
  candidateId: string;
  userId: string;
  organizationId: string;
}): Promise<boolean> {
  const { candidateId, userId, organizationId } = params;
  if (candidateId === userId || isServiceAccountUserId(candidateId))
    return false;
  if (!(await MemberModel.getByUserId(candidateId, organizationId)))
    return false;
  return !(await UserModel.getSoftDeleted(candidateId));
}

async function writeAuditRow(params: {
  organizationId: string;
  resource: { kind: OwnedResourceKind; id: string };
  previousOwnerId: string;
  ownerId: string;
  actor: { id: string; name: string | null; email: string } | null;
}): Promise<void> {
  const resourceType = AUDIT_RESOURCE_TYPES[params.resource.kind];
  try {
    await AuditLogModel.create({
      organizationId: params.organizationId,
      actorId: params.actor?.id ?? null,
      actorType: params.actor ? "user" : "system",
      actorName: params.actor ? params.actor.name : "Member removal",
      actorEmail: params.actor?.email ?? null,
      action: `${resourceType}.updated`,
      outcome: "success",
      resourceType,
      resourceId: params.resource.id,
      before: { authorId: params.previousOwnerId },
      after: { authorId: params.ownerId },
      occurredAt: new Date(),
    });
  } catch (err) {
    logger.error(
      { err, ...params.resource },
      "[owned-resource-handoff] failed to write audit row",
    );
    reportAuditWriteFailure({ source: "auth", resourceType });
  }
}

/** Matches the resource types the transfer-ownership routes audit under. */
const AUDIT_RESOURCE_TYPES = {
  agent: "agent",
  mcpGateway: "agent",
  remoteAgent: "agent",
  skill: "skill",
  plugin: "plugin",
  catalog: "internalMcpCatalog",
  app: "app",
} as const satisfies Record<OwnedResourceKind, string>;
