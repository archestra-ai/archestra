// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  createWorkloadIdentityProvider,
  deleteWorkloadIdentityProvider,
  getWorkloadIdentityProvider,
  listWorkloadIdentityProviders,
  updateWorkloadIdentityProvider,
} from "@/services/workload-identity/workload-identity-providers";
import { constructResponseSchema } from "@/types";
import {
  CreateWorkloadIdentityProviderBodySchema,
  UpdateWorkloadIdentityProviderBodySchema,
  WorkloadIdentityProviderParamsSchema,
  WorkloadIdentityProviderResponseSchema,
} from "@/types/workload-identity-provider";

const BASE_PATH = "/api/workload-identity-providers";
const TAGS = ["Workload Identity Providers"];

/**
 * An organization's workload identity providers: the issuers whose tokens
 * its federated credentials trust, and where their signing keys come from.
 * They sit beside single sign-on under the identity provider permissions.
 * The rules live in the service, which the built-in tools share.
 */
const workloadIdentityProviderRoutes: FastifyPluginAsyncZod = async (
  fastify,
) => {
  fastify.get(
    BASE_PATH,
    {
      schema: {
        operationId: RouteId.GetWorkloadIdentityProviders,
        description:
          "List the organization's workload identity providers: the issuers its federated credentials trust, where their keys come from, and who trusts each",
        tags: TAGS,
        response: constructResponseSchema(
          WorkloadIdentityProviderResponseSchema.array(),
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        await listWorkloadIdentityProviders({ caller: callerOf(request) }),
      ),
  );

  fastify.get(
    `${BASE_PATH}/:id`,
    {
      schema: {
        operationId: RouteId.GetWorkloadIdentityProvider,
        description: "Get one workload identity provider",
        tags: TAGS,
        params: WorkloadIdentityProviderParamsSchema,
        response: constructResponseSchema(
          WorkloadIdentityProviderResponseSchema,
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        await getWorkloadIdentityProvider({
          caller: callerOf(request),
          id: request.params.id,
        }),
      ),
  );

  fastify.post(
    BASE_PATH,
    {
      schema: {
        operationId: RouteId.CreateWorkloadIdentityProvider,
        description:
          "Add a workload identity provider: an issuer, compared exactly with a token's iss, and where its signing keys come from (issuer_metadata, jwks_url with jwksUrl, or inline_jwks with jwks). Federated credentials of service accounts and OAuth clients then name it to say which of its tokens sign in as them.",
        tags: TAGS,
        body: CreateWorkloadIdentityProviderBodySchema,
        response: constructResponseSchema(
          WorkloadIdentityProviderResponseSchema,
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        await createWorkloadIdentityProvider({
          caller: callerOf(request),
          body: request.body,
        }),
      ),
  );

  fastify.patch(
    `${BASE_PATH}/:id`,
    {
      schema: {
        operationId: RouteId.UpdateWorkloadIdentityProvider,
        description:
          "Update a workload identity provider. Changing its issuer or keys revokes every token issued through the federated credentials that name it, and forgets the agents they admitted.",
        tags: TAGS,
        params: WorkloadIdentityProviderParamsSchema,
        body: UpdateWorkloadIdentityProviderBodySchema,
        response: constructResponseSchema(
          WorkloadIdentityProviderResponseSchema,
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        await updateWorkloadIdentityProvider({
          caller: callerOf(request),
          id: request.params.id,
          body: request.body,
        }),
      ),
  );

  fastify.delete(
    `${BASE_PATH}/:id`,
    {
      schema: {
        operationId: RouteId.DeleteWorkloadIdentityProvider,
        description:
          "Delete a workload identity provider. Refused while a federated credential names it.",
        tags: TAGS,
        params: WorkloadIdentityProviderParamsSchema,
        response: constructResponseSchema(z.object({ success: z.boolean() })),
      },
    },
    async (request, reply) =>
      reply.send(
        await deleteWorkloadIdentityProvider({
          caller: callerOf(request),
          id: request.params.id,
        }),
      ),
  );
};

export default workloadIdentityProviderRoutes;

// === Internal helpers

function callerOf(request: { organizationId: string; user: { id: string } }) {
  return { organizationId: request.organizationId, userId: request.user.id };
}
