import { eq } from "drizzle-orm";
import type { FastifyPluginAsyncZod } from "fastify-type-provider-zod";
import { afterEach, vi } from "vitest";
import db, { schema } from "@/database";
import { agentRuntimeManager } from "@/k8s/agent-runtime";
import { agentSandboxApi } from "@/k8s/agent-runtime/sandbox-api";
import { registerAuditLogHook } from "@/middleware/audit-log-hook";
import { peekHitlDecision, stageHitlReview } from "@/openappa/hitl-review";
import { awaitRuntimeHitlReview } from "@/openappa/runtime-hitl-review";
import { beforeEach, describe, expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { useRouteTestApp } from "@/test/route-test-app";
import { seedRuntimeRun } from "@/test/runtime-run";
import agentRuntimeRoutes from "./agent-runtime.routes";

setupTestCacheManager();

const OFFER = "offer-1";

describe("agent run guardrail review", () => {
  let auth: { authMethod?: string; sessionInfo?: object };
  const routes: FastifyPluginAsyncZod = async (app) => {
    app.addHook("onRequest", async (request) => {
      Object.assign(request, auth);
    });
    registerAuditLogHook(app);
    await app.register(agentRuntimeRoutes);
  };
  const ctx = useRouteTestApp(routes);

  beforeEach(async ({ makeSession }) => {
    vi.spyOn(agentSandboxApi, "isInstalled", "get").mockReturnValue(true);
    const { id, createdAt } = await makeSession(ctx.user.id);
    auth = { authMethod: "session", sessionInfo: { id, createdAt } };
  });

  afterEach(() => {
    vi.restoreAllMocks();
  });

  async function pendingRun(params: { userId: string; agentId: string }) {
    const run = await seedRuntimeRun({
      organizationId: ctx.organizationId,
      ...params,
    });
    await stageHitlReview({
      session: run.session,
      prepareSummary: false,
      review: {
        offerId: OFFER,
        text: "Review this call.",
        tool: "mcp/tracker/create_issue",
        arguments: '{"title":"Hello"}',
        scope: [],
      },
    });
    await awaitRuntimeHitlReview({
      workspace: run.workspace,
      session: run.session,
      offerId: OFFER,
      waitMs: 0,
    });
    return { ...run, url: `/api/agent-runs/${run.taskId}/openappa-review` };
  }

  const read = (url: string) => ctx.app.inject({ method: "GET", url });
  const answer = (url: string, payload: object) =>
    ctx.app.inject({ method: "POST", url, payload });

  test("the owner reads and approves the review, once, and it is audited", async ({
    makeAgent,
  }) => {
    const agent = await makeAgent({ organizationId: ctx.organizationId });
    const run = await pendingRun({ userId: ctx.user.id, agentId: agent.id });
    const shown = await read(run.url);
    expect(shown.json()).toMatchObject({
      offerId: OFFER,
      tool: "tracker__create_issue",
      arguments: '{"title":"Hello"}',
    });
    const body = {
      offerId: OFFER,
      digest: shown.json().digest,
      decision: "approve",
    };
    expect((await answer(run.url, body)).json()).toEqual({
      offerId: OFFER,
      decision: "approve",
    });
    expect(
      await peekHitlDecision({ session: run.session, offerId: OFFER }),
    ).toEqual({ ruling: "approve" });
    expect((await read(run.url)).json()).toBeNull();
    expect((await answer(run.url, body)).statusCode).toBe(409);

    const audits = await db
      .select()
      .from(schema.auditLogsTable)
      .where(eq(schema.auditLogsTable.resourceId, run.taskId));
    expect(audits).toContainEqual(
      expect.objectContaining({
        action: "agentRun.reviewDecided",
        after: { openappaReview: { offerId: OFFER, decision: "approve" } },
      }),
    );
  });

  test("a run that stopped waiting is told the answer, and a waiting call is not", async ({
    makeAgent,
  }) => {
    const steer = vi.spyOn(agentRuntimeManager, "steer").mockResolvedValue();
    const agent = await makeAgent({
      organizationId: ctx.organizationId,
      runtime: {
        image: "example.com/coding-agent:latest",
        command: null,
        inferenceProtocol: "anthropic",
        backend: "kubernetes",
        steerMode: "tmux_keys",
        privileged: false,
        environment: null,
        credentials: null,
        ttlHours: null,
        idleTimeoutMinutes: null,
      },
    });
    const run = await pendingRun({ userId: ctx.user.id, agentId: agent.id });
    const { digest } = (await read(run.url)).json();
    const response = await answer(run.url, {
      offerId: OFFER,
      digest,
      decision: "deny",
    });
    expect(response.statusCode, response.body).toBe(200);
    expect(steer).toHaveBeenCalledWith(
      expect.objectContaining({
        steerMode: "tmux_keys",
        message: expect.stringContaining("denied"),
      }),
    );

    steer.mockClear();
    const waiting = await pendingRun({
      userId: ctx.user.id,
      agentId: agent.id,
    });
    const pending = awaitRuntimeHitlReview({
      workspace: waiting.workspace,
      session: waiting.session,
      offerId: OFFER,
      waitMs: 20_000,
    });
    await vi.waitFor(async () =>
      expect((await read(waiting.url)).json()).not.toBeNull(),
    );
    const again = await answer(waiting.url, {
      offerId: OFFER,
      digest: (await read(waiting.url)).json().digest,
      decision: "approve",
    });
    expect(again.statusCode, again.body).toBe(200);
    expect(await pending).toBe("decided");
    expect(steer).not.toHaveBeenCalled();
  });

  test("an API key cannot approve, even the owner's", async ({ makeAgent }) => {
    const agent = await makeAgent({ organizationId: ctx.organizationId });
    const run = await pendingRun({ userId: ctx.user.id, agentId: agent.id });
    const { digest } = (await read(run.url)).json();
    for (const credential of [
      { authMethod: "api_key", sessionInfo: undefined },
      // Better Auth gives a key a session of its own, which is never stored.
      {
        authMethod: "session",
        sessionInfo: { id: "an-api-key-id", createdAt: new Date() },
      },
    ]) {
      auth = credential;
      const response = await answer(run.url, {
        offerId: OFFER,
        digest,
        decision: "approve",
      });
      expect(response.statusCode, response.body).toBe(403);
    }
    expect(
      await peekHitlDecision({ session: run.session, offerId: OFFER }),
    ).toBeUndefined();
  });

  test("another user neither sees nor answers the review", async ({
    makeAgent,
    makeUser,
  }) => {
    const agent = await makeAgent({ organizationId: ctx.organizationId });
    const owner = await makeUser();
    const run = await pendingRun({ userId: owner.id, agentId: agent.id });
    expect((await read(run.url)).statusCode).toBe(404);
    const response = await answer(run.url, {
      offerId: OFFER,
      digest: "any",
      decision: "approve",
    });
    expect(response.statusCode).toBe(404);
    expect(
      await peekHitlDecision({ session: run.session, offerId: OFFER }),
    ).toBeUndefined();
  });
});
