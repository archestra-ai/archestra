import {
  TOOL_GET_MEMBER_OWNED_RESOURCES_SHORT_NAME,
  TOOL_GET_MEMBER_SHORT_NAME,
  TOOL_LIST_MEMBERS_SHORT_NAME,
  TOOL_REMOVE_MEMBERS_SHORT_NAME,
} from "@archestra/shared";
import { z } from "zod";
import {
  BulkDeleteMembersBodySchema,
  describeMemberOwnedResources,
  getMember,
  listMembers,
  removeMembers,
} from "@/services/organization-member";
import {
  defineArchestraTool,
  defineArchestraTools,
  errorResult,
  structuredSuccessResult,
} from "./helpers";
import { callService, NO_CALLER_MESSAGE, toolCaller } from "./service-call";

// === Constants ===

const ListMembersToolArgsSchema = z
  .object({
    name: z
      .string()
      .trim()
      .min(1)
      .optional()
      .describe(
        "Words that must all appear in the member's name or email, in any order. Case-insensitive.",
      ),
    role: z.string().optional().describe("Only members with this role name"),
    limit: z.number().int().min(1).max(100).default(50),
    offset: z.number().int().min(0).default(0),
  })
  .strict();

const GetMemberToolArgsSchema = z
  .object({
    id_or_email: z.string().min(1).describe("The member's user ID or email"),
  })
  .strict();

const GetMemberOwnedResourcesToolArgsSchema = z
  .object({
    user_id: z.string().min(1).describe("The member's user ID"),
  })
  .strict();

// === Exports ===

const registry = defineArchestraTools([
  defineArchestraTool({
    shortName: TOOL_LIST_MEMBERS_SHORT_NAME,
    title: "List Members",
    description:
      "List the organization's members by name, with their role, email, whether two-factor sign-in is on, and whether the identity provider deactivated them. Requires the member:read permission.",
    schema: ListMembersToolArgsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("listing members", async () => {
        const result = await listMembers({
          organizationId: caller.organizationId,
          query: args,
        });
        return structuredSuccessResult({
          members: result.data.map(
            ({ image: _image, createdAt, softDeleted, ...member }) => ({
              ...member,
              createdAt: createdAt.toISOString(),
              deactivatedAt: softDeleted?.toISOString() ?? null,
            }),
          ),
          total: result.pagination.total,
        });
      });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_GET_MEMBER_SHORT_NAME,
    title: "Get Member",
    description:
      "Read one member of the organization by user ID or email: name, email and role. Requires the member:read permission.",
    schema: GetMemberToolArgsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("reading the member", async () =>
        structuredSuccessResult(
          await getMember({
            organizationId: caller.organizationId,
            idOrEmail: args.id_or_email,
          }),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_GET_MEMBER_OWNED_RESOURCES_SHORT_NAME,
    title: "Get Member Owned Resources",
    description: `What a member owns, before ${TOOL_REMOVE_MEMBERS_SHORT_NAME} removes them: the resources others use and the teams they created, which move to the new owner, and how many personal resources are deleted with them. Requires the member:delete permission.`,
    schema: GetMemberOwnedResourcesToolArgsSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("reading what the member owns", async () =>
        structuredSuccessResult(
          await describeMemberOwnedResources({
            userId: args.user_id,
            organizationId: caller.organizationId,
            callerId: caller.userId,
          }),
        ),
      );
    },
  }),
  defineArchestraTool({
    shortName: TOOL_REMOVE_MEMBERS_SHORT_NAME,
    title: "Remove Members",
    description: `Remove members from the organization, or withdraw pending signups. Check what they own with ${TOOL_GET_MEMBER_OWNED_RESOURCES_SHORT_NAME} first: what they shared with others moves to new_owner_id and their personal resources are deleted. With new_owner_id left out, the organization's configured new owner takes over, else you. Each target succeeds or fails on its own. You cannot remove yourself. Requires the member:delete permission.`,
    schema: z
      .object({
        targets: BulkDeleteMembersBodySchema.shape.targets.describe(
          'Who to remove: { kind: "member", id } with the membership ID from list_members, or { kind: "pendingSignup", id } with the user ID of a signup that never completed.',
        ),
        new_owner_id: BulkDeleteMembersBodySchema.shape.newOwnerId,
      })
      .strict(),
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("removing members", async () =>
        structuredSuccessResult(
          await removeMembers({
            organizationId: caller.organizationId,
            actorUserId: caller.userId,
            targets: args.targets,
            newOwnerId: args.new_owner_id,
          }),
        ),
      );
    },
  }),
] as const);

export const toolEntries = registry.toolEntries;
export const tools = registry.tools;
