import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { act, fireEvent, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import { createContext, type ReactNode, useContext, useState } from "react";
import { toast } from "sonner";
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  vi,
} from "vitest";
import { Button } from "@/components/ui/button";
import type { AgentRunListItem } from "@/lib/agent-runtime.query";
import { useHasPermissions, useSession } from "@/lib/auth/auth.query";
import { useConversationSearch } from "@/lib/chat/use-conversation-search";
import { copyToClipboard } from "@/lib/clipboard";
import { usePathname, useRouter, useSearchParams } from "@/lib/navigation";

const state = { runs: [] as AgentRunListItem[] };
const server = setupServer(
  http.get("http://localhost:9000/api/config", () =>
    HttpResponse.json({ features: { encryptedChatEnabled: false } }),
  ),
  http.get("http://localhost:9000/api/agents/:agentId/runs", () =>
    HttpResponse.json(state.runs),
  ),
  http.get("http://localhost:9000/api/agent-runs/:taskId", ({ params }) => {
    const run = state.runs.find((run) => run.taskId === params.taskId);
    return HttpResponse.json(
      run
        ? {
            ...run,
            agent: { id: "agent-1", name: "Maintenance Agent", icon: null },
            viewerRole: run.actorUserId === "user-1" ? "owner" : "shared",
            canAttach: run.canAttach ?? run.actorUserId === "user-1",
          }
        : null,
    );
  }),
  http.get("http://localhost:9000/api/projects/:id", ({ params }) =>
    HttpResponse.json({ id: params.id, name: "Engineering" }),
  ),
  http.get("http://localhost:9000/api/agent-runs/:taskId/permissions", () =>
    HttpResponse.json({ visibility: "private", teams: [], users: [] }),
  ),
);
let queryClient: QueryClient;
vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/navigation");
vi.mock("sonner");
vi.mock("@/lib/clipboard", () => ({
  copyToClipboard: vi.fn().mockResolvedValue(undefined),
}));
// Terminal process boundaries are covered by their own WebSocket suites.
vi.mock("@/components/agent-run-terminal", () => ({
  AgentRunTerminal: ({
    taskId,
    onCommandChange,
  }: {
    taskId: string;
    onCommandChange?: (command: string) => void;
  }) => (
    <div>
      <span>Live terminal</span>
      <Button onClick={() => onCommandChange?.(`connect ${taskId}`)}>
        Publish terminal command
      </Button>
    </div>
  ),
}));
vi.mock("@/components/agent-run-logs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/agent-run-logs")>()),
  AgentRunLogs: () => <div>Retained output</div>,
}));

import { AgentRuns } from "./agent-runs";

