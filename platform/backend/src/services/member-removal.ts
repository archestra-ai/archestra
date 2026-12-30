import { syncSystemRoleWithOrgPermissions } from "@/auth/system-role-sync";
import logger from "@/logging";
import AccountModel from "@/models/account";
import AgentModel from "@/models/agent";
import InvitationModel from "@/models/invitation";
import McpServerModel from "@/models/mcp-server";
import MemberModel from "@/models/member";
import OwnedResourceModel from "@/models/owned-resource";
import { port } from "@/models/ports";
import SkillMarketplaceCredentialModel from "@/models/skill-marketplace-credential";
import UserModel from "@/models/user";
import UserTokenModel from "@/models/user-token";
import { purgePersonalAppsForUser } from "@/services/apps/app-mcp-backing";

type MemberRemovalTarget =
  | { kind: "member"; id: string }
  | { kind: "pendingSignup"; id: string };

type MemberRemovalResult =
  | { status: "removed" }
  | { status: "not_found" }
  | { status: "self" }
  | { status: "classification_changed" };

/**
 * Removes one currently classified organization member. The target kind is
 * rechecked immediately before mutation so an accepted signup cannot be
 * treated as a pending placeholder, or vice versa.
 */
export async function removeMemberTarget(params: {
  organizationId: string;
  actorUserId?: string;
  /** Receives the member's shared resources; defaults to the actor. */
  newOwnerId?: string;
  target: MemberRemovalTarget;
}): Promise<MemberRemovalResult> {
  const { organizationId, target } = params;
  const member =
    target.kind === "member"
      ? await MemberModel.findByIdInOrganization(target.id, organizationId)
      : await MemberModel.getByUserId(target.id, organizationId);

  if (!member) return { status: "not_found" };

  if (member.userId === params.actorUserId) return { status: "self" };

  const account = await AccountModel.getByUserId(member.userId);
  const isAccepted = Boolean(account);
  if ((target.kind === "member") !== isAccepted) {
    return { status: "classification_changed" };
  }

  const pendingUser =
    target.kind === "pendingSignup"
      ? await UserModel.getById(member.userId)
      : null;
  if (target.kind === "pendingSignup" && !pendingUser) {
    return { status: "not_found" };
  }

  const deleted = await MemberModel.deleteClassifiedByUserInOrganization({
    userId: member.userId,
    organizationId,
    accepted: target.kind === "member",
  });
  if (deleted.length === 0) return { status: "classification_changed" };

  try {
    await UserTokenModel.deleteByUserAndOrg(member.userId, organizationId);
  } catch (err) {
    logger.error(
      { err, userId: member.userId, organizationId },
      "[member-removal] failed post-removal token cleanup",
    );
  }
  if (pendingUser) {
    try {
      // Email is not globally unique. Limit invitation deletion to this org.
      await InvitationModel.deleteAutoProvisionedByEmailInOrganization({
        email: pendingUser.email,
        organizationId,
      });
    } catch (err) {
      logger.error(
        { err, userId: member.userId, organizationId },
        "[member-removal] failed post-removal invitation cleanup",
      );
    }
  }

  try {
    await syncSystemRoleWithOrgPermissions(member.userId, organizationId);
  } catch (err) {
    logger.error(
      { err, userId: member.userId, organizationId },
      "[member-removal] failed to sync system role after membership removal",
    );
  }
  const accountAfterRemoval = await AccountModel.getByUserId(member.userId);
  await cleanupAfterMembershipRemoval({
    userId: member.userId,
    organizationId,
    recipientId: params.newOwnerId ?? params.actorUserId,
    actorId: params.actorUserId,
    deleteUserIfNoMemberships: !accountAfterRemoval || target.kind === "member",
  });
  return { status: "removed" };
}

/**
 * Cleans up resources that exist only because a user belonged to an
 * organization, and hands the resources they shared with others to
 * `recipientId` (the admin who removed them) or, failing that, the
 * organization's longest-standing admin. The membership must already be gone
 * when this runs.
 */
export async function cleanupAfterMembershipRemoval(params: {
  userId: string;
  organizationId: string;
  recipientId?: string | null;
  /** Who removed the member, for the audit log; nobody when they left. */
  actorId?: string | null;
  deleteUserIfNoMemberships?: boolean;
}): Promise<void> {
  const { userId, organizationId } = params;
  // First, while the user row still exists: the purges below and the user
  // delete only touch what is left once shared resources have moved.
  await (
    await port("ownedResourceHandoff")
  ).handOffSharedResources({
    userId,
    organizationId,
    recipientId: params.recipientId,
    actorId: params.actorId,
  });
  try {
    await purgePersonalAppsForUser({ userId, organizationId });
    await McpServerModel.purgePersonalServersForUserInOrganization(
      userId,
      organizationId,
    );
    await AgentModel.deletePersonalAgentsForUser({ userId, organizationId });
    await SkillMarketplaceCredentialModel.deleteForMember({
      userId,
      organizationId,
    });
  } catch (err) {
    logger.error(
      { err, userId, organizationId },
      "[member-removal] failed to clean up personal resources after membership removal",
    );
    return;
  }
  // After the handoff, which gives each shared resource's new owner the
  // departing member's grant on it, and after the personal purges, which tell
  // personal resources from shared ones by their grants.
  try {
    await UserModel.removeGrants({ userId, organizationId });
  } catch (err) {
    logger.error(
      { err, userId, organizationId },
      "[member-removal] failed to remove the departing member's grants",
    );
  }
  // Known micro-race, accepted: a membership created between the membership
  // check and the delete would be cascaded away. The window is a few
  // milliseconds, the failure mode is bounded and recoverable (re-invite the
  // user), and closing it would force the transaction-scoped purge variant,
  // which cannot tear down K8s deployments or Vault-backed secrets — a worse
  // everyday trade than the race.
  //
  // Not caught: a user who could be neither deleted nor closed for deletion is
  // a removal that failed, and the caller says so. The deletion sweep finishes
  // it either way.
  if (params.deleteUserIfNoMemberships !== false) {
    await deleteUserWithoutMemberships(userId);
  }
}

/**
 * Deletes a user who belongs to no organization, or closes the account and
 * leaves the delete to the task queue when it is too much for one request
 * (see services/user-deletion). True when the user is gone or going. A user
 * who still owns a project others use is kept: its handoff failed, and
 * deleting the owner would delete the project with everyone's files in it.
 */
export async function deleteUserWithoutMemberships(
  userId: string,
): Promise<boolean> {
  if (await MemberModel.hasAnyMembership(userId)) return false;
  const projects = await OwnedResourceModel.findSharedProjects({ userId });
  if (projects.length > 0) {
    logger.error(
      { userId, projectIds: projects.map((project) => project.id) },
      "[member-removal] kept the user: they still own projects others use",
    );
    return false;
  }
  await (await port("userDeletion")).deleteUserOrDefer(userId);
  return true;
}
