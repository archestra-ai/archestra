import { archestraApiClient } from "@archestra/shared";
import type { NocturneLocalDiscoveries } from "@archestra/shared/nocturne";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { LocalModeProvider } from "@/lib/local-mode.context";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";
import type { NocturneProposal, NocturneRun } from "./_parts/nocturne.query";
import { NocturneBody } from "./page.client";

vi.mock("sonner");
vi.mock("@/lib/navigation");

const RUN_ID = "00000000-0000-4000-8000-000000000001";
const PROPOSAL_ID = "00000000-0000-4000-8000-000000000006";

let runs: NocturneRun[];
let gets: string[];

describe("the local app's first run", () => {
  beforeEach(() => {
    gets = [];
    runs = [];
    vi.mocked(useRouter).mockReturnValue({ push: vi.fn() } as never);
    vi.mocked(usePathname).mockReturnValue("/nocturne");
    vi.mocked(useSearchParams).mockReturnValue(new URLSearchParams() as never);
    vi.spyOn(archestraApiClient, "get").mockImplementation((async ({
      url,
    }: {
      url: string;
    }) => {
      gets.push(url);
      const data = respond(url);
      if (data === undefined) throw new Error(`Unexpected GET ${url}`);
      return { data, error: undefined };
    }) as never);
  });

  it("says it is about to start before there is a run", async () => {
    renderBody();
    expect(
      await screen.findByText("The first look starts by itself in a moment."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("table")).toBeNull();
  });

  it("shows the newest find on top of a stack, a proposal open to click", async () => {
    runs = [run({ status: "running", stage: "curator" })];
    renderBody();

    const stack = await screen.findByRole("region", { name: "Found so far" });
    // Problems, then insights, then proposals: the proposal is the newest.
    const link = await within(stack).findByRole("link", {
      name: /Run the suite in strict mode/,
    });
    expect(link).toHaveAttribute("href", `/nocturne/proposals/${PROPOSAL_ID}`);
    // The earlier finds sink behind it, out of the way of a screen reader.
    const behind = within(stack).getByText("Strict mode is set by hand.");
    expect(behind.closest("li")).toHaveAttribute("aria-hidden", "true");
    screen.getByText("Writing proposals from the insights…");
    // No list while the first run goes.
    expect(screen.queryByRole("table")).toBeNull();
    expect(gets).not.toContain("/api/nocturne/proposals");
  });

  it("gives way to the proposals once the run is done", async () => {
    runs = [run({ status: "running", stage: "miner" })];
    const client = renderBody();
    await screen.findByText("Looking for problems: 1 of 4 sessions read");

    runs = [run({ status: "done", stage: "curator" })];
    await act(() => client.invalidateQueries({ queryKey: ["nocturne"] }));
    expect(
      await screen.findByText("Your first look is ready"),
    ).toBeInTheDocument();
    screen.getByText("It found 1 proposal.");
    fireEvent.click(screen.getByRole("button", { name: "Show proposals" }));

    expect(
      await screen.findByRole("link", { name: "Run the suite in strict mode" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("table")).toBeInTheDocument();
    expect(screen.queryByText("Your first look is ready")).toBeNull();
  });

  it("goes straight to the lists when a run is already done", async () => {
    runs = [run({ status: "done", stage: "curator" })];
    renderBody();
    await screen.findByRole("link", { name: "Run the suite in strict mode" });
    expect(gets.some((url) => url.endsWith("/discoveries"))).toBe(false);
  });

  it("says plainly why a failed first run stopped, without the animation", async () => {
    runs = [
      run({
        status: "failed",
        stage: "miner",
        error: "Claude Code is not signed in.",
      }),
    ];
    renderBody();
    expect(
      await screen.findByText(/Claude Code is not signed in\./),
    ).toBeInTheDocument();
    screen.getByText("The first run did not finish");
    expect(screen.queryByRole("region", { name: "Found so far" })).toBeNull();
  });
});

// === internal ===

function renderBody() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  render(
    <QueryClientProvider client={client}>
      <LocalModeProvider>
        <NocturneBody />
      </LocalModeProvider>
    </QueryClientProvider>,
  );
  return client;
}

function respond(url: string): unknown {
  if (url === "/api/nocturne/runs") return runs;
  if (url === "/api/nocturne/people")
    return { userId: "me", admin: false, people: [] };
  if (url === `/api/nocturne/runs/${RUN_ID}/discoveries`) return DISCOVERIES;
  if (url === "/api/nocturne/proposals") return [PROPOSAL];
  return undefined;
}

function run(fields: Partial<NocturneRun>): NocturneRun {
  return {
    id: RUN_ID,
    seq: 1,
    status: "running",
    pipelineVersion: "fdc4aeb03cf8",
    error: null,
    startedByUserId: "me",
    startedByName: "You",
    startedAt: "2026-12-18T09:00:00.000Z",
    finishedAt: null,
    sessionsLimit: 100,
    sessions: 4,
    sessionsMined: 1,
    stage: "miner",
    callsDone: 3,
    costUsd: null,
    ...fields,
  };
}

const DISCOVERIES: NocturneLocalDiscoveries = {
  problems: [
    {
      recordId: "00000000-0000-4000-8000-000000000002",
      entryId: "p1",
      what: "The suite ran without strict mode.",
      project: "widgets",
      day: "2026-12-17",
    },
  ],
  insights: [
    {
      id: "00000000-0000-4000-8000-000000000005",
      what: "Strict mode is set by hand.",
      kind: "problem",
      entries: 3,
    },
  ],
  proposals: [
    {
      id: PROPOSAL_ID,
      changeKind: "rule",
      scope: "personal",
      target: "CLAUDE.md",
      rationale: "Run the suite in strict mode",
    },
  ],
};

const PROPOSAL: NocturneProposal = {
  id: PROPOSAL_ID,
  runId: RUN_ID,
  changeKind: "rule",
  scope: "personal",
  repo: null,
  target: "CLAUDE.md",
  supportPieces: 1,
  corpusPieces: 10,
  peopleCount: 1,
  fromViewer: true,
  label: null,
  sink: null,
  apply: null,
  body: {
    rationale: "Run the suite in strict mode",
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
