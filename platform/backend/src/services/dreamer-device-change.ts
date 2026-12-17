import type { DreamerSinkProposal } from "./dreamer-sink";

/**
 * Whether the `archestra` program on the person's computer applies the
 * proposal (`archestra dreamer apply`): a personal rule, skill edit or new
 * skill, with edits, for a file in their home folder. A setup change or a
 * shared one is not.
 */
export function acceptsOnDevice(proposal: DreamerSinkProposal): boolean {
  return (
    proposal.scope === "personal" &&
    (proposal.changeKind === "rule" ||
      proposal.changeKind === "skill_edit" ||
      proposal.changeKind === "new_skill") &&
    personalPathOf(proposal.target) !== null &&
    proposal.body.edits.length > 0
  );
}

/**
 * A path in the person's home folder, as dreamer-core's `PersonalPath` takes
 * it: `~/` then parts with no `.`, `..` or empty one, no backslash. Null for
 * anything else.
 */
function personalPathOf(raw: string): string | null {
  const path = raw.trim();
  if (!path.startsWith("~/")) return null;
  const parts = path.slice(2).split("/");
  const bad =
    parts.some((part) => part === "" || part === "." || part === "..") ||
    /[\\\0]/.test(path);
  return bad ? null : path;
}
