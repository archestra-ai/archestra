import { sql } from "drizzle-orm";
import db from "@/database";
import {
  A2AContextModel,
  A2ATaskModel,
  AgentRunModel,
  AgentWorkspaceModel,
} from "@/models";
import { describe, expect, test, vi } from "@/test";
import type { AgentRunStartedVia } from "@/types";

test("runtime reconciliation owns stale workloads and recovers an ended run with an unsettled task", async ({
  makeOrganization,
  makeUser,
  makeAgent,
}) => {
  const organization = await makeOrganization();
  const owner = await makeUser();
  const agent = await makeAgent({ organizationId: organization.id });
  const context = await A2AContextModel.create({
    actorKind: "user",
    actorId: owner.id,
  });
  const tasks = [];
  for (const ended of [false, true]) {
    const task = await A2ATaskModel.create({
      contextId: context.id,
      agentId: agent.id,
      state: "TASK_STATE_WORKING",
      lastHeartbeatAt: new Date(Date.now() - 3600_000),
    });
    const run = await AgentRunModel.create({
      organizationId: organization.id,
      taskId: task.id,
      agentId: agent.id,
      actorKind: "user",
      actorId: owner.id,
      actorUserId: owner.id,
      workloadName: `runtime-recovery-${task.id}`,
      backend: "kubernetes",
      runtimeScope: "test",
    });
    if (ended)
      await AgentRunModel.close({
        id: run.id,
        logs: "Completed runtime output",
      });
    tasks.push(task);
  }
  expect(
    await A2ATaskModel.reapStaleRunning({
      staleMs: 600_000,
      statusReason: "orphaned server",
      buildEventPayload: (task) => ({
        statusUpdate: {
          taskId: task.id,
          contextId: task.contextId,
          status: { state: "TASK_STATE_FAILED" },
        },
      }),
    }),
  ).toBe(0);
  for (const task of tasks) {
    expect((await A2ATaskModel.findById(task.id))?.state).toBe(
      "TASK_STATE_WORKING",
    );
  }
  expect((await AgentRunModel.listOpen()).map((run) => run.taskId)).toEqual(
    expect.arrayContaining(tasks.map((task) => task.id)),
  );
  await A2ATaskModel.updateState(tasks[1].id, "TASK_STATE_COMPLETED");
  expect(
    (await AgentRunModel.listOpen()).map((run) => run.taskId),
  ).not.toContain(tasks[1].id);
});

test("context continuation chooses the latest run without crossing owner or Agent boundaries", async ({
  makeOrganization,
  makeUser,
  makeAgent,
}) => {
  const org = await makeOrganization();
  const owner = await makeUser();
  const other = await makeUser();
  const agent = await makeAgent({ organizationId: org.id });
  const otherAgent = await makeAgent({ organizationId: org.id });
  const context = await A2AContextModel.create({
    actorKind: "user",
    actorId: owner.id,
  });
  const runs = [];
  for (const [index, actorId, agentId] of [
    [0, owner.id, agent.id],
    [1, owner.id, agent.id],
    [2, other.id, agent.id],
    [3, owner.id, otherAgent.id],
  ] as const) {
    const task = await A2ATaskModel.createForRun({
      contextId: context.id,
      agentId,
    });
    runs.push(
      await AgentRunModel.create({
        organizationId: org.id,
        taskId: task.id,
        agentId,
        actorKind: "user",
        actorId,
        actorUserId: actorId,
        workloadName: `workspace-${task.id}`,
        backend: "kubernetes",
        runtimeScope: "test",
        id: `00000000-0000-4000-8000-${String(index + 1).padStart(12, "0")}`,
      }),
    );
    // Drizzle collapses this all-null nested left join to null. A run whose
    // workspace was never created must fall back instead of throwing.
    expect(
      await AgentRunModel.findLatestInContext({
        contextId: context.id,
        agentId,
        organizationId: org.id,
        actorKind: "user",
        actorId,
      }),
    ).toBeNull();
    await AgentWorkspaceModel.create({
      organizationId: org.id,
      agentId,
      actorKind: "user",
      actorId,
      backend: "kubernetes",
      runtimeScope: "test",
      workloadName: `workspace-${task.id}`,
      state: "idle",
      lastTaskId: task.id,
      expiresAt: new Date(Date.now() + 3600_000),
    });
  }
  const lookup = {
    contextId: context.id,
    agentId: agent.id,
    organizationId: org.id,
    actorKind: "user" as const,
    actorId: owner.id,
  };
  expect((await AgentRunModel.findLatestInContext(lookup))?.id).toBe(
    runs[1].id,
  );
  expect(
    await AgentRunModel.findLatestInContext({
      ...lookup,
      organizationId: crypto.randomUUID(),
    }),
  ).toBeNull();
  expect(
    await AgentRunModel.findLatestInContext({
      ...lookup,
      contextId: crypto.randomUUID(),
    }),
  ).toBeNull();
  const latest = await AgentWorkspaceModel.findByWorkloadName(
    runs[1].workloadName,
  );
  if (!latest) throw new Error("Expected retained workspace");
  vi.useFakeTimers({ toFake: ["Date"] });
  try {
    vi.setSystemTime(new Date(latest.expiresAt.getTime() + 1));
    expect(await AgentRunModel.findLatestInContext(lookup)).toBeNull();
  } finally {
    vi.useRealTimers();
  }
  await AgentWorkspaceModel.transition({
    id: latest.id,
    from: "idle",
    to: "deleted",
  });
  // The older retained workspace must not be resurrected as a fallback.
  expect(await AgentRunModel.findLatestInContext(lookup)).toBeNull();
});

