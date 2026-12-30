import {
  PROJECT_NAME_MAX_LENGTH,
  type ScopedResource,
} from "@archestra/shared";
import {
  actorFromUserId,
  isServiceAccountUserId,
  serviceAccountEmail,
} from "@/auth/service-account-user-id";
import logger from "@/logging";
import AuditLogModel from "@/models/audit-log";
import FileModel from "@/models/file";
import MemberModel from "@/models/member";
import OrganizationModel from "@/models/organization";
import OwnedResourceModel, {
  type OwnedResourceKind,
} from "@/models/owned-resource";
import ProjectModel from "@/models/project";
import ResourcePermissionPolicyModel from "@/models/resource-permission-policy";
import ScheduleTriggerModel from "@/models/schedule-trigger";
import ServiceAccountModel from "@/models/service-account";
import TeamModel from "@/models/team";
import UserModel from "@/models/user";
import WebhookTriggerModel from "@/models/webhook-trigger";
import { reportAuditWriteFailure } from "@/observability/metrics/audit";
import { ApiError, type InsertAuditLog } from "@/types";
import { handOffAgentOwnership } from "./agent-ownership";
import { handOffResourceOwnership } from "./resource-ownership";
import { ResourcePermissions } from "./resource-permissions";

/**
 * Give a departing member's shared resources (agents, MCP gateways, skills,
 * plugins, MCP registry entries, apps, remote agents, projects) and the teams
 * they created to someone who stays, so the people using them keep an owner
 * who can manage them. Resources only the departing member could reach are
 * left alone; they are personal and are deleted with the member.
 *
 * Scheduled tasks and webhook triggers that run as the departing member move
 * too, paused: they would otherwise start running with the new owner's access
 * before that owner agreed to it.
 *
 * The new owner is the first of these who is an active member other than the
 * one departing: `recipientId`, whom the person removing them picked; the
 * organization's configured `departingMemberOwnerId`; `actorId`, when a
 * person removed them; the organization's longest-standing active admin. The
 * departing member keeps their own grant on each resource, so restoring a
 * deactivated user gives back their access.
 *
 * `userId` may be a service account that is being deleted, by the id it acts
 * under (`service-account:<id>`): everything it created moves.
 *
 * Never throws: a resource that cannot change hands keeps its owner and is
 * logged, and the rest still move.
 */
