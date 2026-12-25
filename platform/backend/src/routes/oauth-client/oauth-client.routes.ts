import { randomUUID } from "node:crypto";
import { createPaginatedResponseSchema, RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { assertLabelsWritable } from "@/auth/iac-managed-lock";
import { requireOauthClientAccess } from "@/auth/oauth-client-permissions";
import { ManagedOauthClientModel, OauthClientLabelModel } from "@/models";
import { assertCanGrantAutoRouters } from "@/services/auto-router-grants";
import { credentialBilling } from "@/services/credential-billing";
import { assertCanGrantModelPools } from "@/services/model-pool-grants";
import {
  requireOauthServiceAccountManagement,
  validateOauthServiceAccountBinding,
} from "@/services/oauth-service-account";
import { ResourcePermissions } from "@/services/resource-permissions";
import {
  ApiError,
  constructResponseSchema,
  ManagedOauthClientSchema,
  ManagedOauthClientWithSecretSchema,
} from "@/types";
import {
  BulkDeleteBodySchema,
  BulkOutcomeSchema,
  runBulk,
} from "../bulk-route";
import { registerEntityLabelRoutes } from "../entity-labels";

import {
  CreateOauthClientBodySchema,
  deleteOauthClient,
  getOauthClient,
  listOauthClients,
  ListOauthClientsQuerySchema,
  updateOauthClient,
  UpdateOauthClientBodySchema,
  validateGatewayConfig,
  validateLlmOauthClientConfig,
} from "@/services/oauth-client";

const oauthClientsRoutes: FastifyPluginAsyncZod = async (fastify) => {
  registerEntityLabelRoutes(fastify, {
    basePath: "/api/oauth-clients",
    tag: "OAuth Clients",
    entityNamePlural: "OAuth clients",
    model: OauthClientLabelModel,
    keysOperationId: RouteId.GetOauthClientLabelKeys,
    valuesOperationId: RouteId.GetOauthClientLabelValues,
  });

  fastify.get(
    "/api/oauth-clients",
    {
      schema: {
        operationId: RouteId.GetOauthClients,
        description:
          "List managed OAuth clients and their enabled API capabilities",
        tags: ["OAuth Clients"],
        querystring: ListOauthClientsQuerySchema,
        response: constructResponseSchema(
          createPaginatedResponseSchema(ManagedOauthClientSchema),
        ),
      },
    },
    async ({ user, organizationId, query }, reply) => {
      return reply.send(
        await listOauthClients({ query, organizationId, userId: user.id }),
      );
    },
  );

  fastify.post(
    "/api/oauth-clients",
    {
      schema: {
        operationId: RouteId.CreateOauthClient,
        description: "Create an OAuth client and return its client secret once",
        tags: ["OAuth Clients"],
        body: CreateOauthClientBodySchema,
        response: constructResponseSchema(ManagedOauthClientWithSecretSchema),
      },
    },
    async ({ body, user, organizationId }, reply) => {
      await assertLabelsWritable({
        organizationId,
        kind: "oauthClient",
        currentIds: [],
        nextLabels: body.labels,
      });
      // SPDX-SnippetBegin
      // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
      // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
      if (body.includeFutureProviders) {
        await ResourcePermissions.require({
          organizationId,
          userId: user.id,
          resource: "llmProviderApiKey",
          scope: "*",
          action: "use",
        });
      }
      // SPDX-SnippetEnd
      if (body.initialGrants?.length) {
        // SPDX-SnippetBegin
        // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
        // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
        await ResourcePermissions.validateInitialGrants({
          organizationId,
          userId: user.id,
          resource: "oauthClient",
          grants: body.initialGrants,
          target: {
            id: randomUUID(),
            name: body.name,
            authorId: user.id,
          },
        });
        // SPDX-SnippetEnd
      }

      await validateGatewayConfig({
        organizationId,
        userId: user.id,
        scopes: body.scopes,
        ids: body.allowedGatewayIds ?? [],
      });
      await validateLlmOauthClientConfig({
        organizationId,
        // provider keys only apply to client_credentials clients.
        providerApiKeys:
          body.grantType === "client_credentials"
            ? (body.providerApiKeys ?? [])
            : [],
      });
      await credentialBilling.assertCanSetBillingTeam({
        organizationId,
        userId: user.id,
        teamId: body.billingTeamId,
      });
      await assertCanGrantModelPools({
        modelPoolIds: body.modelPoolIds,
        organizationId,
        userId: user.id,
      });
      await assertCanGrantAutoRouters({
        autoRouterIds: body.autoRouterIds,
        organizationId,
        userId: user.id,
      });
      const serviceAccountId = await validateOauthServiceAccountBinding({
        ...body,
        organizationId,
        userId: user.id,
        creating: true,
      });
      const created = await ManagedOauthClientModel.create({
        organizationId,
        name: body.name,
        icon: body.icon,
        serviceAccountId,
        grantType: body.grantType,
        scopes: body.scopes,
        allowedGatewayIds: body.allowedGatewayIds,
        providerApiKeys: body.providerApiKeys,
        includeFutureProviders: body.includeFutureProviders,
        modelPoolIds: body.modelPoolIds,
        autoRouterIds: body.autoRouterIds,
        redirectUris: body.redirectUris,
        authorId: user.id,
        initialGrants: body.initialGrants,
        billingTeamId: body.billingTeamId,
        a2aTraceMode: body.a2aTraceMode,
      });
      if (body.labels?.length) {
        await OauthClientLabelModel.syncLabels(
          created.oauthClient.id,
          body.labels,
        );
      }
      await credentialBilling.applySpendCap({
        entityType: "llm_oauth_client",
        entityId: created.oauthClient.id,
        cap: body.spendCap,
      });
      const oauthClient = await ManagedOauthClientModel.findById({
        id: created.oauthClient.id,
        organizationId,
      });
      if (!oauthClient) {
        throw new ApiError(500, "OAuth client disappeared after creation");
      }
      return reply.send({ ...oauthClient, clientSecret: created.clientSecret });
    },
  );

  fastify.get(
    "/api/oauth-clients/:id",
    {
      schema: {
        operationId: RouteId.GetOauthClient,
        description: "Get one OAuth client and its enabled API capabilities",
        tags: ["OAuth Clients"],
        params: z.object({ id: z.string() }),
        response: constructResponseSchema(ManagedOauthClientSchema),
      },
    },
    async ({ params, user, organizationId }, reply) => {
      return reply.send(
        await getOauthClient({
          id: params.id,
          organizationId,
          userId: user.id,
        }),
      );
    },
  );

  fastify.put(
    "/api/oauth-clients/:id",
    {
      schema: {
        operationId: RouteId.UpdateOauthClient,
        description: "Update an OAuth client",
        tags: ["OAuth Clients"],
        params: z.object({ id: z.string() }),
        body: UpdateOauthClientBodySchema,
        response: constructResponseSchema(ManagedOauthClientSchema),
      },
    },
    async ({ params, body, user, organizationId }, reply) => {
      return reply.send(
        await updateOauthClient({
          id: params.id,
          body,
          organizationId,
          userId: user.id,
        }),
      );
    },
  );

  fastify.post(
    "/api/oauth-clients/:id/rotate-secret",
    {
      schema: {
        operationId: RouteId.RotateOauthClientSecret,
        description: "Rotate an OAuth client's client secret",
        tags: ["OAuth Clients"],
        params: z.object({ id: z.string() }),
        response: constructResponseSchema(ManagedOauthClientWithSecretSchema),
      },
    },
    async ({ params, user, organizationId }, reply) => {
      await requireOauthClientAccess({
        organizationId,
        userId: user.id,
        resource: "oauthClient",
        id: params.id,
        action: "update",
      });
      const existing = await ManagedOauthClientModel.findById({
        id: params.id,
        organizationId,
      });
      if (!existing) {
        throw new ApiError(404, "OAuth client not found");
      }
      // The new secret lets its holder act as the bound service account.
      if (existing.serviceAccountId)
        await requireOauthServiceAccountManagement({
          serviceAccountId: existing.serviceAccountId,
          organizationId,
          userId: user.id,
        });
      const result = await ManagedOauthClientModel.rotateSecret({
        id: params.id,
        organizationId,
      });
      if (!result) {
        throw new ApiError(404, "OAuth client not found");
      }
      return reply.send({
        ...result.oauthClient,
        clientSecret: result.clientSecret,
      });
    },
  );

  fastify.delete(
    "/api/oauth-clients/:id",
    {
      schema: {
        operationId: RouteId.DeleteOauthClient,
        description: "Delete an OAuth client",
        tags: ["OAuth Clients"],
        params: z.object({ id: z.string() }),
        response: constructResponseSchema(z.object({ success: z.boolean() })),
      },
    },
    async ({ params, user, organizationId }, reply) => {
      return reply.send(
        await deleteOauthClient({
          id: params.id,
          organizationId,
          userId: user.id,
        }),
      );
    },
  );

  fastify.delete(
    "/api/oauth-clients/bulk",
    {
      schema: {
        operationId: RouteId.BulkDeleteOauthClients,
        description:
          "Delete several OAuth clients in one request. Each id is " +
          "authorized exactly as the single-client delete authorizes its " +
          "own, so a client the caller cannot see or manage is reported in " +
          "`failed` while the rest of the batch still applies.",
        tags: ["OAuth Clients"],
        body: BulkDeleteBodySchema,
        response: constructResponseSchema(BulkOutcomeSchema),
      },
    },
    async (request, reply) => {
      const { organizationId, user, body } = request;

      const snapshot = async (ids: string[]) => {
        const clients = await ManagedOauthClientModel.findByIds({
          ids,
          organizationId,
        });
        return {
          oauthClients: clients
            .map(({ id, name }) => ({ id, name }))
            .sort((a, b) => a.id.localeCompare(b.id)),
        };
      };

      const outcome = await runBulk({
        ids: body.ids,
        logLabel: "OAuth clients bulk delete",
        notFoundMessage: "OAuth client not found",
        unexpectedMessage: "Could not delete this OAuth client",
        load: async (ids) =>
          new Map(
            (
              await ManagedOauthClientModel.findByIds({
                ids,
                organizationId,
                viewer: { userId: user.id },
              })
            ).map((client) => [client.id, client]),
          ),
        describe: (client) => client.name,
        authorize: async (client) => {
          await requireOauthClientAccess({
            organizationId,
            userId: user.id,
            resource: "oauthClient",
            id: client.id,
            action: "delete",
          });
        },
        applyEach: async (_client, id) => {
          const deleted = await ManagedOauthClientModel.delete({
            id,
            organizationId,
          });
          if (!deleted) {
            throw new ApiError(404, "OAuth client not found");
          }
        },
        audit: { target: request, snapshot },
      });

      return reply.send(outcome);
    },
  );
};

export default oauthClientsRoutes;
