import type {
  DreamerChangeKind,
  DreamerEntry,
  DreamerInsightKind,
  DreamerScope,
  DreamerSkipReason,
} from "@archestra/shared/dreamer";
import { format } from "date-fns/format";
import { parseISO } from "date-fns/parseISO";
import type { DreamerProposal, DreamerRun } from "./dreamer.query";

export const CHANGE_KIND_LABELS: Record<DreamerChangeKind, string> = {
  rule: "Rule",
  skill_edit: "Skill edit",
  new_skill: "New skill",
  setup: "Setup change",
};

export const SKIP_REASON_LABELS: Record<DreamerSkipReason, string> = {
  already_covered: "Already covered",
  no_matching_sink: "No place to put it yet",
  not_actionable: "Nothing to act on",
  insufficient_audience: "Too few people",
  dismissed: "Dismissed earlier",
};

export const INSIGHT_KIND_LABELS: Record<DreamerInsightKind, string> = {
  problem: "Problem",
  chore: "Chore",
};

export const SCOPE_LABELS: Record<DreamerScope, string> = {
  personal: "Personal",
  team: "Team",
};

/** A commit as the UI shows it: its first seven characters. */
export function shortSha(sha: string): string {
  return sha.slice(0, 7);
}

/** "#3 · 14 Dec, 10:42 · 3f2a9c1" */
export function runLabel(run: DreamerRun): string {
  return [
    `#${run.seq}`,
    format(new Date(run.startedAt), "d MMM, HH:mm"),
    shortSha(run.pipelineVersion),
  ].join(" · ");
}

/**
 * Where the run is: "Queued", "Grouper · 12 calls · 300 pieces",
 * "Done · 41 calls · 300 pieces", "Failed: <error>". A run counts session
 * records, the pieces of sessions cut at their compactions.
 */
export function runStatusLabel(run: DreamerRun): string {
  if (run.status === "failed") return `Failed: ${run.error ?? "unknown error"}`;
  if (run.status === "queued") return "Queued";
  if (run.status === "running" && run.stage === "miner") {
    return `Miner ${run.sessionsMined}/${run.sessions ?? 0}`;
  }
  const step =
    run.status === "done"
      ? "Done"
      : run.stage === "curator"
        ? "Curator"
        : run.stage === "grouper"
          ? "Grouper"
          : "Reading sessions";
  const calls = `${run.callsDone} ${run.callsDone === 1 ? "call" : "calls"}`;
  const pieces =
    run.sessions === null ? null : countLabel(run.sessions, "piece", "pieces");
  // A done run keeps a note of what it could not finish.
  const notice = run.status === "done" ? run.error : null;
  return [step, calls, pieces, notice].filter(Boolean).join(" · ");
}

/** A session day (`YYYY-MM-DD`) or a timestamp as "3 Dec". */
export function formatDay(day: string): string {
  return format(parseISO(day), "d MMM");
}

/** "4 of 243"; just "4" when the total is not known. */
export function ofLabel(n: number, m: number | null): string {
  return m === null ? `${n}` : `${n} of ${m}`;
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
function countLabel(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** The names of the people the entries come from, and their repos. */
export function entrySources(entries: DreamerEntry[]) {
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

/**
 * The proposal's name: the sentences of its lessons, as the curator joined
 * them. A body without them is named by what it changes.
 */
export function proposalTitle(proposal: DreamerProposal): string {
  const lesson = textField(proposal.body, "lesson");
  return lesson || proposal.target;
}

type DiffLine = { kind: "add" | "remove"; text: string };

/**
 * The change as a diff: the file it goes to, and the lines it removes and
 * adds. A rule, a setup fix and a new skill only add; a skill edit replaces
 * each `old` part with its `new` one.
 */
export function proposalDiff(proposal: DreamerProposal): {
  path: string;
  lines: DiffLine[];
} {
  const { body } = proposal;
  const to = recordField(body, "to");
  const path = (to && textField(to, "path")) || proposal.target;
  const added = (text: string): DiffLine[] =>
    splitLines(text).map((line) => ({ kind: "add", text: line }));
  const removed = (text: string): DiffLine[] =>
    splitLines(text).map((line) => ({ kind: "remove", text: line }));

  switch (proposal.changeKind) {
    case "skill_edit": {
      const edits = Array.isArray(body.edits) ? body.edits : [];
      return {
        path,
        lines: edits.flatMap((edit) =>
          isRecord(edit)
            ? [
                ...removed(textField(edit, "old")),
                ...added(textField(edit, "new")),
              ]
            : [],
        ),
      };
    }
    case "new_skill": {
      const skill = recordField(body, "new_skill");
      return { path, lines: added(skill ? textField(skill, "text") : "") };
    }
    default:
      return { path, lines: added(textField(body, "text")) };
  }
}

/**
 * A pull request's link as `owner/repo#12`; another link as it is.
 */
export function pullRequestLabel(url: string): string {
  const match = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(url);
  return match ? `${match[1]}#${match[2]}` : url;
}

/** The query a list adds to an item's link, so its page steps over that list. */
export function listQuery(params: {
  runId: string | undefined;
  owner: string | undefined;
}): string {
  const query = new URLSearchParams();
  if (params.runId) query.set("run", params.runId);
  if (params.owner) query.set("owner", params.owner);
  const text = query.toString();
  return text ? `?${text}` : "";
}

// === The owner filter ===

/**
 * Which items a Dreamer list shows: all, mine (with an entry of mine), the
 * team's, or one person's (a dreamer admin's pick).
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

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function recordField(
  value: Record<string, unknown>,
  key: string,
): Record<string, unknown> | null {
  const field = value[key];
  return isRecord(field) ? field : null;
}

function textField(value: Record<string, unknown>, key: string): string {
  const field = value[key];
  return typeof field === "string" ? field : "";
}

function splitLines(text: string): string[] {
  if (text === "") return [];
  return text.replace(/\n$/, "").split("\n");
}
