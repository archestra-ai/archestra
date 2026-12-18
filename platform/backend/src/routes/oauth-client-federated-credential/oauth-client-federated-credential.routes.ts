// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  createOauthClientFederatedCredential,
  deleteOauthClientFederatedCredential,
  deleteOauthClientWorkloadAgent,
  listOauthClientFederatedCredentials,
  listOauthClientWorkloadAgents,
  updateOauthClientFederatedCredential,
} from "@/services/workload-identity/federated-credentials";
import { constructResponseSchema } from "@/types";
import {
  CreateOauthClientFederatedCredentialBodySchema,
  OauthClientFederatedCredentialParamsSchema,
  OauthClientFederatedCredentialResponseSchema,
  OauthClientWorkloadAgentParamsSchema,
  UpdateOauthClientFederatedCredentialBodySchema,
} from "@/types/oauth-client-federated-credential";
import { OauthClientWorkloadAgentResponseSchema } from "@/types/workload-identity-provider";

const BASE_PATH = "/api/oauth-clients/:id/federated-credentials";
const TAGS = ["OAuth Clients"];

/**
 * Federated credentials of an OAuth client: which tokens of a workload
 * identity provider sign in as the client instead of its secret. One admits
 * a single workload, whose token is sent as the client assertion of a client
 * credentials grant; one admits any agent the provider vouches for with a
 * Workload Authorization Grant. Reading them takes read on the client;
 * changing them takes update, as rotating its secret does. The checks live
 * in the service, which the built-in tools share.
 */
const oauthClientFederatedCredentialRoutes: FastifyPluginAsyncZod = async (
  fastify,
) => {
  fastify.get(
    BASE_PATH,
    {
      schema: {
        operationId: RouteId.GetOauthClientFederatedCredentials,
        description:
          "List an OAuth client's federated credentials: which workload identity provider each trusts, and whether it admits one workload or any agent the provider vouches for",
        tags: TAGS,
        params: z.object({ id: z.string() }),
        response: constructResponseSchema(
          OauthClientFederatedCredentialResponseSchema.array(),
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        await listOauthClientFederatedCredentials({
          caller: callerOf(request),
          oauthClientId: request.params.id,
        }),
      ),
  );

  fastify.post(
    BASE_PATH,
    {
      schema: {
        operationId: RouteId.CreateOauthClientFederatedCredential,
        description:
          "Add a federated credential to an OAuth client that signs in as itself. Name the workload identity provider by providerId, or by issuer (a provider reading keys from the issuer's metadata is added when the organization has none). With admits subject (the default), a token whose audience, subject and listed claims all match exactly can be sent as the client_assertion of a client credentials grant at /api/auth/oauth2/token. With admits any_agent, any agent the provider vouches for can exchange a Workload Authorization Grant (a JWT of type oauth-wag+jwt, grant_type urn:ietf:params:oauth:grant-type:jwt-bearer, resource the MCP gateway URL) for an access token to one of the client's allowed gateways, up to maxAgents agents.",
        tags: TAGS,
        params: z.object({ id: z.string() }),
        body: CreateOauthClientFederatedCredentialBodySchema,
        response: constructResponseSchema(
          OauthClientFederatedCredentialResponseSchema,
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        await createOauthClientFederatedCredential({
          caller: callerOf(request),
          oauthClientId: request.params.id,
          body: request.body,
        }),
      ),
  );

  fastify.patch(
    `${BASE_PATH}/:credentialId`,
    {
      schema: {
        operationId: RouteId.UpdateOauthClientFederatedCredential,
        description:
          "Update an OAuth client's federated credential. Changing its provider, who it admits, its audience, subject or claims revokes the access tokens it already issued and forgets the agents it admitted.",
        tags: TAGS,
        params: OauthClientFederatedCredentialParamsSchema,
        body: UpdateOauthClientFederatedCredentialBodySchema,
        response: constructResponseSchema(
          OauthClientFederatedCredentialResponseSchema,
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        await updateOauthClientFederatedCredential({
          caller: callerOf(request),
          oauthClientId: request.params.id,
          credentialId: request.params.credentialId,
          body: request.body,
        }),
      ),
  );

  fastify.delete(
    `${BASE_PATH}/:credentialId`,
    {
      schema: {
        operationId: RouteId.DeleteOauthClientFederatedCredential,
        description:
          "Delete an OAuth client's federated credential. Access tokens it issued stop working at once.",
        tags: TAGS,
        params: OauthClientFederatedCredentialParamsSchema,
        response: constructResponseSchema(z.object({ success: z.boolean() })),
      },
    },
    async (request, reply) =>
      reply.send(
        await deleteOauthClientFederatedCredential({
          caller: callerOf(request),
          oauthClientId: request.params.id,
          credentialId: request.params.credentialId,
        }),
      ),
  );

  fastify.get(
    `${BASE_PATH}/:credentialId/agents`,
    {
      schema: {
        operationId: RouteId.GetOauthClientWorkloadAgents,
        description:
          "List the agents a federated credential that admits any agent has admitted: each subject that exchanged a grant, with the display name its provider gave it",
        tags: TAGS,
        params: OauthClientFederatedCredentialParamsSchema,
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
          credentialId: request.params.credentialId,
        }),
      ),
  );

  fastify.delete(
    `${BASE_PATH}/:credentialId/agents/:agentId`,
    {
      schema: {
        operationId: RouteId.DeleteOauthClientWorkloadAgent,
        description:
          "Forget an agent a federated credential admitted. Its access tokens stop working at once; it is admitted again the next time it exchanges a grant.",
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
          credentialId: request.params.credentialId,
          agentId: request.params.agentId,
        }),
      ),
  );
};

export default oauthClientFederatedCredentialRoutes;

// === Internal helpers

function callerOf(request: { organizationId: string; user: { id: string } }) {
  return { organizationId: request.organizationId, userId: request.user.id };
}
