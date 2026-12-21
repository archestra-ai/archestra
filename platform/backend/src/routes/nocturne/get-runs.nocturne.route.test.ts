import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import NocturneRunModel from "@/models/nocturne-run";
import { describe, expect, test } from "@/test";
import { useNocturneTestApp } from "@/test/nocturne-route-app";

describe("GET /api/nocturne/runs", () => {
  const ctx = useNocturneTestApp();

  test("runs are numbered 1, 2, ... in each organization, the newest listed first", async ({
    makeOrganization,
  }) => {
    const first = await ctx.makeRun();
    const second = await ctx.makeRun("queued");
    const elsewhere = await NocturneRunModel.create({
      organizationId: (await makeOrganization()).id,
      startedByUserId: null,
      pipelineVersion: "4f2c9a1",
    });

    const response = await ctx.app.inject({
      method: "GET",
      url: "/api/nocturne/runs",
      headers: ctx.as(ctx.member),
    });

    expect(elsewhere.seq).toBe(1);
    expect(response.statusCode, response.body).toBe(200);
    expect(response.json()).toEqual([
      expect.objectContaining({
        id: second,
        seq: 2,
        pipelineVersion: "4f2c9a1",
        status: "queued",
        startedByName: "Ada",
      }),
      expect.objectContaining({ id: first, seq: 1 }),
    ]);
  });

  test("GET /api/nocturne/runs/:id exposes stage counters, tokens, updatedAt, and checkpoint progress", async () => {
    const runId = await ctx.makeRun("running");
    await db
      .update(schema.nocturneRunsTable)
      .set({
        stage: "curator",
        sessions: 100,
        sessionsMined: 100,
        sessionsSucceeded: 60,
        sessionsSkipped: 38,
        sessionsFailed: 2,
        stageTokens: {
          miner: { input: 10_000, output: 1_500 },
          decision: { input: 25_000, output: 0 },
        },
        state: {
          stage: "curator",
          insights: [{ id: "I001" }, { id: "I002" }],
          curator: {
            scopes: [
              { outcome: { kind: "done", skipped: [] } },
              { outcome: { kind: "failed", reason: "timed_out" } },
              { outcome: { kind: "abstained", reason: "no_repo" } },
              { outcome: null },
            ],
          },
        },
      })
      .where(eq(schema.nocturneRunsTable.id, runId));

    const curatorResp = await ctx.app.inject({
      method: "GET",
      url: `/api/nocturne/runs/${runId}`,
      headers: ctx.as(ctx.member),
    });

    expect(curatorResp.statusCode, curatorResp.body).toBe(200);
    expect(curatorResp.json()).toMatchObject({
      id: runId,
      sessionsSucceeded: 60,
      sessionsSkipped: 38,
      sessionsFailed: 2,
      stageTokens: {
        miner: { input: 10_000, output: 1_500 },
        decision: { input: 25_000, output: 0 },
      },
      progress: {
        stage: "curator",
        scopesDone: 1,
        scopesTotal: 4,
        scopesFailed: 1,
        insightsTotal: 2,
      },
    });
    expect(curatorResp.json().updatedAt).toEqual(expect.any(String));

    await db
      .update(schema.nocturneRunsTable)
      .set({
        stage: "miner",
        state: {
          stage: "miner",
          minerBatch: {
            slots: [
              { status: "submitted", customIds: ["r1", "r2"] },
              { status: "rejected", customIds: ["r3"] },
              { status: "failed_closed", customIds: ["r4"] },
            ],
            requests: {
              r1: { outcome: "pending" },
              r2: { outcome: "answered" },
              r3: { outcome: "pending" },
              r4: { outcome: "pending" },
            },
          },
        },
      })
      .where(eq(schema.nocturneRunsTable.id, runId));

    const minerResp = await ctx.app.inject({
      method: "GET",
      url: `/api/nocturne/runs/${runId}`,
      headers: ctx.as(ctx.member),
    });
    expect(minerResp.statusCode, minerResp.body).toBe(200);
    expect(minerResp.json().progress).toEqual({
      stage: "miner_batch",
      batchesTotal: 3,
      batchesPending: 1,
      requestsTotal: 4,
      requestsPending: 1,
    });

    await db
      .update(schema.nocturneRunsTable)
      .set({
        stage: "grouper",
        state: {
          stage: "grouper",
          lanes: {
            l1: { output: {} },
            l2: { state: "{}" },
          },
        },
      })
      .where(eq(schema.nocturneRunsTable.id, runId));

    const grouperResp = await ctx.app.inject({
      method: "GET",
      url: `/api/nocturne/runs/${runId}`,
      headers: ctx.as(ctx.member),
    });
    expect(grouperResp.statusCode, grouperResp.body).toBe(200);
    expect(grouperResp.json().progress).toEqual({
      stage: "grouper",
      lanesDone: 1,
      lanesTotal: 2,
    });
  });
});
