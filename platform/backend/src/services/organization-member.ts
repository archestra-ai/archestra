/**
 * Organization members, for the member routes and the built-in tools alike:
 * the roster, one member, what members own, and removing them. Each caller
 * checks the route permission (member:read or member:delete) first.
 */
import { MAX_BULK_IDS } from "@archestra/shared";
import { z } from "zod";
import logger from "@/logging";
import { MemberModel } from "@/models";
import { openappaBatteriesService } from "@/openappa/batteries";
import { removeMemberTarget } from "@/services/member-removal";
import {
  assertEligibleNewOwner,
  describeOwnedResources,
} from "@/services/owned-resource-handoff";
import { ApiError } from "@/types";

// Member and user ids are text. The ones Better Auth generates (invitations,
// SSO, sign-up) are 32-character strings, not UUIDs.
const MemberBulkTargetIdSchema = z.string().min(1);

export const MemberBulkTargetSchema = z.discriminatedUnion("kind", [
  z.object({ kind: z.literal("member"), id: MemberBulkTargetIdSchema }),
  z.object({ kind: z.literal("pendingSignup"), id: MemberBulkTargetIdSchema }),
]);

export const BulkDeleteMembersBodySchema = z.object({
  targets: z
    .array(MemberBulkTargetSchema)
    .min(1)
    .max(MAX_BULK_IDS)
    .describe(
      "Member targets to remove. Duplicates are collapsed by kind and id.",
    ),
  newOwnerId: z
    .string()
    .optional()
    .describe(
      "User id of an active member who becomes the owner of everything the removed members shared with others (agents, MCP gateways, skills, plugins, MCP registry entries, apps, remote agents, projects) of the teams they created, and of the scheduled tasks and webhook triggers that run as them, which are paused. When left out, the organization's configured new owner takes over; with none configured, you; and when a service account makes the request, the organization's longest-standing admin.",
    ),
});

export const MemberBulkFailedTargetSchema = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("member"),
    id: MemberBulkTargetIdSchema,
    error: z.string(),
  }),
  z.object({
    kind: z.literal("pendingSignup"),
    id: MemberBulkTargetIdSchema,
    error: z.string(),
  }),
]);

/** Members a page at a time, by name. */
export async function listMembers(params: {
  organizationId: string;
  query: {
    limit: number;
    offset: number;
    name?: string;
    role?: string;
  };
}) {
  const { limit, offset, name, role } = params.query;
  return MemberModel.findAllPaginated({
    organizationId: params.organizationId,
    pagination: { limit, offset },
    name: name || undefined,
    role: role || undefined,
  });
}

/** One member by user id or email, or 404. */
export async function getMember(params: {
  organizationId: string;
  idOrEmail: string;
}) {
  const member = await MemberModel.findByIdOrEmail(
    params.idOrEmail,
    params.organizationId,
  );
  if (!member) {
    throw new ApiError(404, "Member not found");
  }
  return member;
}

/** What one member owns; 404 when the user is not a member. */
export async function describeMemberOwnedResources(params: {
  userId: string;
  organizationId: string;
}) {
  if (!(await MemberModel.getByUserId(params.userId, params.organizationId)))
    throw new ApiError(404, "Member not found");
  return describeOwnedResources({
    userId: params.userId,
    organizationId: params.organizationId,
  });
}

/**
 * Remove accepted members and withdraw pending signups, each on its own: one
 * that fails does not stop the rest. What the removed members shared with
 * others moves to `newOwnerId`; without one, to the organization's configured
 * new owner, else to the actor.
 */
export async function removeMembers(params: {
  organizationId: string;
  actorUserId: string;
  targets: z.infer<typeof MemberBulkTargetSchema>[];
  newOwnerId?: string;
}): Promise<{
  succeeded: z.infer<typeof MemberBulkTargetSchema>[];
  failed: z.infer<typeof MemberBulkFailedTargetSchema>[];
}> {
  const { organizationId, newOwnerId } = params;
  const targets = deduplicateTargets(params.targets);
  if (newOwnerId) {
    const ownerMemberId = await assertEligibleNewOwner({
      candidateId: newOwnerId,
      organizationId,
    });
    if (
      targets.some(
        (target) =>
          (target.kind === "member" && target.id === ownerMemberId) ||
          (target.kind === "pendingSignup" && target.id === newOwnerId),
      )
    )
      throw new ApiError(
        400,
        "The new owner cannot be someone you are removing",
      );
  }
  const succeeded: z.infer<typeof MemberBulkTargetSchema>[] = [];
  const failed: z.infer<typeof MemberBulkFailedTargetSchema>[] = [];

  for (const target of targets) {
    try {
      const result = await removeMemberTarget({
        organizationId,
        actorUserId: params.actorUserId,
        newOwnerId,
        target,
      });
      if (result.status === "removed") {
        succeeded.push(target);
        continue;
      }
      failed.push({
        ...target,
        error:
          result.status === "self"
            ? "You cannot remove your own account"
            : result.status === "classification_changed"
              ? "Member signup status changed"
              : "Member not found",
      });
    } catch (error) {
      logger.error(
        { err: error, target, organizationId },
        "members bulk delete: unexpected failure",
      );
      failed.push({ ...target, error: "Could not remove this member" });
    }
  }
  // Former members leave the member roster: one recompose for the batch.
  if (succeeded.length > 0)
    await openappaBatteriesService.recompileOrganizations([organizationId]);

  return { succeeded, failed };
}

// === Internal helpers ===

function deduplicateTargets(targets: z.infer<typeof MemberBulkTargetSchema>[]) {
  const seen = new Set<string>();
  return targets.filter((target) => {
    const key = `${target.kind}:${target.id}`;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}
