import { Readable } from "node:stream";
import {
  CursorQuerySchema,
  createCursorPaginatedResponseSchema,
  RouteId,
} from "@archestra/shared";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { z } from "zod";
import {
  exportExternalConsults,
  externalConsultAccess,
  findExternalConsult,
  listExternalConsultSources,
  listExternalConsults,
} from "@/services/openappa-external-consults";
import { listGuardrailEvents } from "@/services/openappa-guardrail-events";
import { ApiError, constructResponseSchema } from "@/types";
import {
  type ExternalConsult,
  type ExternalConsultExport,
  ExternalConsultOutcomeSchema,
  ExternalConsultRoleSchema,
  ExternalConsultSchema,
  ExternalConsultSourceSchema,
} from "@/types/openappa-external-consults";
import {
  GuardrailLogAgentSchema,
  OpenAppaYellSchema,
} from "@/types/openappa-yell";

const JSONL_ROW_CAP = 10_000;
const ExportFormatSchema = z.enum(["json", "jsonl"]);

const QuerySchema = z
  .object({
    externalName: z.string().min(1).optional(),
    role: ExternalConsultRoleSchema.optional(),
    outcome: ExternalConsultOutcomeSchema.optional(),
    from: z.iso
      .datetime()
      .optional()
      .describe("Recorded on or after this time (ISO 8601)"),
    to: z.iso
      .datetime()
      .optional()
      .describe("Recorded on or before this time (ISO 8601)"),
    root: z.string().min(1).optional(),
    sessionId: z.string().min(1).optional(),
    llmSessionId: z
      .string()
      .min(1)
      .optional()
      .describe(
        "An LLM session ID, as on the LLM logs page: consults from every trajectory of that session, sub-agents included",
      ),
    search: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "Case-insensitive substring of the external's name or the session ID",
      ),
    format: ExportFormatSchema.default("json").describe(
      `\`jsonl\` streams up to ${JSONL_ROW_CAP} rows as application/x-ndjson, one consult per line, ignoring \`limit\``,
    ),
  })
  .merge(CursorQuerySchema);

const EventsQuerySchema = z
  .object({
    agentId: z
      .uuid()
      .optional()
      .describe(
        "Only consults whose request came through this agent, and yells it raised",
      ),
    userId: z
      .string()
      .min(1)
      .optional()
      .describe(
        "Only yells raised in this user's sessions; leaves consults out",
      ),
    type: z
      .enum(["all", "consult", "yell"])
      .default("all")
      .describe("Which records: consults, yells, or both in one timeline"),
    search: z
      .string()
      .min(1)
      .max(200)
      .optional()
      .describe(
        "Case-insensitive substring of a consult's external name or session ID, or of a yell's report",
      ),
    from: z.iso
      .datetime()
      .optional()
      .describe("Recorded on or after this time (ISO 8601)"),
    to: z.iso
      .datetime()
      .optional()
      .describe("Recorded on or before this time (ISO 8601)"),
    outcome: ExternalConsultOutcomeSchema.optional().describe(
      "Only consults with this outcome; leaves yells out",
    ),
    externalName: z
      .string()
      .min(1)
      .optional()
      .describe("Only consults of this external; leaves yells out"),
    yellStatus: z
      .enum(["all", "unresolved", "resolved"])
      .default("all")
      .describe("Only yells in this state; leaves consults out unless `all`"),
  })
  .merge(CursorQuerySchema);

const GuardrailEventSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("consult"),
    consult: ExternalConsultSchema,
    agent: GuardrailLogAgentSchema.nullable().describe(
      "The agent the consult's request came through, when one was recorded and still exists",
    ),
  }),
  z.object({ type: z.literal("yell"), yell: OpenAppaYellSchema }),
]);

