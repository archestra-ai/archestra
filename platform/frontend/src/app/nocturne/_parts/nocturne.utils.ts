import {
  type NocturneChangeKind,
  NocturneChangeKindSchema,
  type NocturneEntry,
  type NocturneHandoff,
  type NocturneHandoffOwner,
  type NocturneInsightKind,
  type NocturneProposalBody,
  type NocturneProposalFit,
  NocturneProposalFitSchema,
  type NocturneScope,
  type NocturneSkipReason,
  NocturneSkipReasonSchema,
} from "@archestra/shared/nocturne";
import { format } from "date-fns/format";
import { parseISO } from "date-fns/parseISO";
import type { NocturneProposal, NocturneRun } from "./nocturne.query";

export const CHANGE_KIND_LABELS: Record<NocturneChangeKind, string> = {
  rule: "Rule",
  skill_edit: "Skill edit",
  new_skill: "New skill",
  setup: "Setup change",
  handoff: "Handoff",
};

export const HANDOFF_OWNER_LABELS: Record<NocturneHandoffOwner, string> = {
  coding_agent: "Coding agent",
  human: "Human",
};

export const SKIP_REASON_LABELS: Record<NocturneSkipReason, string> = {
  already_covered: "Already covered",
  no_matching_sink: "No place to put it yet",
  not_actionable: "Nothing to act on",
  // A team's insight needs people; a person's own needs days.
  insufficient_audience: "Too few people or days",
  dismissed: "Dismissed earlier",
  pending_stands: "An open proposal covers it",
  withdraw_pending: "Its open proposal was withdrawn",
};

export const INSIGHT_KIND_LABELS: Record<NocturneInsightKind, string> = {
  problem: "Problem",
  chore: "Chore",
  load: "Unused rule text",
};

export const SCOPE_LABELS: Record<NocturneScope, string> = {
  personal: "Personal",
  team: "Team",
};

/**
 * Whom a proposal or insight is for. The local app has one person: a team
 * one there is a change to a repository's files, so it is named by its
 * repository, such as "archestra" for `github.com/archestra-ai/archestra`.
 */
export function scopeLabel(
  item: { scope: NocturneScope; repo: string | null },
  local: boolean,
): string {
  if (!local || item.scope !== "team") return SCOPE_LABELS[item.scope];
  const name = item.repo
    ?.replace(/\.git$/, "")
    .split("/")
    .filter(Boolean)
    .at(-1);
  return name ?? "Repository";
}

/** What the For of a proposal or insight means, as its hint says it. */
export function scopeHint(local: boolean): string {
  return local
    ? "A repository: a change to that repository's files in your checkout. Personal: your own setup."
    : "Team: enough people back it for a change to a repository. Personal: for one person's own setup.";
}

/** A commit as the UI shows it: its first seven characters. */
export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/** "#3 · 14 Dec, 10:42 · 3f2a9c1" */
export function runLabel(run: NocturneRun): string {
  return [
    `#${run.seq}`,
    format(new Date(run.startedAt), "d MMM, HH:mm"),
    shortSha(run.pipelineVersion),
  ].join(" · ");
}

/**
 * Where the run is: "Queued", "Grouper · 12 calls · 300 pieces",
 * "Done · 41 calls · 300 pieces", "Failed: <error>". A run counts session
 * records, the pieces of sessions cut at their compactions. `separator`
 * joins the parts (", " writes them as a phrase).
 */
export function runStatusLabel(run: NocturneRun, separator = " · "): string {
  if (run.status === "failed") return `Failed: ${run.error ?? "unknown error"}`;
  if (run.status === "queued") return "Queued";
  if (run.status === "running" && run.stage === "miner") {
    return [
      `Miner ${run.sessionsMined}/${run.sessions ?? 0}`,
      costLabel(run.costUsd),
    ]
      .filter(Boolean)
      .join(separator);
  }
  const step =
    run.status === "done"
      ? "Done"
      : run.stage === "curator"
        ? "Curator"
        : run.stage === "grouper"
          ? "Grouper"
          : "Reading sessions";
  const calls = countLabel(run.callsDone, "call", "calls");
  const pieces =
    run.sessions === null ? null : countLabel(run.sessions, "piece", "pieces");
  // A done run keeps a note of what it could not finish.
  const notice = run.status === "done" ? run.error : null;
  return [step, calls, pieces, costLabel(run.costUsd), notice]
    .filter(Boolean)
    .join(separator);
}

