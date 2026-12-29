import { parseLabelsParam, RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  EnvironmentLabelModel,
  EnvironmentModel,
  PlaywrightRuntimeModel,
} from "@/models";
import {
  deleteEnvironment,
  listEnvironments,
  updateEnvironmentResourceDefaults,
} from "@/services/environments/environment";
import {
  createEnvironmentForUser,
  deleteEnvironmentAndReassign,
  getEnvironment,
  updateEnvironmentAndReconcile,
} from "@/services/environments/environment-api";
import {
  CreateEnvironmentSchema,
  constructResponseSchema,
  DeleteObjectResponseSchema,
  DeleteEnvironmentQuerySchema,
  GetEnvironmentQuerySchema,
  EnvironmentListSchema,
  EnvironmentPlaywrightBrowserSchema,
  EnvironmentResourceDefaultsSchema,
  ReadEnvironmentSchema,
  SelectEnvironmentSchema,
  UpdateEnvironmentResourceDefaultsSchema,
  UpdateEnvironmentSchema,
  UuidIdSchema,
} from "@/types";
import { BulkDeleteBodySchema, BulkOutcomeSchema, runBulk } from "./bulk-route";
import { registerEntityLabelRoutes } from "./entity-labels";

// Routes are thin: parse/validate (Zod), delegate to the service, serialize.
// All business logic (dup-name 409, not-found 404) lives in the service.
const environmentRoutes: FastifyPluginAsyncZod = async (fastify) => {
  registerEntityLabelRoutes(fastify, {
    basePath: "/api/environments",
    tag: "Organization",
    entityNamePlural: "environments",
    model: EnvironmentLabelModel,
    keysOperationId: RouteId.GetEnvironmentLabelKeys,
    valuesOperationId: RouteId.GetEnvironmentLabelValues,
  });

  fastify.get(
    "/api/environments",
    {
      schema: {
        operationId: RouteId.ListEnvironments,
        description:
          "List org-level deployment environments with their assigned catalog counts, plus the count of catalog items with no environment (the default environment).",
        tags: ["Organization"],
        querystring: z.object({
          labels: z
            .string()
            .optional()
            .describe(
              "Filter by labels. Format: key1:val1|val2;key2:val3. AND across keys, OR within values.",
            ),
        }),
        response: constructResponseSchema(EnvironmentListSchema),
      },
    },
    async ({ organizationId, query, user }, reply) => {
      return reply.send(
        await listEnvironments({
          organizationId,
          userId: user.id,
          labels: parseLabelsParam(query.labels),
        }),
      );
    },
  );

  fastify.get(
    "/api/environments/playwright-browsers",
    {
      schema: {
        operationId: RouteId.ListEnvironmentPlaywrightBrowsers,
        // Read by the Playwright page in the registry; not in the API
        // reference.
        hide: true,
        description:
          "List the built-in Playwright browser of each environment, Default included.",
        tags: ["Organization"],
        response: constructResponseSchema(
          z.array(EnvironmentPlaywrightBrowserSchema),
        ),
      },
    },
    async ({ organizationId }, reply) =>
      reply.send(
        await PlaywrightRuntimeModel.listByEnvironment(organizationId),
      ),
  );

  fastify.get(
    "/api/environments/:id",
    {
      schema: {
        operationId: RouteId.GetEnvironment,
        description:
          "Read a deployment environment and everything that uses it: agents, MCP gateways, MCP servers, MCP Apps, skills and knowledge connectors. Names are shown only for objects the caller may read; canReassign says whether the caller may move each one. With targetEnvironmentId (or default), blockedReason says why that environment would refuse an object.",
        tags: ["Organization"],
        params: z.object({ id: UuidIdSchema }),
        querystring: GetEnvironmentQuerySchema,
        response: constructResponseSchema(ReadEnvironmentSchema),
      },
    },
    async ({ organizationId, params, query, user }, reply) => {
      return reply.send(
        await getEnvironment({
          id: params.id,
          organizationId,
          userId: user.id,
          targetEnvironmentId:
            query.targetEnvironmentId === "default"
              ? null
              : query.targetEnvironmentId,
        }),
      );
    },
  );

  fastify.patch(
    "/api/environments/defaults",
    {
      schema: {
        operationId: RouteId.UpdateEnvironmentResourceDefaults,
        description:
          "Configure which environment newly created resources of each kind land in when their creator does not pick one. Omitted kinds are left unchanged; an explicit null resets that kind to the default environment.",
        tags: ["Organization"],
        body: UpdateEnvironmentResourceDefaultsSchema,
        response: constructResponseSchema(EnvironmentResourceDefaultsSchema),
      },
    },
    async ({ organizationId, body }, reply) => {
      return reply.send(
        await updateEnvironmentResourceDefaults({ organizationId, data: body }),
      );
    },
  );

  fastify.post(
    "/api/environments",
    {
      schema: {
        operationId: RouteId.CreateEnvironment,
        description: "Create an org-level deployment environment.",
        tags: ["Organization"],
        body: CreateEnvironmentSchema,
        response: constructResponseSchema(SelectEnvironmentSchema),
      },
    },
    async ({ organizationId, body, user }, reply) => {
      return reply.send(
        await createEnvironmentForUser({
          organizationId,
          userId: user.id,
          data: body,
        }),
      );
    },
  );

  fastify.patch(
    "/api/environments/:id",
    {
      schema: {
        operationId: RouteId.UpdateEnvironment,
        description:
          "Update an environment's name, description, namespace, node pool, network policy, and restricted flag. When the namespace, node pool or network policy changes and the runtime is enabled, all MCP servers assigned to this environment are reconciled.",
        tags: ["Organization"],
        params: z.object({ id: UuidIdSchema }),
        body: UpdateEnvironmentSchema,
        response: constructResponseSchema(SelectEnvironmentSchema),
      },
    },
    async ({ organizationId, params, body }, reply) => {
      return reply.send(
        await updateEnvironmentAndReconcile({
          id: params.id,
          organizationId,
          data: body,
        }),
      );
    },
  );

  fastify.delete(
    "/api/environments/bulk",
    {
      schema: {
        operationId: RouteId.BulkDeleteEnvironments,
        description:
          "Delete several org-level environments in one request. An " +
          "environment that still has catalog items assigned to it cannot be " +
          "deleted; it is reported in `failed` with that reason while the " +
          "rest of the batch still applies.",
        tags: ["Organization"],
        body: BulkDeleteBodySchema,
        response: constructResponseSchema(BulkOutcomeSchema),
      },
    },
    async (request, reply) => {
      const { organizationId } = request;
      const snapshot = async (ids: string[]) => {
        const wanted = new Set(ids);
        const environments =
          await EnvironmentModel.listForOrganization(organizationId);
        return {
          environments: environments
            .filter((environment) => wanted.has(environment.id))
            .map(({ id, name }) => ({ id, name }))
            .sort((a, b) => a.id.localeCompare(b.id)),
        };
      };

      const outcome = await runBulk({
        ids: request.body.ids,
        logLabel: "environments bulk delete",
        notFoundMessage: "Environment not found",
        unexpectedMessage: "Could not delete this environment",
        load: async (ids) => {
          const wanted = new Set(ids);
          const environments =
            await EnvironmentModel.listForOrganization(organizationId);
          return new Map(
            environments
              .filter((environment) => wanted.has(environment.id))
              .map((environment) => [environment.id, environment]),
          );
        },
        describe: (environment) => environment.name,
        // Reuses the single-environment service, so a batch refuses exactly
        // what one request would — an environment still in use answers 409,
        // which lands as this row's reason rather than as the batch's status.
        applyEach: async (_environment, id) => {
          await deleteEnvironment({ id, organizationId });
        },
        audit: { target: request, snapshot },
      });

      return reply.send(outcome);
    },
  );

  fastify.delete(
    "/api/environments/:id",
    {
      schema: {
        operationId: RouteId.DeleteEnvironment,
        description:
          "Delete an environment. Supply targetEnvironmentId (or default) to move everything that uses it there first; every object is checked against the destination and nothing moves unless all can. Without a target, an in-use environment returns 409. Usage limits on the environment are deleted with it.",
        tags: ["Organization"],
        params: z.object({ id: UuidIdSchema }),
        querystring: DeleteEnvironmentQuerySchema,
        response: constructResponseSchema(DeleteObjectResponseSchema),
      },
    },
    async (request, reply) => {
      const { organizationId, params, query, user } = request;
      await deleteEnvironmentAndReassign({
        id: params.id,
        organizationId,
        userId: user.id,
        auditActor: {
          actorId: request.authMethod === "service_account" ? null : user.id,
          actorType:
            request.authMethod === "api_key"
              ? "api_key"
              : request.authMethod === "service_account"
                ? "service_account"
                : "user",
          actorName: user.name ?? null,
          actorEmail: user.email,
          impersonatedBy: request.impersonatedBy ?? null,
        },
        targetEnvironmentId:
          query.targetEnvironmentId === "default"
            ? null
            : query.targetEnvironmentId,
      });
      return reply.send({ success: true });
    },
  );
};

export default environmentRoutes;
