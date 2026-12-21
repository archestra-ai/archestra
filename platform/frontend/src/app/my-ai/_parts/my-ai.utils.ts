import type { MyAi, MyAiServer, MyAiSkill } from "./my-ai.query";

export type HarnessId = MyAi["harnesses"][number]["id"];

export const HARNESS_LABEL: Record<HarnessId, string> = {
  claude_code: "Claude Code",
  codex: "Codex",
};

/** `work-laptop · Claude Code 2.1.3, Codex 0.80.0`: the time is added by the page. */
export function computerLine(myAi: MyAi): string {
  const harnesses = myAi.harnesses
    .map((harness) =>
      [HARNESS_LABEL[harness.id], harness.version].filter(Boolean).join(" "),
    )
    .join(", ");
  return [myAi.device?.hostname, harnesses].filter(Boolean).join(" · ");
}

/** The harnesses that have a server or a skill, each once. */
export function harnessesOf(sources: { harness: HarnessId }[]): HarnessId[] {
  return distinct(sources.map((source) => source.harness));
}

// === Skills ===

/** The skills of one plugin or one project. */
export type SkillGroup = {
  /** The plugin (`name@marketplace`) or the project's folder. */
  id: string;
  name: string;
  /** What tells two groups of one name apart. */
  detail: string | null;
  harnesses: HarnessId[];
  skills: MyAiSkill[];
};

/**
 * The skills by where they come from: the person's own, then those that a
 * plugin or a project brought. A skill that the person has themselves is
 * listed there only; one that several projects have is in each of them.
 */
export function groupSkills(skills: MyAiSkill[]): {
  own: MyAiSkill[];
  plugins: SkillGroup[];
  projects: SkillGroup[];
} {
  const own = skills.filter((skill) =>
    skill.sources.some(
      ({ source }) => source === "user" || source === "synced",
    ),
  );
  const others = skills.filter((skill) => !own.includes(skill));
  return {
    own,
    plugins: groupBy(others, "plugin", (ref) => {
      const at = ref.lastIndexOf("@");
      if (at <= 0) return { name: ref, detail: null };
      const name = ref.slice(0, at);
      const marketplace = ref.slice(at + 1);
      return { name, detail: marketplace === name ? null : marketplace };
    }),
    projects: groupBy(others, "project", (ref) => ({
      name: lastPart(ref),
      detail: ref,
    })),
  };
}

// === Servers ===

/** What the server is reached by: its address, or the command that runs it. */
export function serverAddress(server: MyAiServer): string {
  const { url, command, args } = server.config;
  if (typeof url === "string") return url.replace(/^https?:\/\//, "");
  return [
    lastPart(String(command ?? "")),
    ...(Array.isArray(args) ? args : []),
  ].join(" ");
}

/** `All projects`, `app`, `plugin superpowers`: where the server is set up. */
export function serverPlaces(server: MyAiServer): string {
  return distinct(server.sources.map(placeOf)).join(", ");
}

/** One place of a server in full, for its side panel. */
export function sourceLine(source: MyAiServer["sources"][number]): string {
  const place =
    source.scope === "user"
      ? "All projects"
      : (source.scopeRef ?? source.scope);
  return source.enabled ? place : `${place} (turned off)`;
}

/**
 * The env and header values written in the config itself, for the server's
 * side panel. The app counts them all: it cannot tell a secret from a setting.
 */
export function inlineValuesLine(server: MyAiServer): string | null {
  const count =
    server.notes.find((note) => note.kind === "inline_secrets")?.count ?? 0;
  if (count === 0) return null;
  return count === 1
    ? "1 value is written in the config on this computer. It may be a secret."
    : `${count} values are written in the config on this computer. They may be secrets.`;
}

/** What happens to the server, in the few words of its Status. */
export function serverStatus(server: MyAiServer, appName: string): string {
  const label: Record<MyAiServer["outcome"], string> = {
    moves: `Can move to ${appName}`,
    stays_on_computer: "Stays on this computer",
    already_archestra: `Already in ${appName}`,
    disabled: "Turned off",
  };
  return label[server.outcome];
}

/** One sentence on what happens to the server. */
export function serverOutcome(server: MyAiServer, appName: string): string {
  const sentence: Record<MyAiServer["outcome"], string> = {
    moves: `This server can move to ${appName}, which keeps the config below and asks for each secret before it runs it.`,
    stays_on_computer:
      "This server needs files or addresses of this computer, so it stays here.",
    already_archestra: `This server already goes through ${appName}, so nothing moves.`,
    disabled:
      "This server is turned off on this computer, so it does not move.",
  };
  return sentence[server.outcome];
}

/** The servers that can move first, those that are left alone last. */
export function byOutcome(servers: MyAiServer[]): MyAiServer[] {
  return [...servers].sort(
    (a, b) => OUTCOME_ORDER[a.outcome] - OUTCOME_ORDER[b.outcome],
  );
}

/** A server that will not move: its row is greyed. */
export function isServerLeftAlone(server: MyAiServer): boolean {
  return (
    server.outcome === "already_archestra" || server.outcome === "disabled"
  );
}

/** One page with every row: the table shows no pagination. */
export function allRows(count: number) {
  return { pageIndex: 0, pageSize: Math.max(count, 1), total: count };
}

// === internal ===

const OUTCOME_ORDER: Record<MyAiServer["outcome"], number> = {
  moves: 0,
  stays_on_computer: 1,
  already_archestra: 2,
  disabled: 3,
};

function groupBy(
  skills: MyAiSkill[],
  source: "plugin" | "project",
  title: (ref: string) => Pick<SkillGroup, "name" | "detail">,
): SkillGroup[] {
  const groups = new Map<string, SkillGroup>();
  for (const skill of skills) {
    for (const found of skill.sources) {
      if (found.source !== source) continue;
      const id = found.sourceRef ?? "";
      const group = groups.get(id) ?? {
        id,
        ...title(id),
        harnesses: [],
        skills: [],
      };
      groups.set(id, group);
      group.harnesses = distinct([...group.harnesses, found.harness]);
      if (!group.skills.includes(skill)) group.skills.push(skill);
    }
  }
  return [...groups.values()].sort((a, b) => a.name.localeCompare(b.name));
}

function placeOf(source: MyAiServer["sources"][number]): string {
  if (source.scope === "user" || !source.scopeRef) return "All projects";
  return source.scope === "plugin"
    ? `plugin ${source.scopeRef.replace(/(.)@[^@]*$/, "$1")}`
    : lastPart(source.scopeRef);
}

/** The last part of a path, or a name as it is. */
function lastPart(path: string): string {
  return path.split(/[\\/]/).filter(Boolean).pop() ?? path;
}

function distinct<T>(values: T[]): T[] {
  return [...new Set(values)];
}
