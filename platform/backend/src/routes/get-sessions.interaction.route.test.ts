import { A2AContextModel, A2ATaskModel } from "@/models";
import { beforeEach, describe, expect, test } from "@/test";
import { useRouteTestApp } from "@/test/route-test-app";
import interactionRoutes from "./interaction";

describe("GET /api/llm-proxy-logs/sessions", () => {
  const ctx = useRouteTestApp(interactionRoutes);
  let agentId: string;

  beforeEach(async ({ makeAgent, makeMember }) => {
    await makeMember(ctx.user.id, ctx.organizationId, { role: "member" });
    agentId = (await makeAgent({ organizationId: ctx.organizationId })).id;
  });

  const list = async (query: Record<string, string>) => {
    const response = await ctx.app.inject({
      method: "GET",
      url: `/api/llm-proxy-logs/sessions?${new URLSearchParams(query)}`,
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json().data as Array<Record<string, unknown>>;
  };

  const makeContextTask = async (actorId: string) => {
    const context = await A2AContextModel.create({
      actorKind: "user",
      actorId,
    });
    const task = await A2ATaskModel.createForRun({
      contextId: context.id,
      agentId,
    });
    return { context, task };
  };

  test("finds a session by its own id or by the id of a run in it", async ({
    makeInteraction,
  }) => {
    const conversation = crypto.randomUUID();
    const run = crypto.randomUUID();
    await makeInteraction(agentId, {
      userId: ctx.user.id,
      sessionId: conversation,
      runId: run,
    });
    await makeInteraction(agentId, {
      userId: ctx.user.id,
      sessionId: crypto.randomUUID(),
    });

    for (const id of [run, conversation]) {
      expect(await list({ sessionOrRunId: id })).toEqual([
        expect.objectContaining({ sessionId: conversation, requestCount: 1 }),
      ]);
    }
    expect(await list({ sessionOrRunId: crypto.randomUUID() })).toEqual([]);
  });

  test("finds the session of an A2A context's runs by the context id", async ({
    makeInteraction,
  }) => {
    // An Agent Runtime run logs under its own session, not the context's id.
    const { context, task } = await makeContextTask(ctx.user.id);
    const runSession = "agent-run-fix-the-build-1a2b3c4d";
    const nextTask = await A2ATaskModel.createForRun({
      contextId: context.id,
      agentId,
    });
    for (const runId of [task.id, nextTask.id]) {
      await makeInteraction(agentId, {
        userId: ctx.user.id,
        sessionId: runSession,
        runId,
      });
    }
    const other = await makeContextTask(ctx.user.id);
    await makeInteraction(agentId, {
      userId: ctx.user.id,
      sessionId: crypto.randomUUID(),
      runId: other.task.id,
    });

    expect(await list({ sessionOrRunId: context.id })).toEqual([
      expect.objectContaining({ sessionId: runSession, requestCount: 2 }),
    ]);
  });

  test("does not open another caller's session through its A2A context id", async ({
    makeInteraction,
    makeUser,
  }) => {
    const owner = await makeUser();
    const { context, task } = await makeContextTask(owner.id);
    await makeInteraction(agentId, {
      userId: owner.id,
      sessionId: "agent-run-private-5e6f7a8b",
      runId: task.id,
    });

    expect(await list({ sessionOrRunId: context.id })).toEqual([]);
  });
});