describe("AgentRuns", () => {
  beforeAll(() => {
    archestraApiClient.setConfig({ baseUrl: "http://localhost:9000" });
    server.listen({ onUnhandledRequest: "error" });
  });
  afterEach(() => {
    queryClient.clear();
    server.resetHandlers();
  });
  afterAll(() => server.close());
  beforeEach(() => {
    vi.clearAllMocks();
    HTMLElement.prototype.scrollIntoView = vi.fn();
    queryClient = new QueryClient({
      defaultOptions: { queries: { retry: false } },
    });
    vi.mocked(useSession).mockReturnValue({
      data: { user: { id: "user-1" } },
    } as ReturnType<typeof useSession>);
    vi.mocked(useHasPermissions).mockReturnValue({ data: true } as ReturnType<
      typeof useHasPermissions
    >);
    state.runs = [createRun(null)];
    vi.mocked(usePathname).mockReturnValue("/agents/agent-1");
    vi.mocked(useSearchParams).mockImplementation(useHarnessSearchParams);
    vi.mocked(useRouter).mockReturnValue({
      push: (href: string) => url.navigate(href),
      replace: (href: string) => url.navigate(href),
    } as unknown as ReturnType<typeof useRouter>);
  });
  it("lists every run with who started it and opens one from its row", async () => {
    state.runs.push({
      ...createRun("2026-09-03T20:10:00.000Z"),
      taskId: "second-run",
      sessionId: "second-run",
      actorId: "user-2",
      actorUserId: "user-2",
      initiatorName: "Sam Chen",
      title: "Shared review",
    });
    renderRuns("agent-1", false, "section=runs");
    const user = userEvent.setup();
    expect(
      await screen.findByRole("link", { name: "Native TUI verification" }),
    ).toHaveAttribute(
      "href",
      `/agents/agent-1?section=runs&run=${state.runs[0].taskId}`,
    );
    expect(screen.getAllByText("You")[0]).toBeVisible();
    expect(screen.queryByText("Live terminal")).toBeNull();
    // A badge without a link leaves the click to its row.
    await user.click(screen.getByText("Sam Chen"));
    expect(
      await screen.findByRole("heading", { name: "Shared review" }),
    ).toBeVisible();
    expect(url.search).toBe("section=runs&run=second-run");
    // The embedded header renders its leading controls once per layout.
    await user.click(screen.getAllByRole("button", { name: "All runs" })[0]);
    expect(
      await screen.findByRole("link", { name: "Shared review" }),
    ).toBeVisible();
    expect(url.search).toBe("section=runs");
  });
  it("stops and deletes only the viewer's own runs, one request per action", async () => {
    const own = (taskId: string, title: string, endedAt: string | null) => ({
      ...createRun(endedAt),
      taskId,
      sessionId: taskId,
      title,
    });
    state.runs = [
      own("live-run", "Live review", null),
      own("done-1", "Finished review", "2026-09-03T20:05:00.000Z"),
      own("done-2", "Failed review", "2026-09-03T20:06:00.000Z"),
      {
        ...createRun("2026-09-03T20:07:00.000Z"),
        taskId: "colleague-run",
        sessionId: "colleague-run",
        actorId: "user-2",
        actorUserId: "user-2",
        initiatorName: "Sam Chen",
        title: "Colleague review",
      },
    ];
    const requests: { action: string; ids: string[] }[] = [];
    server.use(
      http.delete(
        "http://localhost:9000/api/agent-runs/bulk",
        async ({ request }) => {
          const { ids } = (await request.json()) as { ids: string[] };
          requests.push({ action: "delete", ids });
          state.runs = state.runs.filter((run) => !ids.includes(run.taskId));
          return HttpResponse.json({
            succeeded: ids.map((id) => ({ id, name: id })),
            failed: [],
          });
        },
      ),
      http.post(
        "http://localhost:9000/api/agent-runs/bulk-cancel",
        async ({ request }) => {
          const { ids } = (await request.json()) as { ids: string[] };
          requests.push({ action: "stop", ids });
          return HttpResponse.json({
            succeeded: ids.map((id) => ({ id, name: id })),
            failed: [],
          });
        },
      ),
    );
    renderRuns("agent-1", false, "section=runs");
    const user = userEvent.setup();
    expect(
      await screen.findByRole("checkbox", { name: "Select Colleague review" }),
    ).toBeDisabled();
    await user.click(
      screen.getByRole("checkbox", { name: "Select all runs on this page" }),
    );
    expect(screen.getAllByText("3 runs selected")[0]).toBeVisible();
    await user.click(screen.getByRole("button", { name: "Delete" }));
    const confirmDelete = screen.getByRole("dialog", {
      name: "Delete 2 runs?",
    });
    expect(
      within(confirmDelete).getByText(/run that is still running stays/),
    ).toBeVisible();
    await user.click(
      within(confirmDelete).getByRole("button", { name: "Delete runs" }),
    );
    expect(toast.success).toHaveBeenCalledWith("Deleted 2 runs");
    // The bar repeats its count in a live region for screen readers.
    expect(
      (await screen.findAllByText("1 run selected", {}, { timeout: 3000 }))[0],
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Stop" }));
    await user.click(screen.getByRole("button", { name: "Stop run" }));
    expect(toast.success).toHaveBeenCalledWith("Stopped 1 run");
    expect(requests).toEqual([
      { action: "delete", ids: ["done-1", "done-2"] },
      { action: "stop", ids: ["live-run"] },
    ]);
  });
  it("deletes saved files only for finished runs that still have them", async () => {
    const ended = (taskId: string, title: string) => ({
      ...createRun("2026-09-03T20:05:00.000Z"),
      taskId,
      sessionId: taskId,
      title,
    });
    state.runs = [
      {
        ...ended("kept", "Review with files"),
        workspace: { state: "suspended", expiresAt: "2026-09-06T20:00:00Z" },
      },
      ended("never", "Review without files"),
      {
        ...ended("gone", "Review already cleaned"),
        workspace: { state: "deleted", expiresAt: "2026-09-06T20:00:00Z" },
      },
    ];
    let sent: string[] = [];
    server.use(
      http.delete(
        "http://localhost:9000/api/agent-runs/bulk/workspace",
        async ({ request }) => {
          sent = ((await request.json()) as { ids: string[] }).ids;
          return HttpResponse.json({
            succeeded: [{ id: "kept", name: "Review with files" }],
            failed: [],
          });
        },
      ),
    );
    renderRuns("agent-1", false, "section=runs");
    const user = userEvent.setup();
    expect(await screen.findByText(/workspace removed/)).toBeVisible();
    await user.click(
      screen.getByRole("checkbox", { name: "Select all runs on this page" }),
    );
    // Stop shows for a selection of finished runs, refused with what to select.
    const stop = screen.getByRole("button", { name: "Stop" });
    expect(stop).toHaveAttribute("aria-disabled", "true");
    expect(stop).toHaveAccessibleDescription(
      "Select a run that is still running",
    );
    await user.click(stop);
    expect(screen.queryByRole("dialog")).toBeNull();
    // Delete reaches every selected run; the files action only one of them.
    expect(screen.getByRole("button", { name: "Delete" })).toBeVisible();
    await user.click(
      screen.getByRole("button", { name: "Delete saved files" }),
    );
    const dialog = screen.getByRole("dialog", { name: "Delete saved files?" });
    expect(
      within(dialog).getByText(
        /^Of the 3 selected runs, 1 has saved files to delete\. .*Its history stays\.$/,
      ),
    ).toBeVisible();
    await user.click(
      within(dialog).getByRole("button", { name: "Delete saved files" }),
    );
    expect(toast.success).toHaveBeenCalledWith("Deleted 1 run's saved files");
    expect(sent).toEqual(["kept"]);
  });
  it("addresses a continued run by its session, and opens older links to its turn", async () => {
    state.runs = [
      {
        ...createRun("2026-09-03T20:05:00.000Z"),
        taskId: "turn-2",
        sessionId: "session-1",
      },
    ];
    let sent: string[] = [];
    server.use(
      http.delete(
        "http://localhost:9000/api/agent-runs/bulk",
        async ({ request }) => {
          sent = ((await request.json()) as { ids: string[] }).ids;
          return HttpResponse.json({ succeeded: [], failed: [] });
        },
      ),
    );
    renderRuns("agent-1", false, "section=runs&run=turn-2");
    expect(
      await screen.findByRole("heading", { name: "Native TUI verification" }),
    ).toBeVisible();
    const user = userEvent.setup();
    await user.click(screen.getAllByRole("button", { name: "All runs" })[0]);
    expect(
      await screen.findByRole("link", { name: "Native TUI verification" }),
    ).toHaveAttribute("href", "/agents/agent-1?section=runs&run=session-1");
    await user.click(
      screen.getByRole("checkbox", { name: "Select Native TUI verification" }),
    );
    await user.click(screen.getByRole("button", { name: "Delete" }));
    await user.click(screen.getByRole("button", { name: "Delete run" }));
    expect(sent).toEqual(["session-1"]);
  });
  it("opens a link to an earlier turn of a continued run", async () => {
    const current = {
      ...createRun(null),
      taskId: "turn-2",
      sessionId: "session-1",
    };
    state.runs = [current];
    // The list shows only the current turn; reading the earlier turn's task
    // resolves it to the session's current turn.
    server.use(
      http.get("http://localhost:9000/api/agent-runs/turn-1", () =>
        HttpResponse.json({
          ...current,
          agent: { id: "agent-1", name: "Maintenance Agent", icon: null },
          viewerRole: "owner",
          canAttach: true,
        }),
      ),
    );
    renderRuns("agent-1", false, "section=runs&run=turn-1");
    expect(
      await screen.findByRole("heading", { name: "Native TUI verification" }),
    ).toBeVisible();
  });
  it("falls back to the list for a link to a run that is gone", async () => {
    server.use(
      http.get("http://localhost:9000/api/agent-runs/gone-run", () =>
        HttpResponse.json(
          { error: { message: "Run not found", type: "not_found" } },
          { status: 404 },
        ),
      ),
    );
    renderRuns("agent-1", false, "section=runs&run=gone-run");
    expect(
      await screen.findByRole("link", { name: "Native TUI verification" }),
    ).toBeVisible();
    expect(
      screen.queryByRole("heading", { name: "Native TUI verification" }),
    ).toBeNull();
  });
  it("keeps what a confirm dialog acts on while the list refreshes, and the runs it skipped selected", async () => {
    const live = { ...createRun(null), title: "Live review" };
    const done = {
      ...createRun("2026-09-03T20:05:00.000Z"),
      taskId: "done-1",
      sessionId: "done-1",
      title: "Finished review",
    };
    state.runs = [live, done];
    let sent: string[] = [];
    server.use(
      http.post(
        "http://localhost:9000/api/agent-runs/bulk-cancel",
        async ({ request }) => {
          sent = ((await request.json()) as { ids: string[] }).ids;
          return HttpResponse.json({
            succeeded: [],
            failed: sent.map((id) => ({
              id,
              name: "Live review",
              error: "The run has already ended",
            })),
          });
        },
      ),
    );
    renderRuns("agent-1", false, "section=runs");
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole("checkbox", {
        name: "Select all runs on this page",
      }),
    );
    await user.click(screen.getByRole("button", { name: "Stop" }));
    // The run ends while the dialog is open.
    state.runs = [{ ...live, endedAt: "2026-09-03T20:06:00.000Z" }, done];
    await act(() => queryClient.invalidateQueries());
    const dialog = screen.getByRole("dialog", { name: "Stop run?" });
    expect(
      within(dialog).getByText(/^Of the 2 selected runs, 1 is still running\./),
    ).toBeVisible();
    await user.click(within(dialog).getByRole("button", { name: "Stop run" }));
    expect(sent).toEqual([live.sessionId]);
    expect(screen.getAllByText("2 runs selected")[0]).toBeInTheDocument();
  });
  it("shows the actions that fit each run as buttons on its row, and leaves out the rest", async () => {
    state.runs = rowActionRuns();
    const requests = recordBulkRequests();
    renderRuns("agent-1", false, "section=runs");
    const user = userEvent.setup();
    // A selection made before a row action stays for the bulk bar.
    await user.click(
      await screen.findByRole("checkbox", { name: "Select Other review" }),
    );
    const button = (label: string, title: string) =>
      screen.getByRole("button", { name: `${label} ${title}` });
    const actionsOf = (title: string) =>
      [
        "Copy run ID",
        "Stop run",
        "Delete saved files",
        "Delete run",
        "More actions",
      ].filter(
        (label) =>
          screen.queryByRole("button", { name: `${label} ${title}` }) !== null,
      );
    expect(actionsOf("Live review")).toEqual(["Copy run ID", "Stop run"]);
    expect(actionsOf("Finished review")).toEqual([
      "Copy run ID",
      "Delete saved files",
      "Delete run",
    ]);
    expect(actionsOf("Other review")).toEqual(["Copy run ID", "Delete run"]);
    expect(actionsOf("Colleague review")).toEqual(["Copy run ID"]);
    await user.click(button("Copy run ID", "Colleague review"));
    expect(copyToClipboard).toHaveBeenCalledWith("colleague-run");
    expect(toast.success).toHaveBeenCalledWith("Run ID copied");
    await user.click(button("Delete run", "Finished review"));
    const confirmDelete = screen.getByRole("dialog", { name: "Delete run?" });
    await user.click(
      within(confirmDelete).getByRole("button", { name: "Delete run" }),
    );
    expect(toast.success).toHaveBeenCalledWith("Deleted 1 run");
    await user.click(button("Stop run", "Live review"));
    const confirmStop = screen.getByRole("dialog", { name: "Stop run?" });
    await user.click(
      within(confirmStop).getByRole("button", { name: "Stop run" }),
    );
    expect(requests).toEqual([
      { action: "delete", ids: ["done-1"] },
      { action: "stop", ids: ["live-run"] },
    ]);
    expect(url.search).toBe("section=runs");
    expect(screen.getAllByText("1 run selected")[0]).toBeInTheDocument();
  });
  it("folds a row's actions into one menu on a phone, kept open while the list refreshes", async () => {
    const width = window.innerWidth;
    window.innerWidth = 390;
    try {
      state.runs = rowActionRuns();
      const requests = recordBulkRequests();
      renderRuns("agent-1", false, "section=runs");
      const user = userEvent.setup();
      const menuOf = async (title: string) => {
        await user.click(
          await screen.findByRole("button", { name: `More actions ${title}` }),
        );
        return screen.getAllByRole("menuitem").map((item) => item.textContent);
      };
      expect(await menuOf("Colleague review")).toEqual(["Copy run ID"]);
      await user.keyboard("{Escape}");
      expect(await menuOf("Live review")).toEqual(["Copy run ID", "Stop run"]);
      await user.keyboard("{Escape}");
      expect(await menuOf("Finished review")).toEqual([
        "Copy run ID",
        "Delete saved files",
        "Delete run",
      ]);
      // The list refreshes every few seconds; an open row menu stays open.
      state.runs = state.runs.map((run) =>
        run.taskId === "live-run"
          ? { ...run, lastModelActivityAt: "2026-09-03T20:09:00.000Z" }
          : run,
      );
      await act(() => queryClient.invalidateQueries());
      await user.click(screen.getByRole("menuitem", { name: "Delete run" }));
      await user.click(
        within(screen.getByRole("dialog", { name: "Delete run?" })).getByRole(
          "button",
          { name: "Delete run" },
        ),
      );
      expect(requests).toEqual([{ action: "delete", ids: ["done-1"] }]);
    } finally {
      window.innerWidth = width;
    }
  });
  it("explains on a phone why a bulk action does not fit the selection", async () => {
    const width = window.innerWidth;
    window.innerWidth = 390;
    try {
      state.runs = rowActionRuns();
      renderRuns("agent-1", false, "section=runs");
      const user = userEvent.setup();
      await user.click(
        await screen.findByRole("checkbox", { name: "Select Other review" }),
      );
      await user.click(screen.getByRole("button", { name: "Actions" }));
      // A phone has no hover, so the reason shows under the label.
      const stop = screen.getByRole("menuitem", { name: "Stop" });
      expect(stop).toHaveAttribute("aria-disabled", "true");
      expect(stop).toHaveAccessibleDescription(
        "Select a run that is still running",
      );
      expect(within(stop).getByText("Select a run that is still running"));
      await user.click(stop);
      expect(screen.queryByRole("dialog")).toBeNull();
      await user.click(screen.getByRole("menuitem", { name: "Delete" }));
      expect(screen.getByRole("dialog", { name: "Delete run?" })).toBeVisible();
    } finally {
      window.innerWidth = width;
    }
  });
  it("keeps keyboard focus on a sort button and a checkbox while the list sorts and refreshes", async () => {
    state.runs = rowActionRuns();
    renderRuns("agent-1", false, "section=runs");
    const user = userEvent.setup();
    const refresh = () => {
      state.runs = state.runs.map((run) => ({
        ...run,
        lastModelActivityAt: new Date().toISOString(),
      }));
      return act(() => queryClient.invalidateQueries());
    };
    const checkbox = await screen.findByRole("checkbox", {
      name: "Select Other review",
    });
    checkbox.focus();
    await refresh();
    expect(
      screen.getByRole("checkbox", { name: "Select Other review" }),
    ).toHaveFocus();
    screen.getByRole("button", { name: "Started" }).focus();
    await user.keyboard("{Enter}");
    expect(screen.getByRole("button", { name: "Started" })).toHaveFocus();
    await refresh();
    expect(screen.getByRole("button", { name: "Started" })).toHaveFocus();
  });
  it("leaves the next dialog open when an earlier action finishes after its dialog was closed", async () => {
    state.runs = rowActionRuns();
    const received: string[][] = [];
    let respond = () => {};
    server.use(
      http.delete(
        "http://localhost:9000/api/agent-runs/bulk",
        async ({ request }) => {
          const { ids } = (await request.json()) as { ids: string[] };
          received.push(ids);
          await new Promise<void>((resolve) => {
            respond = resolve;
          });
          return HttpResponse.json({
            succeeded: ids.map((id) => ({ id, name: id })),
            failed: [],
          });
        },
      ),
    );
    renderRuns("agent-1", false, "section=runs");
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole("button", {
        name: "Delete run Finished review",
      }),
    );
    await user.click(
      within(screen.getByRole("dialog", { name: "Delete run?" })).getByRole(
        "button",
        { name: "Delete run" },
      ),
    );
    await vi.waitFor(() => expect(received).toEqual([["done-1"]]));
    // Closed while the delete is still running, then another action opened.
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    await user.click(
      screen.getByRole("button", { name: "Stop run Live review" }),
    );
    await act(async () => respond());
    await vi.waitFor(() =>
      expect(toast.success).toHaveBeenCalledWith("Deleted 1 run"),
    );
    expect(screen.getByRole("dialog", { name: "Stop run?" })).toBeVisible();
  });
  it("shows that a run needs input in its Status column", async () => {
    state.runs = [
      {
        ...createRun(null),
        attentionState: "input_required",
        // Before its deadline, or it would read as stopping.
        hardDeadlineAt: "2999-01-01T00:00:00.000Z",
      },
    ];
    renderRuns("agent-1", false, "section=runs");
    expect(await screen.findByText("Waiting for input")).toBeVisible();
    // On a wide table its own column names who started it.
    expect(screen.getByText("You")).toBeVisible();
  });
  it("links each run, in its Started by column, to the Agent run or GitHub workflow that started it", async () => {
    state.runs = [
      {
        ...createRun(null),
        caller: {
          kind: "agent",
          agentId: "agent-2",
          agentName: "Issue Triage",
          runId: "caller-session",
          runTitle: "Triage GitHub Issue #1",
        },
      },
      {
        ...createRun(null),
        id: "run-2",
        taskId: "second-run",
        sessionId: "second-run",
        caller: {
          kind: "githubWorkflow",
          workflowRef: "acme/app/.github/workflows/triage.yml@refs/heads/main",
          url: "https://github.com/acme/app/blob/main/.github/workflows/triage.yml",
        },
      },
    ];
    renderRuns("agent-1", false, "section=runs");
    expect(
      await screen.findByRole("link", { name: "Agent Issue Triage" }),
    ).toHaveAttribute(
      "href",
      "/agents/agent-2?section=runs&run=caller-session",
    );
    const workflow = screen.getByRole("link", {
      name: "GitHub Actions triage.yml (opens in a new tab)",
    });
    expect(workflow).toHaveAttribute(
      "href",
      "https://github.com/acme/app/blob/main/.github/workflows/triage.yml",
    );
    expect(workflow).toHaveAttribute("target", "_blank");
    const header = screen.getByRole("columnheader", { name: "Started by" });
    const startedBy = [...(header.parentElement?.children ?? [])].indexOf(
      header,
    );
    for (const link of [
      screen.getByRole("link", { name: "Agent Issue Triage" }),
      workflow,
    ]) {
      const cell = link.closest("td");
      expect([...(cell?.parentElement?.children ?? [])].indexOf(cell!)).toBe(
        startedBy,
      );
    }
  });
  it("offers no selection to a viewer who started none of the runs", async () => {
    state.runs = [
      {
        ...createRun(null),
        actorId: "user-2",
        actorUserId: "user-2",
        initiatorName: "Sam Chen",
      },
    ];
    renderRuns("agent-1", false, "section=runs");
    expect(await screen.findByText("Sam Chen")).toBeVisible();
    expect(screen.queryByRole("checkbox")).toBeNull();
  });
  it("returns to the list after deleting the open run", async () => {
    state.runs = [createRun("2026-09-03T20:00:05.000Z")];
    let deleted = "";
    server.use(
      http.delete(
        "http://localhost:9000/api/agent-runs/:taskId",
        ({ params }) => {
          deleted = String(params.taskId);
          state.runs = [];
          return HttpResponse.json({ deleted: true });
        },
      ),
    );
    renderRuns();
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole("button", { name: "More run actions" }),
    );
    await user.click(screen.getByRole("menuitem", { name: "Delete run" }));
    await user.click(screen.getByRole("button", { name: "Delete run" }));
    expect(await screen.findByRole("link", { name: "Chat" })).toBeVisible();
    expect(deleted).toBe("12345678-abcd-4000-8000-123456789abc");
    expect(url.search).toBe("section=runs");
  });
  it("shows the live terminal and refreshes to the recording when a run ends", async () => {
    renderRuns();
    expect(await screen.findByText("Live terminal")).toBeVisible();
    expect(
      await screen.findByRole("link", { name: "Open full view" }),
    ).toHaveAttribute("href", `/chat/runs/${state.runs[0].taskId}`);
    state.runs = [createRun("2026-09-03T20:00:05.000Z")];
    await act(() => queryClient.invalidateQueries());
    expect(await screen.findByText("Retained output")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
  });
  it("confirms stopping the selected run and refreshes its recording", async () => {
    const user = userEvent.setup();
    let requests = 0;
    server.use(
      http.post(
        "http://localhost:9000/api/agent-runs/:taskId/cancel",
        ({ params }) => {
          expect(params.taskId).toBe(state.runs[0].taskId);
          requests++;
          state.runs = [createRun("2026-09-03T20:00:05.000Z")];
          return HttpResponse.json({ success: true });
        },
      ),
    );
    renderRuns();
    await user.click(
      (await screen.findAllByRole("button", { name: "Stop" }))[0],
    );
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(requests).toBe(0);
    await user.click(screen.getAllByRole("button", { name: "Stop" })[0]);
    await user.click(screen.getByRole("button", { name: "Stop run" }));
    expect(await screen.findByText("Retained output")).toBeVisible();
    expect(requests).toBe(1);
  });
  it("searches title, ID, and starter without replacing the selected run until a result is chosen", async () => {
    state.runs.push({
      ...createRun(null),
      taskId: "second-run",
      sessionId: "second-run",
      actorId: "user-2",
      actorUserId: "user-2",
      initiatorName: "Sam Chen",
      title: "Shared review",
    });
    renderRuns();
    const user = userEvent.setup();
    await user.click(
      (await screen.findAllByRole("button", { name: "Switch run" }))[0],
    );
    const dialog = screen.getByRole("dialog", { name: "Switch run" });
    const search = within(dialog).getByRole("textbox", {
      name: "Search all runs",
    });
    await user.type(search, "sam");
    expect(within(dialog).getByText("1 matching run")).toBeVisible();
    expect(
      within(dialog).queryByRole("button", { name: /Native TUI/ }),
    ).toBeNull();
    expect(
      screen.getByRole("heading", {
        name: "Native TUI verification",
        hidden: true,
      }),
    ).toBeVisible();
    await user.keyboard("{Enter}");
    expect(
      await screen.findByRole("heading", { name: "Shared review" }),
    ).toBeVisible();
    expect(screen.getByText("Retained output")).toBeVisible();
    expect(screen.queryByText("Live terminal")).toBeNull();
  });
  it("keeps distinct service accounts in the starter filter", async () => {
    state.runs = [
      {
        ...createRun(null),
        actorKind: "serviceAccount",
        actorId: "account-1",
        actorUserId: null,
        initiatorName: "Build automation",
        title: "Build run",
      },
      {
        ...createRun(null),
        taskId: "second-run",
        sessionId: "second-run",
        actorKind: "serviceAccount",
        actorId: "account-2",
        actorUserId: null,
        initiatorName: "Release automation",
        title: "Release run",
      },
    ];
    renderRuns();
    const user = userEvent.setup();
    await user.click(
      (await screen.findAllByRole("button", { name: "Switch run" }))[0],
    );
    screen.getByRole("combobox", { name: "Started by" }).focus();
    await user.keyboard("{ArrowDown}");
    await user.click(
      screen.getByRole("option", { name: "Release automation" }),
    );
    expect(screen.getByRole("button", { name: /Release run/ })).toBeVisible();
    expect(screen.queryByRole("button", { name: /Build run/ })).toBeNull();
  });
  it("keeps global search on Ctrl+K and opens the run switcher on Ctrl+Shift+K", async () => {
    renderRuns("agent-1", true);
    await screen.findByRole("button", { name: "Details" });
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    expect(
      screen.getByRole("dialog", { name: "Search conversations" }),
    ).toBeVisible();
    expect(screen.queryByRole("dialog", { name: "Switch run" })).toBeNull();
    fireEvent.keyDown(window, { key: "k", ctrlKey: true });
    fireEvent.keyDown(window, { key: "k", ctrlKey: true, shiftKey: true });
    expect(screen.getByRole("dialog", { name: "Switch run" })).toBeVisible();
    expect(
      screen.queryByRole("dialog", { name: "Search conversations" }),
    ).toBeNull();
    fireEvent.keyDown(
      screen.getByRole("textbox", { name: "Search all runs" }),
      { key: "k", ctrlKey: true, shiftKey: true },
    );
    expect(screen.getByRole("dialog", { name: "Switch run" })).toBeVisible();
  });
  it("resets history and connection commands when selecting another live run", async () => {
    state.runs.push({
      ...createRun(null),
      taskId: "second-live",
      sessionId: "second-live",
      title: "Second live run",
    });
    renderRuns();
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole("button", { name: "Publish terminal command" }),
    );
    await user.click(screen.getByRole("button", { name: "More run actions" }));
    expect(
      screen.getByRole("menuitem", { name: "View connection details" }),
    ).not.toHaveAttribute("aria-disabled", "true");
    await user.click(screen.getByRole("menuitem", { name: "Run history" }));
    expect(screen.getByText("Retained output")).toBeVisible();
    await user.click(screen.getAllByRole("button", { name: "Switch run" })[0]);
    await user.click(screen.getByRole("button", { name: /Second live run/ }));
    await screen.findByRole("heading", { name: "Second live run" });
    expect(screen.getByText("Live terminal")).toBeVisible();
    await user.click(screen.getByRole("button", { name: "More run actions" }));
    expect(
      screen.getByRole("menuitem", { name: "View connection details" }),
    ).toHaveAttribute("aria-disabled", "true");
  });
  it("reports a clipboard failure from the run actions menu", async () => {
    vi.mocked(copyToClipboard).mockRejectedValueOnce(
      new Error("Clipboard unavailable"),
    );
    renderRuns();
    const user = userEvent.setup();
    await user.click(
      await screen.findByRole("button", { name: "More run actions" }),
    );
    await user.click(screen.getByRole("menuitem", { name: "Copy run ID" }));
    expect(toast.error).toHaveBeenCalledWith("Could not copy run ID");
  });
  it("shows metadata only on demand and keeps the inspector open while paging", async () => {
    state.runs[0].projectId = "project-1";
    state.runs.push({
      ...createRun(null),
      taskId: "second-run",
      sessionId: "second-run",
      title: "Second run",
      actorUserId: "user-2",
      actorId: "user-2",
      initiatorName: "Sam Chen",
    });
    renderRuns();
    const user = userEvent.setup();
    await user.click(await screen.findByRole("button", { name: "Details" }));
    const drawer = screen.getByRole("complementary", { name: "Run details" });
    expect(within(drawer).getByText("You")).toBeVisible();
    expect(
      await within(drawer).findByRole("link", { name: "Engineering" }),
    ).toHaveAttribute("href", "/projects/project-1");
    expect(
      within(drawer).getByText(/permission to read all project sessions/),
    ).toBeVisible();
    expect(within(drawer).getByText("1 of 2")).toBeVisible();
    await user.click(
      within(drawer).getByRole("button", { name: "Copy to clipboard" }),
    );
    expect(copyToClipboard).toHaveBeenCalledWith(state.runs[0].taskId);
    await user.click(within(drawer).getByRole("button", { name: "Next run" }));
    expect(
      await screen.findByRole("heading", { name: "Second run" }),
    ).toBeVisible();
    expect(await screen.findByText("Sam Chen")).toBeVisible();
    expect(screen.getByText("2 of 2")).toBeVisible();
  });
  it("permits service-account terminal access without ownership actions", async () => {
    state.runs = [
      {
        ...createRun(null),
        actorKind: "serviceAccount",
        actorId: "account-1",
        actorUserId: null,
        initiatorName: "Build automation",
        canAttach: true,
      },
    ];
    renderRuns();
    expect(
      await screen.findByRole("button", { name: "More run actions" }),
    ).toBeVisible();
    expect(screen.getByText("Live terminal")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "More run actions" }));
    expect(screen.queryByRole("menuitem", { name: "Share" })).toBeNull();
    await user.click(screen.getByRole("menuitem", { name: "Run history" }));
    expect(screen.getByText("Retained output")).toBeVisible();
  });
  it("keeps viewers without terminal access read-only", async () => {
    state.runs = [
      {
        ...createRun(null),
        actorKind: "serviceAccount",
        actorId: "account-1",
        actorUserId: null,
        initiatorName: null,
        canAttach: false,
      },
    ];
    renderRuns();
    expect(await screen.findByText("Retained output")).toBeVisible();
    expect(screen.queryByText("Live terminal")).toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "More run actions" }));
    expect(
      screen.getByRole("menuitem", { name: "Download logs" }),
    ).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: "Share" })).toBeNull();
  });
  it("links an empty run history to Chat with the Agent selected", async () => {
    state.runs = [];
    renderRuns("agent/with spaces");
    expect(await screen.findByRole("link", { name: "Chat" })).toHaveAttribute(
      "href",
      "/chat/new?agent_id=agent%2Fwith%20spaces",
    );
  });
});
/**
 * The page URL, kept in React state and read through a context, so a
 * navigation re-renders whatever reads the search params.
 */
