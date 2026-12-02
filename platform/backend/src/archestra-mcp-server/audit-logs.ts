import {
  TOOL_GET_AUDIT_LOG_SHORT_NAME,
  TOOL_LIST_AUDIT_LOGS_SHORT_NAME,
} from "@archestra/shared";
import { z } from "zod";
import {
  AuditLogFiltersSchema,
  getAuditLog,
  listAuditLogs,
} from "@/services/audit-log";
import type { AuditLogWithImpersonator } from "@/types";
import {
  defineArchestraTool,
  defineArchestraTools,
  errorResult,
  structuredSuccessResult,
} from "./helpers";
import { callService, NO_CALLER_MESSAGE, toolCaller } from "./service-call";

// === Constants ===

const filters = AuditLogFiltersSchema.shape;

const ListAuditLogsToolArgsSchema = z
  .object({
    start_date: filters.startDate,
    end_date: filters.endDate,
    actor_id: filters.actorId,
    action: filters.action,
    outcome: filters.outcome,
    actor_type: filters.actorType,
    resource_type: filters.resourceType,
    resource_id: filters.resourceId,
    limit: z.number().int().min(1).max(100).default(20),
    cursor: z
      .string()
      .optional()
      .describe(
        "The nextCursor of the previous page. Leave out for the newest events.",
      ),
  })
  .strict();

const AuditEventSummarySchema = z.object({
  id: z.string(),
  createdAt: z.string().describe("ISO timestamp of the event."),
  action: z.string().describe("What happened, for example agent.created."),
  outcome: z.string(),
  actorType: z.string(),
  actorId: z.string().nullable(),
  actorName: z.string().nullable(),
  actorEmail: z.string().nullable(),
  impersonatedByEmail: z.string().nullable(),
  resourceType: z.string().nullable(),
  resourceId: z.string().nullable(),
});

const AuditEventSchema = AuditEventSummarySchema.extend({
  before: z
    .unknown()
    .describe("The resource before the change, with secrets removed."),
  after: z
    .unknown()
    .describe("The resource after the change, with secrets removed."),
});

// === Exports ===

const registry = defineArchestraTools([
  defineArchestraTool({
    shortName: TOOL_LIST_AUDIT_LOGS_SHORT_NAME,
    title: "List Audit Logs",
    description: `List audit log events, newest first: who changed what, and whether it succeeded. Filter by time, actor, action or resource. With auditLog:read you see your own actions; auditLog:admin shows the whole organization. Each event is a summary; ${TOOL_GET_AUDIT_LOG_SHORT_NAME} returns the before and after of one.`,
    schema: ListAuditLogsToolArgsSchema,
    outputSchema: z.object({
      events: z.array(AuditEventSummarySchema),
      nextCursor: z
        .string()
        .nullable()
        .describe("Pass as cursor for the next page. Null on the last page."),
    }),
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("listing audit logs", async () => {
        const result = await listAuditLogs({
          caller,
          limit: args.limit,
          cursor: args.cursor,
          startDate: args.start_date,
          endDate: args.end_date,
          actorId: args.actor_id,
          action: args.action,
          outcome: args.outcome,
          actorType: args.actor_type,
          resourceType: args.resource_type,
          resourceId: args.resource_id,
        });
        return structuredSuccessResult({
          events: result.data.map(summarize),
          nextCursor: result.pagination.nextCursor,
        });
      });
    },
  }),
  defineArchestraTool({
    shortName: TOOL_GET_AUDIT_LOG_SHORT_NAME,
    title: "Get Audit Log",
    description:
      "Read one audit log event by ID, with the resource before and after the change. An event somebody else caused reads as not found unless you hold auditLog:admin.",
    schema: z.object({ id: z.string().uuid() }).strict(),
    outputSchema: AuditEventSchema,
    async handler({ args, context }) {
      const caller = toolCaller(context);
      if (!caller) return errorResult(NO_CALLER_MESSAGE);
      return callService("reading the audit log event", async () => {
        const event = await getAuditLog({ caller, id: args.id });
        return structuredSuccessResult({
          ...summarize(event),
          before: withoutSecretReferences(event.before ?? null),
          after: withoutSecretReferences(event.after ?? null),
        });
      });
    },
  }),
] as const);

export const toolEntries = registry.toolEntries;
export const tools = registry.tools;

// === Internal helpers ===

/**
 * Keys in stored snapshots that name a secret: a tool never returns a secret
 * id. The audit log page shows them; the tool drops them at any depth.
 */
const SECRET_REFERENCE_KEYS = new Set([
  "credentialReferences",
  "runtimeCredentialRevision",
]);

function withoutSecretReferences<T>(value: T): T {
  if (Array.isArray(value)) {
    return value.map((item) => withoutSecretReferences(item)) as T;
  }
  if (value === null || typeof value !== "object") return value;
  return Object.fromEntries(
    Object.entries(value)
      .filter(
        ([key]) => !SECRET_REFERENCE_KEYS.has(key) && !/secretids?$/i.test(key),
      )
      .map(([key, item]) => [key, withoutSecretReferences(item)]),
  ) as T;
}

function summarize(event: AuditLogWithImpersonator) {
  return {
    id: event.id,
    createdAt: new Date(event.createdAt).toISOString(),
    action: event.action,
    outcome: event.outcome,
    actorType: event.actorType,
    actorId: event.actorId,
    actorName: event.actorName,
    actorEmail: event.actorEmail,
    impersonatedByEmail: event.impersonatedByEmail,
    resourceType: event.resourceType,
    resourceId: event.resourceId,
  };
}
