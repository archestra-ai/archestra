import path from "node:path";
import type * as Wire from "@archestra/nocturne-rs/wire";
import AgentSetupItemModel from "@/models/agent-setup-item";
import {
  type NocturnePieceId,
  nocturnePieceId,
} from "@/models/nocturne-evidence";
import { sameIntent } from "@/models/nocturne-feedback";
import NocturneRecordModel from "@/models/nocturne-record";
import NocturneSettingsModel, {
  type NocturneEffectiveInstructions,
} from "@/models/nocturne-settings";
import { nocturneCore } from "../../core";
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
import { landedProposals } from "./landed";
import {
  type CuratorProgress,
  type InsightBrief,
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
    if (!routed) continue;
    plans[insight.id] = routed.plan;
    const scope = scopes.get(routed.scope.key) ?? {
      ...routed.scope,
      insights: [],
    };
    scope.insights.push(insight);
    scopes.set(routed.scope.key, scope);
  }

  const progress: ScopeProgress[] = [];
  const setups: Record<string, PersonalSetup> = {};
  const steering = await NocturneSettingsModel.effectiveInstructions(
    run.organizationId,
  );
  const pinning = {
    run,
    state,
    plans,
    feedback,
    corpus,
    teamPeople,
    setups,
    steering,
  };
  for (const scope of [...scopes.values()].sort((a, b) =>
    a.key.localeCompare(b.key),
  )) {
    progress.push(await pin({ ...pinning, scope }));
  }
  return { scopes: progress, setups };
}

// === internal ===

/** A routed insight's weight and token budget, and whose setup it may go to. */
type InsightPlan = {
  weight: number;
  budgetTokens: number;
  audience: Wire.Audience;
};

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
  frictionOf: Map<NocturnePieceId, number>;
  /** The canonical repos each person worked in during the window. */
  reposOf: Map<string, Set<string>>;
};

/** The core's answers about the window's corpus, for each insight's candidate scopes. */
async function corpusOf(
  run: RunContext,
  evidence: InsightEvidence[],
): Promise<Corpus> {
  const window = await NocturneRecordModel.findCorpusWindow({
    organizationId: run.organizationId,
    since: windowStart(run),
  });
  // A piece the window lists twice (a skipped piece two uploads share) is
  // one piece.
  const ids = new Set<NocturnePieceId>();
  const pieces = window.flatMap((piece) => {
    const id = nocturnePieceId(piece);
    return ids.has(id) ? [] : (ids.add(id), [{ ...piece, id }]);
  });

  const queries = evidence.flatMap((insight) =>
    candidatesOf(insight).map(({ scope }) => ({
      insight: insight.id,
      scope,
      citations: insight.pieces,
    })),
  );
  const answers = nocturneCore.corpusEvaluate({
    pieces: pieces.map((piece) => ({
      key: piece.id,
      owner: piece.userId,
      day: piece.day,
      canonical_repo: piece.canonicalRepo,
      skipped: piece.skipped,
      task_only: piece.taskOnly,
      // The friction is kept as its value: all of it as tool errors.
      friction: { tool_errors: piece.friction, user_interruptions: 0 },
      failures: [],
      recovered: 0,
      skills: piece.skills,
    })),
    now: run.now,
    window: { days: WINDOW_DAYS },
    queries: queries.map(({ scope, citations }) => ({ scope, citations })),
  });
  const reposOf = new Map<string, Set<string>>();
  for (const piece of pieces) {
    if (!piece.canonicalRepo) continue;
    const repos = reposOf.get(piece.userId) ?? new Set<string>();
    reposOf.set(piece.userId, repos.add(piece.canonicalRepo));
  }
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
    frictionOf: new Map(pieces.map((piece) => [piece.id, piece.friction])),
    reposOf,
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
 * The first candidate scope the insight is eligible in, with its weight and
 * audience there; null when it is eligible in none (evidence of several
 * people across repositories has no candidate).
 */
async function route(params: {
  run: RunContext;
  insight: InsightEvidence;
  corpus: Corpus;
  feedback: FeedbackCache;
  teamPeople: number;
}) {
  const { run, insight, corpus, feedback, teamPeople } = params;
  for (const candidate of candidatesOf(insight)) {
    const answer = corpus.ask(insight, candidate.scope);
    const newest = insight.days.at(-1) ?? run.now;
    const weighed = nocturneCore.weigh({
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
          { pieces: d.pieces.map(nocturnePieceId), prompts: d.prompts },
          intentOf(insight),
        ),
    );
    const verdict = nocturneCore.eligibility({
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
          budgetTokens: weighed.budget_tokens,
          audience: verdict.eligible,
        },
        scope: {
          key: candidate.key,
          repo: candidate.repo,
          owner: candidate.owner,
          stats: answer.stats,
        },
      };
    }
  }
  return null;
}