const url = { search: "", navigate: (_href: string) => {} };
const SearchContext = createContext("");
function UrlHarness({
  initial,
  children,
}: {
  initial: string;
  children: ReactNode;
}) {
  const [search, setSearch] = useState(initial);
  url.search = search;
  url.navigate = (href) => setSearch(href.split("?")[1] ?? "");
  return (
    <SearchContext.Provider value={search}>{children}</SearchContext.Provider>
  );
}
function useHarnessSearchParams() {
  return new URLSearchParams(
    useContext(SearchContext),
  ) as unknown as ReturnType<typeof useSearchParams>;
}
/** Opens the first run unless `search` names another view. */
function renderRuns(
  agentId = "agent-1",
  globalSearch = false,
  search = `section=runs&run=${state.runs[0]?.taskId ?? ""}`,
) {
  return render(
    <QueryClientProvider client={queryClient}>
      <UrlHarness initial={search}>
        {globalSearch && <GlobalSearchHarness />}
        <AgentRuns agentId={agentId} />
      </UrlHarness>
    </QueryClientProvider>,
  );
}
function createRun(endedAt: string | null): AgentRunListItem {
  return {
    id: "run-1",
    organizationId: "org-1",
    taskId: "12345678-abcd-4000-8000-123456789abc",
    sessionId: "12345678-abcd-4000-8000-123456789abc",
    agentId: "agent-1",
    actorKind: "user",
    actorId: "user-1",
    runtimeLimits: null,
    actorUserId: "user-1",
    title: "Native TUI verification",
    pinnedAt: null,
    projectId: null,
    workloadName: "agent-agent-1-task-1",
    backend: "kubernetes",
    runtimeScope: "archestra-dev",
    virtualApiKeyId: null,
    gatewayTokenId: null,
    startedAt: "2026-09-03T20:00:00.000Z",
    hardDeadlineAt: "2026-09-06T20:00:00.000Z",
    lastModelActivityAt: "2026-09-03T20:00:04.000Z",
    attentionState: null,
    endedAt,
    state: endedAt ? "TASK_STATE_COMPLETED" : "TASK_STATE_WORKING",
    statusReason: null,
    failure: null,
    stateChangedAt: "2026-09-03T20:00:05.000Z",
    initiatorName: "Alex Rivera",
    caller: null,
    workspace: null,
    shareVisibility: null,
    shareTeamNames: [],
    shareUserNames: [],
  };
}

