import { RouteId } from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import { DRIVE_CHECKS, WORKSPACE_BATTERY } from "@/openappa/battery-target";
import { openappaDeclarations } from "@/openappa/declarations";
import {
  type HelperConsultOutcome,
  type HelperDiagnostics,
  type HelperFailureCause,
  openappaHelperBridge,
} from "@/openappa/helper-bridge";
import { openappaEnabled } from "@/openappa/service";
import { refreshOAuthToken } from "@/routes/oauth";
import { OPENAPPA_HELPERS_PREFIX } from "@/routes/route-paths";
import { ApiError, constructResponseSchema } from "@/types";
import { isLoopbackRequest } from "@/utils/network";

const HelperParamsSchema = z.object({
  installId: z.uuid(),
  externalName: z
    .string()
    .min(1)
    .max(200)
    .regex(/^[A-Za-z0-9._-]+$/),
});
const ConsultSchema = z.record(z.string(), z.unknown());
const DIAGNOSTICS_HEADER = "X-Appa-Diagnostics";

/**
 * The battery helper bridge the APPA runtime consults in place of a battery's
 * local command. Exempt from session authentication: the runtime runs in this
 * process and presents the per-process bridge bearer over loopback.
 */
const routes: FastifyPluginAsyncZod = async (app) => {
  app.post(
    `${OPENAPPA_HELPERS_PREFIX}/:installId/:externalName`,
    {
      schema: {
        operationId: RouteId.ConsultOpenappaBatteryHelper,
        tags: ["OpenAPPA"],
        params: HelperParamsSchema,
        body: ConsultSchema,
        response: constructResponseSchema(ConsultSchema),
      },
      /**
       * Earliest point in Fastify's lifecycle that sees the socket and the
       * headers: a caller that is not the local runtime is turned away before
       * its body is read or validated, so an unauthenticated request can never
       * answer with a schema complaint about what it sent. Where the request
       * came from is settled before what it presented, so a remote caller
       * learns nothing by guessing bearers.
       */
      onRequest: async (request) => {
        if (!openappaEnabled())
          throw new ApiError(404, "Guardrails v2 is disabled");
        if (!isLoopbackRequest(request.raw))
          throw new ApiError(
            403,
            "The helper bridge serves the local runtime only",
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
      const principal = request.headers["x-appa-principal"];
      const outcome = await openappaHelperBridge.consult({
        installId: request.params.installId,
        externalName: request.params.externalName,
        request: JSON.stringify(request.body),
        ...([...DRIVE_CHECKS, WORKSPACE_BATTERY].includes(
          request.params.externalName,
        ) && typeof principal === "string"
          ? { principal, refreshGrant: refreshOAuthToken }
          : {}),
      });
      // The runtime records this header beside the consult, errors included.
      const diagnostics = diagnosticsOf(outcome);
      if (diagnostics) reply.header(DIAGNOSTICS_HEADER, diagnostics);
      switch (outcome.kind) {
        case "answered":
          return outcome.answer;
        case "not_found":
          throw new ApiError(404, "Battery helper not found");
        case "failed":
          throw new ApiError(
            failureStatus(outcome.cause),
            `Battery helper failed: ${outcome.reason}`,
          );
        case "timed_out":
          throw new ApiError(504, "Battery helper timed out");
        case "busy":
          throw new ApiError(503, "Too many battery helper consults in flight");
      }
    },
  );
};
export default routes;

// === Internal ===

/**
 * The runtime retries a 5xx within the consult and tells the agent to retry
 * later; any other 4xx than 429 it reports as the deployment's to fix. A
 * helper's own failure stays a 5xx: it may be its upstream's, and it runs
 * code the platform cannot judge.
 */
function failureStatus(cause: HelperFailureCause): 409 | 502 {
  switch (cause) {
    case "credential_unresolvable":
    case "sandbox_unavailable":
    case "helper_exited":
    case "helper_unparsable":
      return 502;
    case "credential":
    case "audience_unsupported":
    case "audience_refused":
      return 409;
  }
}

function diagnosticsOf(
  outcome: HelperConsultOutcome,
): HelperDiagnostics | undefined {
  switch (outcome.kind) {
    case "answered":
    case "failed":
    case "timed_out":
      return outcome.diagnostics;
    case "not_found":
    case "busy":
      return undefined;
  }
}
