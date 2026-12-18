import type * as Wire from "@archestra/dreamer-rs/wire";
import type { DreamerProposalEdit } from "@archestra/shared/dreamer";
import { dreamerCore } from "./dreamer-pipeline/core";
import { DreamerSinkError, type DreamerSinkProposal } from "./dreamer-sink";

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
 * it. A personal one is not.
 */
export function acceptsPullRequest(proposal: DreamerSinkProposal): boolean {
  return (
    proposal.scope === "team" &&
    (proposal.changeKind === "rule" ||
      proposal.changeKind === "skill_edit" ||
      proposal.changeKind === "new_skill" ||
      proposal.changeKind === "setup") &&
    canonicalOf(proposal.repo) !== null &&
    repoPathOf(proposal.target) !== null &&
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
    throw new DreamerSinkError(
      `The proposal is for ${canonical ?? "no repo"}, not a repo on ${params.hostname}.`,
    );
  }
  return path.join("/");
}

/**
 * A path relative to the repo's root, as dreamer-core's `RepoPath` takes it:
 * no leading `/` or `~`, no `.`, `..` or empty parts, no backslash or drive
 * letter. Null for anything else.
 */
export function repoPathOf(raw: string): string | null {
  const trimmed = raw.trim();
  const path = trimmed.startsWith("./") ? trimmed.slice(2) : trimmed;
  const parts = path.split("/");
  const bad =
    !path ||
    path.startsWith("/") ||
    path.startsWith("~") ||
    parts[0].includes(":") ||
    parts.some((part) => part === "" || part === "." || part === "..") ||
    /[\\\0]/.test(path);
  return bad ? null : path;
}

/**
 * The file with the edits applied as their fit counted them: each edit's
 * `old` text found in the file as it is, never in text another edit wrote,
 * and replaced with its `new` one; an empty `old` adds `new` at the end. An
 * edit whose `old` text is no longer in the file adds its `new` text at the
 * end too; those edits are returned by number, from 1.
 */
export function applyEdits(
  file: string,
  edits: DreamerProposalEdit[],
): { text: string; atEnd: number[] } {
  if (edits.length === 0) {
    throw new DreamerSinkError("The proposal has no edits.");
  }
  const request: Wire.ApplyEditsRequest = {
    file,
    edits: edits.map((edit) =>
      edit.old === ""
        ? { append: { text: edit.new } }
        : { replace: { anchor: edit.old, with: edit.new } },
    ),
  };
  const outcome = dreamerCore.applyEdits(request);
  if ("rejected" in outcome) {
    const { rejected } = outcome;
    throw new DreamerSinkError(
      typeof rejected === "object" && "overlapping_edits" in rejected
        ? `Edits ${rejected.overlapping_edits.first + 1} and ${rejected.overlapping_edits.second + 1} change the same lines of the file.`
        : `The proposal's edits cannot be applied (${JSON.stringify(rejected)}).`,
    );
  }
  return {
    text: outcome.applied.text,
    atEnd: outcome.applied.stale.map((index) => index + 1),
  };
}

/**
 * Where a new skill's reference files go: `references/<file>` beside its
 * SKILL.md. A file name with a folder in it is refused.
 */
export function referencePath(skillFile: string, file: string): string {
  const name = file.trim();
  if (!name || name.includes("/") || repoPathOf(name) === null) {
    throw new DreamerSinkError(`${file} is not a reference file name.`);
  }
  return `${parentOf(skillFile)}/references/${name}`;
}

/**
 * The pull request's title and description: the change, why, how many
 * sessions and people it comes from, and the proposal's page. No cases,
 * quotes from sessions or names: the repo may be public.
 */
export function pullRequestText(params: {
  proposal: DreamerSinkProposal;
  /** The file the change is in. */
  path: string;
  /** The edits whose text was not in the file and went at its end. */
  atEnd?: number[];
  proposalUrl: string;
}): { title: string; body: string } {
  const { proposal, path } = params;
  const change = proposal.body;
  const skill =
    change.new_skill?.name?.trim() || parentOf(path).split("/").pop() || path;
  const title =
    proposal.changeKind === "rule"
      ? `chore: add a rule to ${path}`
      : proposal.changeKind === "setup"
        ? `chore: update ${path}`
        : proposal.changeKind === "skill_edit"
          ? `chore: update the ${skill} skill`
          : `chore: add the ${skill} skill`;
  const references = change.new_skill?.references.length ?? 0;
  const what =
    proposal.changeKind === "rule"
      ? `Adds this rule to \`${path}\`:\n\n${quote(
          change.edits
            .map((edit) => edit.new)
            .join("\n")
            .trim(),
        )}`
      : proposal.changeKind === "setup"
        ? `Changes the setup in \`${path}\`.`
        : proposal.changeKind === "skill_edit"
          ? `Edits the skill in \`${path}\`.`
          : `Adds the \`${skill}\` skill in \`${parentOf(path)}\`${references > 0 ? `, with ${countOf(references, "reference file", "reference files")}` : ""}.`;
  const sections = [
    `**Change.** ${what}`,
    change.rationale.trim() && `**Why.** ${change.rationale.trim()}`,
    `Seen in ${proposal.supportPieces} of the ${countOf(proposal.corpusPieces, "piece", "pieces")} the run looked at, by ${countOf(proposal.peopleCount, "person", "people")}.`,
    atEndNote(params.atEnd ?? []),
    `[The proposal in Dreamer](${params.proposalUrl})`,
  ];
  return { title, body: sections.filter(Boolean).join("\n\n") };
}

// === internal ===

/** The proposal's repo as the Curator stored it, `host/owner/repo`, or null. */
export function canonicalOf(repo: string | null): string | null {
  return repo === null ? null : dreamerCore.canonicalRepo({ canonical: repo });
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

/** Which edits went at the end of the file, to move by hand. */
function atEndNote(atEnd: number[]): string {
  if (atEnd.length === 0) return "";
  const which =
    atEnd.length === 1
      ? `Edit ${atEnd[0]}`
      : `Edits ${atEnd.slice(0, -1).join(", ")} and ${atEnd[atEnd.length - 1]}`;
  return `**To move by hand.** ${which}: the text to replace is no longer in the file, so the new text is added at its end. Move it to where it belongs.`;
}
