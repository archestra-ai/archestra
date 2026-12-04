import { encodeCursor } from "@/database/utils/pagination";
import {
  externalConsultAccess,
  listExternalConsults,
} from "@/services/openappa-external-consults";
import { listOpenAppaYells } from "@/services/openappa-yells";
import type {
  ExternalConsult,
  ExternalConsultOutcome,
} from "@/types/openappa-external-consults";

type Yell = Awaited<ReturnType<typeof listOpenAppaYells>>["data"][number];

export type GuardrailEvent =
  | { type: "consult"; consult: ExternalConsult }
  | { type: "yell"; yell: Yell };

/**
 * One page of what Guardrails recorded for a viewer, newest first: its
 * consults of external services and the yells agents raised, in one timeline.
 * Both are read under `guardrailsLog:read`, which the route checks: the
 * viewer's own sessions, or every session with `guardrailsLog:admin`. The two
 * pages are merged on the position both lists share, the creation time and
 * then the id.
 */
export async function listGuardrailEvents(params: {
  organizationId: string;
  userId: string;
  query: {
    type: "all" | "consult" | "yell";
    search?: string;
    agentId?: string;
    userId?: string;
    from?: Date;
    to?: Date;
    /** The external a consult asked: yells ask none, so it leaves them out. */
    externalName?: string;
    /** A consult's outcome: yells have none, so it leaves them out. */
    outcome?: ExternalConsultOutcome;
    /** Whether a yell is resolved: consults are neither, so it leaves them out. */
    yellStatus: "all" | "unresolved" | "resolved";
  };
  limit: number;
  cursor?: string;
}): Promise<{
  data: GuardrailEvent[];
  pagination: { limit: number; nextCursor: string | null; hasNext: boolean };
}> {
  const { organizationId, userId, query, limit, cursor } = params;
  const wantConsults =
    query.type !== "yell" &&
    query.yellStatus === "all" &&
    !query.agentId &&
    !query.userId;
  const wantYells =
    query.type !== "consult" && !query.outcome && !query.externalName;

  const [consults, yells] = await Promise.all([
    wantConsults
      ? listExternalConsults({
          organizationId,
          access: await externalConsultAccess({ userId, organizationId }),
          query: {
            search: query.search,
            from: query.from,
            to: query.to,
            outcome: query.outcome,
            externalName: query.externalName,
          },
          limit,
          cursor,
        })
      : null,
    wantYells
      ? listOpenAppaYells({
          organizationId,
          userId,
          search: query.search,
          status: query.yellStatus,
          agentId: query.agentId,
          filterUserId: query.userId,
          from: query.from,
          to: query.to,
          limit,
          cursor,
        })
      : null,
  ]);

  // Each list holds its newest `limit` rows after the cursor, so the newest
  // `limit` of both together are among them.
  const merged = [
    ...(consults?.data ?? []).map((consult): GuardrailEvent => ({
      type: "consult",
      consult,
    })),
    ...(yells?.data ?? []).map((yell): GuardrailEvent => ({
      type: "yell",
      yell,
    })),
  ].sort((a, b) => {
    const [left, right] = [position(a), position(b)];
    return (
      right.time - left.time ||
      (right.id > left.id ? 1 : right.id < left.id ? -1 : 0)
    );
  });
  const data = merged.slice(0, limit);
  const hasNext =
    merged.length > limit ||
    consults?.pagination.hasNext === true ||
    yells?.pagination.hasNext === true;
  const last = data.at(-1);
  return {
    data,
    pagination: {
      limit,
      hasNext,
      nextCursor:
        hasNext && last
          ? encodeCursor({
              value: new Date(position(last).time).toISOString(),
              id: position(last).id,
            })
          : null,
    },
  };
}

function position(event: GuardrailEvent): { time: number; id: string } {
  const row = event.type === "consult" ? event.consult : event.yell;
  return { time: new Date(row.createdAt).getTime(), id: row.id };
}
