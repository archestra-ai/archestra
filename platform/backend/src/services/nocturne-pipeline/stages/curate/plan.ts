import path from "node:path";
import type * as Wire from "@archestra/nocturne-rs/wire";
import AgentSetupItemModel from "@/models/agent-setup-item";
import { nocturneFeedback } from "@/models/nocturne-feedback";
import NocturneRecordModel from "@/models/nocturne-record";
import NocturneSettingsModel from "@/models/nocturne-settings";
import { nocturneCore } from "../../core";
import type { RunContext } from "../../run/context";
import { pool } from "../../run/pool";
import type { CuratorStage } from "../../run/state";
import { withScopeCheckout } from "./checkout";
import { runFacts, windowStart } from "./evidence";
import { landedProposals } from "./landed";
import {
  type CuratorProgress,
  type PersonalSetup,
  type ScopeProgress,
  unique,
} from "./progress";

/**
 * The core's plan of the run's scopes (`nocturne_core::plan`), each pinned
 * with what only the host knows: its people's own setups, their steering and
 * the scope's landed proposals. The rule sections that sessions of a planned
 * repository had no use for join the run's insights first.
 */
export async function planScopes(params: {
  run: RunContext;
  state: CuratorStage;
  signal: AbortSignal;
}): Promise<CuratorProgress> {
  const { run, state } = params;
  const { organizationId } = run;
  const { team_people } = await run.thresholds();
  const corpus = await NocturneRecordModel.findCorpusWindow({
    organizationId,
    since: windowStart(run),
  });
  const labels = await nocturneFeedback.badLabels(organizationId);
  const planned = () =>
    nocturneCore.curatorPlan(
      {
        org: organizationId,
        run_day: run.now,
        run: runFacts(state),
        corpus,
        labels,
      },
      team_people,
    );
  const first = planned();
  const idle = await idleSections({
    ...params,
    corpus,
    teamPeople: team_people,
    repos: first.scopes.flatMap(({ repo }) => (repo === null ? [] : [repo])),
  });
  state.insights.push(...idle.insights);
  const plan = idle.insights.length > 0 ? planned() : first;
  const steering =
    await NocturneSettingsModel.effectiveInstructions(organizationId);
  const scopes: ScopeProgress[] = [];
  const setups: Record<string, PersonalSetup> = {};
  for (const scope of plan.scopes) {
    for (const owner of scope.owners) {
      setups[owner] ??= await personalSetup({
        organizationId,
        owner,
        repos: new Set(plan.worked[owner]),
      });
    }
    scopes.push({
      ...scope,
      // The commit whose rule files the insights are about.
      checkout: idle.commits.get(scope.repo ?? "") ?? null,
      input: {
        ...scope.input,
        org_instructions: steering.organization,
        // A repository scope's brief is shared with its team, whoever's
        // setups it may edit: only a person's own scope reads their steering.
        personal_instructions:
          scope.owner === null
            ? null
            : (steering.personal.get(scope.owner) ?? null),
      },
      landed: await landedProposals({ organizationId, scope }),
      turns: [],
      receipts: [],
      outcome: null,
    });
  }
  return { scopes, setups };
}

// === internal ===

const PERSONAL_SKILL_ROOT = "~/.claude/skills";

const CHECKOUT_CONCURRENCY = 6;

/**
 * What the sessions of each repository had in their context and no use for,
 * as insights, with the commits read. One that cannot be read has none: its
 * scope abstains later, with the reason.
 */
async function idleSections(params: {
  run: RunContext;
  state: CuratorStage;
  signal: AbortSignal;
  corpus: Wire.CorpusPiece[];
  teamPeople: number;
  repos: string[];
}): Promise<{
  insights: Wire.RunInsight[];
  commits: Map<string, { commitSha: string }>;
}> {
  const { run, state, corpus, repos } = params;
  const found = new Map<string, Wire.RunInsight[]>();
  const commits = new Map<string, { commitSha: string }>();
  await pool({
    items: repos,
    limit: CHECKOUT_CONCURRENCY,
    signal: params.signal,
    fn: async (repo) => {
      await withScopeCheckout({ run, repo }, async ({ commit, index }) => {
        commits.set(repo, { commitSha: commit });
        const { idle } = nocturneCore.guidance({ repo, index, corpus });
        const insights = nocturneCore.loadInsights(
          { org: run.organizationId, repo, idle, entries: state.entries },
          params.teamPeople,
        );
        found.set(repo, insights);
      });
    },
  });
  // In the plan's order, whichever checkout was read first.
  return { insights: repos.flatMap((repo) => found.get(repo) ?? []), commits };
}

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
