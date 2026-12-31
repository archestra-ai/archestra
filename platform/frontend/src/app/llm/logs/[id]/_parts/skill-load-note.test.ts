import { describe, expect, test } from "vitest";
import {
  type SessionSkillLoad,
  skillLoadedByToolCall,
} from "./skill-load-note";

function skill(overrides: Partial<SessionSkillLoad>): SessionSkillLoad {
  return {
    mcpServerId: "11111111-1111-4111-8111-111111111111",
    uri: "skill://refund-policy/SKILL.md",
    skillId: "aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa",
    serverName: "ops-skills",
    skillName: "refund-policy",
    manifestDigest: "sha256:eb15",
    loadedAt: "2026-12-30T19:25:06.000Z",
    ...overrides,
  };
}

describe("skillLoadedByToolCall", () => {
  const ops = skill({});
  const billing = skill({
    mcpServerId: "22222222-2222-4222-8222-222222222222",
    serverName: "billing-skills",
  });

  test("names the skill a load_skill call read, file reads included", () => {
    for (const input of [
      { name: "refund-policy" },
      { name: "refund-policy", path: "references/limits.md" },
    ]) {
      expect(
        skillLoadedByToolCall({
          toolName: "archestra__load_skill",
          input,
          skills: [ops],
        }),
      ).toBe(ops);
    }
  });

  test("names nothing for another tool or an unknown skill", () => {
    expect(
      skillLoadedByToolCall({
        toolName: "archestra__search_tools",
        input: { name: "refund-policy" },
        skills: [ops],
      }),
    ).toBeNull();
    expect(
      skillLoadedByToolCall({
        toolName: "load_skill",
        input: { name: "deploy-runbook" },
        skills: [ops],
      }),
    ).toBeNull();
  });

  test("tells two servers' skills of one name apart by the qualified name", () => {
    const skills = [ops, billing];
    expect(
      skillLoadedByToolCall({
        toolName: "load_skill",
        input: { name: "billing-skills [org:22222222] / refund-policy" },
        skills,
      }),
    ).toBe(billing);
    // The bare name fits both, so it names neither.
    expect(
      skillLoadedByToolCall({
        toolName: "load_skill",
        input: { name: "refund-policy" },
        skills,
      }),
    ).toBeNull();
  });
});
