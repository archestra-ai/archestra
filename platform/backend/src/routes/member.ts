import {
  createPaginatedResponseSchema,
  PaginationQuerySchema,
  RouteId,
} from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  BulkDeleteMembersBodySchema,
  describeMemberOwnedResources,
  listMembers,
  MemberBulkFailedTargetSchema,
  MemberBulkTargetSchema,
  removeMembers,
} from "@/services/organization-member";
import { constructResponseSchema, MemberListItemSchema } from "@/types";

const OwnedResourceKindSchema = z.enum([
  "agent",
  "mcpGateway",
  "skill",
  "plugin",
  "catalog",
  "app",
  "remoteAgent",
  "project",
  "team",
]);

const MemberOwnedResourcesSchema = z.object({
  shared: z
    .array(
      z.object({
        id: z.string(),
        kind: OwnedResourceKindSchema,
        name: z.string(),
        sharedWith: z.object({
          organization: z.boolean(),
          teams: z.array(z.string()),
          people: z.number().int(),
        }),
      }),
    )
    .describe(
      "Resources others use, and the teams the member created. They move to the new owner. For a team, sharedWith.people counts its other members.",
    ),
  personal: z
    .array(z.object({ kind: OwnedResourceKindSchema, count: z.number().int() }))
    .describe(
      "Resources only this member can reach, by kind. They are deleted with the member.",
    ),
});

const BulkDeleteMembersResponseSchema = z.object({
  succeeded: z.array(MemberBulkTargetSchema),
  failed: z.array(MemberBulkFailedTargetSchema),
});

const memberRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.get(
    "/api/members",
    {
      schema: {
        operationId: RouteId.GetMembers,
        description:
          "Get all members of the organization with pagination and optional filters",
        tags: ["Member"],
        querystring: PaginationQuerySchema.extend({
          name: z
            .string()
            .optional()
            .describe(
              'Search by user name or email. Case-insensitive: every whitespace-separated word must appear in the name or the email, in any order, so "Ada Lovelace" also matches "Lovelace, Ada M."',
            ),
          role: z.string().optional().describe("Filter by exact role name"),
        }),
        response: constructResponseSchema(
          createPaginatedResponseSchema(MemberListItemSchema),
        ),
      },
    },
    async ({ query, organizationId }, reply) => {
      return reply.send(await listMembers({ organizationId, query }));
    },
  );

  fastify.get(
    "/api/members/:userId/owned-resources",
    {
      schema: {
        operationId: RouteId.GetMemberOwnedResources,
        description:
          "What a member owns: the resources others use, which move to a new owner when the member is removed, and counts of the personal resources deleted with them.",
        tags: ["Member"],
        params: z.object({ userId: z.string() }),
        response: constructResponseSchema(MemberOwnedResourcesSchema),
      },
    },
    async ({ params, organizationId }, reply) => {
      return reply.send(
        await describeMemberOwnedResources({
          userId: params.userId,
          organizationId,
        }),
      );
    },
  );

  fastify.delete(
    "/api/members/bulk",
    {
      schema: {
        operationId: RouteId.BulkDeleteMembers,
        description:
          "Remove accepted members or withdraw pending-signup placeholders in one request. Each target keeps its kind in the partial outcome.",
        tags: ["Member"],
        body: BulkDeleteMembersBodySchema,
        response: constructResponseSchema(BulkDeleteMembersResponseSchema),
      },
    },
    async (request, reply) => {
      const { succeeded, failed } = await removeMembers({
        organizationId: request.organizationId,
        actorUserId: request.user.id,
        targets: request.body.targets,
        newOwnerId: request.body.newOwnerId,
      });

      if (succeeded.length === 0) {
        // Do not turn an entirely unsuccessful attempt into an audit event.
        request.auditSkip = true;
      } else {
        // The route is organization-context auditable. Keep this batch snapshot
        // deliberately identity-only: it describes the changed targets without
        // retaining member profile data after removal.
        request.auditBefore = { members: succeeded };
        request.auditAfter = { members: [] };
      }

      return reply.send({ succeeded, failed });
    },
  );
};

export default memberRoutes;
