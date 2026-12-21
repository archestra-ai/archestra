import type * as Wire from "@archestra/nocturne-rs/wire";
import type {
  NocturneProposalAdmission,
  NocturneProposalEdit,
  NocturneProposalFit,
} from "@archestra/shared/nocturne";
import { nocturneCore, wireEdit } from "./nocturne-pipeline/core";
import { NocturneSinkError, type NocturneSinkProposal } from "./nocturne-sink";

/**
 * What the pull request Sink writes, worked out from the proposal alone: the
 * repo on the host, the files and their new text, and the pull request's
 * title and description. No network and no database here.
 *
 * The Curator has already chosen the destination: the proposal's canonical
 * repo and its repo-relative target, symlinks resolved, with edits anchored
 * on that file at the commit it read.
 */

/**
 * Whether the pull request Sink applies the proposal: a shared rule, skill
 * edit, new skill or setup change, with edits, for one repo and a file in
 * it. A personal one is not, nor a handoff, which edits no file.
 */
export function acceptsPullRequest(proposal: NocturneSinkProposal): boolean {
  return (
    proposal.scope === "team" &&
    (proposal.changeKind === "rule" ||
      proposal.changeKind === "skill_edit" ||
      proposal.changeKind === "new_skill" ||
      proposal.changeKind === "setup") &&
    canonicalOf(proposal.repo) !== null &&
    nocturneCore.sinkPath(proposal.target, false) !== null &&
    proposal.body.edits.length > 0
  );
}

/** `owner/repo` of the proposal's repo on the host named `hostname`. */
export function hostRepoOf(params: {
  repo: string | null;
  hostname: string;
}): string {
  const canonical = canonicalOf(params.repo);
  const [host, ...path] = canonical?.split("/") ?? [];
  if (host !== params.hostname.toLowerCase() || path.length !== 2) {
    throw new NocturneSinkError(
      `The proposal is for ${canonical ?? "no repo"}, not a repo on ${params.hostname}.`,
    );
  }
  return path.join("/");
}

/** The git mode of a regular file the Sink writes. */
export type NocturneFileMode = "100644" | "100755";

/** A file on the branch the pull request starts from. */
export interface NocturneBaseFile {
  text: string;
  mode: NocturneFileMode;
}

/** A file the pull request writes. */
export interface NocturneChangedFile extends NocturneBaseFile {
  path: string;
  /** Its edits whose text was not in the file and went at its end, from 1. */
  atEnd: number[];
}

/**
 * The file at `path` with the edits applied as their fit counted them: each
 * edit's `old` text found in the file as it is, never in text another edit
 * wrote, and replaced with its `new` one; an empty `old` adds `new` at the
 * end. An edit whose `old` text is no longer exactly once in the file adds
 * what is new in it at the end, unless the file has that already; those
 * edits are returned by number, from 1. What goes at the end may grow the
 * file no more than its `fit` allowed (null for edits fit before budgets
 * were in tokens): more fails the file. The file must still hold what the
 * sink admitted the change against (`admission`): its protected blocks stay
 * as they are, pure appends included, and a proposal made before admissions
 * were kept is applied only where the file has none.
 *
 * @internal exported for tests
 */
export function applyEdits(params: {
  path: string;
  /** The file on the branch; null when it is not there. */
  file: string | null;
  edits: NocturneProposalEdit[];
  fit: NocturneProposalFit | null;
  admission?: NocturneProposalAdmission | null;
}): { text: string; atEnd: number[] } {
  const { path, file, edits, fit, admission } = params;
  if (edits.length === 0) {
    throw new NocturneSinkError(`The proposal has no edits for ${path}.`);
  }
  const outcome = nocturneCore.applyEdits({
    file,
    edits: edits.map(wireEdit),
    admission: admission ?? null,
    limit: fit && {
      allowed_growth_tokens: fit.allowed_growth_tokens,
      context_cap_tokens: fit.context_cap_tokens,
    },
  });
  if ("readmit" in outcome) {
    throw new NocturneSinkError(
      `${path} is no longer as it was when this change was proposed: ${readmitReason(outcome.readmit)}. Nothing was changed.`,
    );
  }
  if ("rejected" in outcome) {
    const { rejected } = outcome;
    throw new NocturneSinkError(
      typeof rejected === "object" && "overlapping_edits" in rejected
        ? `Edits ${rejected.overlapping_edits.first + 1} and ${rejected.overlapping_edits.second + 1} of ${path} change the same lines.`
        : typeof rejected === "object" && "stale_over_cap" in rejected
          ? `The text edit ${rejected.stale_over_cap.edit + 1} of ${path} replaces is no longer in the file, and adding it at the end would grow the file by ${rejected.stale_over_cap.net} tokens, more than the ${rejected.stale_over_cap.allowed} the proposal may add. Make the change by hand.`
          : typeof rejected === "object" &&
              "touches_protected_block" in rejected
            ? `Edit ${rejected.touches_protected_block.edit + 1} of ${path} changes lines a person marked to keep.`
            : rejected === "protected_blocks_changed"
              ? `The edits of ${path} would change the lines a person marked to keep.`
              : `The proposal's edits of ${path} cannot be applied (${JSON.stringify(rejected)}).`,
    );
  }
  return {
    text: outcome.applied.text,
    atEnd: outcome.applied.stale.map((index) => index + 1),
  };
}

