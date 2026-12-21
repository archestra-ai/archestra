import type { MyAi, MyAiServer, MyAiSkill } from "./my-ai.query";

/** `work-laptop · Claude Code 2.1.3, Codex 0.80.0`: the time is added by the page. */
export function computerLine(myAi: MyAi): string {
  const harnesses = myAi.harnesses
    .map((harness) =>
      [HARNESS_LABEL[harness.id], harness.version].filter(Boolean).join(" "),
    )
    .join(", ");
  return [myAi.device?.hostname, harnesses].filter(Boolean).join(" · ");
}

/** `Claude Code, Codex (project app)`: where a server was found. */
export function serverFoundIn(server: MyAiServer): string {
  return distinct(
    server.sources.map((source) => {
      const where =
        source.scope === "user"
          ? null
          : [source.scope, lastPart(source.scopeRef)].filter(Boolean).join(" ");
      return withPlace(HARNESS_LABEL[source.harness], where);
    }),
  ).join(", ");
}

/** `Claude Code, Codex (plugin superpowers)`: where a skill was found. */
export function skillFoundIn(skill: MyAiSkill): string {
  return distinct(
    skill.sources.map((source) => {
      const where =
        source.source === "user"
          ? null
          : source.source === "system"
            ? "built in"
            : [source.source, lastPart(source.sourceRef)]
                .filter(Boolean)
                .join(" ");
      return withPlace(HARNESS_LABEL[source.harness], where);
    }),
  ).join(", ");
}

/** The server's notes, as the Note column shows them. */
export function serverNote(server: MyAiServer, appName: string): string {
  const label: Record<MyAiServer["notes"][number]["kind"], string> = {
    inline_secrets: "inline secrets",
    depends_on_computer: "depends on this computer",
    already_archestra: `already ${appName}`,
    disabled: "disabled",
  };
  return server.notes
    .map((note) =>
      note.count === null
        ? label[note.kind]
        : `${label[note.kind]} (${note.count})`,
    )
    .join(", ");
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

const HARNESS_LABEL: Record<MyAi["harnesses"][number]["id"], string> = {
  claude_code: "Claude Code",
  codex: "Codex",
};

function withPlace(harness: string, where: string | null): string {
  return where ? `${harness} (${where})` : harness;
}

/** The last part of a folder path, or a plugin's name as it is. */
function lastPart(ref: string | null): string | null {
  if (!ref) return null;
  return ref.split(/[\\/]/).filter(Boolean).pop() ?? ref;
}

function distinct(values: string[]): string[] {
  return [...new Set(values)];
}
