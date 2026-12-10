import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  type AnnotationFailureCause,
  openappaArchestraAnnotator,
} from "@/openappa/archestra-annotator";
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
        case "failed":
          throw new ApiError(failureStatus(outcome.cause), outcome.reason);
      }
    },
  );
};
export default routes;

// === Internal ===

/**
 * The runtime retries a 5xx within the consult and tells the agent to retry
 * later; any other 4xx than 429 it reports as the deployment's to fix, as it
 * does `unconfigured`'s 409.
 */
function failureStatus(cause: AnnotationFailureCause): 409 | 502 | 504 {
  switch (cause) {
    case "aborted":
    case "upstream_timed_out":
      return 504;
    case "unparsable_answer":
    case "upstream_failed":
      return 502;
    case "upstream_rejected":
      return 409;
  }
}
