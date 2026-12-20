import { createPaginatedResponseSchema, RouteId } from "@archestra/shared";
import {
  CleanDreamerDataBodySchema,
  DreamerApplySchema,
  DreamerInsightDetailSchema,
  DreamerInsightSummarySchema,
  DreamerPeopleSchema,
  StartDreamerRunBodySchema,
  DreamerLabelTargetParamsSchema,
  DreamerLabelWithTargetSchema,
  DreamerProposalDetailSchema,
  DreamerProposalSchema,
  DreamerRecordSchema,
  DreamerRepoAccessSchema,
  DreamerRecordSummarySchema,
  DreamerRunSchema,
  DreamerTrajectorySchema,
  DreamerTrajectorySummarySchema,
  DreamerAdminSettingsSchema,
  DreamerSettingsSchema,
  DreamerUserSettingsSchema,
  ListDreamerRecordsQuerySchema,
  ListDreamerRunItemsQuerySchema,
  PutDreamerLabelBodySchema,
  PutDreamerAdminSettingsBodySchema,
  PutDreamerSettingsBodySchema,
  PutDreamerUserSettingsBodySchema,
} from "@archestra/shared/dreamer";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import config from "@/config";
import { dreamerService } from "@/services/dreamer";
import {
  getDreamerRepoAccess,
  getDreamerSettings,
  getDreamerUserSettings,
  putDreamerAdminSettings,
  putDreamerRepoAccess,
  putDreamerSettings,
  putDreamerUserSettings,
} from "@/services/dreamer-settings";
import {
  ApiError,
  constructResponseSchema,
  DeleteObjectResponseSchema,
} from "@/types";