/** Why a file no longer holds what its change was admitted against, in plain words. */
function readmitReason(reason: Wire.Readmit): string {
  switch (reason.reason) {
    case "no_admission":
      return "it has lines a person marked to keep, and this proposal was made before those were checked";
    case "policy_changed":
      return "the rules for lines a person marks to keep changed since";
    case "protection_changed":
      return "the lines a person marked to keep changed since";
    case "base_missing":
      return "it is no longer there";
    case "malformed_markers":
      return `its markers of lines to keep do not pair up (line ${reason.error.line})`;
  }
}

/**
 * The text of a file's bytes, or null when they are not UTF-8 text: a
 * lossy decode would rewrite every byte it could not read.
 */
export function utf8TextOf(bytes: Uint8Array): string | null {
  if (bytes.includes(0)) return null;
  try {
    return new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(
      bytes,
    );
  } catch {
    return null;
  }
}

/**
 * The files the proposal writes, its target first, from the files on the
 * branch at one commit (`readBase`, null for a file not there). A setup
 * change edits its target and its `additional_files`, all already on the
 * branch; a skill edit needs its file; a new skill must not be there yet and
 * brings its reference files, none of them there yet either. Every file is
 * read and edited before anything is written, so one that fails fails the
 * whole change.
 */
export async function changedFiles(params: {
  proposal: NocturneSinkProposal;
  readBase: (path: string) => Promise<NocturneBaseFile | null>;
  branch: string;
}): Promise<NocturneChangedFile[]> {
  const { proposal, branch } = params;
  const change = proposal.body;
  if (proposal.changeKind === "handoff") throw handoffRefusal();
  const target = nocturneCore.sinkPath(proposal.target, false);
  if (!target) {
    throw new NocturneSinkError("The proposal names no file in the repo.");
  }
  if (proposal.changeKind !== "setup" && change.additional_files.length > 0) {
    throw new NocturneSinkError(
      "Only a setup change edits more than one file of the repo.",
    );
  }
  const edited = [
    {
      path: target,
      edits: change.edits,
      fit: change.fit,
      admission: change.admission,
    },
    ...change.additional_files.map((file) => {
      const path = nocturneCore.sinkPath(file.path, false);
      if (!path) {
        throw new NocturneSinkError(`${file.path} is not a file in the repo.`);
      }
      return {
        path,
        edits: file.edits,
        fit: file.fit,
        admission: file.admission,
      };
    }),
  ];
  const paths = new Set<string>();
  for (const { path } of edited) {
    if (paths.has(path)) {
      throw new NocturneSinkError(`The proposal edits ${path} more than once.`);
    }
    paths.add(path);
  }

  const files = await Promise.all(
    edited.map(async ({ path, ...file }): Promise<NocturneChangedFile> => {
      const base = await params.readBase(path);
      switch (proposal.changeKind) {
        case "new_skill":
          if (base !== null) {
            throw new NocturneSinkError(`${path} is already on ${branch}.`);
          }
          break;
        case "skill_edit":
          if (base === null) {
            throw new NocturneSinkError(
              `The skill's file ${path} is not on ${branch}.`,
            );
          }
          break;
        // A setup change edits files of the repo; it never makes one.
        case "setup":
          if (base === null) {
            throw new NocturneSinkError(`${path} is not on ${branch}.`);
          }
          break;
        case "rule":
          break;
      }
      const { text, atEnd } = applyEdits({
        path,
        file: base?.text ?? null,
        edits: file.edits,
        fit: file.fit,
        admission: file.admission,
      });
      return { path, text, atEnd, mode: base?.mode ?? "100644" };
    }),
  );

  const references =
    proposal.changeKind === "new_skill"
      ? (change.new_skill?.references ?? []).map(
          (reference): NocturneChangedFile => ({
            path: referencePath(target, reference.file),
            text: reference.text,
            mode: "100644",
            atEnd: [],
          }),
        )
      : [];
  // A new skill's files are all new: none replaces one already there.
  for (const { path } of references) {
    if (paths.has(path)) {
      throw new NocturneSinkError(
        `The new skill writes ${path} more than once.`,
      );
    }
    paths.add(path);
  }
  await Promise.all(
    references.map(async ({ path }) => {
      if ((await params.readBase(path)) !== null) {
        throw new NocturneSinkError(`${path} is already on ${branch}.`);
      }
    }),
  );
  return [...files, ...references];
}

