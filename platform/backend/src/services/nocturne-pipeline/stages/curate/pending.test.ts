import { randomUUID } from "node:crypto";
import { pipelineVersion } from "@archestra/nocturne-rs";
import type * as Wire from "@archestra/nocturne-rs/wire";
import { eq } from "drizzle-orm";
import db, { schema } from "@/database";
import NocturneProposalModel from "@/models/nocturne-proposal";
import NocturneRunModel from "@/models/nocturne-run";
import { supersededAmong } from "@/services/nocturne-superseded";
import { describe, expect, test } from "@/test";
import { nocturneProposalBody } from "@/test/nocturne-proposal-body";
import type { RunContext } from "../../run/context";
import type { CuratorStage } from "../../run/state";
import { historyFiles, pinHistory, standingHistory } from "./history";
import { pinPending, standingPending } from "./pending";
import type { CuratorProgress, ScopeProgress } from "./progress";

const APP = "github.com/acme/app";

describe("pinPending", () => {
  test("the agent is told of the open proposals something changed for, and not asked about the insights of the others", async ({
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const [same, grown, decided, fresh] = await insightsOf(organizationId, 4);
    const earlier = await runOf(organizationId);
    await propose(earlier, { insight: same, entries: 1 });
    const changed = await propose(earlier, { insight: grown, entries: 7 });
    const rated = await propose(earlier, { insight: decided, entries: 7 });
    await db.insert(schema.nocturneLabelsTable).values({
      organizationId,
      targetType: "proposal",
      targetId: rated,
      label: "good",
      feedback: "",
      pieces: [],
    });
    await db.update(schema.nocturneRunsTable).set({ status: "done" });
    const run = await runOf(organizationId);
    const scope = scopeOf([same, grown, decided, fresh]);

    await pinPending({
      run,
      state: stateOf([same, grown, decided, fresh]),
      progress: { scopes: [scope], setups: {} } satisfies CuratorProgress,
      scope,
      repo: null,
    });

    expect(scope.insights).toEqual([grown, decided, fresh]);
    expect(scope.input.insights.map((i) => i.insight_id)).toEqual(
      scope.insights,
    );
    expect(
      scope.pending?.map(({ wire }) => [wire.proposal_id, wire.insight_ids]),
    ).toEqual([[changed, [grown]]]);
    expect(await standingPending(organizationId, scope)).toEqual(scope.pending);

    // One that is gone may no longer be quoted.
    await db
      .delete(schema.nocturneProposalsTable)
      .where(eq(schema.nocturneProposalsTable.id, changed));
    expect(await standingPending(organizationId, scope)).toEqual([]);
  });

  test("a proposal a run withdrew is hidden until that run starts over", async ({
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const [insight] = await insightsOf(organizationId, 1);
    const earlier = await runOf(organizationId);
    await propose(earlier, { insight, entries: 1 });
    await db.update(schema.nocturneRunsTable).set({ status: "done" });
    const run = await runOf(organizationId);
    const hidden = async () => {
      const rows = await NocturneProposalModel.findIdentities(organizationId);
      const superseded = supersededAmong(rows.map((row) => row.identity));
      return rows.map((_, index) => superseded(index));
    };
    const [{ id: proposalId }] =
      await NocturneProposalModel.findIdentities(organizationId);

    await NocturneRunModel.saveScopeOutput({
      ...run.lease,
      state: { stage: "curator" },
      records: [],
      evidence: {},
      decisions: [{ kind: "withdraw", proposalId, reason: "Fixed since." }],
    });
    expect(await hidden()).toEqual([true]);

    // The next run's agent is told why, until something newer answers it.
    const pinned = async () => {
      const next = { ...run, runId: randomUUID() };
      const scope = scopeOf([insight]);
      await pinPending({
        run: next,
        state: stateOf([insight]),
        progress: { scopes: [scope], setups: {} } satisfies CuratorProgress,
        scope,
        repo: null,
      });
      expect(scope.insights).toEqual([insight]);
      return scope.pending?.map(({ wire }) => wire.hidden_because);
    };
    expect(await pinned()).toEqual(["Fixed since."]);
    await propose(run, { insight, entries: 7 });
    expect(await pinned()).toEqual([undefined]);

    await NocturneRunModel.dropUnreviewedProposals(run.lease);
    expect(await hidden()).toEqual([false]);
  });
});

describe("a proposal a run found still needed", () => {
  test("stays open beside the run's own answer to its insight, until that run starts over", async ({
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const [insight] = await insightsOf(organizationId, 1);
    const earlier = await runOf(organizationId);
    const old = await propose(earlier, { insight, entries: 1 });
    await db.update(schema.nocturneRunsTable).set({ status: "done" });
    const run = await runOf(organizationId);
    const isHidden = async () => {
      const rows = await NocturneProposalModel.findIdentities(organizationId);
      const superseded = supersededAmong(rows.map((row) => row.identity));
      return superseded(rows.findIndex(({ id }) => id === old));
    };

    await NocturneRunModel.saveScopeOutput({
      ...run.lease,
      state: { stage: "curator" },
      records: [],
      evidence: {},
      decisions: [{ kind: "stand", proposalId: old }],
    });
    await propose(run, { insight, entries: 1 });
    expect(await isHidden()).toBe(false);

    await NocturneRunModel.dropUnreviewedProposals(run.lease);
    await propose(run, { insight, entries: 1 });
    expect(await isHidden()).toBe(true);
  });
});

describe("pinHistory", () => {
  test("the agent reads what people decided on the scope's earlier proposals, while it stands", async ({
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const [insight, other] = await insightsOf(organizationId, 2);
    const earlier = await runOf(organizationId);
    const rated = await propose(earlier, { insight, entries: 1 });
    const merged = await propose(earlier, { insight, entries: 1 });
    await propose(earlier, { insight: other, entries: 1 });
    await db.insert(schema.nocturneLabelsTable).values({
      organizationId,
      targetType: "proposal",
      targetId: rated,
      label: "bad",
      feedback: "too vague",
      pieces: [],
    });
    await db.insert(schema.nocturneAppliesTable).values({
      organizationId,
      proposalId: merged,
      sink: "pull_request",
      state: "done",
      ref: { repo: "acme/app", number: 1, state: "merged" },
    });
    await db.update(schema.nocturneRunsTable).set({ status: "done" });
    const run = await runOf(organizationId);
    const scope = scopeOf([insight, other]);

    await pinHistory(run, scope);

    expect(
      scope.history?.map(({ proposalId, rating, fate }) => ({
        proposalId,
        rating,
        fate,
      })),
    ).toEqual(
      expect.arrayContaining([
        {
          proposalId: rated,
          rating: { label: "bad", feedback: "too vague" },
          fate: null,
        },
        { proposalId: merged, rating: null, fate: "pull_request_merged" },
      ]),
    );
    expect(scope.history).toHaveLength(2);
    const { files, decided } = await historyFiles(run, scope);
    expect(files).toHaveLength(3);
    expect(Object.keys(decided)).toEqual([insight]);

    const standing = async (ratings: boolean) =>
      (await standingHistory(organizationId, scope, { ratings })).length;
    expect(await standing(true)).toBe(2);
    await db.delete(schema.nocturneLabelsTable);
    expect(await standing(true)).toBe(1);

    const personal = { ...scopeOf([insight]), repo: null, owner: "alice" };
    await pinHistory(run, personal);
    expect(personal.history).toEqual([]);
  });
});

// === helpers ===

async function insightsOf(
  organizationId: string,
  count: number,
): Promise<string[]> {
  const rows = await db
    .insert(schema.nocturneInsightsTable)
    .values(
      Array.from({ length: count }, (_, i) => ({
        organizationId,
        what: `insight ${i}`,
        kind: "problem" as const,
      })),
    )
    .returning({ id: schema.nocturneInsightsTable.id });
  return rows.map((row) => row.id);
}

/** The run's facts: each insight with one entry. */
function stateOf(insights: string[]): CuratorStage {
  return {
    evidence: {},
    refs: {},
    entries: [],
    insights: insights.map((id): Wire.RunInsight => ({
      id,
      kind: "problem",
      what: "w",
      description: "d",
      quotes: [],
      entries: [`e-${id}`],
      existing: true,
      added: [],
      revised: false,
    })),
  } as Partial<CuratorStage> as CuratorStage;
}

/** Only what pinning reads is filled in. */
function scopeOf(insights: string[]): ScopeProgress {
  return {
    key: `repo:${APP}`,
    repo: APP,
    owner: null,
    insights: [...insights],
    context: { insights: Object.fromEntries(insights.map((id) => [id, []])) },
    input: { insights: insights.map((insight_id) => ({ insight_id })) },
  } as unknown as ScopeProgress;
}

let made = 0;

/** The team's rule in a file that is not there, made when its insight had `entries` entries. */
async function propose(
  run: RunContext,
  { insight, entries }: { insight: string; entries: number },
): Promise<string> {
  const basis: Wire.Basis = {
    pipeline: pipelineVersion(),
    base: null,
    entries: { [insight]: entries },
  };
  const n = made++;
  const [row] = await db
    .insert(schema.nocturneProposalsTable)
    .values({
      organizationId: run.organizationId,
      runId: run.runId,
      changeKind: "rule",
      scope: "team",
      repo: APP,
      target: `rule-${n}.md`,
      intentKey: `rule-${n}`,
      body: { ...nocturneProposalBody(), ...{ basis } },
      sessionsN: 3,
      sessionsM: 10,
      citations: ["alice", "bob"].map((userId) => ({
        pieceKey: `s-${userId}-${n}`,
        userId,
        canonicalRepo: APP,
        day: "2026-12-01",
      })),
      createdAt: new Date(Date.UTC(2026, 11, 20) + n),
    })
    .returning({ id: schema.nocturneProposalsTable.id });
  await db
    .insert(schema.nocturneProposalInsightsTable)
    .values({ proposalId: row.id, insightId: insight });
  return row.id;
}

async function runOf(organizationId: string): Promise<RunContext> {
  const row = await NocturneRunModel.create({
    organizationId,
    startedByUserId: null,
    pipelineVersion: "test",
  });
  const claimed = await NocturneRunModel.claim(row.id);
  if (!claimed) throw new Error("the run was not claimed");
  return {
    runId: row.id,
    organizationId,
    now: "2026-12-20",
    lease: { id: row.id, claim: claimed.claim },
    checkpoint: () => Promise.reject(new Error("not saved here")),
    thresholds: () => Promise.reject(new Error("not read here")),
    lastDone: () => Promise.resolve(null),
  };
}