const dreamerRoutes: FastifyPluginAsyncZod = async (fastify) => {
  // Internal: every route is hidden from the API reference (`hide`), so the
  // generated client has no functions for them.
  // Records are a person's sessions: a service account has none.
  fastify.addHook("preHandler", async (request) => {
    if (request.authMethod === "service_account") {
      throw new ApiError(403, "Dreamer is for user accounts");
    }
  });

  fastify.get(
    "/api/dreamer/records",
    {
      schema: {
        operationId: RouteId.GetDreamerRecords,
        hide: true,
        description: "List the caller's records, the newest session day first.",
        tags: ["Dreamer"],
        querystring: ListDreamerRecordsQuerySchema,
        response: constructResponseSchema(
          createPaginatedResponseSchema(DreamerRecordSummarySchema),
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        await dreamerService.listRecords({
          caller: callerOf(request),
          ...request.query,
        }),
      ),
  );

  fastify.get(
    "/api/dreamer/records/:id",
    {
      schema: {
        operationId: RouteId.GetDreamerRecord,
        hide: true,
        description:
          "Get a record with its tasks and problems, each with the insight it is in",
        tags: ["Dreamer"],
        params: IdParamsSchema,
        response: constructResponseSchema(DreamerRecordSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await dreamerService.getRecord({
          caller: callerOf(request),
          id: request.params.id,
        }),
      ),
  );

  fastify.get(
    "/api/dreamer/settings",
    {
      schema: {
        operationId: RouteId.GetDreamerSettings,
        hide: true,
        description:
          "Get the organization's dreamer settings: the models of the Miner and of the run, and the thresholds of the steps.",
        tags: ["Dreamer"],
        response: constructResponseSchema(DreamerSettingsSchema),
      },
    },
    async (request, reply) =>
      reply.send(await getDreamerSettings(request.organizationId)),
  );

  fastify.put(
    "/api/dreamer/settings",
    {
      schema: {
        operationId: RouteId.PutDreamerSettings,
        hide: true,
        description:
          "Replace the organization's dreamer settings. The next review of a session and the next run use them.",
        tags: ["Dreamer"],
        body: PutDreamerSettingsBodySchema,
        response: constructResponseSchema(DreamerSettingsSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await putDreamerSettings({
          organizationId: request.organizationId,
          userId: request.user.id,
          body: request.body,
        }),
      ),
  );

  fastify.get(
    "/api/dreamer/settings/repo-access",
    {
      schema: {
        operationId: RouteId.GetDreamerRepoAccess,
        hide: true,
        description:
          "Get the GitHub App the Curator reads private repositories with, and the repositories it may read.",
        tags: ["Dreamer"],
        response: constructResponseSchema(DreamerRepoAccessSchema),
      },
    },
    async (request, reply) =>
      reply.send(await getDreamerRepoAccess(request.organizationId)),
  );

  fastify.put(
    "/api/dreamer/settings/repo-access",
    {
      schema: {
        operationId: RouteId.PutDreamerRepoAccess,
        hide: true,
        description:
          "Replace the GitHub App the Curator reads private repositories with (a GitHub App config of the organization; null reads public repositories only), and the repositories it may read with the App (canonical host/owner/repo; null or empty: the App reads none, public github.com repositories are read anonymously).",
        tags: ["Dreamer"],
        body: DreamerRepoAccessSchema,
        response: constructResponseSchema(DreamerRepoAccessSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await putDreamerRepoAccess({
          organizationId: request.organizationId,
          userId: request.user.id,
          body: request.body,
        }),
      ),
  );

  fastify.put(
    "/api/dreamer/settings/admin",
    {
      schema: {
        operationId: RouteId.PutDreamerAdminSettings,
        hide: true,
        description:
          "Replace the organization's steering for the Curator and the key (a shared Jev, OpenRouter or OpenAI key of the organization) and model of Dreamer's decisions; null decision: none is made. The next run uses them.",
        tags: ["Dreamer"],
        body: PutDreamerAdminSettingsBodySchema,
        response: constructResponseSchema(DreamerAdminSettingsSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await putDreamerAdminSettings({
          organizationId: request.organizationId,
          body: request.body,
        }),
      ),
  );

  fastify.get(
    "/api/dreamer/user-settings",
    {
      schema: {
        operationId: RouteId.GetDreamerUserSettings,
        hide: true,
        description:
          "Get the caller's own steering for the Curator of their personal changes.",
        tags: ["Dreamer"],
        response: constructResponseSchema(DreamerUserSettingsSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await getDreamerUserSettings({
          organizationId: request.organizationId,
          userId: request.user.id,
        }),
      ),
  );

  fastify.put(
    "/api/dreamer/user-settings",
    {
      schema: {
        operationId: RouteId.PutDreamerUserSettings,
        hide: true,
        description:
          "Replace the caller's own steering for the Curator of their personal changes; the next run reads it. Dreamer admins can read it in that run's curator trajectory.",
        tags: ["Dreamer"],
        body: PutDreamerUserSettingsBodySchema,
        response: constructResponseSchema(DreamerUserSettingsSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await putDreamerUserSettings({
          organizationId: request.organizationId,
          userId: request.user.id,
          body: request.body,
        }),
      ),
  );

  fastify.post(
    "/api/dreamer/runs",
    {
      schema: {
        operationId: RouteId.StartDreamerRun,
        hide: true,
        description:
          "Start a run over the records of each person's newest sessions (with `sessions`), or over all of them. Refused while another run is queued or running.",
        tags: ["Dreamer"],
        body: StartDreamerRunBodySchema,
        response: constructResponseSchema(DreamerRunSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await dreamerService.startRun({
          caller: callerOf(request),
          sessions: request.body?.sessions,
        }),
      ),
  );

  fastify.delete(
    "/api/dreamer/records/:id",
    {
      schema: {
        operationId: RouteId.DeleteDreamerRecord,
        hide: true,
        description:
          "Delete one of the caller's own records. Its tasks and problems leave every insight, and insights left empty are deleted.",
        tags: ["Dreamer"],
        params: IdParamsSchema,
        response: constructResponseSchema(DeleteObjectResponseSchema),
      },
    },
    async (request, reply) => {
      await dreamerService.deleteRecord({
        caller: callerOf(request),
        id: request.params.id,
      });
      return reply.send({ success: true });
    },
  );

  fastify.post(
    "/api/dreamer/clean",
    {
      schema: {
        operationId: RouteId.CleanDreamerData,
        hide: true,
        description:
          "Delete, for everyone, all runs with their insights and proposals and, with `records`, every mined record: the next run mines the uploaded sessions again. Refused while a run is queued or running.",
        tags: ["Dreamer"],
        body: CleanDreamerDataBodySchema,
        response: constructResponseSchema(DeleteObjectResponseSchema),
      },
    },
    async (request, reply) => {
      await dreamerService.cleanData({
        caller: callerOf(request),
        ...request.body,
      });
      return reply.send({ success: true });
    },
  );

  fastify.post(
    "/api/dreamer/runs/:id/stop",
    {
      schema: {
        operationId: RouteId.StopDreamerRun,
        hide: true,
        description:
          "Stop a queued or running run: it is marked failed and its worker stops. Refused once the run has ended.",
        tags: ["Dreamer"],
        params: IdParamsSchema,
        response: constructResponseSchema(DreamerRunSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await dreamerService.stopRun({
          caller: callerOf(request),
          id: request.params.id,
        }),
      ),
  );

  fastify.get(
    "/api/dreamer/runs",
    {
      schema: {
        operationId: RouteId.GetDreamerRuns,
        hide: true,
        description: "List the organization's dreamer runs, the newest first",
        tags: ["Dreamer"],
        response: constructResponseSchema(z.array(DreamerRunSchema)),
      },
    },
    async (request, reply) =>
      reply.send(await dreamerService.listRuns({ caller: callerOf(request) })),
  );

  fastify.get(
    "/api/dreamer/runs/:id",
    {
      schema: {
        operationId: RouteId.GetDreamerRun,
        hide: true,
        description: "Get a dreamer run",
        tags: ["Dreamer"],
        params: IdParamsSchema,
        response: constructResponseSchema(DreamerRunSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await dreamerService.getRun({
          caller: callerOf(request),
          id: request.params.id,
        }),
      ),
  );

  fastify.get(
    "/api/dreamer/runs/:id/trajectories",
    {
      schema: {
        operationId: RouteId.GetDreamerRunTrajectories,
        hide: true,
        description:
          "List the curator trajectories of a dreamer run, one per scope; dreamer admins only.",
        tags: ["Dreamer"],
        params: IdParamsSchema,
        response: constructResponseSchema(
          z.array(DreamerTrajectorySummarySchema),
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        await dreamerService.listTrajectories({
          caller: callerOf(request),
          runId: request.params.id,
        }),
      ),
  );

  fastify.get(
    "/api/dreamer/trajectories/:id",
    {
      schema: {
        operationId: RouteId.GetDreamerTrajectory,
        hide: true,
        description:
          "Get a curator trajectory with its turns; dreamer admins only.",
        tags: ["Dreamer"],
        params: IdParamsSchema,
        response: constructResponseSchema(DreamerTrajectorySchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await dreamerService.getTrajectory({
          caller: callerOf(request),
          id: request.params.id,
        }),
      ),
  );

  fastify.get(
    "/api/dreamer/people",
    {
      schema: {
        operationId: RouteId.GetDreamerPeople,
        hide: true,
        description:
          "Whether the caller is a dreamer admin, and the people with records, for the owner filter.",
        tags: ["Dreamer"],
        response: constructResponseSchema(DreamerPeopleSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await dreamerService.listPeople({ caller: callerOf(request) }),
      ),
  );

  fastify.get(
    "/api/dreamer/insights",
    {
      schema: {
        operationId: RouteId.GetDreamerInsights,
        hide: true,
        description:
          "List the insights the caller may see, each with its label and counts. With runId, those the run made or changed.",
        tags: ["Dreamer"],
        querystring: ListDreamerRunItemsQuerySchema,
        response: constructResponseSchema(z.array(DreamerInsightSummarySchema)),
      },
    },
    async (request, reply) =>
      reply.send(
        await dreamerService.listInsights({
          caller: callerOf(request),
          ...request.query,
        }),
      ),
  );

  fastify.get(
    "/api/dreamer/insights/:id",
    {
      schema: {
        operationId: RouteId.GetDreamerInsight,
        hide: true,
        description:
          "Get an insight with the tasks and problems it groups and the proposals made from it, as the caller may see them",
        tags: ["Dreamer"],
        params: IdParamsSchema,
        response: constructResponseSchema(DreamerInsightDetailSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await dreamerService.getInsight({
          caller: callerOf(request),
          id: request.params.id,
        }),
      ),
  );

  fastify.get(
    "/api/dreamer/proposals",
    {
      schema: {
        operationId: RouteId.GetDreamerProposals,
        hide: true,
        description:
          "List the proposals the caller may see, each with its label. With runId, those of that run; without, the last finished run's and the unlabeled ones of earlier runs that no newer proposal supersedes.",
        tags: ["Dreamer"],
        querystring: ListDreamerRunItemsQuerySchema,
        response: constructResponseSchema(z.array(DreamerProposalSchema)),
      },
    },
    async (request, reply) =>
      reply.send(
        await dreamerService.listProposals({
          caller: callerOf(request),
          ...request.query,
        }),
      ),
  );

  fastify.get(
    "/api/dreamer/proposals/:id",
    {
      schema: {
        operationId: RouteId.GetDreamerProposal,
        hide: true,
        description:
          "Get a proposal with each insight it was made from and the tasks and problems of it that the proposal cites",
        tags: ["Dreamer"],
        params: IdParamsSchema,
        response: constructResponseSchema(DreamerProposalDetailSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await dreamerService.getProposal({
          caller: callerOf(request),
          id: request.params.id,
        }),
      ),
  );

  fastify.post(
    "/api/dreamer/proposals/:id/apply",
    {
      schema: {
        operationId: RouteId.ApplyDreamerProposal,
        hide: true,
        description:
          "Apply a proposal with the Sink that accepts it, such as a pull request with a shared change. A personal change to a file in the home folder waits for the archestra tray icon on its person's computer, which applies it as soon as it is asked. While an apply is running or done, this returns it and applies nothing; a failed one is tried again.",
        tags: ["Dreamer"],
        params: IdParamsSchema,
        response: constructResponseSchema(DreamerApplySchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await dreamerService.applyProposal({
          caller: callerOf(request),
          id: request.params.id,
        }),
      ),
  );

  fastify.post(
    "/api/dreamer/proposals/:id/undo",
    {
      schema: {
        operationId: RouteId.UndoDreamerProposal,
        hide: true,
        description:
          "Undo a personal change applied on its person's computer. The undo waits for the archestra tray icon there, as an apply does; once it is undone the proposal can be applied again. While it is being undone, this returns it and asks for nothing.",
        tags: ["Dreamer"],
        params: IdParamsSchema,
        response: constructResponseSchema(DreamerApplySchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await dreamerService.undoProposal({
          caller: callerOf(request),
          id: request.params.id,
        }),
      ),
  );

  fastify.put(
    "/api/dreamer/labels",
    {
      schema: {
        operationId: RouteId.PutDreamerLabel,
        hide: true,
        description:
          "Mark an insight or proposal Good or Bad for everyone; feedback is optional. The last label set stands.",
        tags: ["Dreamer"],
        body: PutDreamerLabelBodySchema,
        response: constructResponseSchema(DreamerLabelWithTargetSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await dreamerService.setLabel({
          caller: callerOf(request),
          ...request.body,
        }),
      ),
  );

  fastify.delete(
    "/api/dreamer/labels/:targetType/:targetId",
    {
      schema: {
        operationId: RouteId.DeleteDreamerLabel,
        hide: true,
        description: "Clear the label of an insight or proposal",
        tags: ["Dreamer"],
        params: DreamerLabelTargetParamsSchema,
        response: constructResponseSchema(DeleteObjectResponseSchema),
      },
    },
    async (request, reply) => {
      await dreamerService.deleteLabel({
        caller: callerOf(request),
        ...request.params,
      });
      return reply.send({ success: true });
    },
  );
};

export default dreamerRoutes;

// === internal ===

const IdParamsSchema = z.object({ id: z.string().uuid() });

function callerOf(request: {
  user: { id: string; email: string };
  organizationId: string;
}) {
  return {
    userId: request.user.id,
    organizationId: request.organizationId,
    admin: config.dreamer.admins.includes(request.user.email.toLowerCase()),
  };
}
