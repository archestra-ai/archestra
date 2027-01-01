import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  cleanup,
  fireEvent,
  render,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type {
  NocturneInsightSummary,
  NocturneProposal,
  NocturneRecordSummary,
  NocturneRun,
} from "@/app/nocturne/_parts/nocturne.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import NextNocturnePage from "./page";

vi.mock("sonner");
vi.mock("@/lib/navigation");

const push = vi.fn();
const replace = vi.fn();
let responses: Record<string, unknown>;
let posted: string[];

beforeEach(() => {
  push.mockReset();
  replace.mockReset();
  posted = [];
  responses = { ...RESPONSES };
  vi.mocked(useRouter).mockReturnValue({ push, replace } as never);
  vi.mocked(usePathname).mockReturnValue("/next/nocturne");
  vi.spyOn(archestraApiClient, "get").mockImplementation((async ({
    url,
  }: {
    url: string;
  }) => {
    if (!(url in responses)) throw new Error(`Unexpected GET ${url}`);
    return { data: responses[url], error: undefined };
  }) as never);
  vi.spyOn(archestraApiClient, "post").mockImplementation((async ({
    url,
  }: {
    url: string;
  }) => {
    posted.push(url);
    return { data: run(), error: undefined };
  }) as never);
});

afterEach(cleanup);

describe("Nocturne on /next", () => {
  it("puts the old page's body under the kit's page bar", async () => {
    renderPage("owner=mine");
    expect(
      screen.getByRole("heading", { level: 1, name: "Nocturne" }),
    ).toBeVisible();
    expect(screen.getAllByRole("heading", { level: 1 })).toHaveLength(1);
    expect(screen.queryByText(/Rules, skills and setup changes/)).toBeNull();
    // Each tab keeps the filters picked, and starts at its first page.
    const tabs = screen.getByRole("navigation", { name: "Nocturne" });
    expect(
      within(tabs).getByRole("link", { name: "Proposals" }),
    ).toHaveAttribute("aria-current", "page");
    expect(
      within(tabs).getByRole("link", { name: "Insights" }),
    ).toHaveAttribute("href", "/next/nocturne?owner=mine&tab=insights");
    expect(within(tabs).getByRole("link", { name: "Records" })).toBeVisible();
    expect(within(tabs).getByRole("link", { name: "Settings" })).toBeVisible();
    // The old body: its filters and its list.
    expect(
      await screen.findByRole("link", { name: /Ask before a push/ }),
    ).toHaveAttribute("href", "/nocturne/proposals/rule?owner=mine");
    expect(screen.getByRole("combobox", { name: "Type" })).toBeVisible();
  });

  it("filters in its own URL", async () => {
    renderPage("page=2");
    fireEvent.click(await screen.findByRole("combobox", { name: "Type" }));
    fireEvent.click(await screen.findByRole("option", { name: "New skill" }));
    expect(push).toHaveBeenCalledWith("/next/nocturne?kind=new_skill", {
      scroll: false,
    });
  });

  it("starts a run from the bar", async () => {
    const user = userEvent.setup();
    renderPage("");
    const bar = screen.getByRole("banner");
    expect(
      await within(bar).findByText("Last run 14 Dec, 10:42"),
    ).toBeVisible();
    await user.click(within(bar).getByRole("button", { name: /Run/ }));
    await user.click(
      await screen.findByRole("menuitem", {
        name: "Last 300 sessions per person",
      }),
    );
    await waitFor(() => expect(posted).toEqual(["/api/nocturne/runs"]));
  });

  it("says where a running run is without middle dots, and stops it", async () => {
    const user = userEvent.setup();
    responses["/api/nocturne/runs"] = [
      run({ id: RUN_2, seq: 2, status: "running", stage: "curator" }),
      run(),
    ];
    renderPage("");
    const bar = screen.getByRole("banner");
    expect(
      await within(bar).findByText("Run 2: Curator, 12 calls, 300 pieces"),
    ).toBeVisible();
    expect(bar).not.toHaveTextContent("·");
    await user.click(within(bar).getByRole("button", { name: "Stop" }));
    await waitFor(() =>
      expect(posted).toEqual([`/api/nocturne/runs/${RUN_2}/stop`]),
    );
  });

  it("offers to get started until the first run", async () => {
    responses["/api/nocturne/runs"] = [];
    renderPage("");
    expect(await screen.findByText("Getting started")).toBeVisible();
    expect(screen.queryByRole("combobox", { name: "Type" })).toBeNull();
    // Records can be there before any run.
    cleanup();
    renderPage("tab=records");
    expect(await screen.findByText("Fix the build")).toBeVisible();
  });

  it("shows the records tab's list", async () => {
    renderPage("tab=records");
    expect(await screen.findByText("Fix the build")).toBeVisible();
  });
});

// === helpers ===

const RUN_1 = "1b6c2a4e-1b2d-4c3e-8f4a-5b6c7d8e9f01";
const RUN_2 = "2b6c2a4e-1b2d-4c3e-8f4a-5b6c7d8e9f02";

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
      <NextNocturnePage />
    </QueryClientProvider>,
  );
}

function run(fields: Partial<NocturneRun> = {}): NocturneRun {
  return {
    id: RUN_1,
    seq: 1,
    status: "done",
    pipelineVersion: "3f2a9c1aaaa",
    error: null,
    startedByUserId: "u-1",
    startedByName: "Admin",
    // The page shows the reader's own time, whatever zone runs the tests.
    startedAt: new Date(2026, 11, 14, 10, 42).toISOString(),
    finishedAt: null,
    sessionsLimit: 100,
    sessions: 300,
    sessionsMined: 300,
    stage: null,
    callsDone: 12,
    costUsd: null,
    ...fields,
  } as NocturneRun;
}

function proposal(
  id: string,
  changeKind: NocturneProposal["changeKind"],
  rationale: string,
  apply: NocturneProposal["apply"] = null,
): NocturneProposal {
  return {
    id,
    runId: RUN_1,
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
    apply,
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

const INSIGHT = {
  id: "i-1",
  kind: "problem",
  what: "Pushes without asking",
  createdAt: "2026-12-14T10:42:00.000Z",
  label: null,
  taskCount: 1,
  problemCount: 2,
  sessions: 3,
  pieces: 4,
  corpusPieces: 300,
  proposalCount: 1,
  peopleCount: 2,
} as unknown as NocturneInsightSummary;

const RECORD = {
  id: "rec-1",
  sessionId: "s-1",
  title: "Fix the build",
  promptsReviewed: 5,
  repo: "github.com/acme/app",
  day: "2026-12-14",
  userId: "u-1",
  userName: "Admin",
  taskCount: 1,
  problemCount: 0,
} as unknown as NocturneRecordSummary;

const RESPONSES: Record<string, unknown> = {
  "/api/nocturne/runs": [run()],
  "/api/nocturne/people": { userId: "u-1", admin: false, people: [] },
  "/api/nocturne/proposals": [
    proposal("rule", "rule", "Ask before a push"),
    proposal("skill", "new_skill", "Add a release skill", {
      state: "done",
      sink: "file",
    } as unknown as NocturneProposal["apply"]),
  ],
  "/api/nocturne/insights": [INSIGHT],
  "/api/nocturne/records": { data: [RECORD], pagination: { total: 1 } },
};
