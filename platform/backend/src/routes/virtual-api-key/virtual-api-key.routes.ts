import {
  createPaginatedResponseSchema,
  PaginationQuerySchema,
  ResourceAccessQuerySchema,
  ResourceOwnerQuerySchema,
  ResourceSharedWithQuerySchema,
  RouteId,
} from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  CreatedByModel,
  TeamModel,
  VirtualApiKeyLabelModel,
  VirtualApiKeyModel,
} from "@/models";
import { readVirtualKeyValue } from "@/services/connection-setup";
import { ResourcePermissions } from "@/services/resource-permissions";
import {
  ApiError,
  constructResponseSchema,
  ResourceVisibilityScopeSchema,
  VirtualApiKeyTypeSchema,
  VirtualApiKeyWithParentInfoSchema,
  VirtualApiKeyWithValueSchema,
} from "@/types";
import {
  BulkDeleteBodySchema,
  BulkOutcomeSchema,
  runBulk,
} from "../bulk-route";
import { registerEntityLabelRoutes } from "../entity-labels";

import {
  CreateVirtualApiKeyBodySchema,
  createVirtualApiKey,
  deleteVirtualApiKey,
  getVirtualApiKey,
  listVirtualApiKeys,
  requireVirtualKeyModifyPermission,
  UpdateVirtualApiKeyBodySchema,
  UpdateVirtualApiKeyResponseSchema,
  updateVirtualApiKey,
} from "@/services/virtual-api-key";