describe("AgentRunModel completion notifications", () => {
  test("only one concurrent watcher can claim an execution's completion", async ({
    makeAgent,
    makeOrganization,
    makeUser,
  }) => {
    const organization = await makeOrganization();
    const user = await makeUser();
    const agent = await makeAgent({ organizationId: organization.id });
    const context = await A2AContextModel.create({
      actorKind: "user",
      actorId: user.id,
    });
    const task = await A2ATaskModel.createForRun({
      contextId: context.id,
      agentId: agent.id,
    });
    const run = await AgentRunModel.create({
      organizationId: organization.id,
      taskId: task.id,
      agentId: agent.id,
      actorKind: "user",
      actorId: user.id,
      actorUserId: user.id,
      workloadName: `runner-${task.id}`,
      backend: "kubernetes",
      runtimeScope: "archestra-dev",
      completionTarget: {
        type: "chatops",
        bindingId: crypto.randomUUID(),
        threadId: "thread-1",
      },
    });
    await A2ATaskModel.transitionStateWithEvent({
      id: task.id,
      to: "TASK_STATE_COMPLETED",
      allowedFrom: ["TASK_STATE_SUBMITTED"],
      eventPayload: {
        statusUpdate: {
          taskId: task.id,
          contextId: context.id,
          status: { state: "TASK_STATE_COMPLETED" },
          final: true,
        },
      },
    });
    await AgentRunModel.close({ id: run.id });

    expect(await AgentRunModel.listPendingCompletionNotifications()).toEqual([
      expect.objectContaining({ id: run.id }),
    ]);

    const claims = await Promise.all([
      AgentRunModel.claimCompletionNotification(task.id),
      AgentRunModel.claimCompletionNotification(task.id),
    ]);

    expect(claims.filter(Boolean)).toHaveLength(1);
    expect(
      (await AgentRunModel.findByTaskId(task.id))
        ?.completionNotificationClaimedAt,
    ).toEqual(expect.any(Date));

    await AgentRunModel.releaseCompletionNotification(run.id);
    expect(
      await AgentRunModel.claimCompletionNotification(task.id),
    ).not.toBeNull();

    await AgentRunModel.markCompletionNotified(run.id);
    await AgentRunModel.releaseCompletionNotification(run.id);
    expect(await AgentRunModel.claimCompletionNotification(task.id)).toBeNull();
    expect(await AgentRunModel.listPendingCompletionNotifications()).toEqual(
      [],
    );
  });
});