function GlobalSearchHarness() {
  const { isOpen } = useConversationSearch();
  return isOpen ? (
    <div role="dialog" aria-label="Search conversations" />
  ) : null;
}

/** The viewer's live, ended-with-files and ended runs, and a colleague's. */
function rowActionRuns(): AgentRunListItem[] {
  const own = (taskId: string, title: string, endedAt: string | null) => ({
    ...createRun(endedAt),
    taskId,
    sessionId: taskId,
    title,
  });
  return [
    own("live-run", "Live review", null),
    {
      ...own("done-1", "Finished review", "2026-09-03T20:05:00.000Z"),
      workspace: { state: "suspended", expiresAt: "2026-09-06T20:00:00Z" },
    },
    own("done-2", "Other review", "2026-09-03T20:06:00.000Z"),
    {
      ...createRun(null),
      taskId: "colleague-run",
      sessionId: "colleague-run",
      actorId: "user-2",
      actorUserId: "user-2",
      initiatorName: "Sam Chen",
      title: "Colleague review",
    },
  ];
}

/** Answers the bulk stop and delete routes, recording what each was sent. */
function recordBulkRequests() {
  const requests: { action: string; ids: string[] }[] = [];
  const record =
    (action: string) =>
    async ({ request }: { request: Request }) => {
      const { ids } = (await request.json()) as { ids: string[] };
      requests.push({ action, ids });
      return HttpResponse.json({
        succeeded: ids.map((id) => ({ id, name: id })),
        failed: [],
      });
    };
  server.use(
    http.post(
      "http://localhost:9000/api/agent-runs/bulk-cancel",
      record("stop"),
    ),
    http.delete("http://localhost:9000/api/agent-runs/bulk", record("delete")),
  );
  return requests;
}
