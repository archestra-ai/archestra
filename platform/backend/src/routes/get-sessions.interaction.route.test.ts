import { RouteId } from "@archestra/shared";
import { requiredEndpointPermissionsMap } from "@archestra/shared/access-control";
import { hasPermission } from "@/auth";
import { serviceAccountUserId } from "@/auth/service-account-user-id";
import config from "@/config";
import { A2AContextModel, A2ATaskModel, McpToolCallModel } from "@/models";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { useRouteTestApp } from "@/test/route-test-app";
import interactionRoutes from "./interaction";

const PRIVATE = "private prompt text";

describe("GET /api/llm-proxy-logs/sessions", () => {
  const ctx = useRouteTestApp(interactionRoutes);
  let agentId: string;

  beforeEach(async ({ makeAgent, makeCustomRole, makeMember }) => {
    const role = await makeCustomRole(ctx.organizationId, {
      permission: { log: ["read"] },
    });
    await makeMember(ctx.user.id, ctx.organizationId, { role: role.role });
    agentId = (await makeAgent({ organizationId: ctx.organizationId })).id;
  });

  afterEach(() => {
    config.logs.contentMode = "full";
  });

  const list = async (query: Record<string, string>) => {
    const response = await ctx.app.inject({
      method: "GET",
      url: `/api/llm-proxy-logs/sessions?${new URLSearchParams(query)}`,
    });
    expect(response.statusCode, response.body).toBe(200);
    return response.json().data as Array<Record<string, unknown>>;
  };

  test("sums each run of a conversation apart, and the conversation once", async ({
    makeAgent,
    makeInteraction,
  }) => {
    const conversation = crypto.randomUUID();
    const firstTurn = crypto.randomUUID();
    const secondTurn = crypto.randomUUID();
    // A subagent the first turn delegated to runs in-process under the same
    // run and session, so its call belongs to the first turn once.
    const subagent = await makeAgent({ organizationId: ctx.organizationId });
    const row = (profileId: string, runId: string, tokens: number) =>
      makeInteraction(profileId, {
        userId: ctx.user.id,
        sessionId: conversation,
        runId,
        inputTokens: tokens,
        outputTokens: tokens / 10,
        cacheReadTokens: tokens * 2,
      });
    await row(agentId, firstTurn, 100);
    await row(subagent.id, firstTurn, 300);
    await row(agentId, secondTurn, 1000);

    const [first] = await list({ runId: firstTurn });
    const [second] = await list({ runId: secondTurn });
    const [whole] = await list({ sessionId: conversation });

    expect(first).toMatchObject({
      sessionId: conversation,
      requestCount: 2,
      totalInputTokens: 400,
      totalOutputTokens: 40,
      totalCacheReadTokens: 800,
    });
    expect(second).toMatchObject({
      sessionId: conversation,
      requestCount: 1,
      totalInputTokens: 1000,
      totalOutputTokens: 100,
      totalCacheReadTokens: 2000,
    });
    expect(whole).toMatchObject({
      requestCount: 3,
      totalInputTokens: 1400,
      totalOutputTokens: 140,
      totalCacheReadTokens: 2800,
    });
  });

  test("tells failed tool calls from blocked ones with content logging off", async ({
    makeInteraction,
  }) => {
    config.logs.contentMode = "metadata_only";
    const conversation = crypto.randomUUID();
    const run = crypto.randomUUID();
    const otherRun = crypto.randomUUID();
    await makeInteraction(agentId, {
      userId: ctx.user.id,
      sessionId: conversation,
      runId: run,
      toolCallBlock: { reason: "policy", blockedToolCallCount: 2 },
    });
    await makeInteraction(agentId, {
      userId: ctx.user.id,
      sessionId: conversation,
      runId: otherRun,
    });
    const toolCall = (runId: string, isError: boolean) =>
      McpToolCallModel.create({
        agentId,
        userId: ctx.user.id,
        mcpServerName: "github",
        method: "tools/call",
        toolCall: {
          id: crypto.randomUUID(),
          name: "search",
          arguments: { query: PRIVATE },
        },
        toolResult: {
          content: [{ type: "text", text: PRIVATE }],
          isError,
        },
        runId,
      });
    await toolCall(run, false);
    await toolCall(run, true);
    await toolCall(otherRun, false);

    const response = await ctx.app.inject({
      method: "GET",
      url: `/api/llm-proxy-logs/sessions?runId=${run}`,
    });
    expect(response.statusCode).toBe(200);
    expect(response.json().data).toMatchObject([
      { toolCalls: { total: 4, succeeded: 1, failed: 1, blocked: 2 } },
    ]);
    expect(response.body).not.toContain(PRIVATE);

    const [whole] = await list({ sessionId: conversation });
    expect(whole.toolCalls).toEqual({
      total: 5,
      succeeded: 2,
      failed: 1,
      blocked: 2,
    });
    // An unfiltered list does not read tool calls.
    const [unfiltered] = await list({});
    expect(unfiltered).not.toHaveProperty("toolCalls");
  });

  test("gives a metadata-only caller its own sessions without previews or titles", async ({
    makeConversation,
    makeInteraction,
    makeMember,
    makeUser,
  }) => {
    const reader = await makeUser();
    await makeMember(reader.id, ctx.organizationId, {
      role: "fixed:logs:metadata-reader",
    });
    const other = await makeUser();
    const own = await makeConversation(agentId, {
      userId: reader.id,
      organizationId: ctx.organizationId,
      title: PRIVATE,
    });
    await makeInteraction(agentId, {
      userId: reader.id,
      sessionId: own.id,
      inputTokens: 42,
    });
    await makeInteraction(agentId, {
      userId: other.id,
      sessionId: crypto.randomUUID(),
    });

    ctx.user = reader;

    const sessions = await list({});
    expect(sessions).toEqual([
      expect.objectContaining({
        sessionId: own.id,
        totalInputTokens: 42,
        lastUserMessagePreview: null,
        conversationTitle: null,
        claudeCodeTitle: null,
      }),
    ]);
    expect(JSON.stringify(sessions)).not.toContain(PRIVATE);
  });

  test("shows a log:read caller the preview and title a metadata-only caller loses", async ({
    makeConversation,
    makeInteraction,
  }) => {
    const own = await makeConversation(agentId, {
      userId: ctx.user.id,
      organizationId: ctx.organizationId,
      title: PRIVATE,
    });
    await makeInteraction(agentId, { userId: ctx.user.id, sessionId: own.id });

    const [session] = await list({ sessionId: own.id });
    expect(session).toMatchObject({
      conversationTitle: PRIVATE,
      lastUserMessagePreview: expect.any(String),
    });
  });

  test("shows an unrelated caller nothing of another's run", async ({
    makeInteraction,
    makeMember,
    makeUser,
  }) => {
    const owner = await makeUser();
    const conversation = crypto.randomUUID();
    const run = crypto.randomUUID();
    await makeInteraction(agentId, {
      userId: owner.id,
      sessionId: conversation,
      runId: run,
    });

    expect(await list({ runId: run })).toEqual([]);
    expect(await list({ sessionOrRunId: run })).toEqual([]);
    expect(await list({ sessionId: conversation })).toEqual([]);

    const stranger = await makeUser();
    await makeMember(stranger.id, ctx.organizationId, {
      role: "fixed:logs:metadata-reader",
    });
    ctx.user = stranger;
    expect(await list({ runId: run })).toEqual([]);
  });

  test("lets a service account read the runs it made, and only those", async ({
    makeInteraction,
    makeServiceAccount,
  }) => {
    const account = await makeServiceAccount(ctx.organizationId, {
      role: "fixed:logs:metadata-reader",
    });
    const otherAccount = await makeServiceAccount(ctx.organizationId);
    const conversation = crypto.randomUUID();
    const run = crypto.randomUUID();
    // A service account's in-process A2A calls carry its id, not a user id.
    await makeInteraction(agentId, {
      serviceAccountId: account.id,
      sessionId: conversation,
      runId: run,
      inputTokens: 7,
    });
    const foreignRun = crypto.randomUUID();
    await makeInteraction(agentId, {
      serviceAccountId: otherAccount.id,
      sessionId: crypto.randomUUID(),
      runId: foreignRun,
    });
    ctx.user = { ...ctx.user, id: serviceAccountUserId(account.id) };

    expect(await list({ runId: run })).toEqual([
      expect.objectContaining({
        sessionId: conversation,
        totalInputTokens: 7,
        lastUserMessagePreview: null,
        toolCalls: { total: 0, succeeded: 0, failed: 0, blocked: 0 },
      }),
    ]);
    expect(await list({ runId: foreignRun })).toEqual([]);
  });

  test("finds a session by its own id or by the id of a run in it", async ({
    makeInteraction,
  }) => {
    const conversation = crypto.randomUUID();
    const run = crypto.randomUUID();
    await makeInteraction(agentId, {
      userId: ctx.user.id,
      sessionId: conversation,
      runId: crypto.randomUUID(),
    });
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
        expect.objectContaining({ sessionId: conversation, requestCount: 2 }),
      ]);
    }
    expect(await list({ sessionOrRunId: crypto.randomUUID() })).toEqual([]);
  });

  test("finds the session of an A2A context's runs by the context id", async ({
    makeInteraction,
  }) => {
    // An Agent Runtime run logs under its own session, not the context's id.
    const context = await A2AContextModel.create({
      actorKind: "user",
      actorId: ctx.user.id,
    });
    const runSession = "agent-run-fix-the-build-1a2b3c4d";
    for (const _turn of [1, 2]) {
      const task = await A2ATaskModel.createForRun({
        contextId: context.id,
        agentId,
      });
      await makeInteraction(agentId, {
        userId: ctx.user.id,
        sessionId: runSession,
        runId: task.id,
      });
    }
    const otherContext = await A2AContextModel.create({
      actorKind: "user",
      actorId: ctx.user.id,
    });
    await makeInteraction(agentId, {
      userId: ctx.user.id,
      sessionId: crypto.randomUUID(),
      runId: (
        await A2ATaskModel.createForRun({
          contextId: otherContext.id,
          agentId,
        })
      ).id,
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
    const context = await A2AContextModel.create({
      actorKind: "user",
      actorId: owner.id,
    });
    const task = await A2ATaskModel.createForRun({
      contextId: context.id,
      agentId,
    });
    await makeInteraction(agentId, {
      userId: owner.id,
      sessionId: "agent-run-private-5e6f7a8b",
      runId: task.id,
    });

    expect(await list({ sessionOrRunId: context.id })).toEqual([]);
  });
});

