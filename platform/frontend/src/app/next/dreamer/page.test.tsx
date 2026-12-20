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
  DreamerInsightSummary,
  DreamerProposal,
  DreamerRecordSummary,
  DreamerRun,
} from "@/app/dreamer/_parts/dreamer.query";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import NextDreamerPage from "./page";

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
  vi.mocked(usePathname).mockReturnValue("/next/dreamer");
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

describe("Nocturne's proposals", () => {
  it("puts the type picked in the URL, from the first page", async () => {
    const user = userEvent.setup();
    renderPage("page=2");
    await user.click(
      await screen.findByRole("button", { name: "Filter: All proposals" }),
    );
    await user.click(await screen.findByRole("combobox", { name: "Type" }));
    await user.click(await screen.findByRole("option", { name: "New skill" }));

    expect(push).toHaveBeenCalledWith("/next/dreamer?kind=new_skill", {
      scroll: false,
    });
  });

  it("lists only that type, each linking to a page that steps through them", async () => {
    renderPage("kind=new_skill");

    expect(
      await screen.findByRole("link", { name: /Add a release skill/ }),
    ).toHaveAttribute("href", "/dreamer/proposals/skill?kind=new_skill");
    expect(screen.queryByText("Ask before a push")).not.toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Filter: New skill" }),
    ).toBeVisible();
  });

  it("counts what is up for review, applied and dismissed", async () => {
    renderPage("");
    await screen.findByRole("link", { name: /Ask before a push/ });
    expect(within(tile("To review")).getByText("1")).toBeVisible();
    expect(within(tile("Applied")).getByText("1")).toBeVisible();
    expect(within(tile("Dismissed")).getByText("0")).toBeVisible();
  });

  it("opens a proposal from its row", async () => {
    renderPage("");
    const link = await screen.findByRole("link", { name: /Ask before a push/ });
    fireEvent.click(link.closest("tr") as HTMLElement);
    expect(push).toHaveBeenCalledWith("/dreamer/proposals/rule");
  });

  it("says when there is nothing to review yet", async () => {
    responses["/api/dreamer/proposals"] = [];
    renderPage("");
    expect(await screen.findByText("No proposals yet")).toBeVisible();
  });
});

describe("Nocturne's runs", () => {
  it("starts a run on each person's newest sessions from the ⋯ menu", async () => {
    const user = userEvent.setup();
    renderPage("");
    await user.click(
      await screen.findByRole("button", { name: "More actions" }),
    );
    await user.click(
      await screen.findByRole("menuitem", { name: /Run on 300 sessions/ }),
    );
    await waitFor(() => expect(posted).toEqual(["/api/dreamer/runs"]));
  });

  it("offers to stop a run that is going, with where it is", async () => {
    const user = userEvent.setup();
    responses["/api/dreamer/runs"] = [
      run({ id: RUN_2, seq: 2, status: "running", stage: "curator" }),
      run(),
    ];
    renderPage("");
    await user.click(
      await screen.findByRole("button", { name: "More actions" }),
    );
    const stop = await screen.findByRole("menuitem", { name: /Stop run 2/ });
    expect(stop).toHaveTextContent("Curator, 12 model calls, 300 pieces");
    expect(
      screen.queryByRole("menuitem", { name: /Run on/ }),
    ).not.toBeInTheDocument();
    await user.click(stop);
    await waitFor(() =>
      expect(posted).toEqual([`/api/dreamer/runs/${RUN_2}/stop`]),
    );
  });

  it("opens the settings, and sends the old Settings tab there", async () => {
    const user = userEvent.setup();
    renderPage("");
    await user.click(
      await screen.findByRole("button", { name: "More actions" }),
    );
    expect(
      await screen.findByRole("menuitem", { name: "Settings" }),
    ).toHaveAttribute("href", "/next/dreamer/settings");
    cleanup();

    renderPage("tab=settings");
    await waitFor(() =>
      expect(replace).toHaveBeenCalledWith("/next/dreamer/settings"),
    );
  });

  it("links a dreamer admin to the run's trajectories", async () => {
    const user = userEvent.setup();
    responses["/api/dreamer/people"] = {
      userId: "u-1",
      admin: true,
      people: [],
    };
    renderPage("");
    await user.click(
      await screen.findByRole("button", { name: "More actions" }),
    );
    expect(
      await screen.findByRole("menuitem", { name: /Trajectories/ }),
    ).toHaveAttribute("href", `/dreamer/runs/${RUN_1}/trajectories`);
  });
});

describe("Nocturne's insights", () => {
  it("shows the run's facts, and its insights", async () => {
    renderPage("tab=insights");
    expect(
      await screen.findByRole("link", { name: "Pushes without asking" }),
    ).toHaveAttribute("href", `/dreamer/insights/i-1?run=${RUN_1}`);
    expect(within(tile("Insights")).getByText("1")).toBeVisible();
    expect(within(tile("Pieces read")).getByText("300")).toBeVisible();
    expect(within(tile("Model calls")).getByText("12")).toBeVisible();
    expect(screen.getByText("2 problems, 1 task")).toBeVisible();
    expect(screen.getByRole("combobox", { name: "Run" })).toHaveTextContent(
      "Run 1",
    );
  });
});

describe("Nocturne's records", () => {
  it("lists the records, and deletes one of the reader's own", async () => {
    const user = userEvent.setup();
    renderPage("tab=records");
    expect(
      await screen.findByRole("link", { name: "Fix the build" }),
    ).toHaveAttribute("href", "/dreamer/records/rec-1");
    expect(within(tile("Records")).getByText("1")).toBeVisible();
    expect(within(tile("Read by the last run")).getByText("300")).toBeVisible();
    expect(
      screen.queryByRole("button", { name: /^Filter/ }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "Delete record" }));
    expect(
      await screen.findByRole("dialog", { name: "Delete this record?" }),
    ).toBeVisible();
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
      <NextDreamerPage />
    </QueryClientProvider>,
  );
}

function tile(label: string): HTMLElement {
  const term = screen
    .getAllByText(label)
    .find((element) => element.tagName === "DT");
  return term!.closest("[data-slot=dashboard-tile]")!;
}

function run(fields: Partial<DreamerRun> = {}): DreamerRun {
  return {
    id: RUN_1,
    seq: 1,
    status: "done",
    pipelineVersion: "3f2a9c1aaaa",
    error: null,
    startedByUserId: "u-1",
    startedByName: "Admin",
    startedAt: "2026-12-14T10:42:00.000Z",
    finishedAt: null,
    sessionsLimit: 100,
    sessions: 300,
    sessionsMined: 300,
    stage: null,
    callsDone: 12,
    costUsd: null,
    ...fields,
  } as DreamerRun;
}

function proposal(
  id: string,
  changeKind: DreamerProposal["changeKind"],
  rationale: string,
  apply: DreamerProposal["apply"] = null,
): DreamerProposal {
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
} as unknown as DreamerInsightSummary;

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
} as unknown as DreamerRecordSummary;

const RESPONSES: Record<string, unknown> = {
  "/api/dreamer/runs": [run()],
  "/api/dreamer/people": { userId: "u-1", admin: false, people: [] },
  "/api/dreamer/proposals": [
    proposal("rule", "rule", "Ask before a push"),
    proposal("skill", "new_skill", "Add a release skill", {
      state: "done",
      sink: "file",
    } as unknown as DreamerProposal["apply"]),
  ],
  "/api/dreamer/insights": [INSIGHT],
  "/api/dreamer/records": { data: [RECORD], pagination: { total: 1 } },
};
