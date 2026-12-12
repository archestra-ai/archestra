import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  ANNOTATOR_HTTP_STATUS,
  type AnnotationFailureCause,
} from "@/openappa/annotator-status";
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
        // Non-429 4xx responses tell the runtime not to retry and preserve the
        // failure class across its security boundary via the status code.
        case "unconfigured":
          throw new ApiError(
            ANNOTATOR_HTTP_STATUS.unconfigured,
            outcome.reason,
          );
        case "throttled":
          throw new ApiError(
            ANNOTATOR_HTTP_STATUS.throttled,
            "The LLM call was rate-limited",
          );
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
 * later; any other 4xx than 429 it reports as non-retryable (`after_repair`),
 * preserving the status code so the host can explain the exact failure class.
 */
function failureStatus(
  cause: AnnotationFailureCause,
): (typeof ANNOTATOR_HTTP_STATUS)[AnnotationFailureCause] {
  return ANNOTATOR_HTTP_STATUS[cause];
}
