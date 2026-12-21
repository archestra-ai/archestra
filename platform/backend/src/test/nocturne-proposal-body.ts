import type { NocturneProposalBody } from "@archestra/shared/nocturne";

/** A rule's body as the Curator writes it, with `fields` over it. */
export function nocturneProposalBody(
  fields: Partial<NocturneProposalBody> = {},
): NocturneProposalBody {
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
    budget_tokens: 250,
    fit: {
      changed_tokens: 6,
      net_tokens: 6,
      allowed_growth_tokens: 220,
      base_tokens: 240,
      context_cap_tokens: 2000,
    },
    handoff: null,
    new_skill: null,
    ...fields,
  };
}
