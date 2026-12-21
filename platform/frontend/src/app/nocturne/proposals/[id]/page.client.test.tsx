import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { fireEvent, render, screen, waitFor } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import type { NocturneProposalDetail } from "../../_parts/nocturne.query";
import { ProposalPage } from "./page.client";

vi.mock("sonner");
vi.mock("@/lib/navigation");

describe("ProposalPage", () => {
  let responses: Record<string, unknown>;
  let get: ReturnType<typeof vi.spyOn>;

  beforeEach(() => {
    responses = { ...RESPONSES };
    vi.mocked(useRouter).mockReturnValue({ push: vi.fn() } as never);
    vi.mocked(usePathname).mockReturnValue("/nocturne/proposals/p-1");
    vi.mocked(useSearchParams).mockReturnValue(new URLSearchParams() as never);
    get = vi.spyOn(archestraApiClient, "get").mockImplementation((async ({
      url,
    }: {
      url: string;
    }) => {
      if (!(url in responses)) throw new Error(`Unexpected GET ${url}`);
      return { data: responses[url], error: undefined };
    }) as never);
  });

  it("shows the rationale once, whole, and all the facts in one list", async () => {
    renderPage();

    const rationale = await screen.findByRole("heading", { name: "Rationale" });
    expect(rationale.parentElement).toHaveTextContent("Ask before a push");
    expect(screen.getAllByText("Ask before a push")).toHaveLength(1);
    const type = screen.getByText("Type").closest("dl");
    expect(type).not.toBeNull();
    for (const label of ["For", "Pieces", "Weight", "Budget", "Size"]) {
      expect(screen.getByText(label).closest("dl")).toBe(type);
    }
  });

  it("keeps its place in the list after it is rated Bad", async () => {
    const other = { ...PROPOSAL, id: "p-2" };
    responses["/api/nocturne/proposals"] = [PROPOSAL, other];
    vi.spyOn(archestraApiClient, "put").mockResolvedValue({
      data: {},
      error: undefined,
    } as never);
    renderPage();
    expect(await screen.findByText("1 of 2")).toBeVisible();

    // Once dismissed, the list has it last.
    const dismissed = { ...PROPOSAL, label: { label: "bad", feedback: "" } };
    responses["/api/nocturne/proposals/p-1"] = dismissed;
    responses["/api/nocturne/proposals"] = [dismissed, other];
    const reads = get.mock.calls.length;
    fireEvent.click(screen.getByRole("button", { name: "Bad" }));
    await waitFor(() =>
      expect(get.mock.calls.length).toBeGreaterThanOrEqual(reads + 2),
    );

    expect(await screen.findByText("Saved")).toBeVisible();
    expect(screen.getByText("1 of 2")).toBeVisible();
    expect(screen.getByRole("button", { name: "Next" })).toBeEnabled();
  });
});

// === internal ===

function renderPage() {
  render(
    <QueryClientProvider
      client={
        new QueryClient({ defaultOptions: { queries: { retry: false } } })
      }
    >
      <ProposalPage id="p-1" />
    </QueryClientProvider>,
  );
}

const PROPOSAL: NocturneProposalDetail = {
  id: "p-1",
  runId: "r-1",
  changeKind: "rule",
  scope: "team",
  repo: "github.com/acme/tools",
  target: "AGENTS.md",
  supportPieces: 8,
  corpusPieces: 40,
  peopleCount: 1,
  fromViewer: false,
  label: null,
  sink: null,
  apply: null,
  insights: [],
  people: [],
  repos: [],
  body: {
    rationale: "Ask before a push",
    to: { scope: "team", path: "AGENTS.md", destination: "repo" },
    edits: [{ old: "", new: "Ask before a push." }],
    grounding: [],
    weight: 0.52,
    budget_tokens: 576,
    fit: {
      changed_tokens: 5,
      net_tokens: 5,
      allowed_growth_tokens: 200,
      base_tokens: 490,
      context_cap_tokens: 2000,
    },
    additional_files: [],
    handoff: null,
    new_skill: null,
  },
};

const RESPONSES: Record<string, unknown> = {
  "/api/nocturne/proposals/p-1": PROPOSAL,
  "/api/nocturne/proposals": [PROPOSAL],
  "/api/nocturne/runs": [],
  "/api/nocturne/people": { userId: "u-1", admin: false, people: [] },
};
