import type * as Wire from "@archestra/dreamer-rs/wire";
import AgentSetupItemModel from "@/models/agent-setup-item";
import { type DreamerPieceId, dreamerPieceId } from "@/models/dreamer-evidence";
import { sameIntent } from "@/models/dreamer-feedback";
import DreamerRecordModel from "@/models/dreamer-record";
import { dreamerCore } from "../../core";
import type { RunContext } from "../../run/context";
import type { CuratorStage } from "../../run/state";
import {
  type InsightEvidence,
  intentOf,
  scopeEvidence,
  WINDOW_DAYS,
  windowInsights,
  windowStart,
} from "./evidence";
import { FeedbackCache, scopeFeedback } from "./feedback";
import {
  type CuratorProgress,
  type InsightBrief,
  type InsightPlan,
  type PersonalSetup,
  pieceOf,
  type ScopeProgress,
  unique,
} from "./progress";

/**
 * Weigh each insight against the window's corpus, decide with the core's
 * eligibility which scope it goes to (its repository when that evidence is
 * eligible there, else its one person's own setup), and pin each scope's
 * sink context and agent input.
 */
export async function planScopes(params: {
  run: RunContext;
  state: CuratorStage;
}): Promise<CuratorProgress> {
  const { run, state } = params;
  const evidence = windowInsights(run, state);
  const corpus = await corpusOf(run, evidence);
  const teamPeople = (await run.thresholds()).team_people;
  const feedback = new FeedbackCache(run.organizationId);
  const plans: Record<string, InsightPlan> = {};
  const scopes = new Map<string, PlannedScope>();
  for (const insight of evidence) {
    const routed = await route({ run, insight, corpus, feedback, teamPeople });
    plans[insight.id] = routed.plan;
    if (!routed.scope) continue;
    const scope = scopes.get(routed.scope.key) ?? {
      ...routed.scope,
      insights: [],
    };
    scope.insights.push(insight);
    scopes.set(routed.scope.key, scope);
  }

  const progress: ScopeProgress[] = [];
  const setups: Record<string, PersonalSetup> = {};
  for (const scope of [...scopes.values()].sort((a, b) =>
    a.key.localeCompare(b.key),
  )) {
    progress.push(
      await pin({
        run,
        state,
        scope,
        plans,
        feedback,
        corpus,
        teamPeople,
        setups,
      }),
    );
  }
  return { insights: plans, scopes: progress, setups };
}

// === internal ===

/** A scope the plan routed insights to, before it is pinned. */
type PlannedScope = {
  key: string;
  repo: string | null;
  owner: string | null;
  stats: Wire.CorpusAnswer["stats"];
  insights: InsightEvidence[];
};

/** The window's corpus, as asked for each insight's candidate scopes. */
type Corpus = {
  ask: (insight: InsightEvidence, scope: Wire.Scope) => Wire.CorpusAnswer;
  frictionOf: Map<DreamerPieceId, number>;
};

/** The core's answers about the window's corpus, for each insight's candidate scopes. */
async function corpusOf(
  run: RunContext,
  evidence: InsightEvidence[],
): Promise<Corpus> {
  const window = await DreamerRecordModel.findCorpusWindow({
    organizationId: run.organizationId,
    since: windowStart(run),
  });
  // A piece the window lists twice (a skipped piece two uploads share) is
  // one piece.
  const ids = new Set<DreamerPieceId>();
  const pieces = window.flatMap((piece) => {
    const id = dreamerPieceId(piece);
    return ids.has(id) ? [] : (ids.add(id), [{ ...piece, id }]);
  });

  const queries = evidence.flatMap((insight) =>
    candidatesOf(insight).map(({ scope }) => ({
      insight: insight.id,
      scope,
      citations: insight.pieces,
    })),
  );
  const answers = dreamerCore.corpusEvaluate({
    pieces: pieces.map((piece) => ({
      key: piece.id,
      owner: piece.userId,
      day: piece.day,
      canonical_repo: piece.canonicalRepo,
      skipped: piece.skipped,
      task_only: piece.taskOnly,
      // The friction is kept as its value: all of it as tool errors.
      friction: { tool_errors: piece.friction ?? 0, user_interruptions: 0 },
      failures: [],
      recovered: 0,
    })),
    now: run.now,
    window: { days: WINDOW_DAYS },
    queries: queries.map(({ scope, citations }) => ({ scope, citations })),
  });
  // The core answers each query at its position.
  const answerOf = new Map(
    queries.map((query, k) => [
      JSON.stringify([query.insight, query.scope]),
      answers[k],
    ]),
  );
  return {
    ask: (insight, scope) => {
      const answer = answerOf.get(JSON.stringify([insight.id, scope]));
      if (!answer) throw new Error("The corpus was not asked for this scope");
      return answer;
    },
    frictionOf: new Map(pieces.map((piece) => [piece.id, piece.friction ?? 0])),
  };
}

