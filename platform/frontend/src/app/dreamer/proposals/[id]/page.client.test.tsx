import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { render, screen } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import type { DreamerProposalDetail } from "../../_parts/dreamer.query";
import { ProposalPage } from "./page.client";

vi.mock("sonner");
vi.mock("@/lib/navigation");

describe("ProposalPage", () => {
  beforeEach(() => {
    vi.mocked(useRouter).mockReturnValue({ push: vi.fn() } as never);
    vi.mocked(usePathname).mockReturnValue("/dreamer/proposals/p-1");
    vi.mocked(useSearchParams).mockReturnValue(new URLSearchParams() as never);
    vi.spyOn(archestraApiClient, "get").mockImplementation((async ({
      url,
    }: {
      url: string;
    }) => {
      if (!(url in RESPONSES)) throw new Error(`Unexpected GET ${url}`);
      return { data: RESPONSES[url], error: undefined };
    }) as never);
  });

  it("is headed by the proposal's title, with all its facts in one list", async () => {
    render(
      <QueryClientProvider
        client={
          new QueryClient({ defaultOptions: { queries: { retry: false } } })
        }
      >
        <ProposalPage id="p-1" />
      </QueryClientProvider>,
    );

    expect(await screen.findByRole("heading", { level: 1 })).toHaveTextContent(
      "Ask before a push",
    );
    const type = screen.getByText("Type").closest("dl");
    expect(type).not.toBeNull();
    for (const label of ["Pieces", "Weight", "Budget", "Net lines", "Size"]) {
      expect(screen.getByText(label).closest("dl")).toBe(type);
    }
  });
});

// === internal ===

const PROPOSAL: DreamerProposalDetail = {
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
    budget: 45,
    fit: {
      changed_lines: 4,
      positive_net: 4,
      net_lines: 4,
      allowed_growth: 45,
      base_lines: 49,
      context_cap: 150,
    },
    additional_files: [],
    handoff: null,
    new_skill: null,
  },
};

const RESPONSES: Record<string, unknown> = {
  "/api/dreamer/proposals/p-1": PROPOSAL,
  "/api/dreamer/proposals": [PROPOSAL],
  "/api/dreamer/runs": [],
  "/api/dreamer/people": { userId: "u-1", admin: false, people: [] },
};