/** The scope's sink context and agent input, pinned at planning. */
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
  steering: NocturneEffectiveInstructions;
}): Promise<ScopeProgress> {
  const { run, state, scope, plans, setups } = params;
  const { stats, insights: kept } = scope;
  const fed = await scopeFeedback({
    feedback: params.feedback,
    repo: scope.repo,
    owner: scope.owner,
    insights: kept,
  });
  const citations: Record<NocturnePieceId, Wire.LivePiece> = {};
  for (const insight of kept) {
    for (const entry of insight.entries) {
      const piece = pieceOf(entry);
      if (piece in citations) continue;
      const ref = state.refs[entry.id];
      if (!ref || !state.evidence[ref.recordId]) continue;
      citations[piece] = {
        owner: entry.person,
        day: entry.day,
        repo: entry.repo,
        ...(entry.canonical_repo
          ? { canonical_repo: entry.canonical_repo }
          : {}),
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
      repos: params.corpus.reposOf.get(owner) ?? new Set(),
    });
  }
  const budget = Math.max(
    0,
    ...kept.map((insight) => plans[insight.id].budgetTokens),
  );
  const { index } = scopeEvidence(state, kept);
  const peopleOf = new Map(
    kept.map((insight) => [insight.id, insight.owners.length]),
  );
  const corpus: Wire.CorpusStats = {
    eligible_pieces: stats.eligible_pieces,
    uploaders: stats.users,
  };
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
      // A rule or skill edit must rest on a failure: the pieces where each insight's problems are.
      insight_problems: Object.fromEntries(
        kept.map((insight) => [
          insight.id,
          unique(
            insight.entries
              .filter((entry) => entry.kind === "problem")
              .map(pieceOf),
          ).filter((piece) => piece in citations),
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
      corpus,
      skill_pieces: stats.skill_pieces,
      weight: {},
      batch_budget_tokens: budget,
      dismissals: fed.dismissals,
      checkout: null,
      documented: [],
    },
    owners,
    repos: scope.owner
      ? [...(params.corpus.reposOf.get(scope.owner) ?? [])].sort()
      : [],
    input: {
      corpus_stats: corpus,
      insights: index
        .map((item): InsightBrief => ({
          ...item,
          weight: plans[item.insight_id].weight,
          people: peopleOf.get(item.insight_id) ?? 0,
          audience: plans[item.insight_id].audience,
        }))
        .sort(
          (a, b) =>
            b.weight - a.weight || a.insight_id.localeCompare(b.insight_id),
        ),
      // The cap over one file's proposals stays with the sink: read here, it
      // passes for a budget of the whole scope.
      budgets: { team_people: params.teamPeople },
      dismissed_insight_keys: fed.dismissedInsights,
      org_instructions: params.steering.organization,
      // A repository scope's brief is shared with its team, whoever's
      // setups it may edit: only a person's own scope reads their steering.
      personal_instructions:
        scope.owner === null
          ? null
          : (params.steering.personal.get(scope.owner) ?? null),
    },
    rejected: fed.rejected,
    landed: await landedProposals({
      organizationId: run.organizationId,
      scope,
    }),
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
 * Their uploaded skills of the repositories they worked in this window are
 * kept by name alone, so no new personal skill shadows one; their own upload
 * is the only source, never the organization's checkouts.
 */
async function personalSetup(params: {
  organizationId: string;
  owner: string;
  /** The canonical repos the person worked in during the window. */
  repos: Set<string>;
}): Promise<PersonalSetup> {
  const uploaded = await AgentSetupItemModel.findForUser({
    organizationId: params.organizationId,
    userId: params.owner,
  });
  const items = uploaded.filter(
    (item) => item.scope === "personal" && item.path.startsWith("~/"),
  );
  const frozen: Wire.FrozenTarget[] = [];
  const modified: Record<string, string> = {};
  const freeze = (item: (typeof items)[number]) => {
    frozen.push({
      destination: { kind: "personal", owner: params.owner, path: item.path },
      text: item.text,
      hash: nocturneCore.frozenTargetHash(item.text),
    });
    if (item.deviceMtime) modified[item.path] = item.deviceMtime.toISOString();
  };
  const rule = items.find((item) => item.kind === "rule") ?? null;
  if (rule) freeze(rule);
  const skills: Record<string, string> = {};
  for (const item of items) {
    if (item.kind !== "skill" || !item.name || item.name in skills) continue;
    skills[item.name] = item.path;
    freeze(item);
  }
  return {
    inventory: {
      rule: rule?.path ?? null,
      settings: [],
      skills,
      skill_root: PERSONAL_SKILL_ROOT,
      repo_skills: repoSkillNames(uploaded, params.repos),
    },
    frozen,
    modified,
  };
}

/**
 * The names of the uploaded skills of `repos`: a skill's own name, else its
 * folder's. A repository is named as the rest of the pipeline names it.
 */
function repoSkillNames(
  items: Awaited<ReturnType<typeof AgentSetupItemModel.findForUser>>,
  repos: Set<string>,
): string[] {
  const names = items.flatMap((item) => {
    if (item.kind !== "skill" || item.scope === "personal") return [];
    if (!("repo" in item.scope)) return [];
    const remote = item.scope.repo;
    const repo =
      nocturneCore.canonicalRepo({ remote }) ??
      nocturneCore.canonicalRepo({ remote: `https://${remote.trim()}` });
    if (!repo || !repos.has(repo)) return [];
    const file = path.posix.basename(item.path);
    const folder = path.posix.basename(path.posix.dirname(item.path));
    const name = item.name.trim() || (file === "SKILL.md" ? folder : file);
    return name ? [name] : [];
  });
  return unique(names).sort();
}

function daysBetween(from: string, to: string): number {
  const ms = Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`);
  return Math.max(0, Math.round(ms / 86_400_000));
}
