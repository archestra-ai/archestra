import { mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type * as Wire from "@archestra/nocturne-rs/wire";
import type { NocturnePieceId } from "@/models/nocturne-evidence";
import {
  type NocturneIntentEvidence,
  type NocturneIntentPrompt,
  nocturneIntentPrompt,
} from "@/models/nocturne-feedback";
import type { NocturnePromptHash } from "@/types/nocturne";
import { nocturneCore } from "../../core";
import type { RunContext } from "../../run/context";
import type { CuratorStage, RunEntry } from "../../run/state";
import { type InsightBrief, pieceOf, unique } from "./progress";

/** Days of evidence the curator weighs, up to the run's day. */
export const WINDOW_DAYS = 90;

/** An insight's evidence, piece by piece. */
export type InsightEvidence = Omit<Wire.InsightEvidence, "entries"> & {
  entries: RunEntry[];
  pieces: NocturnePieceId[];
  /** The prompts behind its entries, by piece; a piece left out has none known. */
  prompts: Map<NocturnePieceId, NocturneIntentPrompt[]>;
  owners: string[];
  days: string[];
  repo: string | null;
};

/** The first day of the run's window, `YYYY-MM-DD`. */
export function windowStart(run: Pick<RunContext, "now">): string {
  const since = new Date(`${run.now}T00:00:00Z`);
  since.setUTCDate(since.getUTCDate() - WINDOW_DAYS);
  return since.toISOString().slice(0, 10);
}

/**
 * The insights with their evidence of the window. Only evidence of the
 * window counts, as the corpus counts it: an older entry of an insight adds
 * no person, day, citation, quote or input.
 */
export function windowInsights(
  run: Pick<RunContext, "now">,
  state: CuratorStage,
): InsightEvidence[] {
  const since = windowStart(run);
  const byId = new Map(state.entries.map((entry) => [entry.id, entry]));
  return state.insights.flatMap((insight) => {
    const entries = insight.entries
      .flatMap((id) => byId.get(id) ?? [])
      .filter((entry) => entry.day >= since);
    if (entries.length === 0) return [];
    const kept = new Set(entries.map((entry) => entry.id));
    const repos = new Set(entries.map((e) => e.canonical_repo ?? null));
    return [
      {
        id: insight.id,
        what: insight.what,
        kind: insight.kind,
        description: insight.description,
        quotes: insight.quotes.filter((quote) => kept.has(quote.entry)),
        entries,
        pieces: unique(entries.map(pieceOf)),
        prompts: intentPromptsByPiece(entries),
        owners: unique(entries.map((e) => e.person)),
        days: unique(entries.map((e) => e.day)).sort(),
        repo: repos.size === 1 ? [...repos][0] : null,
      },
    ];
  });
}

/**
 * The scope's evidence files and index, from the run's state alone so a
 * resumed scope gets the bytes its turns were asked with. People go by a
 * pseudonym.
 */
export function scopeEvidence(
  state: CuratorStage,
  insights: InsightEvidence[],
): Wire.EvidenceOutput {
  const cited = new Set(insights.flatMap((insight) => insight.pieces));
  const records = new Map<NocturnePieceId, Wire.PieceEvidence>();
  // The run's entries keep their records' order: tasks, then problems.
  for (const entry of state.entries) {
    const piece = pieceOf(entry);
    if (!cited.has(piece)) continue;
    const evidence = records.get(piece) ?? {
      piece,
      day: entry.day,
      owner: nocturneCore.personAlias(entry.person).pseudonym,
      record: { tasks: [], problems: [] },
    };
    records.set(piece, evidence);
    const id = state.refs[entry.id]?.entryId ?? entry.id;
    if (entry.kind === "task") {
      // The core's entry of a task: `did` as its text, `steps` as needed.
      evidence.record.tasks.push({
        id,
        did: entry.text,
        skill: entry.skill,
        steps: entry.needed,
      });
    } else {
      evidence.record.problems.push({
        id,
        what: entry.text,
        quote: entry.quote,
        skill: entry.skill,
        needed: entry.needed,
      });
    }
  }
  return nocturneCore.evidenceFiles({
    insights: insights.map((insight) => ({
      id: insight.id,
      kind: insight.kind,
      what: insight.what,
      description: insight.description,
      quotes: insight.quotes,
      entries: insight.entries.map((entry) => ({
        id: entry.id,
        piece: pieceOf(entry),
        session: entry.session,
        owner: nocturneCore.personAlias(entry.person).pseudonym,
        kind: entry.kind,
        text: entry.text,
        quote: entry.quote,
        needed: entry.needed,
        skill: entry.skill,
        day: entry.day,
      })),
    })),
    pieces: [...records.values()],
  });
}

/**
 * Renders the scope's read-only `/evidence/INDEX.md` from the planned brief's
 * insights (already weight-sorted). Deterministic across restarts so request
 * hashes match on replay.
 */
export function renderEvidenceIndex(insights: InsightBrief[]): string {
  const lines: string[] = [
    `# Evidence Index (${insights.length} insights, sorted by weight desc)`,
    "",
  ];
  for (const item of insights) {
    lines.push(
      `## ${item.insight_id} | weight=${item.weight.toFixed(2)} | kind=${item.kind} | sessions=${item.sessions} pieces=${item.pieces} days=${item.days} people=${item.people} audience=${item.audience}`,
    );
    lines.push(`file: ${item.evidence_file} (${item.evidence_lines} lines)`);
    lines.push(`what: ${item.what.replace(/\s+/g, " ").trim()}`);
    if (item.description.trim().length > 0) {
      lines.push(
        `description: ${item.description.replace(/\s+/g, " ").trim()}`,
      );
    }
    lines.push("");
  }
  return lines.join("\n");
}

/**
 * The scope's evidence files in a fresh directory, by its real path (the
 * agent canonicalizes it). The caller removes it.
 */
export async function writeEvidence(
  evidence: Wire.EvidenceOutput,
  indexMarkdown: string,
): Promise<string> {
  const dir = await realpath(
    await mkdtemp(path.join(os.tmpdir(), "nocturne-evidence-")),
  );
  const files = [...evidence.files, { path: "INDEX.md", text: indexMarkdown }];
  try {
    for (const file of files) {
      const target = path.join(dir, file.path);
      // The core names files safely; a path that leaves the dir is a bug.
      if (!target.startsWith(`${dir}${path.sep}`)) {
        throw new Error(`An evidence file leaves its directory: ${file.path}`);
      }
      await mkdir(path.dirname(target), { recursive: true });
      await writeFile(target, file.text, { flag: "wx" });
    }
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  return dir;
}

/**
 * The cited pieces with the texts their evidence files show: every task and
 * problem of the piece's record, as `scopeEvidence` renders them.
 */
export function withEvidence(
  citations: Record<string, Wire.LivePiece>,
  state: CuratorStage,
): Record<string, Wire.LivePiece> {
  const texts = new Map<string, string[]>();
  for (const e of state.entries) {
    const piece = pieceOf(e);
    if (!(piece in citations)) continue;
    const found = texts.get(piece) ?? [];
    found.push(e.text, e.quote, e.needed);
    texts.set(piece, found);
  }
  return Object.fromEntries(
    Object.entries(citations).map(([key, piece]) => [
      key,
      { ...piece, evidence: (texts.get(key) ?? []).join("\n") },
    ]),
  );
}

/**
 * The prompts the entries of each piece come from: a piece with an entry
 * that names none has none known.
 */
export function promptsByPiece(
  entries: RunEntry[],
): Map<NocturnePieceId, NocturnePromptHash[]> {
  const found = new Map<NocturnePieceId, NocturnePromptHash[] | null>();
  for (const entry of entries) {
    const piece = pieceOf(entry);
    const known = found.has(piece) ? found.get(piece) : [];
    const own = entry.prompt_hashes ?? [];
    found.set(piece, known && own.length > 0 ? [...known, ...own] : null);
  }
  return new Map(
    [...found].flatMap(([piece, prompts]) =>
      prompts ? [[piece, unique(prompts).sort()]] : [],
    ),
  );
}

/** The insight's evidence as `sameIntent` compares it. */
export function intentOf(insight: InsightEvidence): NocturneIntentEvidence {
  const known = insight.pieces.every((piece) => insight.prompts.has(piece));
  return {
    pieces: insight.pieces,
    prompts: known
      ? unique(
          insight.pieces.flatMap((piece) => insight.prompts.get(piece) ?? []),
        )
      : null,
  };
}

// === internal ===

/** `promptsByPiece`, of each piece's person, as `sameIntent` compares them. */
function intentPromptsByPiece(
  entries: RunEntry[],
): Map<NocturnePieceId, NocturneIntentPrompt[]> {
  const owners = new Map(
    entries.map((entry) => [pieceOf(entry), entry.person]),
  );
  return new Map(
    [...promptsByPiece(entries)].flatMap(([piece, prompts]) => {
      const owner = owners.get(piece);
      return owner === undefined
        ? []
        : [[piece, prompts.map((hash) => nocturneIntentPrompt(owner, hash))]];
    }),
  );
}
