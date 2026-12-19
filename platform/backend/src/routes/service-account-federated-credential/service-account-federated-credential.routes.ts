// SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
// SPDX-FileCopyrightText: 2026 Archestra Inc.
import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import {
  createServiceAccountFederatedCredential,
  deleteServiceAccountFederatedCredential,
  listServiceAccountFederatedCredentials,
  updateServiceAccountFederatedCredential,
} from "@/services/workload-identity/federated-credentials";
import {
  constructResponseSchema,
  DeleteServiceAccountResponseSchema,
  ServiceAccountIdParamsSchema,
} from "@/types";
import {
  CreateServiceAccountFederatedCredentialBodySchema,
  ServiceAccountFederatedCredentialParamsSchema,
  ServiceAccountFederatedCredentialResponseSchema,
  UpdateServiceAccountFederatedCredentialBodySchema,
} from "@/types/service-account-federated-credential";

const BASE_PATH = "/api/service-accounts/:id/federated-credentials";
const TAGS = ["Service Accounts"];

/**
 * Federated credentials: trust policies that let an external workload trade
 * its OIDC token for a short-lived token of the service account. Reading them
 * takes read on the account; changing them takes update, as minting a key
 * does, since each one lets someone else act as the account.
 */
const serviceAccountFederatedCredentialRoutes: FastifyPluginAsyncZod = async (
  fastify,
) => {
  fastify.get(
    BASE_PATH,
    {
      schema: {
        operationId: RouteId.GetServiceAccountFederatedCredentials,
        description:
          "List a service account's federated credentials: the workload identity provider, audience, subject and claims whose tokens can be exchanged for a short-lived token of the account",
        tags: TAGS,
        params: ServiceAccountIdParamsSchema,
        response: constructResponseSchema(
          ServiceAccountFederatedCredentialResponseSchema.array(),
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        await listServiceAccountFederatedCredentials({
          caller: callerOf(request),
          serviceAccountId: request.params.id,
        }),
      ),
  );

  fastify.post(
    BASE_PATH,
    {
      schema: {
        operationId: RouteId.CreateServiceAccountFederatedCredential,
        description:
          "Add a federated credential to a service account. Name the workload identity provider by providerId, or by issuer (a provider reading keys from the issuer's metadata is added when the organization has none). Tokens of that provider whose audience, subject and listed claims all match exactly can then be exchanged at /api/workload-identity/token.",
        tags: TAGS,
        params: ServiceAccountIdParamsSchema,
        body: CreateServiceAccountFederatedCredentialBodySchema,
        response: constructResponseSchema(
          ServiceAccountFederatedCredentialResponseSchema,
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        await createServiceAccountFederatedCredential({
          caller: callerOf(request),
          serviceAccountId: request.params.id,
          body: request.body,
        }),
      ),
  );

  fastify.patch(
    `${BASE_PATH}/:credentialId`,
    {
      schema: {
        operationId: RouteId.UpdateServiceAccountFederatedCredential,
        description:
          "Update a federated credential. Changing its provider, audience, subject or claims revokes the tokens it already issued.",
        tags: TAGS,
        params: ServiceAccountFederatedCredentialParamsSchema,
        body: UpdateServiceAccountFederatedCredentialBodySchema,
        response: constructResponseSchema(
          ServiceAccountFederatedCredentialResponseSchema,
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        await updateServiceAccountFederatedCredential({
          caller: callerOf(request),
          serviceAccountId: request.params.id,
          credentialId: request.params.credentialId,
          body: request.body,
        }),
      ),
  );

  fastify.delete(
    `${BASE_PATH}/:credentialId`,
    {
      schema: {
        operationId: RouteId.DeleteServiceAccountFederatedCredential,
        description:
          "Delete a federated credential. Tokens it issued stop working at once.",
        tags: TAGS,
        params: ServiceAccountFederatedCredentialParamsSchema,
        response: constructResponseSchema(DeleteServiceAccountResponseSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await deleteServiceAccountFederatedCredential({
          caller: callerOf(request),
          serviceAccountId: request.params.id,
          credentialId: request.params.credentialId,
        }),
      ),
  );
};

export default serviceAccountFederatedCredentialRoutes;

// === Internal helpers

function callerOf(request: { organizationId: string; user: { id: string } }) {
  return { organizationId: request.organizationId, userId: request.user.id };
}