test("continuations keep one owner session and ordered history without exposing it to another user", async ({
  makeOrganization,
  makeUser,
  makeAgent,
}) => {
  const org = await makeOrganization();
  const owner = await makeUser();
  const other = await makeUser();
  const agent = await makeAgent({ organizationId: org.id });
  const context = await A2AContextModel.create({
    actorKind: "user",
    actorId: owner.id,
  });
  const first = await A2ATaskModel.createForRun({
    contextId: context.id,
    agentId: agent.id,
  });
  const workloadName = `session-${first.id}`;
  const common = {
    organizationId: org.id,
    agentId: agent.id,
    actorKind: "user" as const,
    actorId: owner.id,
    actorUserId: owner.id,
    workloadName,
    backend: "kubernetes" as const,
    runtimeScope: "test",
  };
  const firstRun = await AgentRunModel.create({ ...common, taskId: first.id });
  await AgentRunModel.close({ id: firstRun.id, logs: "first turn" });
  const workspace = await AgentWorkspaceModel.create({
    ...common,
    id: first.id,
    state: "idle",
    lastTaskId: first.id,
    expiresAt: new Date(Date.now() + 3600_000),
  });
  expect(
    (await AgentRunModel.listRetainedForCredentialRefresh()).map(
      (run) => run.id,
    ),
  ).toEqual([firstRun.id]);
  const second = await A2ATaskModel.createForRun({
    contextId: context.id,
    agentId: agent.id,
  });
  const secondRun = await AgentRunModel.create({
    ...common,
    taskId: second.id,
  });
  expect(
    await AgentWorkspaceModel.claim({
      id: workspace.id,
      organizationId: org.id,
      actorKind: "user",
      actorId: owner.id,
      agentId: agent.id,
      taskId: second.id,
    }),
  ).not.toBeNull();
  expect(await AgentRunModel.listRetainedForCredentialRefresh()).toEqual([]);
  const lookup = { actorUserId: owner.id, organizationId: org.id };
  for (const taskId of [first.id, second.id, workspace.id]) {
    expect(
      await AgentRunModel.findCurrentSessionForActor({ ...lookup, taskId }),
    ).toMatchObject({
      taskId: second.id,
      sessionId: first.id,
    });
    expect(
      await AgentRunModel.findCurrentSessionForActor({
        ...lookup,
        taskId,
        actorUserId: other.id,
      }),
    ).toBeNull();
  }
  // The batch lookup answers each id as the single one does.
  const standalone = await A2ATaskModel.createForRun({
    contextId: context.id,
    agentId: agent.id,
  });
  await AgentRunModel.create({
    ...common,
    workloadName: `standalone-${standalone.id}`,
    taskId: standalone.id,
  });
  const unknown = crypto.randomUUID();
  const batch = await AgentRunModel.findCurrentSessionsForActor({
    ...lookup,
    taskIds: [first.id, second.id, workspace.id, standalone.id, unknown],
  });
  expect(
    Object.fromEntries(
      [...batch].map(([id, run]) => [id, [run.taskId, run.sessionId]]),
    ),
  ).toEqual({
    [first.id]: [second.id, first.id],
    [second.id]: [second.id, first.id],
    [workspace.id]: [second.id, first.id],
    [standalone.id]: [standalone.id, standalone.id],
  });
  expect(
    (
      await AgentRunModel.findCurrentSessionsForActor({
        ...lookup,
        actorUserId: other.id,
        taskIds: [first.id, second.id, workspace.id, standalone.id],
      })
    ).size,
  ).toBe(0);
  const listed = await AgentRunModel.listForActor({
    ...lookup,
    pagination: { limit: 10, offset: 0 },
  });
  expect(listed.data.map((run) => run.taskId)).toEqual([
    standalone.id,
    second.id,
  ]);
  const history = await AgentRunModel.listPreviousTurns({ run: secondRun });
  expect(history.map((run) => run.id)).toEqual([firstRun.id]);
  expect(
    await AgentRunModel.listPreviousTurns({
      run: secondRun,
      afterId: firstRun.id,
    }),
  ).toEqual([]);
  // Explicit per-turn sharing must still resolve the requested record.
  expect(
    await AgentRunModel.findSessionByTaskId({
      taskId: first.id,
      organizationId: org.id,
    }),
  ).toMatchObject({ taskId: first.id });
});

