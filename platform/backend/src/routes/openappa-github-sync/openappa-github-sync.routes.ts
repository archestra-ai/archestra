import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { previewEnvironmentFolders } from "@/services/openappa-environment-mirror";
import { openappaGithubAppSetup } from "@/services/openappa-github-app-setup";
import {
  configureAppaGithubSync,
  createAppaGithubRepository,
  getAppaGithubAppGrants,
  getAppaGithubAppPermissions,
  getAppaGithubSync,
  getAppaSelfServiceFor,
  getRepositoryProtection,
  updateAppaGithubSync,
} from "@/services/openappa-github-sync";
import {
  followServerGuardrailsMove,
  pendingServerDeletions,
  getServerRulesCarryOver,
  previewServerGuardrailsMove,
} from "@/services/openappa-server-carry-over";
import {
  ensureSelfServiceInclude,
  withServersIncluded,
  listServerRulesFiles,
  readServerRulesFile,
  selfServiceIncludeState,
} from "@/services/openappa-server-rules";
import {
  constructResponseSchema,
  DeleteObjectResponseSchema,
  UuidIdSchema,
} from "@/types";
import { BatteryPolicySourceSchema } from "@/types/openappa-batteries";
import {
  AppaGithubAppAccountsSchema,
  AppaGithubAppInstallResultSchema,
  AppaGithubAppManifestSchema,
  AppaGithubAppRepositoriesQuerySchema,
  AppaGithubAppRepositoriesSchema,
  AppaGithubRepositoryQuerySchema,
  AppaGithubRepositoryStatusSchema,
  CompleteAppaGithubAppSchema,
  PendingAppaGithubAppSchema,
  StartAppaGithubAppSchema,
} from "@/types/openappa-github-app-setup";
import {
  AppaGithubAppGrantsSchema,
  AppaGithubAppPermissionsSchema,
  AppaGithubSourceSchema,
  AppaGithubSyncActionSchema,
  AppaGithubSyncStatusSchema,
  AppaRepositoryProtectionQuerySchema,
  AppaRepositoryProtectionSchema,
  AppaSelfServiceAvailabilitySchema,
  CreateAppaGithubRepositorySchema,
  ServerRulesCarryOverSchema,
  ServerRulesMovePreviewSchema,
  EnvironmentFoldersPreviewSchema,
  ServerRulesDeletionsSchema,
  ServerRulesMoveProgressSchema,
  ServerRulesFilesSchema,
} from "@/types/openappa-github-sync";

