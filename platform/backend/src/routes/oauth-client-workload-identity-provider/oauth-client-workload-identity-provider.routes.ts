// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  createOauthClientWorkloadIdentityProvider,
  deleteOauthClientWorkloadAgent,
  deleteOauthClientWorkloadIdentityProvider,
  listOauthClientWorkloadAgents,
  listOauthClientWorkloadIdentityProviders,
  updateOauthClientWorkloadIdentityProvider,
} from "@/services/workload-identity/workload-identity-providers";
import { constructResponseSchema } from "@/types";
import {
  CreateOauthClientWorkloadIdentityProviderBodySchema,
  OauthClientWorkloadAgentParamsSchema,
  OauthClientWorkloadAgentResponseSchema,
  OauthClientWorkloadIdentityProviderParamsSchema,
  OauthClientWorkloadIdentityProviderResponseSchema,
  UpdateOauthClientWorkloadIdentityProviderBodySchema,
} from "@/types/oauth-client-workload-identity-provider";

const BASE_PATH = "/api/oauth-clients/:id/workload-identity-providers";
const TAGS = ["OAuth Clients"];

/**
 * Workload Identity Providers of an OAuth client: other platforms whose
 * signed Workload Authorization Grants are exchanged for the client's access
 * tokens. Reading them takes read on the client; changing them takes update,
 * as rotating its secret does, since each one lets someone else's agents act
 * as the client. The checks live in the service, which the built-in tools
 * share.
 */
const oauthClientWorkloadIdentityProviderRoutes: FastifyPluginAsyncZod = async (
  fastify,
) => {
  fastify.get(
    BASE_PATH,
    {
      schema: {
        operationId: RouteId.GetOauthClientWorkloadIdentityProviders,
        description:
          "List the workload identity providers an OAuth client trusts: the issuers whose Workload Authorization Grants are exchanged for the client's access tokens",
        tags: TAGS,
        params: z.object({ id: z.string() }),
        response: constructResponseSchema(
          OauthClientWorkloadIdentityProviderResponseSchema.array(),
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        await listOauthClientWorkloadIdentityProviders({
          caller: callerOf(request),
          oauthClientId: request.params.id,
        }),
      ),
  );

  fastify.post(
    BASE_PATH,
    {
      schema: {
        operationId: RouteId.CreateOauthClientWorkloadIdentityProvider,
        description:
          "Trust a workload identity provider for an OAuth client that signs in as itself. An agent of that provider can then exchange a Workload Authorization Grant (a JWT of type oauth-wag+jwt signed by the provider) at /api/auth/oauth2/token, with grant_type urn:ietf:params:oauth:grant-type:jwt-bearer and the MCP gateway URL as resource, for an access token to one of the client's allowed gateways.",
        tags: TAGS,
        params: z.object({ id: z.string() }),
        body: CreateOauthClientWorkloadIdentityProviderBodySchema,
        response: constructResponseSchema(
          OauthClientWorkloadIdentityProviderResponseSchema,
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        await createOauthClientWorkloadIdentityProvider({
          caller: callerOf(request),
          oauthClientId: request.params.id,
          body: request.body,
          createdBy: request.serviceAccount ? null : request.user.id,
        }),
      ),
  );

  fastify.patch(
    `${BASE_PATH}/:providerId`,
    {
      schema: {
        operationId: RouteId.UpdateOauthClientWorkloadIdentityProvider,
        description:
          "Update a workload identity provider of an OAuth client. Changing its issuer or claim forgets the agents it introduced; changing its keys keeps them. Either revokes the access tokens already issued through it.",
        tags: TAGS,
        params: OauthClientWorkloadIdentityProviderParamsSchema,
        body: UpdateOauthClientWorkloadIdentityProviderBodySchema,
        response: constructResponseSchema(
          OauthClientWorkloadIdentityProviderResponseSchema,
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        await updateOauthClientWorkloadIdentityProvider({
          caller: callerOf(request),
          oauthClientId: request.params.id,
          providerId: request.params.providerId,
          body: request.body,
        }),
      ),
  );

  fastify.delete(
    `${BASE_PATH}/:providerId`,
    {
      schema: {
        operationId: RouteId.DeleteOauthClientWorkloadIdentityProvider,
        description:
          "Stop trusting a workload identity provider. Access tokens issued through it stop working at once.",
        tags: TAGS,
        params: OauthClientWorkloadIdentityProviderParamsSchema,
        response: constructResponseSchema(z.object({ success: z.boolean() })),
      },
    },
    async (request, reply) =>
      reply.send(
        await deleteOauthClientWorkloadIdentityProvider({
          caller: callerOf(request),
          oauthClientId: request.params.id,
          providerId: request.params.providerId,
        }),
      ),
  );

  fastify.get(
    `${BASE_PATH}/:providerId/agents`,
    {
      schema: {
        operationId: RouteId.GetOauthClientWorkloadAgents,
        description:
          "List the agents a workload identity provider has introduced: each subject that exchanged a grant, with the display name the provider gave it",
        tags: TAGS,
        params: OauthClientWorkloadIdentityProviderParamsSchema,
        response: constructResponseSchema(
          OauthClientWorkloadAgentResponseSchema.array(),
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        await listOauthClientWorkloadAgents({
          caller: callerOf(request),
          oauthClientId: request.params.id,
          providerId: request.params.providerId,
        }),
      ),
  );

  fastify.delete(
    `${BASE_PATH}/:providerId/agents/:agentId`,
    {
      schema: {
        operationId: RouteId.DeleteOauthClientWorkloadAgent,
        description:
          "Forget an agent a workload identity provider introduced. Its access tokens stop working at once; it is added again the next time it exchanges a grant.",
        tags: TAGS,
        params: OauthClientWorkloadAgentParamsSchema,
        response: constructResponseSchema(z.object({ success: z.boolean() })),
      },
    },
    async (request, reply) =>
      reply.send(
        await deleteOauthClientWorkloadAgent({
          caller: callerOf(request),
          oauthClientId: request.params.id,
          providerId: request.params.providerId,
          agentId: request.params.agentId,
        }),
      ),
  );
};

export default oauthClientWorkloadIdentityProviderRoutes;

// === Internal helpers

function callerOf(request: { organizationId: string; user: { id: string } }) {
  return { organizationId: request.organizationId, userId: request.user.id };
}
