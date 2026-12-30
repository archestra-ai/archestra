import {
  parseLabelsParam,
  ResourcePermissionGrantSchema,
  RouteId,
} from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { assertNotManaged } from "@/auth/iac-managed-lock";
import { ServiceAccountLabelModel } from "@/models";
import ServiceAccountModel from "@/models/service-account";
import { assertEligibleNewOwner } from "@/services/owned-resource-handoff";
import {
  createServiceAccount,
  deleteServiceAccount,
  describeServiceAccountOwnedResources,
  getServiceAccount,
  handOffAndDeleteServiceAccount,
  listServiceAccounts,
  requireCredentialAuthority,
  updateServiceAccount,
} from "@/services/service-account";
import {
  filterReachableServiceAccounts,
  requireServiceAccountAccess,
} from "@/services/service-account-access";
import {
  ApiError,
  CreateServiceAccountBodySchema,
  CreateServiceAccountTokenBodySchema,
  constructResponseSchema,
  DeleteServiceAccountResponseSchema,
  ServiceAccountDetailResponseSchema,
  ServiceAccountIdParamsSchema,
  ServiceAccountNewOwnerIdSchema,
  ServiceAccountOwnedResourcesSchema,
  ServiceAccountResponseSchema,
  ServiceAccountTokenIdParamsSchema,
  ServiceAccountTokenResponseSchema,
  ServiceAccountTokenWithValueResponseSchema,
  UpdateServiceAccountBodySchema,
  UpdateServiceAccountTokenBodySchema,
} from "@/types";
import {
  BulkDeleteBodySchema,
  BulkIdsSchema,
  BulkOutcomeSchema,
  runBulk,
} from "./bulk-route";
import { registerEntityLabelRoutes } from "./entity-labels";

