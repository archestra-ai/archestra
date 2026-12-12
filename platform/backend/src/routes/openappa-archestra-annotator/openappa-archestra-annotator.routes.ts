import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { openappaArchestraAnnotator } from "@/openappa/archestra-annotator";
import { openappaDeclarations } from "@/openappa/declarations";
import {
  OPENAPPA_CONTEXT_HEADER,
  openappaAnnotatorContext,
} from "@/openappa/encrypted-chat";
import { openappaReplayOwner } from "@/openappa/replay-owner";
import { openappaEnabled } from "@/openappa/service";
import { OPENAPPA_ARCHESTRA_ANNOTATOR_PATH } from "@/routes/route-paths";
import { ApiError, constructResponseSchema } from "@/types";
import { clientDisconnectSignal } from "@/utils/client-disconnect-signal";
import { isLoopbackRequest } from "@/utils/network";

const AnnotationRequestSchema = z.object({
  // Which component asks. A runtime older than the field asks only for
  // annotations.
  kind: z.enum(["annotation", "sanitizer", "authority"]).default("annotation"),
  system: z.string(),
  input: z.string(),
  schema: z.record(z.string(), z.unknown()),
  attribution: z
    .object({
      root: z.string(),
      trajectory: z.string(),
      call_id: z.string().optional(),
    })
    .optional(),
});
const AnswerSchema = z.record(z.string(), z.unknown());

/**
 * The runtime's `builtin = "archestra"` annotator posts its rendered prompt
 * here and gets the model's answer object back as the body. Exempt from
 * session authentication: the runtime runs in this process and presents the
 * per-process bridge bearer over loopback, checked in the same order as the
 * helper bridge.
 */
const routes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    OPENAPPA_ARCHESTRA_ANNOTATOR_PATH,
    {
      schema: {
        operationId: RouteId.AnnotateOpenappaToolWithArchestra,
        tags: ["OpenAPPA"],
        body: AnnotationRequestSchema,
        response: constructResponseSchema(AnswerSchema),
      },
      onRequest: async (request) => {
        if (!openappaEnabled())
          throw new ApiError(404, "Guardrails v2 is disabled");
        if (!isLoopbackRequest(request.raw))
          throw new ApiError(
            403,
            "The archestra annotator serves the local runtime only",
          );
        if (
          !openappaDeclarations.presentsBridgeToken(
            request.headers.authorization,
          )
        )
          throw new ApiError(401, "Unauthorized");
      },
    },
    async (request, reply) => {
      const context = request.headers[OPENAPPA_CONTEXT_HEADER] as
        | string
        | undefined;
      const replay = openappaReplayOwner(context);
      const outcome = await openappaArchestraAnnotator.annotate({
        request: request.body,
        encryptedChat: replay ? null : openappaAnnotatorContext(context),
        replay,
        // The runtime closes the connection when its consult times out.
        abortSignal: clientDisconnectSignal({ request, reply }),
      });
      switch (outcome.kind) {
        case "answered":
          return outcome.answer;
        // A 4xx the runtime does not retry: the deployment has to change first.
        case "unconfigured":
          throw new ApiError(409, outcome.reason);
        case "throttled":
          throw new ApiError(429, "The LLM call was rate-limited");
        // A refusal that repeats on the same input is a 4xx the runtime does
        // not retry; any other failure is a 502 it retries.
        case "failed":
          throw new ApiError(
            outcome.cause === "upstream_rejected" ? 409 : 502,
            outcome.reason,
          );
      }
    },
  );
};
export default routes;
