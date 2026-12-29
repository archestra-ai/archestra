import { describe, expect, it } from "vitest";
import {
  bulkRefusal,
  canBulkActOnSkill,
  type ExternalSkill,
  filterExternalSkills,
  filterPluginSkills,
  type ListedSkill,
  listedSkillFileCount,
  listedSkillHref,
  listedSkillSource,
  type PluginSkill,
  rangeKeys,
  resolveSkillPageSection,
  type SkillItem,
  skillPageHref,
  sortListedSkills,
  toListedSkills,
  usageDescription,
} from "./skill-list-model";

function standalone(fields: Partial<SkillItem>): SkillItem {
  return {
    id: "s1",
    name: "alpha",
    description: "",
    usageCount: 0,
    usageUserCount: 0,
    lastUsedAt: null,
    sourceType: "manual",
    sourceRef: null,
    sourceOrigin: null,
    sourceProvider: null,
    fileCount: 1,
    ...fields,
  } as unknown as SkillItem;
}

function external(fields: Partial<ExternalSkill>): ExternalSkill {
  return {
    id: "e1",
    name: "docs-search",
    description: "Search the docs",
    serverName: "Docs",
    mcpServerId: "server-1",
    uri: "skill://docs",
    scope: "org",
    usageCount: 0,
    resources: [],
    ...fields,
  } as unknown as ExternalSkill;
}

function plugin(fields: Partial<PluginSkill>): PluginSkill {
  return {
    name: "brainstorm",
    description: "Think it through",
    pluginId: "p1",
    pluginName: "Superpowers",
    skillPath: "skills/brainstorm",
    usageCount: 0,
    fileCount: 2,
    ...fields,
  } as unknown as PluginSkill;
}

describe("skillPageHref and resolveSkillPageSection", () => {
  it("links the Usage tab through ?section=usage", () => {
    expect(skillPageHref("a b")).toBe("/next/skills/a%20b");
    expect(skillPageHref("x", "usage")).toBe("/next/skills/x?section=usage");
    expect(skillPageHref("x", "settings")).toBe("/next/skills/x");
  });

  it("lands anything but usage on Settings", () => {
    expect(resolveSkillPageSection("usage")).toBe("usage");
    expect(resolveSkillPageSection("permissions")).toBe("settings");
    expect(resolveSkillPageSection(null)).toBe("settings");
  });
});

describe("toListedSkills", () => {
  it("gives each source its own key", () => {
    const listed = toListedSkills({
      standalone: [standalone({ id: "s1" })],
      external: [external({ id: "e1", mcpServerId: "m1" })],
      plugin: [plugin({ pluginId: "p1", skillPath: "a" })],
    });
    expect(listed.map((item) => item.key)).toEqual([
      "standalone:s1",
      "external_mcp:m1:e1",
      "plugin:p1:a",
    ]);
  });
});

describe("filters for whole lists", () => {
  it("matches MCP skills by name, description or server", () => {
    const skills = [
      external({ id: "1", name: "one", serverName: "Docs" }),
      external({ id: "2", name: "two", serverName: "Jira" }),
    ];
    expect(filterExternalSkills(skills, " jira ").map((s) => s.id)).toEqual([
      "2",
    ]);
    expect(filterExternalSkills(skills, "")).toHaveLength(2);
  });

  it("matches plugin skills by the plugin's name", () => {
    const skills = [plugin({ pluginName: "Superpowers" })];
    expect(filterPluginSkills(skills, "super")).toHaveLength(1);
    expect(filterPluginSkills(skills, "nothing")).toHaveLength(0);
  });
});

describe("sortListedSkills", () => {
  const items: ListedSkill[] = toListedSkills({
    standalone: [
      standalone({ id: "a", name: "bravo", usageCount: 3 }),
      standalone({ id: "b", name: "alpha", usageCount: 3 }),
      standalone({ id: "c", name: "charlie", usageCount: 9 }),
    ],
    external: [],
    plugin: [],
  });

  it("sorts by uses and breaks ties by name", () => {
    expect(
      sortListedSkills(items, "usageCount", "desc").map((i) => i.skill.name),
    ).toEqual(["charlie", "alpha", "bravo"]);
  });

  it("sorts by name either way", () => {
    expect(
      sortListedSkills(items, "name", "desc").map((i) => i.skill.name),
    ).toEqual(["charlie", "bravo", "alpha"]);
  });
});

