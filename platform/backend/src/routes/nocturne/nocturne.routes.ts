import { createPaginatedResponseSchema, RouteId } from "@archestra/shared";
import {
  CleanNocturneDataBodySchema,
  NocturneApplySchema,
  NocturneInsightDetailSchema,
  NocturneInsightSummarySchema,
  NocturnePeopleSchema,
  StartNocturneRunBodySchema,
  NocturneLabelTargetParamsSchema,
  NocturneLabelWithTargetSchema,
  NocturneProposalDetailSchema,
  NocturneProposalSchema,
  NocturneRecordSchema,
  NocturneRepoAccessSchema,
  NocturneRecordSummarySchema,
  NocturneRunSchema,
  NocturneTrajectorySchema,
  NocturneTrajectorySummarySchema,
  NocturneAdminSettingsSchema,
  NocturneSettingsSchema,
  NocturneUserSettingsSchema,
  ListNocturneRecordsQuerySchema,
  ListNocturneRunItemsQuerySchema,
  PutNocturneLabelBodySchema,
  PutNocturneAdminSettingsBodySchema,
  PutNocturneSettingsBodySchema,
  PutNocturneUserSettingsBodySchema,
} from "@archestra/shared/nocturne";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import config from "@/config";
import { nocturneService } from "@/services/nocturne";
import {
  getNocturneRepoAccess,
  getNocturneSettings,
  getNocturneUserSettings,
  putNocturneAdminSettings,
  putNocturneRepoAccess,
  putNocturneSettings,
  putNocturneUserSettings,
} from "@/services/nocturne-settings";
import {
  ApiError,
  constructResponseSchema,
  DeleteObjectResponseSchema,
} from "@/types";

