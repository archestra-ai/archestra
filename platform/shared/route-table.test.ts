import { describe, expect, test } from "vitest";
import { routeFilesOfPage } from "./route-table";

describe("routeFilesOfPage", () => {
  const files = [
    "src/app/layout.tsx",
    "src/app/chat/page.tsx",
    "src/app/llm/layout.tsx",
    "src/app/llm/page.tsx",
    "src/app/llm/(costs)/layout.tsx",
    "src/app/llm/(costs)/limits/page.tsx",
    "src/app/llm/models/page.tsx",
    "src/app/llm/_parts/layout.tsx",
  ];

  test("a page under layouts runs them, outermost first, then itself", () => {
    expect(
      routeFilesOfPage("src/app/llm/(costs)/limits/page.tsx", files),
    ).toEqual([
      "src/app/llm/layout.tsx",
      "src/app/llm/(costs)/layout.tsx",
      "src/app/llm/(costs)/limits/page.tsx",
    ]);
  });

  test("a layout in a sibling folder is not one of the page's", () => {
    expect(routeFilesOfPage("src/app/llm/models/page.tsx", files)).toEqual([
      "src/app/llm/layout.tsx",
      "src/app/llm/models/page.tsx",
    ]);
  });

  test("the root layout is the app's root, not a route file", () => {
    expect(routeFilesOfPage("src/app/chat/page.tsx", files)).toEqual([
      "src/app/chat/page.tsx",
    ]);
  });

  test("a file that is not a page runs nothing", () => {
    expect(routeFilesOfPage("src/app/llm/layout.tsx", files)).toEqual([]);
  });
});