export async function handOffSharedResources(params: {
  userId: string;
  organizationId: string;
  recipientId?: string | null;
  /**
   * Who removed the member or deleted the service account, as the audit log
   * names them: a person, or a service account by the id it acts under. Left
   * out when nobody did (the member left, or an identity provider
   * deactivated them).
   */
  actorId?: string | null;
  /** Named in the audit log when nobody did it. */
  reason?: string;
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
        "[owned-resource-handoff] the configured new owner cannot take over; skipping them",
      );
    // A service account cannot own anything, so one that asks is skipped.
    const caller =
      !explicit &&
      !fallback &&
      params.actorId &&
      (await isEligibleRecipient({
        candidateId: params.actorId,
        userId,
        organizationId,
      }))
        ? params.actorId
        : null;
    const ownerId =
      explicit ??
      fallback ??
      caller ??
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
    const actor = await describeActor({
      actorId: params.actorId,
      organizationId,
      reason: params.reason ?? "Member removal",
    });

    let handedOff = 0;
    for (const resource of resources) {
      try {
        if (resource.kind === "agent" || resource.kind === "mcpGateway")
          await handOffAgentOwnership({
            agentId: resource.id,
            ownerId,
            organizationId,
          });
        else if (resource.kind === "project")
          await handOffProject({
            projectId: resource.id,
            previousOwnerId: userId,
            ownerId,
            organizationId,
          });
        else if (resource.kind === "team")
          await handOffTeam({
            teamId: resource.id,
            previousOwnerId: userId,
            ownerId,
            organizationId,
          });
        else if (
          resource.kind === "scheduledTask" ||
          resource.kind === "webhookTrigger"
        ) {
          const model =
            resource.kind === "scheduledTask"
              ? ScheduleTriggerModel
              : WebhookTriggerModel;
          const moved = await model.handOff({
            id: resource.id,
            organizationId,
            previousActorId: userId,
            actorId: ownerId,
          });
          if (!moved)
            throw new ApiError(409, "The trigger changed. Try again.");
        } else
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
 * What a member owns, as the Remove user dialog shows it: the resources others
 * use and the teams the member created (which move to the new owner) with who
 * uses each, and how many personal resources of each kind are deleted with
 * the member.
 */
export async function describeOwnedResources(params: {
  userId: string;
  organizationId: string;
}): Promise<{
  shared: Array<{
    id: string;
    kind: OwnedResourceKind;
    name: string;
    sharedWith: { organization: boolean; teams: string[]; people: number };
  }>;
  personal: Array<{ kind: OwnedResourceKind; count: number }>;
}> {
  const owned = await OwnedResourceModel.findByOwner(params);
  const shared = owned.filter((resource) => resource.shared);
  const personal = new Map<OwnedResourceKind, number>();
  for (const resource of owned)
    if (!resource.shared && DELETED_WITH_OWNER.has(resource.kind))
      personal.set(resource.kind, (personal.get(resource.kind) ?? 0) + 1);

  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  // A team is used by its members, not by whoever holds a grant on it, and a
  // trigger has no grants of its own.
  const granted = shared.flatMap((resource) => {
    const scoped = SCOPED_RESOURCES[resource.kind];
    return scoped ? [{ id: resource.id, scoped }] : [];
  });
  const resources = [...new Set(granted.map((resource) => resource.scoped))];
  const scopes = granted.map((resource) => resource.id);
  const policies = await ResourcePermissionPolicyModel.findObjectPolicies({
    resources,
    scopes,
  });
  const recipients =
    await ResourcePermissionPolicyModel.findReadRecipientDetails({
      resources,
      scopes,
      policies,
      excludeUserIds: new Map(scopes.map((scope) => [scope, params.userId])),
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

  return {
    shared: shared.map((resource) => {
      const reach = recipients.get(resource.id);
      return {
        id: resource.id,
        kind: resource.kind,
        name: resource.name,
        sharedWith:
          resource.kind === "team"
            ? {
                organization: false,
                teams: [],
                people: resource.otherMembers ?? 0,
              }
            : {
                organization: organizationWide.has(resource.id),
                teams: (reach?.teams ?? []).map((team) => team.name),
                people: reach?.users.length ?? 0,
              },
      };
    }),
    personal: [...personal].map(([kind, count]) => ({ kind, count })),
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

/** Personal resources of these kinds are deleted when their owner leaves. */
const DELETED_WITH_OWNER = new Set<OwnedResourceKind>([
  "agent",
  "mcpGateway",
  "skill",
  "app",
  "project",
]);

const SCOPED_RESOURCES: Record<OwnedResourceKind, ScopedResource | null> = {
  agent: "agent",
  mcpGateway: "mcpGateway",
  skill: "skill",
  plugin: "plugin",
  catalog: "mcpRegistry",
  app: "app",
  remoteAgent: "externalAgent",
  project: "project",
  team: null,
  scheduledTask: null,
  webhookTrigger: null,
};

/**
 * A team's new owner gets the creator's grant on it, so they can edit and
 * delete it. They do not join the team: being in it would give them
 * everything shared with it.
 */
async function handOffTeam(params: {
  teamId: string;
  previousOwnerId: string;
  ownerId: string;
  organizationId: string;
}): Promise<void> {
  const { teamId, previousOwnerId, ownerId, organizationId } = params;
  const moved = await TeamModel.transferCreator({
    id: teamId,
    organizationId,
    previousCreatorId: previousOwnerId,
    creatorId: ownerId,
  });
  if (!moved) throw new ApiError(409, "The team changed. Try again.");
  // SPDX-SnippetBegin
  // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
  // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
  await ResourcePermissions.transferOwnerGrant({
    organizationId,
    resource: "team",
    scope: teamId,
    previousOwnerId,
    ownerId,
  });
  // SPDX-SnippetEnd
}

/**
 * A project takes the files its owner wrote in it along: they would otherwise
 * go with the owner's account. Project names are unique per owner, so one the
 * new owner already uses gets a number.
 */
async function handOffProject(params: {
  projectId: string;
  previousOwnerId: string;
  ownerId: string;
  organizationId: string;
}): Promise<void> {
  const { projectId, previousOwnerId, ownerId, organizationId } = params;
  const project = await ProjectModel.findById(projectId);
  if (!project) throw new ApiError(404, "Project not found");
  if ((await ProjectModel.findNamesByOwners([ownerId])).has(project.name)) {
    // The old owner's names count too: the rename happens while they own it.
    const taken = await ProjectModel.findNamesByOwners([
      ownerId,
      previousOwnerId,
    ]);
    await ProjectModel.update({
      id: projectId,
      fields: { name: numberedProjectName(project.name, taken) },
    });
  }
  await FileModel.reassignProjectAuthor({
    projectId,
    fromUserId: previousOwnerId,
    toUserId: ownerId,
  });
  await handOffResourceOwnership({
    kind: "project",
    id: projectId,
    ownerId,
    organizationId,
  });
}

/** `name (2)`, or the first higher number that is not taken. */
function numberedProjectName(name: string, taken: Set<string>): string {
  for (let number = 2; ; number++) {
    const suffix = ` (${number})`;
    const candidate =
      name.slice(0, PROJECT_NAME_MAX_LENGTH - suffix.length) + suffix;
    if (!taken.has(candidate)) return candidate;
  }
}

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

type AuditActor = Pick<
  InsertAuditLog,
  "actorId" | "actorType" | "actorName" | "actorEmail"
>;

/** Who the audit log names for a handoff: whoever caused it, else the system. */
async function describeActor(params: {
  actorId?: string | null;
  organizationId: string;
  reason: string;
}): Promise<AuditActor> {
  const system: AuditActor = {
    actorId: null,
    actorType: "system",
    actorName: params.reason,
    actorEmail: null,
  };
  if (!params.actorId) return system;
  const actor = actorFromUserId(params.actorId);
  if (actor.kind === "serviceAccount") {
    const account = await ServiceAccountModel.findAccount(
      actor.id,
      params.organizationId,
    );
    return {
      actorId: null,
      actorType: "service_account",
      actorName: account?.name ?? null,
      actorEmail: serviceAccountEmail(actor.id),
    };
  }
  const user = await UserModel.getById(actor.id);
  return user
    ? {
        actorId: user.id,
        actorType: "user",
        actorName: user.name,
        actorEmail: user.email,
      }
    : system;
}

async function writeAuditRow(params: {
  organizationId: string;
  resource: { kind: OwnedResourceKind; id: string };
  previousOwnerId: string;
  ownerId: string;
  actor: AuditActor;
}): Promise<void> {
  const { kind } = params.resource;
  const resourceType = AUDIT_RESOURCE_TYPES[kind];
  const trigger = kind === "scheduledTask" || kind === "webhookTrigger";
  const ownerField = trigger
    ? "actorUserId"
    : kind === "team"
      ? "createdBy"
      : "authorId";
  try {
    await AuditLogModel.create({
      organizationId: params.organizationId,
      ...params.actor,
      action: `${resourceType}.updated`,
      outcome: "success",
      resourceType,
      resourceId: params.resource.id,
      // A trigger is paused when it changes hands.
      before: {
        [ownerField]: params.previousOwnerId,
        ...(trigger && { enabled: true }),
      },
      after: {
        [ownerField]: params.ownerId,
        ...(trigger && { enabled: false }),
      },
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
  project: "project",
  team: "team",
  scheduledTask: "scheduleTrigger",
  webhookTrigger: "webhookTrigger",
} as const satisfies Record<OwnedResourceKind, string>;
