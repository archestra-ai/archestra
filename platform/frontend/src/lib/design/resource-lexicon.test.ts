// @vitest-environment node
import { describe, expect, it } from "vitest";
import { AGENT_PAGE_CONFIGS } from "@/components/agent-pages/agent-page-config";
import {
  backToListLabel,
  backToRecordLabel,
  notYoursToChange,
  RESOURCE_LEXICON,
  type ResourceKey,
} from "./resource-lexicon";

const RESOURCES = Object.keys(RESOURCE_LEXICON) as ResourceKey[];

/**
 * The lexicon's job is that five surfaces cannot disagree. These pin the four
 * ways they used to: a second spelling of a name, a pluralised field label, a
 * back link that does not match the list it returns to, and a second phrasing
 * of the same date.
 */
describe("resource lexicon", () => {
  it("takes the agent-shaped names from the route configs rather than repeating them", () => {
    for (const kind of ["agent", "mcp_gateway"] as const) {
      expect(RESOURCE_LEXICON[kind]).toEqual({
        singular: AGENT_PAGE_CONFIGS[kind].singular,
        singularInSentence: AGENT_PAGE_CONFIGS[kind].singularInSentence,
        plural: AGENT_PAGE_CONFIGS[kind].plural,
      });
    }
  });

  it("builds the detail page's back link from the plural the list is titled with", () => {
    for (const resource of RESOURCES) {
      expect(backToListLabel(resource)).toBe(RESOURCE_LEXICON[resource].plural);
    }
    expect(backToListLabel("skill")).toBe("Skills");
    // The wizard returns to the record, so it is the only one that says "Back to".
    expect(backToRecordLabel("skill")).toBe("Back to skill");
    expect(backToRecordLabel("mcp_gateway")).toBe("Back to MCP gateway");
  });

  it("names, for each scope, the people who can actually change the record", () => {
    // The backend admits a team admin only for a team-scoped record they are a
    // member of, and nobody but a resource admin for an org-scoped one
    // (`requireScopedModifyPermission`). One sentence for all three scopes
    // sent the reader of an org-scoped record to a team admin who would be
    // refused exactly as they were.
    expect(notYoursToChange({ resource: "skill", scope: "personal" })).toBe(
      "Only this skill's author or an admin can change it",
    );
    expect(notYoursToChange({ resource: "skill", scope: "team" })).toBe(
      "Only a team admin who belongs to one of the teams this skill is shared with, or an admin, can change it",
    );
    expect(notYoursToChange({ resource: "skill", scope: "org" })).toBe(
      "Only an admin can change this org-wide skill",
    );
  });
});
