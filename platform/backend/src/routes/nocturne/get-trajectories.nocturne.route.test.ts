import config from "@/config";
import db, { schema } from "@/database";
import NocturneRunModel from "@/models/nocturne-run";
import { afterEach, beforeEach, describe, expect, test } from "@/test";
import { useNocturneTestApp } from "@/test/nocturne-route-app";
import { uuidv7 } from "@/utils/uuid";

describe("GET /api/nocturne/runs/:id/trajectories and /api/nocturne/trajectories/:id", () => {
  const ctx = useNocturneTestApp();
  let admins: string[];

  beforeEach(() => {
    admins = config.nocturne.admins;
    config.nocturne.admins = [ctx.admin.email.toLowerCase()];
  });

  afterEach(() => {
    config.nocturne.admins = admins;
  });

  /** A scope's trajectory with two answered turns, the first with a host result. */
  const makeTrajectory = async (organizationId: string, runId: string) => {
    const [trajectory] = await db
      .insert(schema.nocturneCuratorTrajectoriesTable)
      .values({
        runId,
        organizationId,
        scopeKey: "repo:github.com/acme/app",
        sources: [],
        outcome: { kind: "done", skipped: [] },
      })
      .returning({ id: schema.nocturneCuratorTrajectoriesTable.id });
    const answered = (content: string, inputTokens: number) => ({
      kind: "answered" as const,
      content,
      toolCalls: [],
      usage: { inputTokens, outputTokens: 1 },
    });
    await db.insert(schema.nocturneCuratorTurnsTable).values([
      {
        id: uuidv7(),
        trajectoryId: trajectory.id,
        ordinal: 0,
        purpose: "agent",
        input: [{ role: "user", content: "the brief" }],
        output: answered("first", 10),
        hostResults: [
          {
            callId: "call-1",
            tool: "submit_proposal",
            result: { status: "accepted", proposal_ref: "abc" },
          },
        ],
      },
      {
        id: uuidv7(),
        trajectoryId: trajectory.id,
        ordinal: 1,
        purpose: "agent",
        input: null,
        output: answered("second", 20),
      },
    ]);
    return trajectory.id;
  };

  test("a nocturne admin lists a run's trajectories with their totals, and reads one turn by turn", async () => {
    const runId = await ctx.makeRun();
    const id = await makeTrajectory(ctx.organizationId, runId);

    const listed = await ctx.app.inject({
      method: "GET",
      url: `/api/nocturne/runs/${runId}/trajectories`,
      headers: ctx.as(ctx.admin),
    });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json()).toEqual([
      expect.objectContaining({
        id,
        scopeKey: "repo:github.com/acme/app",
        turnCount: 2,
        inputTokens: 30,
        outputTokens: 2,
        outcome: { kind: "done", skipped: [] },
      }),
    ]);

    const read = await ctx.app.inject({
      method: "GET",
      url: `/api/nocturne/trajectories/${id}`,
      headers: ctx.as(ctx.admin),
    });
    expect(read.statusCode, read.body).toBe(200);
    const trajectory = read.json();
    expect(trajectory).toMatchObject({ id, runId, turnCount: 2 });
    expect(
      trajectory.turns.map(
        (turn: { ordinal: number; hostResults: unknown[] }) => [
          turn.ordinal,
          turn.hostResults.length,
        ],
      ),
    ).toEqual([
      [0, 1],
      [1, 0],
    ]);
  });

  test("a nocturne admin sees where and why a scope failed", async () => {
    const runId = await ctx.makeRun();
    const outcome = {
      kind: "failed" as const,
      reason: "model_failed",
      failure: {
        scope: { kind: "personal" as const, userId: ctx.admin.id },
        turn: 47,
        purpose: "compaction" as const,
        beforeAnsweredTurn: false,
        reason: "model_failed" as const,
        detail: "HTTP 529",
      },
    };
    await db.insert(schema.nocturneCuratorTrajectoriesTable).values({
      runId,
      organizationId: ctx.organizationId,
      scopeKey: `personal:${ctx.admin.id}`,
      sources: [],
      outcome,
    });

    const listed = await ctx.app.inject({
      method: "GET",
      url: `/api/nocturne/runs/${runId}/trajectories`,
      headers: ctx.as(ctx.admin),
    });
    expect(listed.statusCode, listed.body).toBe(200);
    expect(listed.json().map((t: { outcome: unknown }) => t.outcome)).toEqual([
      outcome,
    ]);
  });

  test("a member who is no nocturne admin reads no trajectory", async () => {
    const runId = await ctx.makeRun();
    const id = await makeTrajectory(ctx.organizationId, runId);

    for (const url of [
      `/api/nocturne/runs/${runId}/trajectories`,
      `/api/nocturne/trajectories/${id}`,
    ]) {
      const response = await ctx.app.inject({
        method: "GET",
        url,
        headers: ctx.as(ctx.member),
      });
      expect(response.statusCode, response.body).toBe(403);
    }
  });

  test("another organization's trajectory is not found", async ({
    makeOrganization,
  }) => {
    const elsewhere = (await makeOrganization()).id;
    const run = await NocturneRunModel.create({
      organizationId: elsewhere,
      startedByUserId: null,
      pipelineVersion: "test",
    });
    const id = await makeTrajectory(elsewhere, run.id);

    const read = await ctx.app.inject({
      method: "GET",
      url: `/api/nocturne/trajectories/${id}`,
      headers: ctx.as(ctx.admin),
    });
    expect(read.statusCode, read.body).toBe(404);
    const listed = await ctx.app.inject({
      method: "GET",
      url: `/api/nocturne/runs/${run.id}/trajectories`,
      headers: ctx.as(ctx.admin),
    });
    expect(listed.json()).toEqual([]);
  });
});