const routes: FastifyPluginAsyncZod = async (app) => {
  app.get(
    "/api/openappa/guardrail-events",
    {
      schema: {
        operationId: RouteId.GetOpenappaGuardrailEvents,
        description:
          "What Guardrails recorded in the active organization, newest first: its consults of external services and the yells agents raised, in one timeline. `guardrailsLog:read` returns the consults and yells of the caller's own sessions; `guardrailsLog:admin` returns every one in the organization. A consult is served as the consults export serves it.",
        tags: ["OpenAPPA"],
        querystring: EventsQuerySchema,
        response: constructResponseSchema(
          createCursorPaginatedResponseSchema(GuardrailEventSchema),
        ),
      },
    },
    async ({ query, user, organizationId }, reply) => {
      const { limit, cursor, from, to, ...rest } = query;
      const page = await listGuardrailEvents({
        organizationId,
        userId: user.id,
        query: {
          ...rest,
          from: from ? new Date(from) : undefined,
          to: to ? new Date(to) : undefined,
        },
        limit,
        cursor,
      });
      return reply.send({
        data: page.data.map((event) =>
          event.type === "consult"
            ? { ...event, consult: toExport(event.consult) }
            : event,
        ),
        pagination: page.pagination,
      });
    },
  );
  app.get(
    "/api/openappa/external-consult-sources",
    {
      schema: {
        operationId: RouteId.GetOpenappaExternalConsultSources,
        description:
          "The externals Guardrails consulted in the active organization, by name, each with the role and backend it was asked in: the choices of the Guardrails log's source filter. `guardrailsLog:read` returns those of the caller's own sessions; `guardrailsLog:admin` those of every session.",
        tags: ["OpenAPPA"],
        response: constructResponseSchema(
          z.object({ data: z.array(ExternalConsultSourceSchema) }),
        ),
      },
    },
    async ({ user, organizationId }, reply) => {
      const access = await externalConsultAccess({
        userId: user.id,
        organizationId,
      });
      return reply.send({
        data: await listExternalConsultSources({ organizationId, access }),
      });
    },
  );
  app.get(
    "/api/openappa/external-consults",
    {
      schema: {
        operationId: RouteId.GetOpenappaExternalConsults,
        description:
          "Export the external consults Guardrails recorded in the active organization, newest first. `guardrailsLog:read` returns the consults of the caller's own sessions. `guardrailsLog:admin` returns every consult in the organization. An audience source's consult names people, so its `request`, `answer`, `rawResponse` and `diagnostics` are null for a caller without `member:read`. Byte fields are base64.",
        tags: ["OpenAPPA"],
        querystring: QuerySchema,
        response: constructResponseSchema(
          createCursorPaginatedResponseSchema(ExternalConsultSchema),
        ),
      },
    },
    async ({ query, user, organizationId }, reply) => {
      const { format, limit, cursor, from, to, ...rest } = query;
      const access = await externalConsultAccess({
        userId: user.id,
        organizationId,
      });
      const consultQuery = {
        ...rest,
        from: from ? new Date(from) : undefined,
        to: to ? new Date(to) : undefined,
      };
      switch (format) {
        case "json": {
          const page = await listExternalConsults({
            organizationId,
            access,
            query: consultQuery,
            limit,
            cursor,
          });
          return reply.send({
            data: page.data.map(toExport),
            pagination: page.pagination,
          });
        }
        case "jsonl": {
          const rows = exportExternalConsults({
            organizationId,
            access,
            query: consultQuery,
            max: JSONL_ROW_CAP,
            cursor,
          });
          // Fastify pipes a stream as is; the JSON response schema cannot
          // describe one, so the cast only steps past the schema's type.
          return reply
            .type("application/x-ndjson")
            .send(Readable.from(jsonLines(rows)) as never);
        }
      }
    },
  );
  app.get(
    "/api/openappa/external-consults/:id",
    {
      schema: {
        operationId: RouteId.GetOpenappaExternalConsult,
        description:
          "One external consult Guardrails recorded, with where it happened: `llmSessionId` is the LLM session it belongs to and `mcpToolCallId` the logged tool call it was raised for, each null when not logged. Access is as for the list.",
        tags: ["OpenAPPA"],
        params: z.object({ id: z.string().min(1) }),
        response: constructResponseSchema(
          z.object({
            consult: ExternalConsultSchema,
            llmSessionId: z.string().nullable(),
            mcpToolCallId: z.string().nullable(),
          }),
        ),
      },
    },
    async ({ params, user, organizationId }, reply) => {
      const access = await externalConsultAccess({
        userId: user.id,
        organizationId,
      });
      const found = await findExternalConsult({
        organizationId,
        access,
        id: params.id,
      });
      if (!found) throw new ApiError(404, "Consult not found");
      return reply.send({ ...found, consult: toExport(found.consult) });
    },
  );
};
export default routes;

// === Internal ===

/** A stored consult as the export serves it: byte columns as base64. */
function toExport(row: ExternalConsult): ExternalConsultExport {
  return {
    ...row,
    rawResponse: base64(row.rawResponse),
    diagnostics: base64(row.diagnostics),
  };
}

// Drivers hand bytea back as a Buffer or a bare Uint8Array.
function base64(bytes: Uint8Array | null): string | null {
  return bytes ? Buffer.from(bytes).toString("base64") : null;
}

async function* jsonLines(
  rows: AsyncIterable<ExternalConsult>,
): AsyncGenerator<string> {
  for await (const row of rows) yield `${JSON.stringify(toExport(row))}\n`;
}
