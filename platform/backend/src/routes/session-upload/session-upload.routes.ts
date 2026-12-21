import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { sessionUploadService } from "@/services/session-upload";
import { constructResponseSchema } from "@/types";
import {
  CodingSessionClientIdSchema,
  MissingResponseSchema,
  PutAgentSetupBodySchema,
  PutAgentSetupItemBodySchema,
  PutCodingSessionBodySchema,
  PutSessionFileResponseSchema,
  SESSION_FILE_BODY_MAX,
  SessionFilePathSchema,
  SessionIdSchema,
  SessionUploadStateSchema,
} from "@/types/session-upload";

/**
 * The `archestra` program uploads a person's coding sessions, rule files and
 * skills here. It signs each call with its device key
 * (`Authorization: Bearer`), so these routes are public in the auth
 * middleware and check the key themselves. They serve no page and get no
 * built-in tool: their caller is a program.
 */
const sessionUploadRoutes: FastifyPluginAsyncZod = async (fastify) => {
  // A file arrives as its gzip, held in memory up to the route's limit.
  fastify.addContentTypeParser(
    "application/gzip",
    { parseAs: "buffer", bodyLimit: SESSION_FILE_BODY_MAX },
    (_request, body, done) => done(null, body),
  );

  fastify.get(
    "/api/session-uploads/state",
    {
      schema: {
        operationId: RouteId.GetSessionUploadState,
        hide: true,
        description:
          "What the deployment has of the caller's uploads: the files of each session and the hash of each rule file and skill",
        tags: ["Session uploads"],
        response: constructResponseSchema(SessionUploadStateSchema),
      },
    },
    async (request, reply) => {
      const caller = await sessionUploadService.caller(
        request.headers.authorization,
      );
      return reply
        .header("cache-control", "no-store")
        .send(await sessionUploadService.state(caller));
    },
  );

  fastify.put(
    "/api/session-uploads/sessions/:clientId/:sessionId",
    {
      schema: {
        operationId: RouteId.PutCodingSession,
        hide: true,
        description:
          "Store a session's metadata and the list of its files. Returns the files the deployment lacks at their hash; files the session no longer has are deleted.",
        tags: ["Session uploads"],
        params: SessionParamsSchema,
        body: PutCodingSessionBodySchema,
        response: constructResponseSchema(MissingResponseSchema),
      },
    },
    async (request, reply) => {
      const caller = await sessionUploadService.caller(
        request.headers.authorization,
      );
      const missing = await sessionUploadService.putSession({
        caller,
        ...request.params,
        body: request.body,
      });
      return reply.send({ missing });
    },
  );

  fastify.put(
    "/api/session-uploads/sessions/:clientId/:sessionId/files",
    {
      bodyLimit: SESSION_FILE_BODY_MAX,
      schema: {
        operationId: RouteId.PutCodingSessionFile,
        hide: true,
        description:
          "Store one file of a session: the body is the gzip of the file, and x-archestra-sha256 the hash of the file. The session must have named the file at that hash.",
        tags: ["Session uploads"],
        params: SessionParamsSchema,
        querystring: z.object({ path: SessionFilePathSchema }),
        response: constructResponseSchema(PutSessionFileResponseSchema),
      },
    },
    async (request, reply) => {
      const caller = await sessionUploadService.caller(
        request.headers.authorization,
      );
      const sha256 = request.headers["x-archestra-sha256"];
      return reply.send(
        await sessionUploadService.putFile({
          caller,
          ...request.params,
          path: request.query.path,
          sha256: typeof sha256 === "string" ? sha256 : undefined,
          gzip: Buffer.isBuffer(request.body) ? request.body : Buffer.alloc(0),
        }),
      );
    },
  );

  fastify.put(
    "/api/session-uploads/setup/item",
    {
      bodyLimit: SETUP_BODY_MAX,
      schema: {
        operationId: RouteId.PutAgentSetupItem,
        hide: true,
        description:
          "Sync one personal rule or skill after a local change without completing a session upload.",
        tags: ["Session uploads"],
        body: PutAgentSetupItemBodySchema,
        response: constructResponseSchema(z.object({ ok: z.literal(true) })),
      },
    },
    async (request, reply) => {
      const caller = await sessionUploadService.caller(
        request.headers.authorization,
      );
      await sessionUploadService.putSetupItem(caller, request.body);
      return reply.send({ ok: true });
    },
  );

  fastify.put(
    "/api/session-uploads/setup",
    {
      bodyLimit: SETUP_BODY_MAX,
      schema: {
        operationId: RouteId.PutAgentSetup,
        hide: true,
        description:
          "Replace the caller's rule files and skills. An item may leave out its text when the deployment has it at that hash; items it lacks are returned, and then nothing changes.",
        tags: ["Session uploads"],
        body: PutAgentSetupBodySchema,
        response: constructResponseSchema(MissingResponseSchema),
      },
    },
    async (request, reply) => {
      const caller = await sessionUploadService.caller(
        request.headers.authorization,
      );
      const missing = await sessionUploadService.putSetup({
        caller,
        items: request.body.items,
      });
      return reply.send({ missing });
    },
  );
};

export default sessionUploadRoutes;

// === internal ===

const SessionParamsSchema = z.object({
  clientId: CodingSessionClientIdSchema,
  sessionId: SessionIdSchema,
});

/** Rule files and skills, with their text, in one call. */
const SETUP_BODY_MAX = 64 * 1024 * 1024;
