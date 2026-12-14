import { createPaginatedResponseSchema, RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { dreamerService } from "@/services/dreamer";
import {
  ApiError,
  constructResponseSchema,
  DeleteObjectResponseSchema,
} from "@/types";
import {
  DreamerInsightDetailSchema,
  DreamerInsightSchema,
  DreamerLabelTargetParamsSchema,
  DreamerLabelWithTargetSchema,
  DreamerLessonDetailSchema,
  DreamerLessonSchema,
  DreamerProposalDetailSchema,
  DreamerProposalSchema,
  DreamerRecordSchema,
  DreamerRecordSummarySchema,
  DreamerRunSchema,
  ListDreamerInsightsQuerySchema,
  ListDreamerRecordsQuerySchema,
  ListDreamerRunItemsQuerySchema,
  PostDreamerRecordsBodySchema,
  PostDreamerRecordsResponseSchema,
  PutDreamerLabelBodySchema,
} from "@/types/dreamer";

const dreamerRoutes: FastifyPluginAsyncZod = async (fastify) => {
  // Internal: every route is hidden from the API reference (`hide`), so the
  // generated client has no functions for them.
  // No route exists unless the deployment turns dreamer on: a disabled
  // deployment answers these addresses as it answers any unknown one.
  if (!dreamerService.isAvailable) return;

  // Records are a person's sessions: a service account has none.
  fastify.addHook("preHandler", async (request) => {
    if (request.authMethod === "service_account") {
      throw new ApiError(403, "Dreamer is for user accounts");
    }
  });

  fastify.post(
    "/api/dreamer/records",
    {
      schema: {
        operationId: RouteId.PostDreamerRecords,
        hide: true,
        description:
          "Store the caller's session records, as their CLI sends them. A session sent again replaces its record.",
        tags: ["Dreamer"],
        body: PostDreamerRecordsBodySchema,
        response: constructResponseSchema(PostDreamerRecordsResponseSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await dreamerService.saveRecords({
          caller: callerOf(request),
          records: request.body,
        }),
      ),
  );

  fastify.get(
    "/api/dreamer/records",
    {
      schema: {
        operationId: RouteId.GetDreamerRecords,
        hide: true,
        description:
          "List the caller's records, the newest session day first. With all=true, a dreamer admin gets everyone's.",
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
        description: "Get a record with its tasks and problems",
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
    "/api/dreamer/insights",
    {
      schema: {
        operationId: RouteId.GetDreamerInsights,
        hide: true,
        description:
          "List the insights the caller may see, each with its label. With runId, those the run made or changed.",
        tags: ["Dreamer"],
        querystring: ListDreamerInsightsQuerySchema,
        response: constructResponseSchema(z.array(DreamerInsightSchema)),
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
          "Get an insight with the tasks and problems it groups, as the caller may see them",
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
    "/api/dreamer/lessons",
    {
      schema: {
        operationId: RouteId.GetDreamerLessons,
        hide: true,
        description:
          "List the lessons the caller may see, each with its label. With compareRunId, each is marked new, same or gone against that run.",
        tags: ["Dreamer"],
        querystring: ListDreamerRunItemsQuerySchema,
        response: constructResponseSchema(z.array(DreamerLessonSchema)),
      },
    },
    async (request, reply) =>
      reply.send(
        await dreamerService.listLessons({
          caller: callerOf(request),
          ...request.query,
        }),
      ),
  );

  fastify.get(
    "/api/dreamer/lessons/:id",
    {
      schema: {
        operationId: RouteId.GetDreamerLesson,
        hide: true,
        description:
          "Get a lesson with its insights and the tasks and problems behind them",
        tags: ["Dreamer"],
        params: IdParamsSchema,
        response: constructResponseSchema(DreamerLessonDetailSchema),
      },
    },
    async (request, reply) =>
      reply.send(
        await dreamerService.getLesson({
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
          "List the proposals the caller may see, each with its label. With compareRunId, each is marked new, same or gone against that run.",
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
          "Get a proposal with the whole chain behind it: its lessons, their insights, and the tasks and problems",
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

  fastify.put(
    "/api/dreamer/labels",
    {
      schema: {
        operationId: RouteId.PutDreamerLabel,
        hide: true,
        description:
          "Mark an insight, lesson or proposal Good or Bad for everyone; Bad needs feedback. The last label set stands.",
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
        description: "Clear the label of an insight, lesson or proposal",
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

function callerOf(request: { user: { id: string }; organizationId: string }) {
  return { userId: request.user.id, organizationId: request.organizationId };
}
