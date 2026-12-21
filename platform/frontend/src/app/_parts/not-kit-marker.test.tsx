import { describe, expect, it } from "vitest";
import { isNotKitPage, oldPartsIn } from "./not-kit-marker";

describe("isNotKitPage", () => {
  it("marks every page outside /next", () => {
    expect(isNotKitPage("/chat")).toBe(true);
    expect(isNotKitPage("/nextcloud")).toBe(true);
  });

  it("leaves /next pages to what they draw", () => {
    expect(isNotKitPage("/next")).toBe(false);
    expect(isNotKitPage("/next/llm/proxy")).toBe(false);
  });
});

describe("oldPartsIn", () => {
  it("finds each old component once, plain markup too, not kit ones or the shell's", () => {
    const root = document.createElement("div");
    root.innerHTML = `
      <div data-slot="sidebar-wrapper">
        <div data-slot="sidebar"><button data-slot="button">Nav</button></div>
        <main>
          <button data-kit data-slot="button">Kit</button>
          <table data-slot="table" id="old"></table>
        </main>
      </div>
      <div data-old-ui id="plain"><span data-old-ui></span></div>
      <div data-slot="tooltip-content"><span data-slot="x"></span></div>`;
    expect(oldPartsIn(root).map((element) => element.id)).toEqual([
      "old",
      "plain",
    ]);
  });
});