const serviceAccountRoutes: FastifyPluginAsyncZod = async (fastify) => {
  registerEntityLabelRoutes(fastify, {
    basePath: "/api/service-accounts",
    tag: "Service Accounts",
    entityNamePlural: "service accounts",
    model: ServiceAccountLabelModel,
    keysOperationId: RouteId.GetServiceAccountLabelKeys,
    valuesOperationId: RouteId.GetServiceAccountLabelValues,
  });

  fastify.get(
    "/api/service-accounts",
    {
      schema: {
        operationId: RouteId.GetServiceAccounts,
        description: "List organization service accounts",
        tags: ["Service Accounts"],
        querystring: z.object({
          labels: z
            .string()
            .optional()
            .describe(
              "Filter by labels. Format: key1:val1|val2;key2:val3. AND across keys, OR within values.",
            ),
        }),
        response: constructResponseSchema(ServiceAccountResponseSchema.array()),
      },
    },
    async (request, reply) => {
      return reply.send(
        await listServiceAccounts({
          caller: callerOf(request),
          labels: parseLabelsParam(request.query.labels),
        }),
      );
    },
  );

  fastify.get(
    "/api/service-accounts/:id",
    {
      schema: {
        operationId: RouteId.GetServiceAccount,
        description: "Get one organization service account",
        tags: ["Service Accounts"],
        params: ServiceAccountIdParamsSchema,
        response: constructResponseSchema(ServiceAccountDetailResponseSchema),
      },
    },
    async (request, reply) => {
      return reply.send(
        await getServiceAccount({
          caller: callerOf(request),
          id: request.params.id,
        }),
      );
    },
  );

  fastify.post(
    "/api/service-accounts",
    {
      schema: {
        operationId: RouteId.CreateServiceAccount,
        description: "Create an organization service account",
        tags: ["Service Accounts"],
        body: CreateServiceAccountBodySchema.extend({
          initialGrants: z
            .array(ResourcePermissionGrantSchema)
            .max(200)
            .optional(),
        }),
        response: constructResponseSchema(ServiceAccountDetailResponseSchema),
      },
    },
    async (request, reply) => {
      return reply.send(
        await createServiceAccount({
          caller: callerOf(request),
          input: request.body,
        }),
      );
    },
  );

  fastify.patch(
    "/api/service-accounts/:id",
    {
      schema: {
        operationId: RouteId.UpdateServiceAccount,
        description: "Update an organization service account",
        tags: ["Service Accounts"],
        params: ServiceAccountIdParamsSchema,
        body: UpdateServiceAccountBodySchema,
        response: constructResponseSchema(ServiceAccountDetailResponseSchema),
      },
    },
    async (request, reply) => {
      return reply.send(
        await updateServiceAccount({
          caller: callerOf(request),
          id: request.params.id,
          input: request.body,
        }),
      );
    },
  );

  fastify.patch(
    "/api/service-accounts/bulk",
    {
      schema: {
        operationId: RouteId.BulkSetServiceAccountsDisabled,
        description:
          "Enable or disable several service accounts in one request. A " +
          "disabled account authenticates with none of its keys, so this is " +
          "the reversible way to stop an automation without destroying the " +
          "keys it would need to start again. Ids outside the caller's " +
          "organization are reported in `failed` as not found and leave the " +
          "rest of the batch applied. An account already in the requested " +
          "state is reported as succeeded without being rewritten.",
        tags: ["Service Accounts"],
        body: z.object({ ids: BulkIdsSchema, disabled: z.boolean() }).strict(),
        response: constructResponseSchema(BulkOutcomeSchema),
      },
    },
    async (request, reply) => {
      const { organizationId } = request;
      const { disabled } = request.body;

      const outcome = await runBulk({
        ids: request.body.ids,
        logLabel: `service accounts bulk ${disabled ? "disable" : "enable"}`,
        notFoundMessage: "Service account not found",
        unexpectedMessage: `Could not ${disabled ? "disable" : "enable"} this service account`,
        load: async (ids) => {
          const wanted = new Set(ids);
          const accounts =
            await ServiceAccountModel.listByOrganizationId(organizationId);
          // SPDX-SnippetBegin
          // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
          // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
          // Checked per id rather than by filtering the query, so an account
          // the caller may not change is reported in `failed` while the
          // rest of the batch still applies.
          const reachable = await filterReachableServiceAccounts({
            organizationId,
            userId: request.user.id,
            ids: accounts
              .filter((account) => wanted.has(account.id))
              .map((account) => account.id),
            action: "update",
          });
          // SPDX-SnippetEnd
          return new Map(
            accounts
              .filter((account) => reachable.has(account.id))
              .map((account) => [account.id, account]),
          );
        },
        describe: (account) => account.name,
        authorize: async (account, id) => {
          if (!disabled && account.disabled)
            await requireCredentialAuthority({ ...callerOf(request), id });
          await assertNotManaged({
            organizationId,
            kind: "serviceAccount",
            ids: [id],
          });
        },
        applyEach: async (account, id) => {
          if (account.disabled === disabled) return;
          const updated = await ServiceAccountModel.update(id, organizationId, {
            disabled,
          });
          if (!updated) {
            throw new ApiError(404, "Service account not found");
          }
        },
        audit: {
          target: request,
          snapshot: async (ids) => {
            const wanted = new Set(ids);
            const accounts =
              await ServiceAccountModel.listByOrganizationId(organizationId);
            return {
              serviceAccounts: accounts
                .filter((account) => wanted.has(account.id))
                .map(({ id, name, disabled: isDisabled }) => ({
                  id,
                  name,
                  disabled: isDisabled,
                }))
                // Sorted so an unchanged batch snapshots identically on both
                // sides and the audit diff stays empty.
                .sort((a, b) => a.id.localeCompare(b.id)),
            };
          },
        },
      });

      return reply.send(outcome);
    },
  );

  fastify.get(
    "/api/service-accounts/:id/owned-resources",
    {
      schema: {
        operationId: RouteId.GetServiceAccountOwnedResources,
        description:
          "What deleting a service account does to what it made: what it created and the projects it owns, which move to a new owner, and counts of what is deleted with it.",
        tags: ["Service Accounts"],
        params: ServiceAccountIdParamsSchema,
        response: constructResponseSchema(ServiceAccountOwnedResourcesSchema),
      },
    },
    async (request, reply) => {
      return reply.send(
        await describeServiceAccountOwnedResources({
          caller: callerOf(request),
          id: request.params.id,
        }),
      );
    },
  );

  fastify.delete(
    "/api/service-accounts/bulk",
    {
      schema: {
        operationId: RouteId.BulkDeleteServiceAccounts,
        description:
          "Delete several service accounts in one request, along with their " +
          "tokens. What they created, and the projects they own, move to " +
          "`newOwnerId`. Ids outside the caller's organization are reported " +
          "in `failed` as not found and leave the rest of the batch applied.",
        tags: ["Service Accounts"],
        body: BulkDeleteBodySchema.extend({
          newOwnerId: ServiceAccountNewOwnerIdSchema,
        }),
        response: constructResponseSchema(BulkOutcomeSchema),
      },
    },
    async (request, reply) => {
      const { organizationId } = request;
      const { newOwnerId } = request.body;
      if (newOwnerId)
        await assertEligibleNewOwner({
          candidateId: newOwnerId,
          organizationId,
        });

      const outcome = await runBulk({
        ids: request.body.ids,
        logLabel: "service accounts bulk delete",
        notFoundMessage: "Service account not found",
        unexpectedMessage: "Could not delete this service account",
        load: async (ids) => {
          const wanted = new Set(ids);
          const accounts =
            await ServiceAccountModel.listByOrganizationId(organizationId);
          // SPDX-SnippetBegin
          // SPDX-SnippetCopyrightText: 2026 Archestra Inc.
          // SPDX-License-Identifier: LicenseRef-Archestra-Enterprise
          // Checked per id rather than by filtering the query, so an account
          // the caller may not delete is reported in `failed` while the
          // rest of the batch still applies.
          const reachable = await filterReachableServiceAccounts({
            organizationId,
            userId: request.user.id,
            ids: accounts
              .filter((account) => wanted.has(account.id))
              .map((account) => account.id),
            action: "delete",
          });
          // SPDX-SnippetEnd
          return new Map(
            accounts
              .filter((account) => reachable.has(account.id))
              .map((account) => [account.id, account]),
          );
        },
        describe: (account) => account.name,
        authorize: (_account, id) =>
          assertNotManaged({
            organizationId,
            kind: "serviceAccount",
            ids: [id],
          }),
        applyEach: (_account, id) =>
          handOffAndDeleteServiceAccount({
            id,
            organizationId,
            recipientId: newOwnerId ?? request.user.id,
            actorId: request.user.id,
          }),
        audit: {
          target: request,
          snapshot: async (ids) => {
            const wanted = new Set(ids);
            const accounts =
              await ServiceAccountModel.listByOrganizationId(organizationId);
            return {
              serviceAccounts: accounts
                .filter((account) => wanted.has(account.id))
                .map(({ id, name }) => ({ id, name }))
                // Sorted so an unchanged batch snapshots identically on both
                // sides and the audit diff stays empty.
                .sort((a, b) => a.id.localeCompare(b.id)),
            };
          },
        },
      });

      return reply.send(outcome);
    },
  );

  fastify.delete(
    "/api/service-accounts/:id",
    {
      schema: {
        operationId: RouteId.DeleteServiceAccount,
        description:
          "Delete an organization service account. What it created, and the projects it owns, move to `newOwnerId`.",
        tags: ["Service Accounts"],
        params: ServiceAccountIdParamsSchema,
        querystring: z.object({ newOwnerId: ServiceAccountNewOwnerIdSchema }),
        response: constructResponseSchema(DeleteServiceAccountResponseSchema),
      },
    },
    async (request, reply) => {
      await deleteServiceAccount({
        caller: callerOf(request),
        id: request.params.id,
        newOwnerId: request.query.newOwnerId,
      });
      return reply.send({ success: true });
    },
  );

  fastify.post(
    "/api/service-accounts/:id/tokens",
    {
      schema: {
        operationId: RouteId.CreateServiceAccountToken,
        description: "Create a token for an organization service account",
        tags: ["Service Accounts"],
        params: ServiceAccountIdParamsSchema,
        body: CreateServiceAccountTokenBodySchema,
        response: constructResponseSchema(
          ServiceAccountTokenWithValueResponseSchema,
        ),
      },
    },
    async (request, reply) => {
      await requireCredentialAuthority({
        ...callerOf(request),
        id: request.params.id,
      });
      try {
        const token = await ServiceAccountModel.createToken({
          serviceAccountId: request.params.id,
          organizationId: request.organizationId,
          name: request.body.name,
          expiresIn: request.body.expiresIn,
        });

        return reply.send(token);
      } catch (error) {
        if (
          error instanceof Error &&
          error.message === "Service account token limit exceeded"
        ) {
          throw new ApiError(400, "Service account token limit exceeded");
        }
        if (
          error instanceof Error &&
          error.message === "Service account not found"
        ) {
          throw new ApiError(404, "Service account not found");
        }
        throw error;
      }
    },
  );

  fastify.delete(
    "/api/service-accounts/:id/tokens/:tokenId",
    {
      schema: {
        operationId: RouteId.DeleteServiceAccountToken,
        description: "Delete one service account token",
        tags: ["Service Accounts"],
        params: ServiceAccountTokenIdParamsSchema,
        response: constructResponseSchema(DeleteServiceAccountResponseSchema),
      },
    },
    async (request, reply) => {
      await requireServiceAccountAccess({
        organizationId: request.organizationId,
        userId: request.user.id,
        id: request.params.id,
        action: "update",
      });
      const success = await ServiceAccountModel.deleteToken({
        serviceAccountId: request.params.id,
        tokenId: request.params.tokenId,
        organizationId: request.organizationId,
      });
      if (!success) {
        throw new ApiError(404, "Service account token not found");
      }

      return reply.send({ success });
    },
  );

  fastify.patch(
    "/api/service-accounts/:id/tokens/:tokenId",
    {
      schema: {
        operationId: RouteId.UpdateServiceAccountToken,
        description: "Update one service account token",
        tags: ["Service Accounts"],
        params: ServiceAccountTokenIdParamsSchema,
        body: UpdateServiceAccountTokenBodySchema,
        response: constructResponseSchema(ServiceAccountTokenResponseSchema),
      },
    },
    async (request, reply) => {
      const { disabled, expiresAt } = request.body;
      // Renaming or disabling a key hands out nothing; reviving or extending one does.
      if (disabled === false || expiresAt !== undefined)
        await requireCredentialAuthority({
          ...callerOf(request),
          id: request.params.id,
        });
      else
        await requireServiceAccountAccess({
          ...callerOf(request),
          id: request.params.id,
          action: "update",
        });
      const token = await ServiceAccountModel.updateToken({
        serviceAccountId: request.params.id,
        tokenId: request.params.tokenId,
        organizationId: request.organizationId,
        data: request.body,
      });
      if (!token) {
        throw new ApiError(404, "Service account token not found");
      }

      return reply.send(token);
    },
  );
};

export default serviceAccountRoutes;

// === Internal helpers

function callerOf(request: { user: { id: string }; organizationId: string }) {
  return { userId: request.user.id, organizationId: request.organizationId };
}