describe("bulk actions", () => {
  it("act only on standalone skills and say why not otherwise", () => {
    const [mine, mcp, fromPlugin] = toListedSkills({
      standalone: [standalone({})],
      external: [external({})],
      plugin: [plugin({})],
    });
    expect(canBulkActOnSkill(mine)).toBe(true);
    expect(bulkRefusal(mine)).toBeUndefined();
    expect(canBulkActOnSkill(mcp)).toBe(false);
    expect(bulkRefusal(mcp)).toMatch(/MCP server/);
    expect(bulkRefusal(fromPlugin)).toMatch(/plugin/);
  });
});

describe("listedSkillHref", () => {
  it("points every kind at its /next page", () => {
    const [mine, mcp, fromPlugin] = toListedSkills({
      standalone: [standalone({ id: "s1" })],
      external: [external({ id: "e 1", mcpServerId: "m1" })],
      plugin: [plugin({ pluginId: "p1", skillPath: "skills/x" })],
    });
    expect(listedSkillHref(mine)).toBe("/next/skills/s1");
    expect(listedSkillHref(mcp)).toBe(
      "/next/skills/external/e%201?mcpServerId=m1",
    );
    expect(listedSkillHref(fromPlugin)).toBe(
      "/next/skills/plugins/p1?skillPath=skills%2Fx",
    );
  });
});

describe("listedSkillSource and file count", () => {
  it("names the source in words", () => {
    const [builtIn, manual, mcp, fromPlugin] = toListedSkills({
      standalone: [
        standalone({ id: "b", sourceType: "built_in" }),
        standalone({ id: "m" }),
      ],
      external: [external({ serverName: "Docs", resources: undefined })],
      plugin: [plugin({ pluginName: "Superpowers" })],
    });
    expect(listedSkillSource(builtIn).label).toBe("Built in");
    expect(listedSkillSource(manual).label).toBe("Manual");
    expect(listedSkillSource(mcp).label).toBe("Docs MCP");
    expect(listedSkillSource(fromPlugin).label).toBe("Superpowers plugin");
    expect(listedSkillFileCount(mcp)).toBe(1);
    expect(listedSkillFileCount(fromPlugin)).toBe(2);
  });
});

describe("usageDescription", () => {
  it("leaves users out when there are none", () => {
    expect(
      usageDescription({ usageCount: 0, usageUserCount: 0, lastUsedAt: null }),
    ).toBe("0 uses in total, never used");
    expect(
      usageDescription({ usageCount: 1, usageUserCount: 1, lastUsedAt: null }),
    ).toBe("1 use in total by 1 user, last never used");
  });
});

describe("rangeKeys", () => {
  const keys = ["a", "b", "c", "d", "e"];
  const any = () => true;

  it("takes everything between the two clicks, either direction", () => {
    expect(rangeKeys({ keys, from: "b", to: "d", canSelect: any })).toEqual([
      "b",
      "c",
      "d",
    ]);
    expect(rangeKeys({ keys, from: "d", to: "b", canSelect: any })).toEqual([
      "b",
      "c",
      "d",
    ]);
  });

  it("skips rows that can't be selected", () => {
    expect(
      rangeKeys({ keys, from: "a", to: "e", canSelect: (k) => k !== "c" }),
    ).toEqual(["a", "b", "d", "e"]);
  });

  it("falls back to the clicked row when the last one is off the page", () => {
    expect(rangeKeys({ keys, from: "z", to: "c", canSelect: any })).toEqual([
      "c",
    ]);
    expect(rangeKeys({ keys, from: null, to: "zz", canSelect: any })).toEqual(
      [],
    );
  });
});
