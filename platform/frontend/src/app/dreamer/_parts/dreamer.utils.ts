import { format } from "date-fns/format";
import { parseISO } from "date-fns/parseISO";
import type {
  DreamerChangeKind,
  DreamerEntry,
  DreamerProposal,
  DreamerRun,
  DreamerScope,
} from "./dreamer.query";

export const CHANGE_KIND_LABELS: Record<DreamerChangeKind, string> = {
  rule: "Rule",
  skill_edit: "Skill edit",
  new_skill: "New skill",
  setup: "Setup change",
};

export const SCOPE_LABELS: Record<DreamerScope, string> = {
  personal: "Personal",
  team: "Shared",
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

/** A session day (`YYYY-MM-DD`) or a timestamp as "3 Dec". */
export function formatDay(day: string): string {
  return format(parseISO(day), "d MMM");
}

/** "4 of 243"; just "4" when the total is not known. */
export function sessionsLabel(n: number, m: number | null): string {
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

/** The sessions, people and repos the entries come from. */
export function entrySources(entries: DreamerEntry[]) {
  return {
    sessions: new Set(entries.map((entry) => entry.recordId)).size,
    people: new Set(entries.map((entry) => entry.userId)).size,
    repos: new Set(entries.map((entry) => entry.repo).filter(Boolean)).size,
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

// === Sending sessions ===

/**
 * Adds the lines that turn the dreamer on to the config file of the machine.
 * Until they are there, the CLI does not know the word `dreamer`.
 */
export const DREAMER_ON_COMMAND = `mkdir -p ~/.archestra && printf 'dreamer:\\n  enabled: true\\n' \\
  >> ~/.archestra/config.yaml`;

/** Sends the person's sessions; it asks y/n in a terminal before it starts. */
export const DREAMER_MINE_COMMAND = "archestra dreamer mine";

/**
 * What a person pastes into a coding agent so that it connects the machine
 * for them. The agent must not ask for the API key in the chat, and must not
 * send the sessions itself: that command asks the person y/n in a terminal.
 */
export function dreamerSendPrompt(
  appName: string,
  installCommand: string,
  connectCommand: string,
): string {
  return [
    `Connect this machine to the ${appName} dreamer. Run commands 1 to 3 in order.`,
    "",
    "1. Install the archestra CLI:",
    "",
    installCommand,
    "",
    "2. Turn the dreamer on in the config file of the CLI, ~/.archestra/config.yaml. If the file already has a `dreamer:` section, set `enabled: true` in it and do not run this command:",
    "",
    DREAMER_ON_COMMAND,
    "",
    "3. Connect it:",
    "",
    connectCommand,
    "",
    "This command reads my API key from the ARCHESTRA_API_KEY variable, or asks for it on standard input. If the variable is not set, do not ask me to paste the key here: ask me to run this command myself in a terminal.",
    "",
    "4. Then my sessions are sent with:",
    "",
    DREAMER_MINE_COMMAND,
    "",
    `Do not run \`${DREAMER_MINE_COMMAND}\` yourself: it asks me y/n in a terminal. Ask me to run it.`,
  ].join("\n");
}

// === The scope filter ===

/** Which items a Dreamer list shows, by their scope: Personal and Shared. */
export type DreamerScopeFilter = Record<DreamerScope, boolean>;

export const DEFAULT_SCOPE_FILTER: DreamerScopeFilter = {
  personal: true,
  team: true,
};

/** The `scope` URL parameter ("personal,team"); missing or empty is the default. */
export function parseScopeFilter(raw: string | null): DreamerScopeFilter {
  const picked = new Set((raw ?? "").split(",").filter(Boolean));
  const filter = {
    personal: picked.has("personal"),
    team: picked.has("team"),
  };
  return filter.personal || filter.team ? filter : DEFAULT_SCOPE_FILTER;
}

/** The URL parameter for the filter, or null for the default. */
export function serializeScopeFilter(
  filter: DreamerScopeFilter,
): string | null {
  const value = SCOPES.filter((scope) => filter[scope]).join(",");
  return value === SCOPES.join(",") ? null : value;
}

/** "Personal · Shared", "Personal" */
export function scopeFilterSummary(filter: DreamerScopeFilter): string {
  return SCOPES.filter((scope) => filter[scope])
    .map((scope) => SCOPE_LABELS[scope])
    .join(" · ");
}

export function matchesScopeFilter(
  item: { scope: DreamerScope },
  filter: DreamerScopeFilter,
): boolean {
  return filter[item.scope];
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