test("deleting a session removes every turn in one statement, or none of them", async ({
  makeOrganization,
  makeUser,
  makeAgent,
}) => {
  const org = await makeOrganization();
  const owner = await makeUser();
  const agent = await makeAgent({ organizationId: org.id });
  const context = await A2AContextModel.create({
    actorKind: "user",
    actorId: owner.id,
  });
  const turns = [];
  for (let turn = 0; turn < 2; turn++) {
    turns.push(
      await A2ATaskModel.createForRun({
        contextId: context.id,
        agentId: agent.id,
      }),
    );
  }
  const [first, current] = turns;
  const common = {
    organizationId: org.id,
    agentId: agent.id,
    actorKind: "user" as const,
    actorId: owner.id,
    actorUserId: owner.id,
    workloadName: `session-${first.id}`,
    backend: "kubernetes" as const,
    runtimeScope: "test",
  };
  await AgentRunModel.create({ ...common, taskId: first.id });
  const session = await AgentRunModel.create({
    ...common,
    taskId: current.id,
  });

  // The current turn's delete fails after the earlier turn's has run.
  await db.execute(sql`
    CREATE FUNCTION refuse_current_turn_delete() RETURNS trigger
    LANGUAGE plpgsql AS $$ BEGIN RAISE EXCEPTION 'refused'; END $$
  `);
  await db.execute(
    sql.raw(`
      CREATE TRIGGER refuse_current_turn_delete BEFORE DELETE ON a2a_task
      FOR EACH ROW WHEN (OLD.id = '${current.id}')
      EXECUTE FUNCTION refuse_current_turn_delete()
    `),
  );
  try {
    await expect(AgentRunModel.deleteSession(session)).rejects.toThrow();
    expect(await A2ATaskModel.findById(first.id)).not.toBeNull();
    expect(await A2ATaskModel.findById(current.id)).not.toBeNull();
  } finally {
    await db.execute(sql`DROP TRIGGER refuse_current_turn_delete ON a2a_task`);
    await db.execute(sql`DROP FUNCTION refuse_current_turn_delete()`);
  }

  // A retry then removes both turns and their runs.
  await AgentRunModel.deleteSession(session);
  expect(await A2ATaskModel.findById(first.id)).toBeNull();
  expect(await A2ATaskModel.findById(current.id)).toBeNull();
  expect(await AgentRunModel.findByTaskId(current.id)).toBeNull();
});

test("countFailedTurns counts a workspace's turns that failed with the given codes in the window", async ({
  makeOrganization,
  makeUser,
  makeAgent,
}) => {
  const organization = await makeOrganization();
  const owner = await makeUser();
  const agent = await makeAgent({ organizationId: organization.id });
  const context = await A2AContextModel.create({
    actorKind: "user",
    actorId: owner.id,
  });
  const workloadName = `auto-continue-${context.id}`;
  const turn = async (params: {
    code: string | null;
    workload?: string;
    startedAt?: Date;
  }) => {
    const task = await A2ATaskModel.create({
      contextId: context.id,
      agentId: agent.id,
      state: "TASK_STATE_FAILED",
    });
    if (params.code)
      await db.execute(
        sql`update a2a_task set failure = ${JSON.stringify({ code: params.code, retriable: true })}::jsonb where id = ${task.id}`,
      );
    const run = await AgentRunModel.create({
      organizationId: organization.id,
      taskId: task.id,
      agentId: agent.id,
      actorKind: "user",
      actorId: owner.id,
      actorUserId: owner.id,
      workloadName: params.workload ?? workloadName,
      backend: "kubernetes",
      runtimeScope: "test",
    });
    if (params.startedAt)
      await db.execute(
        sql`update agent_runs set started_at = ${params.startedAt.toISOString()}::timestamp where id = ${run.id}`,
      );
  };
  await turn({ code: "turn.interrupted" });
  await turn({ code: "pod.evicted" });
  await turn({ code: "turn.exit_status" });
  await turn({ code: null });
  await turn({ code: "turn.interrupted", workload: `${workloadName}-other` });
  await turn({
    code: "turn.interrupted",
    startedAt: new Date(Date.now() - 2 * 3600_000),
  });

  expect(
    await AgentRunModel.countFailedTurns({
      workloadName,
      codes: ["turn.interrupted", "pod.evicted"],
      since: new Date(Date.now() - 3600_000),
    }),
  ).toBe(2);
});

