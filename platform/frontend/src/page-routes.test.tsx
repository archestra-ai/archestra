import { matchRoutes } from "react-router";
import { describe, expect, it } from "vitest";
import { pageRoutes } from "./page-routes";

const load = async () => ({ default: () => null });

const routes = pageRoutes(
  Object.fromEntries(
    [
      "./app/page.tsx",
      "./app/llm/page.tsx",
      "./app/llm/(costs)/layout.tsx",
      "./app/llm/(costs)/limits/page.tsx",
      "./app/llm/logs/[id]/page.tsx",
      "./app/chat/page.tsx",
      "./app/chat/preview/layout.tsx",
      "./app/chat/preview/[id]/page.tsx",
      "./app/settings/layout.tsx",
      "./app/settings/page.tsx",
      "./app/settings/_parts/page.tsx",
    ].map((file) => [file, load]),
  ),
);

/** How many routes (layouts, then the page) a URL renders; 0 is not found. */
const depthOf = (url: string) => matchRoutes(routes, url)?.length ?? 0;

describe("pageRoutes", () => {
  it("matches a page by its folders, with dynamic segments", () => {
    expect(depthOf("/")).toBe(1);
    expect(depthOf("/chat")).toBe(1);
    expect(matchRoutes(routes, "/llm/logs/a%20b")?.at(-1)?.params).toEqual({
      id: "a b",
    });
  });

  it("wraps a page in the layouts of the folders above it", () => {
    expect(depthOf("/settings")).toBe(2);
    expect(depthOf("/llm/limits")).toBe(2);
  });

  it("does not let a group's layout shadow the page beside the group", () => {
    expect(depthOf("/llm")).toBe(1);
  });

  it("has no page at a folder that holds only a layout", () => {
    expect(depthOf("/chat/preview")).toBe(0);
    expect(depthOf("/chat/preview/p1")).toBe(2);
  });

  it("ignores private folders and unknown URLs", () => {
    expect(depthOf("/settings/_parts")).toBe(0);
    expect(depthOf("/nope")).toBe(0);
  });
});