describe("log:read-metadata", () => {
  test("opens the session list and no log with content", async ({
    makeOrganization,
    makeServiceAccount,
  }) => {
    const organization = await makeOrganization();
    const account = await makeServiceAccount(organization.id, {
      role: "fixed:logs:metadata-reader",
    });
    const allowed = async (routeId: RouteId) => {
      const permissions = requiredEndpointPermissionsMap[routeId];
      if (!permissions) throw new Error(`${routeId} has no permissions`);
      return (await hasPermission(permissions, {}, account)).success;
    };

    expect(await allowed(RouteId.GetLlmProxyLogSessions)).toBe(true);
    expect(await allowed(RouteId.GetInteractionSessions)).toBe(true);
    for (const routeId of [
      RouteId.GetLlmProxyLogs,
      RouteId.GetLlmProxyLogSummaries,
      RouteId.GetLlmProxyLog,
      RouteId.GetLlmProxyLogSessionLineage,
      RouteId.GetLlmProxyLogSessionChatErrors,
      RouteId.GetLlmProxyLogSessionHandoffs,
      RouteId.GetInteraction,
      RouteId.GetInteractions,
      RouteId.GetMcpToolCalls,
      RouteId.GetMcpToolCall,
    ]) {
      expect(await allowed(routeId), routeId).toBe(false);
    }
  });
});
