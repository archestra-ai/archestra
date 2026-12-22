import type * as Wire from "@archestra/nocturne-rs/wire";
import type { NocturneDecisionScore } from "@archestra/shared/nocturne";
import { http, passthrough } from "msw";
import { onTestFinished } from "vitest";
import NocturneRunModel from "@/models/nocturne-run";
import NocturneSettingsModel from "@/models/nocturne-settings";
import { describe, expect, test } from "@/test";
import {
  type FakeDecisionReply,
  startFakeDecisionServer,
} from "@/test/fake-decision-server";
import { useMswServer } from "@/test/msw";
import { nocturneDecisionSpec } from "../core";
import type { RunContext } from "../run/context";
import { type CuratorStage, STATE_VERSION } from "../run/state";
import type { ScopeProgress } from "./curate/progress";
import { routedProposals } from "./publish";
import { proposalScorer } from "./score";

const server = useMswServer();

describe("score", () => {
  test("a resumed run asks only for the proposals it has no score of", async ({
    makeOrganization,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const decisions = await serveDecisions(
      organizationId,
      { makeSecret, makeLlmProviderApiKey },
      () => answered({ worstFlag: 0.2 }),
    );
    const kept = keptScore(0.4);
    const state = curatorStage([routed("fp-kept"), routed("fp-new")], {
      [keyOf("fp-kept")]: kept,
    });
    const run = await runOf(organizationId);

    await score(run.context, state);

    expect(decisions.requests).toHaveLength(1);
    expect(state.scores?.[keyOf("fp-kept")]).toEqual(kept);
    // Weight 2, expected level 3 of 4, worst flag 0.2.
    expect(state.scores?.[keyOf("fp-new")]?.review_score).toBeCloseTo(
      0.5 * 0.75 * 0.8,
    );
    expect(run.saved.at(-1)?.scores).toEqual(state.scores);
  });

  test("a flag of 1 scores 0, kept as a score", async ({
    makeOrganization,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const organizationId = (await makeOrganization()).id;
    await serveDecisions(
      organizationId,
      { makeSecret, makeLlmProviderApiKey },
      () => answered({ worstFlag: 1 }),
    );
    const state = curatorStage([routed("fp")]);
    const run = await runOf(organizationId);

    await score(run.context, state);

    expect(state.scores?.[keyOf("fp")]?.review_score).toBe(0);
  });

  test("a failed call leaves its proposal unscored and the others scored", async ({
    makeOrganization,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const organizationId = (await makeOrganization()).id;
    await serveDecisions(
      organizationId,
      { makeSecret, makeLlmProviderApiKey },
      ({ body }) =>
        JSON.stringify(body).includes("fails.md")
          ? { kind: "json", status: 500, body: { error: "down" } }
          : answered({ worstFlag: 0 }),
    );
    const state = curatorStage([
      routed("fp-ok"),
      routed("fp-down", "fails.md"),
    ]);
    const run = await runOf(organizationId);

    await score(run.context, state);

    expect(Object.keys(state.scores ?? {})).toEqual([keyOf("fp-ok")]);
  });

  test("a kept score of another model is dropped, even when the call replacing it fails", async ({
    makeOrganization,
    makeSecret,
    makeLlmProviderApiKey,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const decisions = await serveDecisions(
      organizationId,
      { makeSecret, makeLlmProviderApiKey },
      () => ({ kind: "json", status: 500, body: { error: "down" } }),
    );
    const state = curatorStage([routed("fp")], {
      [keyOf("fp")]: { ...keptScore(0.9), model: "jev-1.13.0" },
    });
    const run = await runOf(organizationId);

    await score(run.context, state);

    expect(decisions.requests).toHaveLength(1);
    expect(state.scores).toEqual({});
  });

  test("with decisions turned off since, kept scores are dropped", async ({
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const state = curatorStage([routed("fp")], {
      [keyOf("fp")]: keptScore(0.9),
    });
    const run = await runOf(organizationId);

    await score(run.context, state);

    expect(state.scores).toEqual({});
  });

  test("with no decision key, asks nothing and keeps no scores", async ({
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const state = curatorStage([routed("fp")]);
    const run = await runOf(organizationId);

    await score(run.context, state);

    expect(state.scores).toBeUndefined();
    expect(run.saved).toEqual([]);
  });
});

// === helpers ===

const NEVER = new AbortController().signal;
const SCOPE = "repo:github.com/acme/app";

/** Scores what the stage's scopes routed, as the Curator does when each ends. */
async function score(run: RunContext, state: CuratorStage): Promise<void> {
  const save = () => run.checkpoint(state);
  await proposalScorer({ run, state, save })(
    routedProposals(state.curator?.scopes ?? []),
    NEVER,
  );
}

/** The key a score of the proposal submitted by call `callId` is kept under. */
function keyOf(callId: string): string {
  return `${SCOPE}:${callId}`;
}

/** A routed rule of weight 0.5 for `AGENTS.md` (or `path`), resting on insight `i1`. */
function routed(fingerprint: string, path = "AGENTS.md"): Wire.Routed {
  return {
    change: "rule",
    destination: { kind: "repo", repo: "github.com/acme/app", path },
    audience: "team",
    canonical_repo: "github.com/acme/app",
    skill: null,
    weight: 0.5,
    budget_tokens: 100,
    support: { supporting: 3, eligible: 10 },
    fit: null,
    edits: [{ append: { text: "Renew the deploy login first.\n" } }],
    references: [],
    additional_files: [],
    handoff: null,
    grounding: [],
    citations: [],
    insight_ids: ["i1"],
    rationale: "The deploy login expired in three releases.",
    normalized_delta: "renew the deploy login first",
    fingerprint,
    intent_key: `intent-${fingerprint}`,
  };
}

/**
 * The Curator's stage with one scope that routed `proposals`. Only what the
 * scorer reads is filled in: a scope's other progress is the Curator's.
 */
function curatorStage(
  proposals: Wire.Routed[],
  scores?: Record<string, NocturneDecisionScore>,
): CuratorStage {
  const scope = {
    key: SCOPE,
    receipts: proposals.map((proposal, turn) => ({
      tool: "submit_proposal" as const,
      turn,
      // The call's id is the fingerprint here, to name a score by it.
      callId: proposal.fingerprint,
      result: { status: "accepted" as const, proposal_ref: `ref-${turn}` },
      routed: proposal,
      ledger: null,
    })),
  } as Partial<ScopeProgress> as ScopeProgress;
  return {
    version: STATE_VERSION,
    stage: "curator",
    evidence: {},
    refs: {},
    entries: [],
    sampled: [],
    insights: [
      {
        id: "i1",
        kind: "problem",
        what: "The deploy login expires",
        description: "The deploy login expires before a release.",
        quotes: [],
        entries: [],
        existing: false,
        added: [],
        revised: false,
      },
    ],
    curator: { scopes: [scope] } as NonNullable<CuratorStage["curator"]>,
    ...(scores ? { scores } : {}),
  };
}

/** A claimed run of the organization; its checkpoints are kept in memory. */
async function runOf(organizationId: string) {
  const row = await NocturneRunModel.create({
    organizationId,
    startedByUserId: null,
    pipelineVersion: "test",
  });
  const claimed = await NocturneRunModel.claim(row.id);
  if (!claimed) throw new Error("the run was not claimed");
  const saved: CuratorStage[] = [];
  const context: RunContext = {
    runId: row.id,
    organizationId,
    now: "2026-12-20",
    lease: { id: row.id, claim: claimed.claim },
    checkpoint: async (state) => {
      if (state.stage === "curator") saved.push(structuredClone(state));
    },
    thresholds: () => Promise.reject(new Error("not read by the scorer")),
    lastDone: () => Promise.resolve(null),
  };
  return { context, saved };
}

function keptScore(reviewScore: number): NocturneDecisionScore {
  return {
    provider: "jev",
    model: "jev-1.16.0",
    spec_version: nocturneDecisionSpec().score_spec_version,
    review_score: reviewScore,
    actionable_quality: 0.5,
    distribution: [0, 0.25, 0.5, 0.25, 0],
    flags: {
      generic_platitude: 0,
      umbrella_or_bundled: 0,
      short_lived_or_trivial: 0,
      rewrites_unrelated_user_text: 0,
    },
    cost: { latencyMs: 5, inputTokens: 10, outputTokens: 0, costUsd: null },
  };
}

/** A score of expected level 3 of 4, its worst flag `worstFlag`. */
function answered({ worstFlag }: { worstFlag: number }): FakeDecisionReply {
  return {
    kind: "json",
    status: 200,
    body: {
      model: "jev-1.16.0",
      answers: {
        actionable_quality: {
          type: "score",
          score: 3,
          probabilities: { "0": 0, "1": 0, "2": 0.25, "3": 0.5, "4": 0.25 },
        },
        generic_platitude: { type: "noul", noul: worstFlag },
        umbrella_or_bundled: { type: "noul", noul: 0 },
        short_lived_or_trivial: { type: "noul", noul: 0 },
        rewrites_unrelated_user_text: { type: "noul", noul: 0 },
      },
      usage: { input_tokens: 100, output_tokens: 0 },
    },
  };
}

async function serveDecisions(
  organizationId: string,
  fixtures: {
    makeSecret: (input: {
      secret: Record<string, string>;
    }) => Promise<{ id: string }>;
    makeLlmProviderApiKey: (
      organizationId: string,
      secretId: string,
      input: { provider: "jev"; baseUrl: string },
    ) => Promise<{ id: string }>;
  },
  reply: Parameters<typeof startFakeDecisionServer>[0],
) {
  const decisions = await startFakeDecisionServer(reply);
  onTestFinished(decisions.close);
  // The fake is a real server: let MSW pass its requests through.
  server.use(
    http.all(
      ({ request }) => request.url.startsWith(decisions.origin),
      () => passthrough(),
    ),
  );
  // Each test its own secret: the decision breaker keys on it.
  const secret = await fixtures.makeSecret({
    secret: { apiKey: `jev-${crypto.randomUUID()}` },
  });
  const key = await fixtures.makeLlmProviderApiKey(organizationId, secret.id, {
    provider: "jev",
    baseUrl: `${decisions.origin}/v1/systemone`,
  });
  await NocturneSettingsModel.putAdminSettings({
    organizationId,
    instructions: null,
    decisionLlmApiKeyId: key.id,
    decisionModelId: null,
  });
  return decisions;
}