const virtualApiKeysRoutes: FastifyPluginAsyncZod = async (fastify) => {
  registerEntityLabelRoutes(fastify, {
    basePath: "/api/llm-virtual-keys",
    tag: "Virtual API Keys",
    entityNamePlural: "virtual API keys",
    model: VirtualApiKeyLabelModel,
    keysOperationId: RouteId.GetVirtualApiKeyLabelKeys,
    valuesOperationId: RouteId.GetVirtualApiKeyLabelValues,
  });

  fastify.get(
    "/api/llm-virtual-keys",
    {
      schema: {
        operationId: RouteId.GetAllVirtualApiKeys,
        description:
          "Get virtual API keys visible to the current user, with provider key mappings",
        tags: ["Virtual API Keys"],
        querystring: PaginationQuerySchema.extend({
          search: z.string().trim().min(1).optional(),
          providerApiKeyId: z.string().uuid().optional(),
          keyType: VirtualApiKeyTypeSchema.optional(),
          scope: ResourceVisibilityScopeSchema.optional(),
          labels: z
            .string()
            .optional()
            .describe(
              "Filter by labels. Format: key1:val1|val2;key2:val3. AND across keys, OR within values.",
            ),
          access: ResourceAccessQuerySchema,
          sharedWith: ResourceSharedWithQuerySchema,
          owner: ResourceOwnerQuerySchema,
        }),
        response: constructResponseSchema(
          createPaginatedResponseSchema(VirtualApiKeyWithParentInfoSchema),
        ),
      },
    },
    async ({ query, organizationId, user }, reply) => {
      return reply.send(
        await listVirtualApiKeys({ organizationId, user, query }),
      );
    },
  );

  fastify.get(
    "/api/llm-virtual-keys/:id",
    {
      schema: {
        operationId: RouteId.GetVirtualApiKey,
        description:
          "Get a virtual API key visible to the current user, with provider key mappings",
        tags: ["Virtual API Keys"],
        params: z.object({
          id: z.string().uuid(),
        }),
        response: constructResponseSchema(VirtualApiKeyWithParentInfoSchema),
      },
    },
    async ({ params, organizationId, user }, reply) => {
      return reply.send(
        await getVirtualApiKey({ id: params.id, organizationId, user }),
      );
    },
  );

  fastify.get(
    "/api/llm-virtual-keys/:id/value",
    {
      schema: {
        operationId: RouteId.GetVirtualApiKeyValue,
        description:
          "Get the raw value of a virtual API key. Only the key's author can reveal it; a key created by a service account with no owner is revealed to that service account.",
        tags: ["Virtual API Keys"],
        params: z.object({
          id: z.string().uuid(),
        }),
        response: constructResponseSchema(z.object({ value: z.string() })),
      },
    },
    async ({ params, organizationId, user }, reply) => {
      const virtualKey = await VirtualApiKeyModel.findVisibleById({
        id: params.id,
        organizationId,
        userId: user.id,
      });
      if (!virtualKey) {
        throw new ApiError(404, "Virtual API key not found");
      }
      // The raw value is a bearer credential — visibility (shared team/org
      // keys) is not enough to reveal it; only its creator principal (the
      // author, or the service account that created an ownerless key) may.
      if (CreatedByModel.id(virtualKey, virtualKey.authorId) !== user.id) {
        throw new ApiError(403, "Only the key's creator can reveal its value.");
      }

      const value = await readVirtualKeyValue(virtualKey.id);
      if (!value) {
        throw new ApiError(500, "Failed to retrieve the key value");
      }

      return reply.send({ value });
    },
  );

  fastify.post(
    "/api/llm-virtual-keys",
    {
      schema: {
        operationId: RouteId.CreateVirtualApiKey,
        description:
          "Create a new virtual API key. Team admins creating a key for another member receive metadata only; the owner can retrieve its value.",
        tags: ["Virtual API Keys"],
        body: CreateVirtualApiKeyBodySchema,
        response: constructResponseSchema(VirtualApiKeyWithValueSchema),
      },
    },
    async ({ body, organizationId, user }, reply) => {
      const response = await createVirtualApiKey({
        body,
        organizationId,
        user,
      });
      return reply.send(response);
    },
  );

  fastify.patch(
    "/api/llm-virtual-keys/:id",
    {
      schema: {
        operationId: RouteId.UpdateVirtualApiKey,
        description: "Update a virtual API key",
        tags: ["Virtual API Keys"],
        params: z.object({
          id: z.string().uuid(),
        }),
        body: UpdateVirtualApiKeyBodySchema,
        response: constructResponseSchema(UpdateVirtualApiKeyResponseSchema),
      },
    },
    async ({ params, body, organizationId, user }, reply) => {
      const response = await updateVirtualApiKey({
        id: params.id,
        body,
        organizationId,
        user,
      });
      return reply.send(response);
    },
  );

  fastify.delete(
    "/api/llm-virtual-keys/:id",
    {
      schema: {
        operationId: RouteId.DeleteVirtualApiKey,
        description: "Delete a virtual API key",
        tags: ["Virtual API Keys"],
        params: z.object({
          id: z.string().uuid(),
        }),
        response: constructResponseSchema(z.object({ success: z.boolean() })),
      },
    },
    async ({ params, organizationId, user }, reply) => {
      const response = await deleteVirtualApiKey({
        id: params.id,
        organizationId,
        user,
      });
      return reply.send(response);
    },
  );

  fastify.delete(
    "/api/llm-virtual-keys/bulk",
    {
      schema: {
        operationId: RouteId.BulkDeleteVirtualApiKeys,
        description:
          "Delete several virtual API keys in one request. Each id is " +
          "authorized exactly as the single-key delete authorizes its own, " +
          "so a key the caller cannot see or manage is reported in `failed` " +
          "while the rest of the batch still applies.",
        tags: ["Virtual API Keys"],
        body: BulkDeleteBodySchema,
        response: constructResponseSchema(BulkOutcomeSchema),
      },
    },
    async (request, reply) => {
      const { organizationId, user, body } = request;
      const [userTeamIds, isVirtualKeyAdmin] = await Promise.all([
        TeamModel.getUserTeamIds(user.id),
        ResourcePermissions.allows({
          userId: user.id,
          organizationId: organizationId,
          resource: "llmVirtualKey",
          scope: "*",
          action: "update",
        }),
      ]);

      const snapshot = async (ids: string[]) => {
        const keys = await VirtualApiKeyModel.findForBulk({
          organizationId,
          ids,
        });
        return {
          virtualApiKeys: keys
            .map(({ id, name }) => ({ id, name }))
            .sort((a, b) => a.id.localeCompare(b.id)),
        };
      };

      const outcome = await runBulk({
        ids: body.ids,
        uuidIds: true,
        logLabel: "virtual API keys bulk delete",
        notFoundMessage: "Virtual API key not found",
        unexpectedMessage: "Could not delete this virtual API key",
        load: async (ids) =>
          new Map(
            (
              await VirtualApiKeyModel.findForBulk({
                organizationId,
                ids,
                viewer: {
                  userId: user.id,
                  userTeamIds,
                  isAdmin: isVirtualKeyAdmin,
                },
              })
            ).map((key) => [key.id, key]),
          ),
        describe: (key) => key.name,
        authorize: async (key) => {
          await requireVirtualKeyModifyPermission({
            action: "delete",
            virtualKey: key,
            userId: user.id,
            organizationId,
          });
        },
        applyEach: async (_key, id) => {
          const deleted = await VirtualApiKeyModel.delete(id);
          if (!deleted) {
            throw new ApiError(404, "Virtual API key not found");
          }
        },
        audit: { target: request, snapshot },
      });

      return reply.send(outcome);
    },
  );
};

export default virtualApiKeysRoutes;