test("the run list names, for every turn of a session, the Agent run that started it and what its start recorded", async ({
  makeOrganization,
  makeUser,
  makeAgent,
}) => {
  const organization = await makeOrganization();
  const owner = await makeUser({ name: "Sam Chen" });
  const caller = await makeAgent({
    organizationId: organization.id,
    name: "Issue Triage",
  });
  const callee = await makeAgent({ organizationId: organization.id });
  const context = await A2AContextModel.create({
    actorKind: "user",
    actorId: owner.id,
  });
  const startTurn = async (params: {
    agentId: string;
    workloadName: string;
    title: string;
    originLlmSessionId?: string;
    startedVia?: AgentRunStartedVia;
  }) => {
    const task = await A2ATaskModel.create({
      contextId: context.id,
      agentId: params.agentId,
      state: "TASK_STATE_WORKING",
    });
    await AgentRunModel.create({
      organizationId: organization.id,
      taskId: task.id,
      agentId: params.agentId,
      actorKind: "user",
      actorId: owner.id,
      actorUserId: owner.id,
      workloadName: params.workloadName,
      backend: "kubernetes",
      runtimeScope: "test",
      title: params.title,
      originLlmSessionId: params.originLlmSessionId,
      startedVia: params.startedVia,
    });
    return task.id;
  };
  const workflow: AgentRunStartedVia = {
    kind: "githubWorkflow",
    workflowRef: "acme/app/.github/workflows/triage.yml@refs/heads/main",
  };

  const callerRunId = await startTurn({
    agentId: caller.id,
    workloadName: "agent-run-issue-triage-1",
    title: "Triage GitHub Issue #1",
  });
  const handedOff = await startTurn({
    agentId: callee.id,
    workloadName: "agent-run-fixer-1",
    title: "Fix #1",
    originLlmSessionId: "agent-run-issue-triage-1",
  });
  // A follow-up turn records neither; its session still has them.
  const handedOffFollowUp = await startTurn({
    agentId: callee.id,
    workloadName: "agent-run-fixer-1",
    title: "Fix #1",
  });
  const fromLaptop = await startTurn({
    agentId: callee.id,
    workloadName: "agent-run-fixer-2",
    title: "Fix #2",
    originLlmSessionId: "claude-code-laptop-session",
    startedVia: workflow,
  });
  const fromLaptopFollowUp = await startTurn({
    agentId: callee.id,
    workloadName: "agent-run-fixer-2",
    title: "Fix #2",
  });

  const rows = await AgentRunModel.listForAgent({
    agentId: callee.id,
    organizationId: organization.id,
  });
  const byTask = new Map(rows.map((row) => [row.taskId, row]));
  const triage = {
    agentId: caller.id,
    agentName: "Issue Triage",
    runId: callerRunId,
    runTitle: "Triage GitHub Issue #1",
    workloadName: "agent-run-issue-triage-1",
  };
  for (const turn of [handedOff, handedOffFollowUp]) {
    expect(byTask.get(turn)?.callerRun).toEqual(triage);
    expect(byTask.get(turn)?.startedVia).toBeNull();
  }
  // A session no Agent run owns is not an Agent caller.
  for (const turn of [fromLaptop, fromLaptopFollowUp]) {
    expect(byTask.get(turn)?.callerRun).toBeNull();
    expect(byTask.get(turn)?.startedVia).toEqual(workflow);
  }

  // One session read on its own, as the trace walks it.
  await expect(
    AgentRunModel.findSessionProvenance({
      organizationId: organization.id,
      workloadName: "agent-run-fixer-1",
    }),
  ).resolves.toEqual({
    agentId: callee.id,
    callerRun: triage,
    startedVia: null,
    account: { actorKind: "user", actorId: owner.id, name: "Sam Chen" },
  });
  await expect(
    AgentRunModel.findSessionProvenance({
      organizationId: organization.id,
      workloadName: "no-such-session",
    }),
  ).resolves.toBeNull();
});