/**
 * Where a new skill's reference files go: `references/<file>` beside its
 * SKILL.md. A file name with a folder in it, or named like a rule file or a
 * skill, is refused: a proposal kept from before submit checked names too.
 *
 * @internal exported for tests
 */
export function referencePath(skillFile: string, file: string): string {
  const name = file.trim();
  if (
    !name ||
    name.includes("/") ||
    nocturneCore.sinkPath(name, false) === null ||
    nocturneCore.reservedReferenceName(name)
  ) {
    throw new NocturneSinkError(`${file} is not a reference file name.`);
  }
  return `${parentOf(skillFile)}/references/${name}`;
}

/**
 * The pull request's title and description: the change and every file it
 * writes, why, how many sessions and people it comes from, the edits to
 * move by hand, and the proposal's page. No cases, quotes from sessions or
 * names: the repo may be public.
 */
export function pullRequestText(params: {
  proposal: NocturneSinkProposal;
  /** The files the change writes, its target first, as `changedFiles` gives them. */
  files: Array<Pick<NocturneChangedFile, "path" | "atEnd">>;
  proposalUrl: string;
}): { title: string; body: string } {
  const { proposal, files } = params;
  const [path = proposal.target, ...others] = files.map((file) => file.path);
  const change = proposal.body;
  const skill =
    change.new_skill?.name?.trim() || parentOf(path).split("/").pop() || path;
  const { title, what } = ((): { title: string; what: string } => {
    switch (proposal.changeKind) {
      case "rule":
        return {
          title: `chore: add a rule to ${path}`,
          what: `Adds this rule to \`${path}\`:\n\n${quote(
            change.edits
              .map((edit) => edit.new)
              .join("\n")
              .trim(),
          )}`,
        };
      case "setup":
        return {
          title: `chore: update ${path}${others.length > 0 ? ` and ${countOf(others.length, "other file", "other files")}` : ""}`,
          what: `Changes the setup in ${listOf([path, ...others])}.`,
        };
      case "skill_edit":
        return {
          title: `chore: update the ${skill} skill`,
          what: `Edits the skill in \`${path}\`.`,
        };
      case "new_skill":
        return {
          title: `chore: add the ${skill} skill`,
          what: `Adds the \`${skill}\` skill in \`${parentOf(path)}\`${others.length > 0 ? `, with ${countOf(others.length, "reference file", "reference files")}` : ""}.`,
        };
      case "handoff":
        throw handoffRefusal();
    }
  })();
  const sections = [
    `**Change.** ${what}`,
    change.rationale.trim() && `**Why.** ${change.rationale.trim()}`,
    `Seen in ${proposal.supportPieces} of the ${countOf(proposal.corpusPieces, "piece", "pieces")} the run looked at, by ${countOf(proposal.peopleCount, "person", "people")}.`,
    ...files.map(atEndNote),
    `[The proposal in Nocturne](${params.proposalUrl})`,
  ];
  return { title, body: sections.filter(Boolean).join("\n\n") };
}

// === internal ===

/** The proposal's repo as the Curator stored it, `host/owner/repo`, or null. */
export function canonicalOf(repo: string | null): string | null {
  return repo === null ? null : nocturneCore.canonicalRepo({ canonical: repo });
}

function parentOf(path: string): string {
  return path.split("/").slice(0, -1).join("/");
}

function quote(text: string): string {
  return text
    .split("\n")
    .map((line) => (line ? `> ${line}` : ">"))
    .join("\n");
}

function countOf(n: number, one: string, many: string): string {
  return `${n} ${n === 1 ? one : many}`;
}

/** Which edits of a file went at its end, to move by hand. */
function atEndNote(file: Pick<NocturneChangedFile, "path" | "atEnd">): string {
  const { path, atEnd } = file;
  if (atEnd.length === 0) return "";
  const which =
    atEnd.length === 1
      ? `Edit ${atEnd[0]}`
      : `Edits ${atEnd.slice(0, -1).join(", ")} and ${atEnd[atEnd.length - 1]}`;
  return `**To move by hand.** ${which} of \`${path}\`: the text to replace is no longer in the file, so the new text is added at its end. Move it to where it belongs.`;
}

/** The paths in code, as `a`, `a` and `b`, or `a`, `b` and `c`. */
function listOf(paths: string[]): string {
  const quoted = paths.map((path) => `\`${path}\``);
  return quoted.length <= 1
    ? (quoted[0] ?? "")
    : `${quoted.slice(0, -1).join(", ")} and ${quoted[quoted.length - 1]}`;
}

function handoffRefusal(): NocturneSinkError {
  return new NocturneSinkError("A handoff is not opened as a pull request.");
}