/** "$0.0090", "$1.24": what a local run spent; null when it is not known. */
export function costLabel(costUsd: number | null | undefined): string | null {
  if (costUsd === null || costUsd === undefined) return null;
  return `$${costUsd.toFixed(costUsd < 0.1 ? 4 : 2)}`;
}

/** A session day (`YYYY-MM-DD`) or a timestamp as "3 Dec". */
export function formatDay(day: string): string {
  return format(parseISO(day), "d MMM");
}

/** "4 of 243"; just "4" when the total is not known. */
export function ofLabel(n: number, m: number | null): string {
  return m === null ? `${n}` : `${n} of ${m}`;
}

/** What an item's pieces are, and how many of the run's it comes from. */
export function piecesHint(pieces: number, corpus: number | null): string {
  const of = corpus === null ? "" : ` of the ${corpus}`;
  const looked = corpus === null ? "" : " the run looked at";
  return `It comes from ${pieces}${of} pieces${looked}: session records, one per stretch of a session between compactions.`;
}

/** "3 problems · 1 task"; a kind with none is left out. */
export function entryCountsLabel(item: {
  problemCount: number;
  taskCount: number;
}): string {
  return [
    item.problemCount > 0 &&
      countLabel(item.problemCount, "problem", "problems"),
    item.taskCount > 0 && countLabel(item.taskCount, "task", "tasks"),
  ]
    .filter(Boolean)
    .join(" · ");
}

