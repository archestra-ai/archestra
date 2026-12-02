import { describe, expect, it, vi } from "vitest";
import type { FolderTraversalAdapter } from "./folder-traversal";
import { traverseFolders } from "./folder-traversal";

async function collect(gen: AsyncGenerator<string>): Promise<string[]> {
  const results: string[] = [];
  for await (const item of gen) {
    results.push(item);
  }
  return results;
}

describe("traverseFolders", () => {
  it("yields the root folder when there are no subfolders", async () => {
    const adapter: FolderTraversalAdapter = {
      listDirectSubfolders: async () => [],
    };
    const result = await collect(
      traverseFolders(adapter, { rootFolderId: "root" }),
    );
    expect(result).toEqual(["root"]);
  });

  it("traverses nested subfolders in BFS order", async () => {
    const adapter: FolderTraversalAdapter = {
      listDirectSubfolders: async (id) => {
        if (id === "root") return ["a", "b"];
        if (id === "a") return ["a1", "a2"];
        if (id === "b") return ["b1"];
        return [];
      },
    };
    const result = await collect(
      traverseFolders(adapter, { rootFolderId: "root" }),
    );
    expect(result).toEqual(["root", "a", "b", "a1", "a2", "b1"]);
  });

  it("does not descend into subfolders when recursive is false", async () => {
    const listDirectSubfolders = vi
      .fn()
      .mockResolvedValue(["child1", "child2"]);
    const adapter: FolderTraversalAdapter = { listDirectSubfolders };
    const result = await collect(
      traverseFolders(adapter, { rootFolderId: "root", recursive: false }),
    );
    expect(result).toEqual(["root"]);
    expect(listDirectSubfolders).not.toHaveBeenCalled();
  });

  it("respects maxDepth and does not descend beyond it", async () => {
    const adapter: FolderTraversalAdapter = {
      listDirectSubfolders: async (id) => [`${id}-child`],
    };
    const result = await collect(
      traverseFolders(adapter, { rootFolderId: "root", maxDepth: 2 }),
    );
    expect(result).toEqual(["root", "root-child", "root-child-child"]);
  });

  it("continues traversal when listDirectSubfolders throws for one branch", async () => {
    const adapter: FolderTraversalAdapter = {
      listDirectSubfolders: async (id) => {
        if (id === "root") return ["good", "bad"];
        if (id === "bad") throw new Error("Permission denied");
        if (id === "good") return ["good-child"];
        return [];
      },
    };
    const result = await collect(
      traverseFolders(adapter, { rootFolderId: "root" }),
    );
    expect(result).toContain("root");
    expect(result).toContain("good");
    expect(result).toContain("bad");
    expect(result).toContain("good-child");
  });
});
