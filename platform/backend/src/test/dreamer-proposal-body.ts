import type { DreamerProposalBody } from "@archestra/shared/dreamer";

/** A rule's body as the Curator writes it, with `fields` over it. */
export function dreamerProposalBody(
  fields: Partial<DreamerProposalBody> = {},
): DreamerProposalBody {
  return {
    rationale: "People asked before every push.",
    to: {
      scope: "team",
      path: "CLAUDE.md",
      destination: "repo:github.com/archestra-ai/archestra:CLAUDE.md",
    },
    edits: [{ old: "", new: "- Ask before pushing." }],
    additional_files: [],
    grounding: [],
    weight: 1,
    budget: 20,
    fit: {
      changed_lines: 1,
      positive_net: 1,
      net_lines: 1,
      allowed_growth: 20,
      base_lines: 10,
      context_cap: 150,
    },
    handoff: null,
    new_skill: null,
    ...fields,
  };
}