/** "1 repo", "2 people" */
export function countLabel(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The names of the people the entries come from, and their repos. */
export function entrySources(entries: NocturneEntry[]) {
  return {
    people: [
      ...new Map(
        entries.map((entry) => [entry.userId, entry.userName]),
      ).values(),
    ].sort((a, b) => a.localeCompare(b)),
    repos: [
      ...new Set(entries.map((entry) => entry.repo).filter(Boolean)),
    ].sort(),
  };
}

/** The proposal's name: a handoff's title, the curator's rationale, or what it changes. */
export function proposalTitle(proposal: NocturneProposal): string {
  return (
    proposal.body.handoff?.title || proposal.body.rationale || proposal.target
  );
}

type DiffLine = { kind: "add" | "remove"; text: string };

/** One file of a change, as a diff. */
export type DiffFile = { path: string; lines: DiffLine[] };

/**
 * The change as a diff per file: the file it goes to, with each edit's `old`
 * lines removed and its `new` lines added, in order (an edit with an empty
 * `old` only adds, one with an empty `new` only removes); then each other
 * file of a multi-file setup; then each reference file of a new skill, added
 * whole in `references/` beside its SKILL.md, where apply writes it. A
 * handoff goes to no file, so it has no diff.
 */
export function proposalDiff(proposal: NocturneProposal): DiffFile[] {
  const lines = (kind: DiffLine["kind"], text: string): DiffLine[] =>
    splitLines(text).map((line) => ({ kind, text: line }));
  const editLines = (edits: NocturneProposalBody["edits"]): DiffLine[] =>
    edits.flatMap((edit) => [
      ...lines("remove", edit.old),
      ...lines("add", edit.new),
    ]);
  const { to, edits, additional_files, new_skill } = proposal.body;
  if (to.path === null) return [];
  const skillFolder = to.path.split("/").slice(0, -1).join("/");
  const references =
    proposal.changeKind === "new_skill" ? (new_skill?.references ?? []) : [];
  return [
    { path: to.path, lines: editLines(edits) },
    ...additional_files.map((file) => ({
      path: file.path,
      lines: editLines(file.edits),
    })),
    ...references.map((reference) => ({
      path: `${skillFolder}/references/${reference.file.trim()}`,
      lines: lines("add", reference.text),
    })),
  ];
}

/**
 * The proposals of the kind (undefined for all): those still to decide on,
 * then the decided ones, each in the review order the server listed them in
 * (the nocturne core's, which no browser code repeats). A proposal's page
 * steps through them in this order.
 */
export function listProposals<
  T extends Pick<NocturneProposal, "apply" | "label" | "changeKind">,
>(proposals: T[], kind: NocturneChangeKind | undefined): T[] {
  const listed = proposals.filter(
    (proposal) => kind === undefined || proposal.changeKind === kind,
  );
  return [
    ...listed.filter((proposal) => !isDecided(proposal)),
    ...listed.filter(isDecided),
  ];
}

/** Whether something became of the proposal: it was applied or dismissed. */
export function isDecided(
  proposal: Pick<NocturneProposal, "apply" | "label">,
): boolean {
  return proposalStatusLabel(proposal) !== "New";
}

/**
 * What became of the proposal, in a word or two. An apply that waits or
 * failed changed nothing yet; the proposal's page says where it is.
 */
export function proposalStatusLabel({
  apply,
  label,
}: Pick<NocturneProposal, "apply" | "label">): string {
  // A change being undone is still there until the computer says otherwise.
  if (apply?.state === "done" || apply?.state === "undoing") {
    return apply.sink === "pull_request" && apply.pullRequestState !== "merged"
      ? "PR opened"
      : "Applied";
  }
  return label?.label === "bad" ? "Dismissed" : "New";
}

/**
 * The proposal with its budget and fits read as the server reads a stored
 * body: without `budget_tokens` it was made before budgets were in tokens, so
 * its budget and every fit are unknown; a fit not in tokens is unknown too.
 * A null one is no limit.
 * The local app's server passes stored bodies through as they are, so one
 * stored there before keeps its line counts.
 */
export function withTokenBudget<T extends Pick<NocturneProposal, "body">>(
  proposal: T,
): T {
  const { body } = proposal;
  const inTokens = body.budget_tokens !== undefined;
  const fitOf = (fit: unknown): NocturneProposalFit | null =>
    (inTokens && NocturneProposalFitSchema.safeParse(fit).data) || null;
  return {
    ...proposal,
    body: {
      ...body,
      budget_tokens: inTokens ? body.budget_tokens : null,
      fit: fitOf(body.fit),
      additional_files: body.additional_files.map((file) => ({
        ...file,
        fit: fitOf(file.fit),
      })),
    },
  };
}

/** "0.42" */
export function weightLabel(weight: number): string {
  return weight.toFixed(2);
}

/**
 * "576 tokens", or "no limit" for files no agent loads; "—" for a proposal
 * made before budgets were in tokens, which has no fit either.
 */
export function budgetLabel(
  budget: number | null,
  fit: NocturneProposalFit | null,
): string {
  if (budget !== null) return countLabel(budget, "token", "tokens");
  return fit === null ? "—" : "no limit";
}

/** Tokens changed, of the budget if there is one, and the file's net growth: "12/576 · +4 tok". */
export function changeLabel(
  fit: NocturneProposalFit,
  budget: number | null,
): string {
  const net = fit.net_tokens > 0 ? `+${fit.net_tokens}` : `${fit.net_tokens}`;
  const changed =
    budget === null
      ? `${fit.changed_tokens}`
      : `${fit.changed_tokens}/${budget}`;
  return `${changed} · ${net} tok`;
}

/** The file's tokens, and how many it could gain: "120 · up to +60 tok"; "not known" when it was not read. */
export function sizeLabel(fit: NocturneProposalFit): string {
  if (fit.base_tokens === null) return "not known";
  return fit.allowed_growth_tokens === null
    ? countLabel(fit.base_tokens, "token", "tokens")
    : `${fit.base_tokens} · up to +${fit.allowed_growth_tokens} tok`;
}

/** A handoff as a plain-text prompt to paste into a coding agent. */
export function handoffPrompt(handoff: NocturneHandoff): string {
  return [
    handoff.title,
    `Problem:\n${handoff.problem}`,
    `Recommended action:\n${handoff.recommended_action}`,
    ...(handoff.done_condition
      ? [`Done when:\n${handoff.done_condition}`]
      : []),
    ...(handoff.policy ? policyParts(handoff.policy) : []),
  ].join("\n\n");
}

/** A handoff's policy rules and the traces that tried them, each with its label. */
function policyParts(policy: NonNullable<NocturneHandoff["policy"]>): string[] {
  const { repository, rules, risk, allowed } = policy;
  return [
    ...(repository ? [`Policy repository:\n${repository}`] : []),
    `Rules to add before the policy's own [[policy.tool]] tables:\n${rules.trim()}`,
    `Validation of what the rules stop (.appa):\n${risk.trim()}`,
    `Validation of what still goes through (.appa):\n${allowed.trim()}`,
  ];
}

/** A pull request's link as `owner/repo#12`; another link as it is. */
export function pullRequestLabel(url: string): string {
  const match = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(url);
  return match ? `${match[1]}#${match[2]}` : url;
}

/** A run's curator trajectories page, open on one scope when given. */
export function trajectoriesHref(runId: string, scopeKey?: string): string {
  const base = `/nocturne/runs/${runId}/trajectories`;
  return scopeKey ? `${base}?scope=${encodeURIComponent(scopeKey)}` : base;
}

/** The query a list adds to an item's link, so its page steps over that list. */
export function listQuery(params: {
  runId: string | undefined;
  owner: string | undefined;
  kind?: NocturneChangeKind;
}): string {
  const query = new URLSearchParams();
  if (params.runId) query.set("run", params.runId);
  if (params.owner) query.set("owner", params.owner);
  if (params.kind) query.set("kind", params.kind);
  const text = query.toString();
  return text ? `?${text}` : "";
}

// === The owner filter ===

/**
 * Which items a Nocturne list shows: all, mine (only mine, not the team's),
 * the team's, or one person's (a nocturne admin's pick).
 */
export type OwnerFilter =
  | { kind: "all" }
  | { kind: "mine" }
  | { kind: "team" }
  | { kind: "person"; userId: string };

/** The `owner` URL parameter; missing is all. */
export function parseOwnerFilter(raw: string | null): OwnerFilter {
  switch (raw) {
    case null:
    case "":
    case OWNER_ALL:
      return { kind: "all" };
    case OWNER_MINE:
      return { kind: "mine" };
    case OWNER_TEAM:
      return { kind: "team" };
    default:
      return { kind: "person", userId: raw };
  }
}

/** The filter as the URL and the server spell it; null for all. */
export function serializeOwnerFilter(owner: OwnerFilter): string | null {
  switch (owner.kind) {
    case "all":
      return null;
    case "mine":
      return OWNER_MINE;
    case "team":
      return OWNER_TEAM;
    case "person":
      return owner.userId;
  }
}

/** The owner a list asks the server for; undefined for all. */
export function ownerQuery(
  owner: OwnerFilter,
  tab: "records" | "items",
): string | undefined {
  // A record is never the team's: that pick shows all records.
  if (tab === "records" && owner.kind === "team") return undefined;
  return serializeOwnerFilter(owner) ?? undefined;
}

/** The owner select's value for all, which the URL leaves out. */
export const OWNER_ALL = "all";

// === The kind filter ===

/** The `kind` URL parameter of the proposals; undefined for all kinds. */
export function parseKindFilter(
  raw: string | null,
): NocturneChangeKind | undefined {
  return NocturneChangeKindSchema.safeParse(raw).data;
}

/** The kind select's value for all, which the URL leaves out. */
export const KIND_ALL = "all";

// === The insight outcome filter ===

/**
 * What became of an insight in the last run that curated it: a proposal, or
 * one reason it got none.
 */
export type InsightOutcome = "proposed" | NocturneSkipReason;

/** The outcome select's value for all, which the URL leaves out. */
export const OUTCOME_ALL = "all";

export function parseOutcomeFilter(
  raw: string | null,
): InsightOutcome | undefined {
  if (raw === "proposed") return raw;
  return NocturneSkipReasonSchema.safeParse(raw).data;
}

/** The insights of `outcome`; all of them when it is undefined. */
export function insightsWithOutcome<
  T extends { proposalCount: number; skipReason: NocturneSkipReason | null },
>(insights: T[], outcome: InsightOutcome | undefined): T[] {
  if (outcome === undefined) return insights;
  if (outcome === "proposed") {
    return insights.filter((insight) => insight.proposalCount > 0);
  }
  return insights.filter((insight) => insight.skipReason === outcome);
}

// === The run filter ===

/** Which run a list shows: what is up for review, or one run's items. */
export type RunFilter = { kind: "review" } | { kind: "run"; id: string };

/** The lists that a run filter narrows. */
export type RunTab = "proposals" | "insights";

/**
 * The `run` URL parameter: one of `runIds` (newest first), or else the tab's
 * default.
 */
export function parseRunFilter(
  raw: string | null,
  tab: RunTab,
  runIds: string[],
): RunFilter {
  if (raw !== null && runIds.includes(raw)) return { kind: "run", id: raw };
  return defaultRunFilter(tab, runIds);
}

/**
 * Proposals default to what is up for review, which the server works out
 * (the last finished run's, and those still unlabeled from before). Insights
 * default to the newest run; before the first run, the list asks for no run.
 */
export function defaultRunFilter(tab: RunTab, runIds: string[]): RunFilter {
  const [latest] = runIds;
  if (tab === "proposals" || latest === undefined) return { kind: "review" };
  return { kind: "run", id: latest };
}

/** The `run` URL parameter of a filter; null for the tab's default. */
export function serializeRunFilter(
  run: RunFilter,
  tab: RunTab,
  runIds: string[],
): string | null {
  const fallback = defaultRunFilter(tab, runIds);
  return runQuery(run) === runQuery(fallback) ? null : (runQuery(run) ?? null);
}

/** The run a list asks the server for; undefined for what is up for review. */
export function runQuery(run: RunFilter): string | undefined {
  switch (run.kind) {
    case "review":
      return undefined;
    case "run":
      return run.id;
  }
}

// === internal ===

const OWNER_MINE = "mine";
const OWNER_TEAM = "shared";

function splitLines(text: string): string[] {
  if (text === "") return [];
  return text.replace(/\n$/, "").split("\n");
}

/**
 * What the local app shows in place of its lists before the person has a
 * finished run: the first run about to start by itself (`starting`), going
 * (`running`), or failed. Null once a run is done, and while the runs load.
 */
export type FirstRunState =
  | { kind: "starting" }
  | { kind: "running"; run: NocturneRun }
  | { kind: "failed"; run: NocturneRun };

export function firstRunState(
  runs: NocturneRun[] | undefined,
): FirstRunState | null {
  if (!runs || runs.some((run) => run.status === "done")) return null;
  const [newest] = runs;
  if (!newest) return { kind: "starting" };
  if (newest.status === "failed") return { kind: "failed", run: newest };
  return { kind: "running", run: newest };
}

/** The steps a run shows as it goes, in order. */
export type DiscoveryStep = "problems" | "insights" | "proposals";

export const DISCOVERY_STEPS: DiscoveryStep[] = [
  "problems",
  "insights",
  "proposals",
];

/**
 * The step a run is on, by index into `DISCOVERY_STEPS`; 3 once it is done.
 * A run not started yet, or still choosing its sessions, is on the first.
 */
export function discoveryStepIndex(run: NocturneRun | undefined): number {
  if (!run) return 0;
  if (run.status === "done") return DISCOVERY_STEPS.length;
  if (run.stage === "curator") return 2;
  if (run.stage === "grouper") return 1;
  return 0;
}

/**
 * How far a run is, 0 to 100. Reading sessions fills the first 70, by the
 * sessions read; grouping then fills up to 85 and writing proposals up to
 * 100. Neither says how far it is, so each creeps toward its end with the
 * seconds spent in it, never reaching it before the run moves on.
 */
export function discoveryProgress(
  run: NocturneRun | undefined,
  secondsInStage: number,
): number {
  if (!run || run.status === "queued") return 0;
  if (run.status === "done") return 100;
  const creep = (from: number, to: number, seconds: number) =>
    from + (to - from) * 0.95 * (1 - Math.exp(-secondsInStage / seconds));
  if (run.stage === "curator") return creep(85, 100, 240);
  if (run.stage === "grouper") return creep(70, 85, 60);
  if (run.stage === "miner" && run.sessions) {
    return 70 * Math.min(1, run.sessionsMined / run.sessions);
  }
  return 0;
}

/** The line under the first run's heading: what it is doing now. */
export function discoveryActivity(run: NocturneRun | undefined): string {
  if (!run) return "The first look starts by itself in a moment.";
  if (run.status === "queued") return "Starting…";
  if (run.status === "done") return "Done.";
  if (run.stage === "curator") return "Writing proposals from the insights…";
  if (run.stage === "grouper") return "Grouping what repeats into insights…";
  if (run.stage === "miner" && run.sessions !== null) {
    return `Looking for problems: ${run.sessionsMined} of ${countLabel(run.sessions, "session", "sessions")} read`;
  }
  return "Picking your newest sessions…";
}