/** Where an insight may go, in order: its repository, then its one person's setup. */
function candidatesOf(insight: InsightEvidence) {
  const [owner] = insight.owners;
  return [
    ...(insight.repo
      ? [
          {
            key: `repo:${insight.repo}`,
            repo: insight.repo,
            owner: null,
            scope: { repo: insight.repo },
            workflow: "repo_scoped" as const,
          },
        ]
      : []),
    ...(insight.owners.length === 1
      ? [
          {
            key: `personal:${owner}`,
            repo: null,
            owner,
            scope: { personal: owner },
            workflow: "personal_only" as const,
          },
        ]
      : []),
  ];
}

/**
 * The insight's weight and audience, and the scope it goes to: the first
 * candidate (its repository, then its one person's setup) where it is
 * eligible.
 */
async function route(params: {
  run: RunContext;
  insight: InsightEvidence;
  corpus: Corpus;
  feedback: FeedbackCache;
  teamPeople: number;
}): Promise<{
  plan: InsightPlan;
  scope: Omit<PlannedScope, "insights"> | null;
}> {
  const { run, insight, corpus, feedback, teamPeople } = params;
  let plan: InsightPlan | null = null;
  for (const candidate of candidatesOf(insight)) {
    const answer = corpus.ask(insight, candidate.scope);
    const newest = insight.days.at(-1) ?? run.now;
    const weighed = dreamerCore.weigh({
      support: answer.support,
      distinct_users: insight.owners.length,
      distinct_days: insight.days.length,
      age_days: daysBetween(newest, run.now),
      frictions: answer.frictions,
    });
    // A dismissed proposal leaves other changes of the insight open: the
    // sink holds that intent back at resolve_target.
    const dismissed = (await feedback.get(insight.repo)).dismissed.some(
      (d) =>
        d.targetType === "insight" &&
        sameIntent(
          { pieces: d.pieces.map(dreamerPieceId), prompts: d.prompts },
          intentOf(insight),
        ),
    );
    const verdict = dreamerCore.eligibility({
      repo: insight.repo
        ? { bound: { uploaders: answer.stats.users } }
        : "unbound",
      workflow: candidate.workflow,
      distinct_users: insight.owners.length,
      distinct_days: insight.days.length,
      weight: weighed.weight,
      dismissal: dismissed ? "dismissed" : "active",
      team_people: teamPeople,
    });
    if ("eligible" in verdict) {
      // D50: one agent per repository, whatever its insights' people;
      // the sink keeps a change of too few people out of the repository.
      return {
        plan: {
          weight: weighed.weight,
          budget: weighed.budget,
          audience: verdict.eligible,
          scope: candidate.key,
        },
        scope: {
          key: candidate.key,
          repo: candidate.repo,
          owner: candidate.owner,
          stats: answer.stats,
        },
      };
    }
    plan ??= {
      weight: weighed.weight,
      budget: weighed.budget,
      audience: insight.owners.length >= teamPeople ? "team" : "personal",
      scope: null,
    };
  }
  // Evidence of several people across repositories has no scope.
  return {
    plan: plan ?? { weight: 0, budget: 0, audience: "team", scope: null },
    scope: null,
  };
}

/**
 * The scope's sink context and agent input, pinned: its insights' cited
 * pieces, the setups of the people it may edit for, its feedback, and its
 * insights' index with their weights and budgets.
 */
