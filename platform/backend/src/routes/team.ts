import {
  createPaginatedResponseSchema,
  PaginationQuerySchema,
  parseLabelsParam,
  RouteId,
} from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { hasPermission } from "@/auth";
import { assertNotManaged } from "@/auth/iac-managed-lock";
import { TeamLabelModel, TeamModel } from "@/models";
import {
  addTeamExternalGroup,
  addTeamMember,
  createTeam,
  deleteTeam,
  getTeam,
  listTeamExternalGroups,
  listTeamMembers,
  listTeamMembersPage,
  listTeams,
  removeTeamExternalGroup,
  removeTeamMember,
  updateTeam,
  updateTeamMemberRole,
} from "@/services/team";
import {
  AddTeamExternalGroupBodySchema,
  AddTeamMemberBodySchema,
  ApiError,
  CreateTeamBodySchema,
  constructResponseSchema,
  DeleteObjectResponseSchema,
  SelectTeamExternalGroupSchema,
  SelectTeamListItemSchema,
  SelectTeamMemberListItemSchema,
  SelectTeamMemberSchema,
  SelectTeamSchema,
  TeamMemberRoleSchema,
  UpdateTeamBodySchema,
  UpdateTeamMemberBodySchema,
} from "@/types";
import { BulkDeleteBodySchema, BulkOutcomeSchema, runBulk } from "./bulk-route";

/** A query string "true" or "false" read as a boolean. */
const BooleanQueryParamSchema = z.preprocess(
  (value) => (value === "false" ? false : value === "true" ? true : value),
  z.boolean(),
);

const teamRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.get(
    "/api/teams",
    {
      schema: {
        operationId: RouteId.GetTeams,
        description: "Get all teams in the organization",
        tags: ["Teams"],
        querystring: PaginationQuerySchema.extend({
          name: z.string().optional(),
          includeRelations: BooleanQueryParamSchema.describe(
            "Include team members, labels and descendant teams (default true). Set to false to get only the team fields and memberCount.",
          ).optional(),
          includeMembers: BooleanQueryParamSchema.describe(
            "Include the members array of each team (default true). Set to false to get labels and descendant teams without members. Use memberCount for the number of members.",
          ).optional(),
          // Filter teams by labels. Format: key1:val1|val2;key2:val3
          // (AND across keys, OR within a key's values).
          labels: z.string().optional(),
          // When true, always return only the teams the caller is a member of,
          // even for organization-level team managers. Resource
          // team-assignment pickers use this so a manager who isn't a member of
          // a team isn't offered teams they can't actually assign to.
          mine: z
            .preprocess((val) => val === "true" || val === true, z.boolean())
            .optional(),
        }),
        response: constructResponseSchema(
          createPaginatedResponseSchema(SelectTeamListItemSchema),
        ),
      },
    },
    async (request, reply) => {
      const { labels, ...query } = request.query;
      return reply.send(
        await listTeams({
          userId: request.user.id,
          organizationId: request.organizationId,
          ...query,
          labels: parseLabelsParam(labels),
        }),
      );
    },
  );

  fastify.post(
    "/api/teams",
    {
      schema: {
        operationId: RouteId.CreateTeam,
        description: "Create a new team",
        tags: ["Teams"],
        body: CreateTeamBodySchema,
        response: constructResponseSchema(SelectTeamSchema),
      },
    },
    async ({ body, user, organizationId }, reply) => {
      return reply.send(
        await createTeam({ userId: user.id, organizationId, body }),
      );
    },
  );

  fastify.get(
    "/api/teams/:id",
    {
      schema: {
        operationId: RouteId.GetTeam,
        description:
          "Get a team by ID, with the caller's role in it as myRole when they are a member",
        tags: ["Teams"],
        params: z.object({
          id: z.string(),
        }),
        querystring: z.object({
          includeMembers: BooleanQueryParamSchema.describe(
            "Include the team's members array (default true). Set to false for a large team when only its details are needed; page through members with GET /api/teams/{id}/members/page.",
          ).optional(),
        }),
        response: constructResponseSchema(SelectTeamSchema),
      },
    },
    async (
      { params: { id }, query: { includeMembers }, organizationId, user },
      reply,
    ) => {
      return reply.send(
        await getTeam({ userId: user.id, organizationId, id, includeMembers }),
      );
    },
  );

  fastify.put(
    "/api/teams/:id",
    {
      schema: {
        operationId: RouteId.UpdateTeam,
        description: "Update a team",
        tags: ["Teams"],
        params: z.object({
          id: z.string(),
        }),
        body: UpdateTeamBodySchema,
        response: constructResponseSchema(SelectTeamSchema),
      },
    },
    async ({ params: { id }, body, organizationId, user }, reply) => {
      return reply.send(
        await updateTeam({ userId: user.id, organizationId, id, body }),
      );
    },
  );

  fastify.delete(
    "/api/teams/bulk",
    {
      schema: {
        operationId: RouteId.BulkDeleteTeams,
        description:
          "Delete several teams in one request. Ids outside the caller's " +
          "organization are reported in `failed` as not found and leave the " +
          "rest of the batch applied. Resources scoped to a deleted team lose " +
          "that assignment, exactly as they do on the single-team delete.",
        tags: ["Teams"],
        body: BulkDeleteBodySchema,
        response: constructResponseSchema(BulkOutcomeSchema),
      },
    },
    async (request, reply) => {
      const { organizationId, headers } = request;

      // Request-level: team deletion is one org-wide permission, the same for
      // every id, so an unauthorized caller is a 403 that writes nothing
      // rather than N identical per-team failures.
      const { success: canDeleteTeams } = await hasPermission(
        { team: ["delete"] },
        headers,
      );
      if (!canDeleteTeams) {
        throw new ApiError(403, "You are not authorized to delete these teams");
      }

      const snapshot = async (ids: string[]) => ({
        teams: (await TeamModel.findByIds(ids))
          .filter((team) => team.organizationId === organizationId)
          .map(({ id, name }) => ({ id, name }))
          // Sorted so an unchanged batch snapshots identically on both sides.
          .sort((a, b) => a.id.localeCompare(b.id)),
      });

      const outcome = await runBulk({
        ids: request.body.ids,
        logLabel: "teams bulk delete",
        notFoundMessage: "Team not found",
        unexpectedMessage: "Could not delete this team",
        load: async (ids) =>
          new Map(
            (await TeamModel.findByIds(ids))
              .filter((team) => team.organizationId === organizationId)
              .map((team) => [team.id, team]),
          ),
        describe: (team) => team.name,
        authorize: (_team, id) =>
          assertNotManaged({ organizationId, kind: "team", ids: [id] }),
        applyEach: async (_team, id) => {
          const success = await TeamModel.delete(id);
          if (!success) {
            throw new ApiError(404, "Team not found");
          }
        },
        audit: { target: request, snapshot },
      });

      return reply.send(outcome);
    },
  );

  fastify.delete(
    "/api/teams/:id",
    {
      schema: {
        operationId: RouteId.DeleteTeam,
        description: "Delete a team",
        tags: ["Teams"],
        params: z.object({
          id: z.string(),
        }),
        response: constructResponseSchema(DeleteObjectResponseSchema),
      },
    },
    async ({ params: { id }, organizationId, user }, reply) => {
      await deleteTeam({ userId: user.id, organizationId, id });
      return reply.send({ success: true });
    },
  );

  fastify.get(
    "/api/teams/:id/members",
    {
      schema: {
        operationId: RouteId.GetTeamMembers,
        description: "Get all members of a team",
        tags: ["Teams"],
        params: z.object({
          id: z.string(),
        }),
        response: constructResponseSchema(
          z.array(SelectTeamMemberListItemSchema),
        ),
      },
    },
    async ({ params: { id }, organizationId, user }, reply) => {
      return reply.send(
        await listTeamMembers({ userId: user.id, organizationId, id }),
      );
    },
  );

  fastify.get(
    "/api/teams/:id/members/page",
    {
      schema: {
        operationId: RouteId.GetTeamMembersPage,
        description:
          "Get one page of a team's members, ordered by name, with optional search",
        tags: ["Teams"],
        params: z.object({
          id: z.string(),
        }),
        querystring: PaginationQuerySchema.extend({
          search: z
            .string()
            .max(512, "Search must be at most 512 characters")
            .optional()
            .describe(
              "Search by user name or email. Every whitespace-separated word must appear in the name or the email.",
            ),
          userIds: z
            .preprocess(
              (value) => (typeof value === "string" ? value.split(",") : value),
              z.array(z.string().min(1)).min(1).max(100),
            )
            .optional()
            .describe(
              "Return only these users (comma-separated, at most 100), to check which of them are members. With search, a user must match both.",
            ),
          role: TeamMemberRoleSchema.optional().describe(
            "Return only members with this team role.",
          ),
        }),
        response: constructResponseSchema(
          createPaginatedResponseSchema(SelectTeamMemberListItemSchema),
        ),
      },
    },
    async (
      {
        params: { id },
        query: { limit, offset, search, userIds, role },
        organizationId,
        user,
      },
      reply,
    ) => {
      return reply.send(
        await listTeamMembersPage({
          userId: user.id,
          organizationId,
          teamId: id,
          limit,
          offset,
          search: search || undefined,
          userIds,
          role,
        }),
      );
    },
  );

  fastify.post(
    "/api/teams/:id/members",
    {
      schema: {
        operationId: RouteId.AddTeamMember,
        description: "Add a member to a team",
        tags: ["Teams"],
        params: z.object({
          id: z.string(),
        }),
        body: AddTeamMemberBodySchema,
        response: constructResponseSchema(SelectTeamMemberSchema),
      },
    },
    async (
      { params: { id }, body: { userId, role }, organizationId, user },
      reply,
    ) => {
      const { member } = await addTeamMember({
        userId: user.id,
        organizationId,
        id,
        member: { userId },
        role,
      });
      return reply.send(member);
    },
  );

  fastify.put(
    "/api/teams/:id/members/:userId",
    {
      schema: {
        operationId: RouteId.UpdateTeamMember,
        description: "Update a team member role",
        tags: ["Teams"],
        params: z.object({
          id: z.string(),
          userId: z.string(),
        }),
        body: UpdateTeamMemberBodySchema,
        response: constructResponseSchema(SelectTeamMemberSchema),
      },
    },
    async (
      { params: { id, userId }, body: { role }, organizationId, user },
      reply,
    ) => {
      const { member } = await updateTeamMemberRole({
        userId: user.id,
        organizationId,
        id,
        memberUserId: userId,
        role,
      });
      return reply.send(member);
    },
  );

  fastify.delete(
    "/api/teams/:id/members/:userId",
    {
      schema: {
        operationId: RouteId.RemoveTeamMember,
        description: "Remove a member from a team",
        tags: ["Teams"],
        params: z.object({
          id: z.string(),
          userId: z.string(),
        }),
        response: constructResponseSchema(DeleteObjectResponseSchema),
      },
    },
    async ({ params: { id, userId }, organizationId, user }, reply) => {
      await removeTeamMember({
        userId: user.id,
        organizationId,
        id,
        memberUserId: userId,
      });
      return reply.send({ success: true });
    },
  );

  fastify.get(
    "/api/teams/labels/keys",
    {
      schema: {
        operationId: RouteId.GetTeamLabelKeys,
        description: "Get all label keys used by teams",
        tags: ["Teams"],
        response: constructResponseSchema(z.array(z.string())),
      },
    },
    async ({ organizationId }, reply) => {
      return reply.send(await TeamLabelModel.getAllKeys(organizationId));
    },
  );

  fastify.get(
    "/api/teams/labels/values",
    {
      schema: {
        operationId: RouteId.GetTeamLabelValues,
        description: "Get all label values used by teams",
        tags: ["Teams"],
        querystring: z.object({
          key: z.string().optional().describe("Filter values by label key"),
        }),
        response: constructResponseSchema(z.array(z.string())),
      },
    },
    async ({ query: { key }, organizationId }, reply) => {
      return reply.send(
        key
          ? await TeamLabelModel.getValuesByKey({ organizationId, key })
          : await TeamLabelModel.getAllValues(organizationId),
      );
    },
  );

  fastify.get(
    "/api/teams/:id/external-groups",
    {
      schema: {
        operationId: RouteId.GetTeamExternalGroups,
        description:
          "Get all external groups mapped to a team for SSO team sync",
        tags: ["Teams"],
        params: z.object({
          id: z.string(),
        }),
        response: constructResponseSchema(
          z.array(SelectTeamExternalGroupSchema),
        ),
      },
    },
    async ({ params: { id }, organizationId, user }, reply) => {
      return reply.send(
        await listTeamExternalGroups({ userId: user.id, organizationId, id }),
      );
    },
  );

  fastify.post(
    "/api/teams/:id/external-groups",
    {
      schema: {
        operationId: RouteId.AddTeamExternalGroup,
        description: "Link an identity provider group to a team for Team Sync",
        tags: ["Teams"],
        params: z.object({
          id: z.string(),
        }),
        body: AddTeamExternalGroupBodySchema,
        response: constructResponseSchema(SelectTeamExternalGroupSchema),
      },
    },
    async ({ params: { id }, body, organizationId, user }, reply) => {
      const { externalGroup } = await addTeamExternalGroup({
        userId: user.id,
        organizationId,
        id,
        body,
      });
      return reply.send(externalGroup);
    },
  );

  fastify.delete(
    "/api/teams/:id/external-groups/:groupId",
    {
      schema: {
        operationId: RouteId.RemoveTeamExternalGroup,
        description:
          "Unlink an identity provider group from a team's Team Sync",
        tags: ["Teams"],
        params: z.object({
          id: z.string(),
          groupId: z.string(),
        }),
        response: constructResponseSchema(DeleteObjectResponseSchema),
      },
    },
    async ({ params: { id, groupId }, organizationId, user }, reply) => {
      await removeTeamExternalGroup({
        userId: user.id,
        organizationId,
        id,
        group: { groupId },
      });
      return reply.send({ success: true });
    },
  );
};

export default teamRoutes;
