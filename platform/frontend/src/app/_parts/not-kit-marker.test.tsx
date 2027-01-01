import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, describe, expect, it, vi } from "vitest";
import { useFeature } from "@/lib/config/config.query";
import { usePathname } from "@/lib/navigation";
import {
  isNotKitPage,
  NotKitMarker,
  oldPartsIn,
  ownLooksIn,
} from "./not-kit-marker";

vi.mock("@/lib/navigation");
vi.mock("@/lib/config/config.query", () => ({ useFeature: vi.fn() }));

describe("NotKitMarker", () => {
  afterEach(() => {
    vi.unstubAllEnvs();
    vi.mocked(useFeature).mockReset();
  });

  it("shows on an old page in the dev server", () => {
    vi.mocked(usePathname).mockReturnValue("/chat");
    render(<NotKitMarker />);
    expect(screen.getByText("Not kit")).toBeInTheDocument();
  });

  it("draws the outlines outside its own layer, so a dialog can't cover them", async () => {
    const user = userEvent.setup();
    vi.mocked(usePathname).mockReturnValue("/next/mcp/registry");
    vi.spyOn(Element.prototype, "getBoundingClientRect").mockImplementation(
      function (this: Element) {
        return new DOMRect(
          this.getAttribute("data-slot") === "behind" ? 0 : 10,
          20,
          300,
          200,
        );
      },
    );
    render(
      <>
        <div data-aria-hidden="true">
          <div data-slot="behind" />
        </div>
        <div role="dialog" data-state="open" data-slot="dialog-content" />
      </>,
    );
    render(<NotKitMarker />);
    await user.click(screen.getByText("Not kit"));
    const boxes = document.querySelectorAll('body > [aria-hidden="true"]');
    expect(boxes).toHaveLength(1);
    expect(boxes[0]).toHaveStyle({ left: "10px", width: "300px" });
    vi.restoreAllMocks();
  });

  it("stays off built pages, where it would cover their footer actions", () => {
    vi.stubEnv("DEV", false);
    vi.mocked(usePathname).mockReturnValue("/chat");
    vi.mocked(useFeature).mockReturnValue(false);
    render(<NotKitMarker />);
    expect(screen.queryByText("Not kit")).not.toBeInTheDocument();
  });

  it("shows in a build with the feedback overlay on", () => {
    vi.stubEnv("DEV", false);
    vi.mocked(usePathname).mockReturnValue("/chat");
    vi.mocked(useFeature).mockReturnValue(true);
    render(<NotKitMarker />);
    expect(screen.getByText("Not kit")).toBeInTheDocument();
  });
});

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
      <div data-slot="dialog-overlay"></div>
      <div data-slot="tooltip-content"><span data-slot="x"></span></div>`;
    expect(oldPartsIn(root).map((element) => element.id)).toEqual([
      "old",
      "plain",
    ]);
  });
});

describe("ownLooksIn", () => {
  it("finds what the page styles, nested too, and its box only on kit ones", () => {
    const root = document.createElement("div");
    root.innerHTML = `
      <div data-slot="sidebar"><span class="not-kit-look"></span></div>
      <div class="not-kit-look" id="box"><p class="not-kit-look" id="text"></p></div>
      <div class="not-kit-box"></div>
      <table><thead><tr><th data-kit class="not-kit-box" id="head"></th></tr></thead></table>`;
    expect(ownLooksIn(root).map((element) => element.id)).toEqual([
      "box",
      "text",
      "head",
    ]);
  });
});