const routes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "/api/openappa/github-sync",
    {
      schema: {
        operationId: RouteId.GetAppaGithubSync,
        tags: ["OpenAPPA"],
        response: constructResponseSchema(AppaGithubSyncStatusSchema),
      },
    },
    async (request, reply) =>
      reply.send(await getAppaGithubSync(request.organizationId)),
  );
  app.get(
    "/api/openappa/github-sync/protection",
    {
      schema: {
        operationId: RouteId.GetAppaRepositoryProtection,
        tags: ["OpenAPPA"],
        querystring: AppaRepositoryProtectionQuerySchema,
        response: constructResponseSchema(AppaRepositoryProtectionSchema),
      },
    },
    async (request, reply) => {
      const protection = await getRepositoryProtection(request.organizationId, {
        fresh: request.query.fresh === "true",
      });
      return reply.send(
        protection && {
          ...protection,
          include: await selfServiceIncludeState(request.organizationId),
        },
      );
    },
  );
  app.get(
    "/api/openappa/github-sync/app-grants",
    {
      schema: {
        operationId: RouteId.GetAppaGithubAppGrants,
        description:
          "The GitHub App's permissions against what self-service needs, with the pages that grant them",
        tags: ["OpenAPPA"],
        response: constructResponseSchema(AppaGithubAppGrantsSchema.nullable()),
      },
    },
    async (request, reply) =>
      reply.send(
        (await getAppaGithubAppGrants(request.organizationId)) ?? null,
      ),
  );
  app.get(
    "/api/openappa/github-sync/app-permissions",
    {
      schema: {
        operationId: RouteId.GetAppaGithubAppPermissions,
        description:
          "The GitHub App's permissions against what self-service needs: which its installation holds, and which its settings ask for now",
        tags: ["OpenAPPA"],
        response: constructResponseSchema(
          AppaGithubAppPermissionsSchema.nullable(),
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        (await getAppaGithubAppPermissions(request.organizationId)) ?? null,
      ),
  );
  app.get(
    "/api/openappa/github-sync/self-service",
    {
      schema: {
        operationId: RouteId.GetAppaSelfService,
        description:
          "Whether MCP server editors change their servers' Guardrails rules themselves, through pull requests on the policy repository, and the environments whose servers' rules the caller's own access keeps them out of",
        tags: ["OpenAPPA"],
        response: constructResponseSchema(AppaSelfServiceAvailabilitySchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await getAppaSelfServiceFor({
          organizationId: request.organizationId,
          userId: request.user.id,
        }),
      ),
  );
  app.get(
    "/api/openappa/server-rules/carry-over/:catalogId",
    {
      schema: {
        operationId: RouteId.GetOpenappaServerRulesCarryOver,
        description:
          "Whether a clone of the MCP server carries its Guardrails over, and how: rewritten in the policy, or through a pull request on the policy repository",
        tags: ["OpenAPPA"],
        params: z.object({ catalogId: UuidIdSchema }),
        response: constructResponseSchema(ServerRulesCarryOverSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await getServerRulesCarryOver({
          organizationId: request.organizationId,
          userId: request.user.id,
          catalogId: request.params.catalogId,
        }),
      ),
  );
  app.get(
    "/api/openappa/server-rules/move/:catalogId",
    {
      schema: {
        operationId: RouteId.GetOpenappaServerRulesMovePreview,
        description:
          "What renaming the MCP server, moving it to another environment, cloning it, or deleting it, does with its Guardrails rules, before the change is made: the policy texts it writes, the choice it asks for, or why it is refused",
        tags: ["OpenAPPA"],
        params: z.object({ catalogId: UuidIdSchema }),
        querystring: z.object({
          /** The environment it would be in; left out for the built-in one. */
          environmentId: UuidIdSchema.optional(),
          /** The name it would have; left out when it keeps its own. */
          name: z.string().max(1000).optional(),
          /** Asked for a clone of it, named `name`, in `environmentId`. */
          clone: z
            .preprocess(
              (value) => value === "true" || value === true,
              z.boolean(),
            )
            .optional(),
          /** Asked for deleting it: its rules are deleted. */
          delete: z
            .preprocess(
              (value) => value === "true" || value === true,
              z.boolean(),
            )
            .optional(),
        }),
        response: constructResponseSchema(ServerRulesMovePreviewSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await previewServerGuardrailsMove({
          organizationId: request.organizationId,
          userId: request.user.id,
          catalogId: request.params.catalogId,
          environmentId: request.query.environmentId ?? null,
          ...(request.query.name !== undefined
            ? { name: request.query.name }
            : {}),
          ...(request.query.clone ? { clone: true } : {}),
          ...(request.query.delete ? { deleting: true } : {}),
        }),
      ),
  );
  app.get(
    "/api/openappa/server-rules/move/:catalogId/progress",
    {
      schema: {
        operationId: RouteId.GetOpenappaServerRulesMoveProgress,
        description:
          "How far the pull request that carries a moved, renamed or cloned MCP server's Guardrails rules, or deletes a deleted one's, has come; null when no such change of the server opened one",
        tags: ["OpenAPPA"],
        params: z.object({ catalogId: UuidIdSchema }),
        response: constructResponseSchema(
          ServerRulesMoveProgressSchema.nullable(),
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        await followServerGuardrailsMove({
          organizationId: request.organizationId,
          userId: request.user.id,
          catalogId: request.params.catalogId,
        }),
      ),
  );
  app.get(
    "/api/openappa/environment-folders/preview",
    {
      schema: {
        operationId: RouteId.GetOpenappaEnvironmentFoldersPreview,
        description:
          "What creating an environment, renaming one or deleting one writes in the Git sync policy repository before it is saved: the pull request that brings the environments' folders in line, its changes one line each, and its files before and after for a reader of the Guardrails policy",
        tags: ["OpenAPPA"],
        querystring: z
          .object({
            /** The environment renamed or deleted; left out for one about to be created. */
            environmentId: UuidIdSchema.optional(),
            /** Its name once saved; left out for one about to be deleted. */
            name: z.string().min(1).max(1000).optional(),
          })
          .refine((query) => query.name !== undefined || query.environmentId, {
            message:
              "Pass the environment's name, or the environmentId of the one being deleted.",
          }),
        response: constructResponseSchema(EnvironmentFoldersPreviewSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await previewEnvironmentFolders({
          organizationId: request.organizationId,
          userId: request.user.id,
          environmentId: request.query.environmentId ?? null,
          ...(request.query.name !== undefined
            ? { name: request.query.name }
            : {}),
        }),
      ),
  );
  app.get(
    "/api/openappa/server-rules/deletions",
    {
      schema: {
        operationId: RouteId.GetOpenappaServerRulesDeletions,
        description:
          "The pull requests that delete deleted MCP servers' Guardrails rules and are still on their way, for the servers the caller could reach: each by the deleted server's id, as far as it has come",
        tags: ["OpenAPPA"],
        response: constructResponseSchema(ServerRulesDeletionsSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await pendingServerDeletions({
          organizationId: request.organizationId,
          userId: request.user.id,
        }),
      ),
  );
  app.get(
    "/api/openappa/server-rules/files",
    {
      schema: {
        operationId: RouteId.GetOpenappaServerRulesFiles,
        description:
          "The MCP servers' Guardrails rules files the caller may open: those of servers they may open in the MCP registry",
        tags: ["OpenAPPA"],
        response: constructResponseSchema(ServerRulesFilesSchema),
      },
    },
    async (request, reply) =>
      reply.send({
        files: await listServerRulesFiles({
          organizationId: request.organizationId,
          userId: request.user.id,
        }),
      }),
  );
  app.get(
    "/api/openappa/server-rules/source",
    {
      schema: {
        operationId: RouteId.GetOpenappaServerRulesSource,
        description:
          "One MCP server's Guardrails rules file, for a caller who may open that server in the MCP registry",
        tags: ["OpenAPPA"],
        querystring: z.object({ entry: z.string().min(1).max(512) }),
        response: constructResponseSchema(BatteryPolicySourceSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await readServerRulesFile({
          organizationId: request.organizationId,
          userId: request.user.id,
          path: request.query.entry,
        }),
      ),
  );
  app.put(
    "/api/openappa/github-sync",
    {
      schema: {
        operationId: RouteId.ConfigureAppaGithubSync,
        tags: ["OpenAPPA"],
        body: AppaGithubSourceSchema,
        response: constructResponseSchema(AppaGithubSyncStatusSchema),
      },
    },
    async (request, reply) => {
      const status = await configureAppaGithubSync({
        organizationId: request.organizationId,
        userId: request.user.id,
        source: request.body,
      });
      return reply.send(
        await withServersIncluded(
          { organizationId: request.organizationId, userId: request.user.id },
          status,
        ),
      );
    },
  );
  app.post(
    "/api/openappa/github-sync/repository",
    {
      schema: {
        operationId: RouteId.CreateAppaGithubRepository,
        tags: ["OpenAPPA"],
        body: CreateAppaGithubRepositorySchema,
        response: constructResponseSchema(AppaGithubSyncStatusSchema),
      },
    },
    async (request, reply) => {
      const status = await createAppaGithubRepository({
        organizationId: request.organizationId,
        userId: request.user.id,
        ...request.body,
      });
      return reply.send(
        await withServersIncluded(
          { organizationId: request.organizationId, userId: request.user.id },
          status,
        ),
      );
    },
  );
  app.post(
    "/api/openappa/github-app/manifest",
    {
      schema: {
        operationId: RouteId.StartAppaGithubApp,
        description:
          "Start registering the OpenAPPA GitHub App, from a manifest, on the account that owns the policy repository",
        tags: ["OpenAPPA"],
        body: StartAppaGithubAppSchema,
        response: constructResponseSchema(AppaGithubAppManifestSchema),
      },
    },
    async (request, reply) => {
      request.auditSkip = true;
      return reply.send(
        await openappaGithubAppSetup.start({
          organizationId: request.organizationId,
          userId: request.user.id,
          ...request.body,
        }),
      );
    },
  );
  app.post(
    "/api/openappa/github-app/manifest/complete",
    {
      schema: {
        operationId: RouteId.CompleteAppaGithubApp,
        description:
          "Exchange GitHub's one-time code for the new App; it is stored once installed",
        tags: ["OpenAPPA"],
        body: CompleteAppaGithubAppSchema,
        response: constructResponseSchema(PendingAppaGithubAppSchema),
      },
    },
    async (request, reply) => {
      request.auditSkip = true;
      return reply.send(
        await openappaGithubAppSetup.complete({
          organizationId: request.organizationId,
          userId: request.user.id,
          ...request.body,
        }),
      );
    },
  );
  app.get(
    "/api/openappa/github-app/pending",
    {
      schema: {
        operationId: RouteId.GetPendingAppaGithubApp,
        description:
          "The GitHub App created during setup that is not installed yet",
        tags: ["OpenAPPA"],
        response: constructResponseSchema(
          PendingAppaGithubAppSchema.nullable(),
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        await openappaGithubAppSetup.pending({
          organizationId: request.organizationId,
          userId: request.user.id,
        }),
      ),
  );
  app.delete(
    "/api/openappa/github-app/pending",
    {
      schema: {
        operationId: RouteId.DiscardAppaGithubApp,
        description:
          "Forget the GitHub App created during setup so setup can start over",
        tags: ["OpenAPPA"],
        response: constructResponseSchema(DeleteObjectResponseSchema),
      },
    },
    async (request, reply) => {
      // Only a short-lived setup record is dropped; nothing durable changes.
      request.auditSkip = true;
      await openappaGithubAppSetup.discard({
        organizationId: request.organizationId,
        userId: request.user.id,
      });
      return reply.send({ success: true });
    },
  );
  app.post(
    "/api/openappa/github-app/install",
    {
      schema: {
        operationId: RouteId.InstallAppaGithubApp,
        description:
          "Store the new GitHub App as an organization credential once it is installed",
        tags: ["OpenAPPA"],
        response: constructResponseSchema(AppaGithubAppInstallResultSchema),
      },
    },
    async (request, reply) => {
      const result = await openappaGithubAppSetup.install({
        organizationId: request.organizationId,
        userId: request.user.id,
      });
      if (result.status === "waiting") request.auditSkip = true;
      else request.auditBefore = null;
      return reply.send(result);
    },
  );
  app.get(
    "/api/openappa/github-app/repository",
    {
      schema: {
        operationId: RouteId.GetAppaGithubRepositoryStatus,
        description:
          "Whether a policy repository already exists, as far as the organization's GitHub Apps can see",
        tags: ["OpenAPPA"],
        querystring: AppaGithubRepositoryQuerySchema,
        response: constructResponseSchema(AppaGithubRepositoryStatusSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await openappaGithubAppSetup.repository({
          organizationId: request.organizationId,
          ...request.query,
        }),
      ),
  );
  app.get(
    "/api/openappa/github-app/accounts",
    {
      schema: {
        operationId: RouteId.GetAppaGithubAppAccounts,
        description:
          "The GitHub account each organization GitHub App is installed on",
        tags: ["OpenAPPA"],
        response: constructResponseSchema(AppaGithubAppAccountsSchema),
      },
    },
    async (request, reply) =>
      reply.send(await openappaGithubAppSetup.accounts(request.organizationId)),
  );
  app.get(
    "/api/openappa/github-app/repositories",
    {
      schema: {
        operationId: RouteId.GetAppaGithubAppRepositories,
        description:
          "The repositories an organization GitHub App can reach, recent template copies first",
        tags: ["OpenAPPA"],
        querystring: AppaGithubAppRepositoriesQuerySchema,
        response: constructResponseSchema(AppaGithubAppRepositoriesSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await openappaGithubAppSetup.repositories({
          organizationId: request.organizationId,
          credentialId: request.query.credentialId,
        }),
      ),
  );
  app.patch(
    "/api/openappa/github-sync",
    {
      schema: {
        operationId: RouteId.UpdateAppaGithubSync,
        tags: ["OpenAPPA"],
        body: AppaGithubSyncActionSchema,
        response: constructResponseSchema(AppaGithubSyncStatusSchema),
      },
    },
    async (request, reply) => {
      if (request.body.action === "sync") {
        request.auditBefore = { syncRequested: false };
        request.auditAfter = { syncRequested: true };
      }
      if (request.body.action === "include_servers") {
        await ensureSelfServiceInclude({
          organizationId: request.organizationId,
          userId: request.user.id,
        });
        // The request opens a pull request and usually leaves the settings as
        // they were, so the record marks it beside whatever a first pull
        // changed, read once for the response and the record.
        const status = await getAppaGithubSync(request.organizationId);
        request.auditBefore = {
          ...request.auditBefore,
          includeServersRequested: false,
        };
        request.auditAfter = {
          ...(status.source
            ? { ...status.source, hasPolicy: status.hasPolicy }
            : {}),
          includeServersRequested: true,
        };
        return reply.send(status);
      }
      // The switch's dialog opens the pull request that includes the
      // servers' folder as its own step, with include_servers.
      return reply.send(
        await updateAppaGithubSync({
          organizationId: request.organizationId,
          ...request.body,
        }),
      );
    },
  );
};
export default routes;