const nocturneRoutes: FastifyPluginAsyncZod = async (fastify) => {
  // Internal: every route is hidden from the API reference (`hide`), so the
  // generated client has no functions for them.
  // Records are a person's sessions: a service account has none.
  fastify.addHook("preHandler", async (request) => {
    if (request.authMethod === "service_account") {
      throw new ApiError(403, "Nocturne is for user accounts");
    }
  });

  fastify.get(
    "/api/nocturne/records",
    {
      schema: {
        operationId: RouteId.GetNocturneRecords,
        hide: true,
        description: "List the caller's records, the newest session day first.",
        tags: ["Nocturne"],
        querystring: ListNocturneRecordsQuerySchema,
        response: constructResponseSchema(
          createPaginatedResponseSchema(NocturneRecordSummarySchema),
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        await nocturneService.listRecords({
          caller: callerOf(request),
          ...request.query,
        }),
      ),
  );

  fastify.get(
    "/api/nocturne/records/:id",
    {
      schema: {
        operationId: RouteId.GetNocturneRecord,
        hide: true,
        description:
          "Get a record with its tasks and problems, each with the insight it is in",
        tags: ["Nocturne"],
        params: IdParamsSchema,
        response: constructResponseSchema(NocturneRecordSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await nocturneService.getRecord({
          caller: callerOf(request),
          id: request.params.id,
        }),
      ),
  );

  fastify.get(
    "/api/nocturne/settings",
    {
      schema: {
        operationId: RouteId.GetNocturneSettings,
        hide: true,
        description:
          "Get the organization's nocturne settings: the models of the Miner and of the run, and the thresholds of the steps.",
        tags: ["Nocturne"],
        response: constructResponseSchema(NocturneSettingsSchema),
      },
    },
    async (request, reply) =>
      reply.send(await getNocturneSettings(request.organizationId)),
  );

  fastify.put(
    "/api/nocturne/settings",
    {
      schema: {
        operationId: RouteId.PutNocturneSettings,
        hide: true,
        description:
          "Replace the organization's nocturne settings. The next review of a session and the next run use them.",
        tags: ["Nocturne"],
        body: PutNocturneSettingsBodySchema,
        response: constructResponseSchema(NocturneSettingsSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await putNocturneSettings({
          organizationId: request.organizationId,
          userId: request.user.id,
          body: request.body,
        }),
      ),
  );

  fastify.get(
    "/api/nocturne/settings/repo-access",
    {
      schema: {
        operationId: RouteId.GetNocturneRepoAccess,
        hide: true,
        description:
          "Get the GitHub App the Curator reads private repositories with, and the repositories it may read.",
        tags: ["Nocturne"],
        response: constructResponseSchema(NocturneRepoAccessSchema),
      },
    },
    async (request, reply) =>
      reply.send(await getNocturneRepoAccess(request.organizationId)),
  );

  fastify.put(
    "/api/nocturne/settings/repo-access",
    {
      schema: {
        operationId: RouteId.PutNocturneRepoAccess,
        hide: true,
        description:
          "Replace the GitHub App the Curator reads private repositories with (a GitHub App config of the organization; null reads public repositories only), and the repositories it may read with the App (canonical host/owner/repo; null or empty: the App reads none, public github.com repositories are read anonymously).",
        tags: ["Nocturne"],
        body: NocturneRepoAccessSchema,
        response: constructResponseSchema(NocturneRepoAccessSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await putNocturneRepoAccess({
          organizationId: request.organizationId,
          userId: request.user.id,
          body: request.body,
        }),
      ),
  );

  fastify.put(
    "/api/nocturne/settings/admin",
    {
      schema: {
        operationId: RouteId.PutNocturneAdminSettings,
        hide: true,
        description:
          "Replace the organization's steering for the Curator and the key (a shared Jev, OpenRouter or OpenAI key of the organization) and model of Nocturne's decisions; null decision: none is made. The next run uses them.",
        tags: ["Nocturne"],
        body: PutNocturneAdminSettingsBodySchema,
        response: constructResponseSchema(NocturneAdminSettingsSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await putNocturneAdminSettings({
          organizationId: request.organizationId,
          body: request.body,
        }),
      ),
  );

  fastify.get(
    "/api/nocturne/user-settings",
    {
      schema: {
        operationId: RouteId.GetNocturneUserSettings,
        hide: true,
        description:
          "Get the caller's own steering for the Curator of their personal changes.",
        tags: ["Nocturne"],
        response: constructResponseSchema(NocturneUserSettingsSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await getNocturneUserSettings({
          organizationId: request.organizationId,
          userId: request.user.id,
        }),
      ),
  );

  fastify.put(
    "/api/nocturne/user-settings",
    {
      schema: {
        operationId: RouteId.PutNocturneUserSettings,
        hide: true,
        description:
          "Replace the caller's own steering for the Curator of their personal changes; the next run reads it. Nocturne admins can read it in that run's curator trajectory.",
        tags: ["Nocturne"],
        body: PutNocturneUserSettingsBodySchema,
        response: constructResponseSchema(NocturneUserSettingsSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await putNocturneUserSettings({
          organizationId: request.organizationId,
          userId: request.user.id,
          body: request.body,
        }),
      ),
  );

  fastify.post(
    "/api/nocturne/runs",
    {
      schema: {
        operationId: RouteId.StartNocturneRun,
        hide: true,
        description:
          "Start a run over the records of each person's newest sessions (with `sessions`), or over all of them. Refused while another run is queued or running.",
        tags: ["Nocturne"],
        body: StartNocturneRunBodySchema,
        response: constructResponseSchema(NocturneRunSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await nocturneService.startRun({
          caller: callerOf(request),
          sessions: request.body?.sessions,
        }),
      ),
  );

  fastify.delete(
    "/api/nocturne/records/:id",
    {
      schema: {
        operationId: RouteId.DeleteNocturneRecord,
        hide: true,
        description:
          "Delete one of the caller's own records. Its tasks and problems leave every insight, and insights left empty are deleted.",
        tags: ["Nocturne"],
        params: IdParamsSchema,
        response: constructResponseSchema(DeleteObjectResponseSchema),
      },
    },
    async (request, reply) => {
      await nocturneService.deleteRecord({
        caller: callerOf(request),
        id: request.params.id,
      });
      return reply.send({ success: true });
    },
  );

  fastify.post(
    "/api/nocturne/clean",
    {
      schema: {
        operationId: RouteId.CleanNocturneData,
        hide: true,
        description:
          "Delete, for everyone, all runs with their insights and proposals and, with `records`, every mined record: the next run mines the uploaded sessions again. Refused while a run is queued or running.",
        tags: ["Nocturne"],
        body: CleanNocturneDataBodySchema,
        response: constructResponseSchema(DeleteObjectResponseSchema),
      },
    },
    async (request, reply) => {
      await nocturneService.cleanData({
        caller: callerOf(request),
        ...request.body,
      });
      return reply.send({ success: true });
    },
  );

  fastify.post(
    "/api/nocturne/runs/:id/stop",
    {
      schema: {
        operationId: RouteId.StopNocturneRun,
        hide: true,
        description:
          "Stop a queued or running run: it is marked failed and its worker stops. Refused once the run has ended.",
        tags: ["Nocturne"],
        params: IdParamsSchema,
        response: constructResponseSchema(NocturneRunSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await nocturneService.stopRun({
          caller: callerOf(request),
          id: request.params.id,
        }),
      ),
  );

  fastify.get(
    "/api/nocturne/runs",
    {
      schema: {
        operationId: RouteId.GetNocturneRuns,
        hide: true,
        description: "List the organization's nocturne runs, the newest first",
        tags: ["Nocturne"],
        response: constructResponseSchema(z.array(NocturneRunSchema)),
      },
    },
    async (request, reply) =>
      reply.send(await nocturneService.listRuns({ caller: callerOf(request) })),
  );

  fastify.get(
    "/api/nocturne/runs/:id",
    {
      schema: {
        operationId: RouteId.GetNocturneRun,
        hide: true,
        description: "Get a nocturne run",
        tags: ["Nocturne"],
        params: IdParamsSchema,
        response: constructResponseSchema(NocturneRunSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await nocturneService.getRun({
          caller: callerOf(request),
          id: request.params.id,
        }),
      ),
  );

  fastify.get(
    "/api/nocturne/runs/:id/trajectories",
    {
      schema: {
        operationId: RouteId.GetNocturneRunTrajectories,
        hide: true,
        description:
          "List the curator trajectories of a nocturne run, one per scope; nocturne admins only.",
        tags: ["Nocturne"],
        params: IdParamsSchema,
        response: constructResponseSchema(
          z.array(NocturneTrajectorySummarySchema),
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        await nocturneService.listTrajectories({
          caller: callerOf(request),
          runId: request.params.id,
        }),
      ),
  );

  fastify.get(
    "/api/nocturne/trajectories/:id",
    {
      schema: {
        operationId: RouteId.GetNocturneTrajectory,
        hide: true,
        description:
          "Get a curator trajectory with its turns; nocturne admins only.",
        tags: ["Nocturne"],
        params: IdParamsSchema,
        response: constructResponseSchema(NocturneTrajectorySchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await nocturneService.getTrajectory({
          caller: callerOf(request),
          id: request.params.id,
        }),
      ),
  );

  fastify.get(
    "/api/nocturne/people",
    {
      schema: {
        operationId: RouteId.GetNocturnePeople,
        hide: true,
        description:
          "Whether the caller is a nocturne admin, and the people with records, for the owner filter.",
        tags: ["Nocturne"],
        response: constructResponseSchema(NocturnePeopleSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await nocturneService.listPeople({ caller: callerOf(request) }),
      ),
  );

  fastify.get(
    "/api/nocturne/insights",
    {
      schema: {
        operationId: RouteId.GetNocturneInsights,
        hide: true,
        description:
          "List the insights the caller may see, each with its label and counts. With runId, those the run made or changed.",
        tags: ["Nocturne"],
        querystring: ListNocturneRunItemsQuerySchema,
        response: constructResponseSchema(
          z.array(NocturneInsightSummarySchema),
        ),
      },
    },
    async (request, reply) =>
      reply.send(
        await nocturneService.listInsights({
          caller: callerOf(request),
          ...request.query,
        }),
      ),
  );

  fastify.get(
    "/api/nocturne/insights/:id",
    {
      schema: {
        operationId: RouteId.GetNocturneInsight,
        hide: true,
        description:
          "Get an insight with the tasks and problems it groups and the proposals made from it, as the caller may see them",
        tags: ["Nocturne"],
        params: IdParamsSchema,
        response: constructResponseSchema(NocturneInsightDetailSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await nocturneService.getInsight({
          caller: callerOf(request),
          id: request.params.id,
        }),
      ),
  );

  fastify.get(
    "/api/nocturne/proposals",
    {
      schema: {
        operationId: RouteId.GetNocturneProposals,
        hide: true,
        description:
          "List the proposals the caller may see, each with its label. With runId, those of that run; without, those of the last run that finished or published any, and the unlabeled ones of earlier runs that no newer proposal supersedes.",
        tags: ["Nocturne"],
        querystring: ListNocturneRunItemsQuerySchema,
        response: constructResponseSchema(z.array(NocturneProposalSchema)),
      },
    },
    async (request, reply) =>
      reply.send(
        await nocturneService.listProposals({
          caller: callerOf(request),
          ...request.query,
        }),
      ),
  );

  fastify.get(
    "/api/nocturne/proposals/:id",
    {
      schema: {
        operationId: RouteId.GetNocturneProposal,
        hide: true,
        description:
          "Get a proposal with each insight it was made from and the tasks and problems of it that the proposal cites",
        tags: ["Nocturne"],
        params: IdParamsSchema,
        response: constructResponseSchema(NocturneProposalDetailSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await nocturneService.getProposal({
          caller: callerOf(request),
          id: request.params.id,
        }),
      ),
  );

  fastify.post(
    "/api/nocturne/proposals/:id/apply",
    {
      schema: {
        operationId: RouteId.ApplyNocturneProposal,
        hide: true,
        description:
          "Apply a proposal with the Sink that accepts it, such as a pull request with a shared change. A personal change to a file in the home folder waits for the archestra tray icon on its person's computer, which applies it as soon as it is asked. While an apply is running or done, this returns it and applies nothing; a failed one is tried again.",
        tags: ["Nocturne"],
        params: IdParamsSchema,
        response: constructResponseSchema(NocturneApplySchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await nocturneService.applyProposal({
          caller: callerOf(request),
          id: request.params.id,
        }),
      ),
  );

  fastify.post(
    "/api/nocturne/proposals/:id/undo",
    {
      schema: {
        operationId: RouteId.UndoNocturneProposal,
        hide: true,
        description:
          "Undo a personal change applied on its person's computer. The undo waits for the archestra tray icon there, as an apply does; once it is undone the proposal can be applied again. While it is being undone, this returns it and asks for nothing.",
        tags: ["Nocturne"],
        params: IdParamsSchema,
        response: constructResponseSchema(NocturneApplySchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await nocturneService.undoProposal({
          caller: callerOf(request),
          id: request.params.id,
        }),
      ),
  );

  fastify.put(
    "/api/nocturne/labels",
    {
      schema: {
        operationId: RouteId.PutNocturneLabel,
        hide: true,
        description:
          "Mark an insight or proposal Good or Bad for everyone; feedback is optional. The last label set stands.",
        tags: ["Nocturne"],
        body: PutNocturneLabelBodySchema,
        response: constructResponseSchema(NocturneLabelWithTargetSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await nocturneService.setLabel({
          caller: callerOf(request),
          ...request.body,
        }),
      ),
  );

  fastify.delete(
    "/api/nocturne/labels/:targetType/:targetId",
    {
      schema: {
        operationId: RouteId.DeleteNocturneLabel,
        hide: true,
        description: "Clear the label of an insight or proposal",
        tags: ["Nocturne"],
        params: NocturneLabelTargetParamsSchema,
        response: constructResponseSchema(DeleteObjectResponseSchema),
      },
    },
    async (request, reply) => {
      await nocturneService.deleteLabel({
        caller: callerOf(request),
        ...request.params,
      });
      return reply.send({ success: true });
    },
  );
};

export default nocturneRoutes;

// === internal ===

const IdParamsSchema = z.object({ id: z.string().uuid() });

function callerOf(request: {
  user: { id: string; email: string };
  organizationId: string;
}) {
  return {
    userId: request.user.id,
    organizationId: request.organizationId,
    admin: config.nocturne.admins.includes(request.user.email.toLowerCase()),
  };
}
