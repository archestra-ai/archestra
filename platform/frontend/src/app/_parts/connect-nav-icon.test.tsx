import { act, render } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

vi.mock("@/lib/organization.query");
vi.mock("@/lib/shell-deferral", () => ({ useShellReady: () => true }));
vi.mock("@/lib/docs-screenshot-mode", () => ({
  useDocsScreenshotMode: () => false,
}));
vi.mock("@/lib/onboarding/onboarding.query", () => ({
  // The reader has not opened Connect yet, so the logos play.
  useSeenNavItems: () => ({ data: { items: [] }, isSuccess: true }),
}));

import { useOrganization } from "@/lib/organization.query";
import { ConnectNavIcon } from "./connect-nav-icon";

type Org = {
  connectionShownClientIds: string[] | null;
  connectionClientOrder: string[] | null;
};

function setOrg(org: Org | undefined) {
  vi.mocked(useOrganization).mockReturnValue({
    data: org,
  } as ReturnType<typeof useOrganization>);
}

/** The client whose logo the row shows, or "cable" for the plain icon. */
function shownIcon(container: HTMLElement): string | null {
  const logo = container.querySelector<HTMLElement>(
    'img[alt$=" logo"], [role="img"][aria-label$=" logo"]',
  );
  if (logo) {
    const label = logo.getAttribute("alt") ?? logo.getAttribute("aria-label");
    return label?.replace(/ logo$/, "") ?? null;
  }
  return container.querySelector("svg.lucide-cable") ? "cable" : null;
}

/** Every icon the row shows over `rounds` turns of the rotation. */
function iconsOver(container: HTMLElement, rounds: number): Set<string> {
  const seen = new Set<string>();
  for (let turn = 0; turn < rounds; turn++) {
    const icon = shownIcon(container);
    if (icon) seen.add(icon);
    act(() => {
      vi.advanceTimersByTime(2000);
    });
  }
  return seen;
}

async function renderIcon() {
  const view = render(<ConnectNavIcon />);
  // The client list loads after the first paint.
  await act(async () => {
    await vi.dynamicImportSettled();
  });
  return view;
}

beforeEach(() => {
  vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
  Object.defineProperty(window, "matchMedia", {
    configurable: true,
    writable: true,
    value: (query: string) => ({
      matches: false,
      media: query,
      addEventListener: () => {},
      removeEventListener: () => {},
    }),
  });
});

afterEach(() => {
  vi.useRealTimers();
});

describe("ConnectNavIcon", () => {
  it("rotates only through the clients the organization offers", async () => {
    setOrg({
      connectionShownClientIds: ["cursor", "codex"],
      connectionClientOrder: null,
    });
    const { container } = await renderIcon();

    expect(iconsOver(container, 6)).toEqual(new Set(["Cursor", "Codex CLI"]));
  });

  it("shows the one offered client without rotating", async () => {
    setOrg({
      connectionShownClientIds: ["openclaw"],
      connectionClientOrder: null,
    });
    const { container } = await renderIcon();

    expect(iconsOver(container, 4)).toEqual(new Set(["OpenClaw"]));
  });

  it("keeps the plain icon when no client with a logo is offered", async () => {
    // Generic client stays on Connect, but it has no logo to show.
    setOrg({ connectionShownClientIds: [], connectionClientOrder: null });
    const { container } = await renderIcon();

    expect(iconsOver(container, 3)).toEqual(new Set(["cable"]));
  });

  it("keeps the plain icon until the organization loads", async () => {
    setOrg(undefined);
    const { container } = await renderIcon();

    expect(iconsOver(container, 3)).toEqual(new Set(["cable"]));
  });

  it("follows a change to the offered clients while it rotates", async () => {
    setOrg({ connectionShownClientIds: null, connectionClientOrder: null });
    const { container, rerender } = await renderIcon();
    expect(iconsOver(container, 4).size).toBeGreaterThan(1);

    setOrg({
      connectionShownClientIds: ["cursor"],
      connectionClientOrder: null,
    });
    rerender(<ConnectNavIcon />);

    expect(iconsOver(container, 4)).toEqual(new Set(["Cursor"]));
  });

  it("starts with the first client in the admin's order", async () => {
    setOrg({
      connectionShownClientIds: ["cursor", "codex"],
      connectionClientOrder: ["codex", "cursor"],
    });
    const { container } = await renderIcon();

    expect(shownIcon(container)).toBe("Codex CLI");
  });
});
