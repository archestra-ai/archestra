import { z } from "zod";
import {
  serviceAccountEmail,
  serviceAccountIdFromUserId,
} from "@/auth/service-account-user-id";
import { userHasPermission } from "@/auth/utils";
import AuditLogModel from "@/models/audit-log";
import {
  ApiError,
  AuditActorTypeSchema,
  AuditEventNameSchema,
  AuditOutcomeSchema,
} from "@/types";

/**
 * Audit log reads, for the REST routes and the built-in tools alike.
 * `auditLog:read` shows a caller their own actions; `auditLog:admin` lifts
 * the view to the whole organization. That rule lives here.
 */

export const AuditLogFiltersSchema = z.object({
  startDate: z
    .string()
    .datetime()
    .optional()
    .describe("Filter events on or after this date (ISO 8601)"),
  endDate: z
    .string()
    .datetime()
    .optional()
    .describe("Filter events on or before this date (ISO 8601)"),
  actorId: z.string().optional().describe("Filter by actor ID"),
  action: AuditEventNameSchema.optional().describe(
    "Filter by action type (dotted name, e.g. agent.created)",
  ),
  outcome: AuditOutcomeSchema.optional().describe(
    "Filter by outcome (success, failure, or denied)",
  ),
  actorType: AuditActorTypeSchema.optional().describe(
    "Filter by actor type (user, api_key, sso, or system)",
  ),
  resourceType: z
    .string()
    .optional()
    .describe(
      "Filter by resource type (e.g. agent, role); a comma-separated list matches any of them",
    ),
  resourceId: z
    .string()
    .optional()
    .describe("Filter by resource ID (e.g. a specific agent's ID)"),
});

type AuditLogCaller = { userId: string; organizationId: string };

export async function listAuditLogs(
  params: z.infer<typeof AuditLogFiltersSchema> & {
    caller: AuditLogCaller;
    limit: number;
    cursor?: string;
  },
) {
  const { caller, startDate, endDate, actorId, ...filters } = params;
  return AuditLogModel.findCursorPaginated({
    ...filters,
    organizationId: caller.organizationId,
    startDate: startDate ? new Date(startDate) : undefined,
    endDate: endDate ? new Date(endDate) : undefined,
    actorId: (await canSeeEveryActor(caller)) ? actorId : caller.userId,
  });
}

export async function getAuditLog(params: {
  caller: AuditLogCaller;
  id: string;
}) {
  const { caller } = params;
  const auditLog = await AuditLogModel.findById(
    params.id,
    caller.organizationId,
  );
  if (!auditLog) {
    throw new ApiError(404, "Audit log event not found");
  }

  // Own-actions view: an event someone else caused does not exist for this
  // caller. 404, not 403, so existence is not disclosed.
  const serviceAccountId = serviceAccountIdFromUserId(caller.userId);
  const belongsToCaller = serviceAccountId
    ? auditLog.actorType === "service_account" &&
      auditLog.actorEmail === serviceAccountEmail(serviceAccountId)
    : auditLog.actorId === caller.userId;
  if (!belongsToCaller && !(await canSeeEveryActor(caller))) {
    throw new ApiError(404, "Audit log not found");
  }
  return auditLog;
}

/** Whether the caller holds `auditLog:admin`, which shows every actor's events. */
export function canSeeEveryActor(caller: AuditLogCaller): Promise<boolean> {
  return userHasPermission(
    caller.userId,
    caller.organizationId,
    "auditLog",
    "admin",
  );
}
