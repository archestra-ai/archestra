import { describe, expect, it } from "vitest";
import {
  clearedFilterParams,
  filterPlugins,
  pageOf,
  platformsLabel,
  platformsPhrase,
  pluginRepositories,
  selectRows,
} from "./plugin-list-model";

type Plugin = Parameters<typeof filterPlugins>[0]["plugins"][number];

function plugin(overrides: Partial<Plugin>): Plugin {
  return {
    displayName: "Plugin",
    description: "",
    pluginSlug: "plugin",
    sourceRepo: null,
    sourceMarketplaceRepo: null,
    sourceProvider: null,
    sourceOrigin: null,
    clientType: "claude-code",
    supportedPlatforms: ["posix", "windows"],
    sourceKind: "manual",
    ...overrides,
  } as Plugin;
}

const ANY = {
  search: "",
  client: "all",
  platform: "all",
  source: "all",
  sourceRepo: "",
};

describe("filterPlugins", () => {
  const plugins = [
    plugin({ displayName: "Beta", clientType: "codex" }),
    plugin({
      displayName: "alpha",
      supportedPlatforms: ["windows"],
      sourceKind: "github",
      sourceRepo: "https://github.com/acme/tools",
    }),
    plugin({ displayName: "Gamma", pluginSlug: "secret-slug" }),
  ];

  it("sorts by name, either way", () => {
    expect(
      filterPlugins({ plugins, filters: ANY, descending: false }).map(
        (each) => each.displayName,
      ),
    ).toEqual(["alpha", "Beta", "Gamma"]);
    expect(
      filterPlugins({ plugins, filters: ANY, descending: true }).map(
        (each) => each.displayName,
      ),
    ).toEqual(["Gamma", "Beta", "alpha"]);
  });

  it("searches the slug and the repository too", () => {
    const names = (search: string) =>
      filterPlugins({
        plugins,
        filters: { ...ANY, search },
        descending: false,
      }).map((each) => each.displayName);
    expect(names("secret")).toEqual(["Gamma"]);
    expect(names("acme/tools")).toEqual(["alpha"]);
  });

  it("narrows by client, platform and source", () => {
    const names = (filters: Partial<typeof ANY>) =>
      filterPlugins({
        plugins,
        filters: { ...ANY, ...filters },
        descending: false,
      }).map((each) => each.displayName);
    expect(names({ client: "codex" })).toEqual(["Beta"]);
    expect(names({ platform: "posix" })).toEqual(["Beta", "Gamma"]);
    expect(names({ source: "github" })).toEqual(["alpha"]);
    expect(names({ source: "manual" })).toEqual(["Beta", "Gamma"]);
  });
});

describe("pluginRepositories", () => {
  it("keeps a repository named in the URL even when no plugin has it", () => {
    expect(pluginRepositories([plugin({})], "acme/other")).toEqual([
      "acme/other",
    ]);
    expect(pluginRepositories([plugin({})], "")).toEqual([]);
  });
});

describe("clearedFilterParams", () => {
  it("clears the page, the deleted view and the labels", () => {
    const params = clearedFilterParams();
    for (const key of ["search", "status", "page", "labels", "sourceRepo"]) {
      expect(params).toHaveProperty(key, null);
    }
  });
});

describe("platform words", () => {
  it("names the platforms", () => {
    expect(platformsLabel(["posix", "windows"])).toBe(
      "macOS and Linux, Windows",
    );
    expect(platformsPhrase(["posix", "windows"])).toBe(
      "Runs on macOS, Linux and Windows",
    );
    expect(platformsPhrase(["windows"])).toBe("Runs on Windows");
    expect(platformsPhrase([])).toBe("No platform chosen");
  });
});

describe("pageOf", () => {
  it("shows the last page when the page is past the end", () => {
    const rows = [1, 2, 3, 4, 5];
    expect(pageOf({ rows, pageIndex: 1, pageSize: 2 })).toEqual({
      rows: [3, 4],
      pageIndex: 1,
    });
    expect(pageOf({ rows, pageIndex: 9, pageSize: 2 })).toEqual({
      rows: [5],
      pageIndex: 2,
    });
    expect(pageOf({ rows: [], pageIndex: 3, pageSize: 2 })).toEqual({
      rows: [],
      pageIndex: 0,
    });
  });
});

describe("selectRows", () => {
  const ids = ["a", "b", "c", "d"];
  it("toggles one row without Shift", () => {
    expect(
      selectRows({
        ids,
        selected: { a: true },
        id: "c",
        on: true,
        anchor: "a",
        shift: false,
      }),
    ).toEqual({ a: true, c: true });
  });
  it("sets every row between the anchor and the row with Shift", () => {
    expect(
      selectRows({
        ids,
        selected: {},
        id: "b",
        on: true,
        anchor: "d",
        shift: true,
      }),
    ).toEqual({ b: true, c: true, d: true });
  });
});
