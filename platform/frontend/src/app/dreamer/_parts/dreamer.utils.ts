import { format } from "date-fns/format";
import { parseISO } from "date-fns/parseISO";
import type {
  DreamerChangeKind,
  DreamerEntry,
  DreamerInsightKind,
  DreamerProposal,
  DreamerRun,
  DreamerScope,
  DreamerSkipReason,
} from "./dreamer.query";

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

/** The scopes in the order the UI lists them. */
export const SCOPES: DreamerScope[] = ["personal", "team"];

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
export function countLabel(n: number, one: string, many: string): string {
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

export type DiffLine = { kind: "add" | "remove"; text: string };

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
 * The prompt that hands a setup change to the person's coding agent: no
 * Sink applies one, since it often has to be fitted into a settings file.
 * It says where, why and what, and has the agent stop when the change no
 * longer fits.
 */
export function setupHandoffPrompt(params: {
  proposal: DreamerProposal;
  appName: string;
  pageUrl: string;
}): string {
  const { proposal, appName, pageUrl } = params;
  const { body } = proposal;
  const { path } = proposalDiff(proposal);
  const where = proposal.repo
    ? `${path} in the repository ${proposal.repo} (work in a checkout of it)`
    : path;
  const fenced = (text: string) => ["```", text.replace(/\n$/, ""), "```"];
  const edits = (Array.isArray(body.edits) ? body.edits : []).filter(isRecord);
  const change = edits.length
    ? edits.flatMap((edit) => {
        const old = textField(edit, "old");
        const added = textField(edit, "new");
        return old
          ? ["Replace:", ...fenced(old), "with:", ...fenced(added), ""]
          : ["Add:", ...fenced(added), ""];
      })
    : ["Add:", ...fenced(textField(body, "text")), ""];
  return [
    `${appName} Dreamer proposes a setup change. Make it in ${where}.`,
    "",
    `Why: ${textField(body, "lesson") || "see the proposal."}`,
    "",
    ...change,
    "Read the file first and fit the change into it as it is now: keep what is there, and in a settings file merge it into the JSON. If it is already there or no longer fits, tell me instead of changing anything. Then say what you changed.",
    "",
    `The proposal: ${pageUrl}`,
  ].join("\n");
}

/**
 * A pull request's link as `owner/repo#12`; another link as it is.
 */
export function pullRequestLabel(url: string): string {
  const match = /^https?:\/\/[^/]+\/([^/]+\/[^/]+)\/pull\/(\d+)/.exec(url);
  return match ? `${match[1]}#${match[2]}` : url;
}

// === The owner filter ===

/**
 * Which items a Dreamer list shows: all, "mine" (with an entry of mine),
 * the team's ("shared"), or the user id of one person (a dreamer admin's pick).
 */
export const OWNER_ALL = "all";

/** The `owner` URL parameter; missing is all. */
export function parseOwnerFilter(raw: string | null): string {
  return raw || OWNER_ALL;
}

/** The owner a list asks the server for; undefined for all. */
export function ownerQuery(
  owner: string,
  tab: "records" | "items",
): string | undefined {
  if (owner === OWNER_ALL) return undefined;
  // A record is never the team's: that pick shows all records.
  if (tab === "records" && owner === "shared") return undefined;
  return owner;
}

// === internal ===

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
