import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import type { NocturneProposal } from "./_parts/nocturne.query";
import NocturnePage from "./page.client";

vi.mock("sonner");
vi.mock("@/lib/navigation");

const push = vi.fn();

describe("the proposals' type filter", () => {
  beforeEach(() => {
    push.mockReset();
    vi.mocked(useRouter).mockReturnValue({ push } as never);
    vi.mocked(usePathname).mockReturnValue("/nocturne");
    vi.spyOn(archestraApiClient, "get").mockImplementation((async ({
      url,
    }: {
      url: string;
    }) => {
      if (!(url in RESPONSES)) throw new Error(`Unexpected GET ${url}`);
      return { data: RESPONSES[url], error: undefined };
    }) as never);
  });

  it("puts the type picked in the URL, from the first page", async () => {
    renderPage("page=2");
    fireEvent.click(await screen.findByRole("combobox", { name: "Type" }));
    fireEvent.click(await screen.findByRole("option", { name: "New skill" }));

    expect(push).toHaveBeenCalledWith("/nocturne?kind=new_skill", {
      scroll: false,
    });
  });

  it("lists only that type, each linking to a page that steps through them", async () => {
    renderPage("kind=new_skill");

    expect(
      await screen.findByRole("link", { name: /Add a release skill/ }),
    ).toHaveAttribute("href", "/nocturne/proposals/skill?kind=new_skill");
    expect(screen.queryByText("Ask before a push")).not.toBeInTheDocument();
  });
});

function renderPage(query: string) {
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams(query) as never,
  );
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <NocturnePage />
    </QueryClientProvider>,
  );
}

function proposal(
  id: string,
  changeKind: NocturneProposal["changeKind"],
  rationale: string,
): NocturneProposal {
  return {
    id,
    runId: "r-1",
    changeKind,
    scope: "personal",
    repo: null,
    target: "CLAUDE.md",
    supportPieces: 1,
    corpusPieces: 10,
    peopleCount: 1,
    fromViewer: false,
    label: null,
    sink: null,
    apply: null,
    body: {
      rationale,
      to: { scope: "personal", path: "CLAUDE.md", destination: "personal" },
      edits: [],
      grounding: [],
      weight: 1,
      budget_tokens: 250,
      fit: null,
      additional_files: [],
      handoff: null,
      new_skill: null,
    },
  };
}

const RESPONSES: Record<string, unknown> = {
  "/api/nocturne/runs": [],
  "/api/nocturne/people": { userId: "u-1", admin: false, people: [] },
  "/api/nocturne/proposals": [
    proposal("rule", "rule", "Ask before a push"),
    proposal("skill", "new_skill", "Add a release skill"),
  ],
};
