import { describe, expect, it } from "vitest";
import {
  asSentence,
  type ImportRow,
  importCountsLine,
  importRows,
  initialSelection,
  type MarketplaceEntry,
  marketplaceClientOptions,
  marketplaceEntryKey,
  toggleAllVisible,
  toggleSelection,
} from "./import-marketplace-model";

function entry(overrides: Partial<MarketplaceEntry>): MarketplaceEntry {
  return {
    name: "tool",
    description: null,
    clientType: "claude-code",
    supported: true,
    reason: null,
    fileCount: 1,
    version: null,
    marketplacePath: null,
    sourceRepoUrl: null,
    sourceRef: null,
    sourceSubdir: "",
    sourceCommitSha: null,
    ...overrides,
  } as MarketplaceEntry;
}

describe("importRows", () => {
  it("adds a Claude Desktop copy of each Claude Code entry", () => {
    expect(importRows([entry({})]).map((row) => row.key)).toEqual([
      "claude-code:tool",
      "claude-desktop:tool",
    ]);
  });
  it("leaves it out when the marketplace has its own Desktop entry", () => {
    expect(
      importRows([entry({}), entry({ clientType: "claude-desktop" })]).map(
        (row) => row.key,
      ),
    ).toEqual(["claude-code:tool", "claude-desktop:tool"]);
  });
});

describe("marketplaceEntryKey", () => {
  it("matches a repository whatever form it came in", () => {
    const key = (repo: string) =>
      marketplaceEntryKey({ repo, pluginName: "Tool", clientType: "codex" });
    expect(key("https://github.com/Acme/Tools.git")).toBe(key("acme/tools"));
    expect(key("github.com/acme/tools/")).toBe(key("acme/tools"));
  });
});

describe("selection", () => {
  const rows = importRows([
    entry({ name: "a" }),
    entry({ name: "b", clientType: "codex" }),
    entry({ name: "c", clientType: "codex", supported: false }),
  ]);

  it("starts with the supported rows the marketplace targets, not imported", () => {
    const clients = marketplaceClientOptions([
      { clientType: "claude-code" },
      { clientType: "codex" },
    ]);
    const selected = initialSelection({
      rows,
      clients,
      isImported: (row: ImportRow) => row.name === "a",
    });
    expect([...selected]).toEqual(["codex:b"]);
  });

  it("shift-click selects the range up to the limit", () => {
    const keys = ["1", "2", "3", "4"];
    expect([
      ...toggleSelection({
        selected: new Set(),
        orderedKeys: keys,
        key: "4",
        anchor: "1",
        range: true,
        limit: 3,
      }),
    ]).toEqual(["1", "2", "3"]);
    expect([
      ...toggleSelection({
        selected: new Set(["1", "2", "3"]),
        orderedKeys: keys,
        key: "2",
        anchor: "3",
        range: true,
      }),
    ]).toEqual(["1"]);
  });

  it("select all fills to the limit, then clears", () => {
    const filled = toggleAllVisible({
      selected: new Set(),
      visibleKeys: ["1", "2", "3"],
      limit: 2,
    });
    expect([...filled]).toEqual(["1", "2"]);
    expect([
      ...toggleAllVisible({
        selected: filled,
        visibleKeys: ["1", "2", "3"],
        limit: 2,
      }),
    ]).toEqual([]);
  });
});

describe("words", () => {
  it("lists only the counts that apply", () => {
    expect(
      importCountsLine({
        selected: 3,
        importable: 40,
        imported: 2,
        unsupported: 0,
        limit: 10,
      }),
    ).toBe("3 of 40 selected, 10 max per import, 2 imported");
    expect(
      importCountsLine({
        selected: 0,
        importable: 2,
        imported: 0,
        unsupported: 1,
      }),
    ).toBe("0 of 2 selected, 1 unsupported");
  });
  it("ends a reason with a full stop", () => {
    expect(asSentence("No plugins found ")).toBe("No plugins found.");
    expect(asSentence("Done!")).toBe("Done!");
  });
});