async function pin(params: {
  run: RunContext;
  state: CuratorStage;
  scope: PlannedScope;
  plans: Record<string, InsightPlan>;
  feedback: FeedbackCache;
  corpus: Corpus;
  teamPeople: number;
  /** The people's setups pinned so far; this scope's owners are added. */
  setups: Record<string, PersonalSetup>;
}): Promise<ScopeProgress> {
  const { run, state, scope, plans, setups } = params;
  const { stats } = scope;
  const fed = await scopeFeedback({
    feedback: params.feedback,
    repo: scope.repo,
    insights: scope.insights,
  });
  const kept = scope.insights;
  const citations: Record<DreamerPieceId, Wire.LivePiece> = {};
  for (const insight of kept) {
    for (const entry of insight.entries) {
      const piece = pieceOf(entry);
      if (piece in citations) continue;
      const ref = state.refs[entry.id];
      const version = ref ? state.evidence[ref.recordId] : undefined;
      if (!version) continue;
      citations[piece] = {
        owner: entry.person,
        day: entry.day,
        repo: entry.repo,
        ...(entry.canonical_repo
          ? { canonical_repo: entry.canonical_repo }
          : {}),
        content_hash: version,
        friction: {
          tool_errors: params.corpus.frictionOf.get(piece) ?? 0,
          user_interruptions: 0,
        },
      };
    }
  }
  // A repository scope's insights of too few people for the team can
  // still go to their person's own setup.
  const owners = scope.owner
    ? [scope.owner]
    : unique(
        kept
          .filter((insight) => plans[insight.id].audience === "personal")
          .flatMap((insight) => insight.owners),
      ).sort();
  for (const owner of owners) {
    setups[owner] ??= await personalSetup({
      organizationId: run.organizationId,
      owner,
    });
  }
  const budget = Math.max(
    0,
    ...kept.map((insight) => plans[insight.id].budget),
  );
  const { index } = scopeEvidence(state, kept);
  return {
    key: scope.key,
    repo: scope.repo,
    owner: scope.owner,
    insights: kept.map((insight) => insight.id),
    checkout: null,
    context: {
      org: run.organizationId,
      run_day: run.now,
      citations,
      insights: Object.fromEntries(
        kept.map((insight) => [
          insight.id,
          insight.pieces.filter((piece) => piece in citations),
        ]),
      ),
      insight_prompts: Object.fromEntries(
        kept.map((insight) => [
          insight.id,
          Object.fromEntries(
            [...insight.prompts].filter(([piece]) => piece in citations),
          ),
        ]),
      ),
      corpus: {
        eligible_pieces: stats.eligible_pieces,
        uploaders: stats.users,
      },
      weight: {},
      batch_budget: budget,
      dismissals: fed.dismissals,
      checkout: null,
      documented: [],
    },
    teamPeople: params.teamPeople,
    owners,
    input: {
      corpus_stats: {
        eligible_pieces: stats.eligible_pieces,
        uploaders: stats.users,
      },
      insights: index.map((item): InsightBrief => ({
        ...item,
        weight: plans[item.insight_id].weight,
        budget_lines: plans[item.insight_id].budget,
      })),
      budgets: { batch_lines: budget },
      rejected_feedback: fed.rejected.map((item) => item.wire),
      dismissed_insight_keys: fed.dismissedInsights,
    },
    rejected: fed.rejected,
    turns: [],
    receipts: [],
    outcome: null,
  };
}

const PERSONAL_SKILL_ROOT = "~/.claude/skills";

/**
 * A person's own setup as their `archestra` program uploaded it: the
 * personal rule file and skills, with their texts as frozen bases. Settings
 * files are never uploaded (they hold tokens), so none can be a target.
 */
async function personalSetup(params: {
  organizationId: string;
  owner: string;
}): Promise<PersonalSetup> {
  const items = (
    await AgentSetupItemModel.findForUser({
      organizationId: params.organizationId,
      userId: params.owner,
    })
  ).filter((item) => item.scope === "personal" && item.path.startsWith("~/"));
  const frozen: Wire.FrozenTarget[] = [];
  const freeze = (itemPath: string, text: string) =>
    frozen.push({
      destination: { kind: "personal", owner: params.owner, path: itemPath },
      text,
      hash: dreamerCore.frozenTargetHash(text),
    });
  const rule = items.find((item) => item.kind === "rule") ?? null;
  if (rule) freeze(rule.path, rule.text);
  const skills: Record<string, string> = {};
  for (const item of items) {
    if (item.kind !== "skill" || !item.name || item.name in skills) continue;
    skills[item.name] = item.path;
    freeze(item.path, item.text);
  }
  return {
    inventory: {
      rule: rule?.path ?? null,
      settings: [],
      skills,
      skill_root: PERSONAL_SKILL_ROOT,
    },
    frozen,
  };
}

function daysBetween(from: string, to: string): number {
  const ms = Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`);
  return Math.max(0, Math.round(ms / 86_400_000));
}
