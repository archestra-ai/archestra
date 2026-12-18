import { RouteId } from "@archestra/shared";
import {
  DreamerApplySchema,
  DreamerDeviceProposalSchema,
  DreamerDeviceTeamProposalSchema,
  PutDreamerDeviceApplyBodySchema,
} from "@archestra/shared/dreamer";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { dreamerService } from "@/services/dreamer";
import { sessionUploadService } from "@/services/session-upload";
import { constructResponseSchema } from "@/types";
import { clientDisconnectSignal } from "@/utils/client-disconnect-signal";

/**
 * The `archestra` program reads the person's personal Dreamer proposals here
 * and writes them to their own files (`archestra dreamer list` and
 * `apply`), then says how each apply went. It also shows the team's
 * (`list --team`), and has Archestra open a pull request to apply one. Its tray icon keeps a long poll
 * open for the proposals whose Apply or Undo button was clicked, as the MCP
 * bridge does for its MCP messages, and applies or undoes each as soon as it
 * comes. It signs each call with its
 * device key (`Authorization: Bearer`), as the session uploads do, so these
 * routes are public in the auth middleware and check the key themselves.
 * They serve no page and get no built-in tool: their caller is a program.
 */
const dreamerDeviceRoutes: FastifyPluginAsyncZod = async (fastify) => {
  fastify.get(
    "/api/dreamer-device/proposals",
    {
      schema: {
        operationId: RouteId.GetDreamerDeviceProposals,
        hide: true,
        description:
          "The caller's personal Dreamer proposals that the archestra program applies to their own files and that are not applied yet",
        tags: ["Dreamer"],
        response: constructResponseSchema(z.array(DreamerDeviceProposalSchema)),
      },
    },
    async (request, reply) => {
      const caller = await sessionUploadService.caller(
        request.headers.authorization,
      );
      return reply
        .header("cache-control", "no-store")
        .send(
          await dreamerService.listDeviceProposals({ caller: caller.owner }),
        );
    },
  );

  fastify.get(
    "/api/dreamer-device/proposals/team",
    {
      schema: {
        operationId: RouteId.GetDreamerDeviceTeamProposals,
        hide: true,
        description:
          "The team's Dreamer proposals that are up for review, for the archestra program to show",
        tags: ["Dreamer"],
        response: constructResponseSchema(
          z.array(DreamerDeviceTeamProposalSchema),
        ),
      },
    },
    async (request, reply) => {
      const caller = await sessionUploadService.caller(
        request.headers.authorization,
      );
      return reply.header("cache-control", "no-store").send(
        await dreamerService.listDeviceTeamProposals({
          caller: caller.owner,
        }),
      );
    },
  );

  fastify.put(
    "/api/dreamer-device/proposals/:id/pull-request",
    {
      schema: {
        operationId: RouteId.PutDreamerDevicePullRequest,
        hide: true,
        description:
          "Open the pull request of a team proposal. While one is being opened, or is open already, this returns it and opens nothing; a failed one is tried again.",
        tags: ["Dreamer"],
        params: z.object({ id: z.string().uuid() }),
        response: constructResponseSchema(DreamerApplySchema),
      },
    },
    async (request, reply) => {
      const caller = await sessionUploadService.caller(
        request.headers.authorization,
      );
      return reply.send(
        await dreamerService.openDevicePullRequest({
          caller: caller.owner,
          id: request.params.id,
        }),
      );
    },
  );

  fastify.get(
    "/api/dreamer-device/proposals/waiting",
    {
      schema: {
        operationId: RouteId.GetDreamerDeviceWaitingProposals,
        hide: true,
        description:
          "Long poll for the caller's personal proposals whose Apply button was clicked and that wait for the archestra program to apply them. Answers as soon as one waits, or with none when the wait ended.",
        tags: ["Dreamer"],
        querystring: z.object({
          timeout_ms: z.coerce
            .number()
            .int()
            .min(0)
            .max(MAX_REQUESTED_WAIT_MS)
            .default(DEFAULT_REQUESTED_WAIT_MS),
        }),
        response: constructResponseSchema(z.array(DreamerDeviceProposalSchema)),
      },
    },
    async (request, reply) => {
      const caller = await sessionUploadService.caller(
        request.headers.authorization,
      );
      const waiting = await dreamerService.waitForDeviceApplies({
        caller: caller.owner,
        timeoutMs: request.query.timeout_ms,
        signal: clientDisconnectSignal({ request, reply }),
      });
      return reply.header("cache-control", "no-store").send(waiting);
    },
  );

  fastify.put(
    "/api/dreamer-device/proposals/:id/apply",
    {
      schema: {
        operationId: RouteId.PutDreamerDeviceApply,
        hide: true,
        description:
          "Keep how the archestra program's apply of one of the caller's personal proposals went: done, or failed and why. A proposal already applied stays so.",
        tags: ["Dreamer"],
        params: z.object({ id: z.string().uuid() }),
        body: PutDreamerDeviceApplyBodySchema,
        response: constructResponseSchema(DreamerApplySchema),
      },
    },
    async (request, reply) => {
      const caller = await sessionUploadService.caller(
        request.headers.authorization,
      );
      return reply.send(
        await dreamerService.saveDeviceApply({
          caller: caller.owner,
          id: request.params.id,
          result: request.body,
        }),
      );
    },
  );

  fastify.put(
    "/api/dreamer-device/proposals/:id/undo",
    {
      schema: {
        operationId: RouteId.PutDreamerDeviceUndo,
        hide: true,
        description:
          "Keep how the archestra program's undo of one of the caller's personal proposals went: done, and then the proposal is not applied anymore (null), or failed and why, and then it stays applied.",
        tags: ["Dreamer"],
        params: z.object({ id: z.string().uuid() }),
        body: PutDreamerDeviceApplyBodySchema,
        response: constructResponseSchema(DreamerApplySchema.nullable()),
      },
    },
    async (request, reply) => {
      const caller = await sessionUploadService.caller(
        request.headers.authorization,
      );
      return reply.send(
        await dreamerService.saveDeviceUndo({
          caller: caller.owner,
          id: request.params.id,
          result: request.body,
        }),
      );
    },
  );
};

export default dreamerDeviceRoutes;

/** The wait the program asks for when it names none. */
const DEFAULT_REQUESTED_WAIT_MS = 30_000;
/** The longest wait the program may ask for; the server holds it less. */
const MAX_REQUESTED_WAIT_MS = 600_000;
