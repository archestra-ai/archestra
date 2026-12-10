import db, { schema } from "@/database";
import { openappaActor } from "@/openappa/actor";
import type { OpenAppaSession } from "@/types/openappa-session";

/**
 * Records what the runtime keeps for a child its parent was allowed to start
 * with `spawnArguments`: the parent's allowed spawn call, the child's session,
 * and the child's opening prompt bound to that spawn.
 */
export async function seedChildSpawn(params: {
  child: OpenAppaSession & { parent_id: string };
  spawnCallId: string;
  spawnArguments: Record<string, unknown>;
}): Promise<void> {
  const { child, spawnCallId } = params;
  const scope = {
    organizationId: child.organization_id,
    callerId: child.caller_id ?? null,
    root: openappaActor(child.parent_id),
  };
  await db.insert(schema.openappaSessionsTable).values({
    ...scope,
    actor: openappaActor(child.session_id),
    sessionId: child.session_id,
    parentId: child.parent_id,
    startDecision: { decision: "ack", protocol: 1 },
  });
  await db.insert(schema.openappaOperationsTable).values([
    {
      ...scope,
      sessionId: child.parent_id,
      operationId: `call:${spawnCallId}`,
      status: "complete",
      input: {
        semantic: {
          event: "tool_call",
          tool: "Agent",
          spawn: true,
          arguments: params.spawnArguments,
        },
      },
      decision: { decision: "allow_call" },
    },
    {
      ...scope,
      sessionId: child.session_id,
      operationId: "prompt:child-start",
      status: "complete",
      input: { semantic: { event: "prompt", spawn_call_id: spawnCallId } },
      decision: { decision: "ack" },
    },
  ]);
}
