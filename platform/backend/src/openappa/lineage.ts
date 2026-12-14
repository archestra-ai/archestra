import { OpenAppaSessionModel } from "@/models";

/** Where a traced history places the acting session, in scoped session ids. */
export type SessionLineage = {
  /** The session the acting one forks. A session's stored origin never changes. */
  forkOf?: string;
  /**
   * Traced sessions outside the acting session's fork line. Their current
   * labels join the acting root; one that never started joins at the floor.
   */
  imports: string[];
};

/** Distinct values, each at its last occurrence, so the newest comes last. */
export function newestLast<T>(values: readonly T[]): T[] {
  return [...new Set([...values].reverse())].reverse();
}

/**
 * Places incoming conversation history. `traced` names the sessions whose
 * receipts or stamps the history carries, the newest last.
 *
 * The head is the started traced session with the most traced ancestors; a
 * tie goes to the newest. A new session forks the head. Every traced session
 * outside the acting session's line is imported rather than refused: history
 * coordinates are written by the client, so they locate records and narrow the
 * session, but never stop it.
 */
export async function sessionLineage(params: {
  organizationId: string;
  sessionId: string;
  traced: readonly string[];
  scope: (sessionId: string) => string;
}): Promise<SessionLineage> {
  const self = params.scope(params.sessionId);
  const traced = [...new Set(params.traced.map(params.scope))];
  const [started, lines, existing] = await Promise.all([
    OpenAppaSessionModel.startedSessionIds({
      organizationId: params.organizationId,
      sessionIds: traced,
    }),
    OpenAppaSessionModel.forkLines({
      organizationId: params.organizationId,
      sessionIds: [...traced, self],
    }),
    OpenAppaSessionModel.find({
      organizationId: params.organizationId,
      sessionId: self,
    }),
  ]);
  const ancestors = (session: string) => lines.get(session) ?? [];
  const depth = (session: string) =>
    ancestors(session).filter((ancestor) => traced.includes(ancestor)).length;
  const head = traced
    .filter((session) => started.has(session))
    .reduce<string | undefined>(
      (best, session) =>
        best === undefined || depth(session) >= depth(best) ? session : best,
      undefined,
    );
  const forkOf =
    head === self ? undefined : existing ? existing.forkedFrom : head;
  // An existing session keeps the line it opened with; a new one takes the head's.
  const line = existing
    ? [self, ...ancestors(self)]
    : head
      ? [self, head, ...ancestors(head)]
      : [self];
  return {
    forkOf: forkOf ?? undefined,
    imports: traced.filter((session) => !line.includes(session)),
  };
}
