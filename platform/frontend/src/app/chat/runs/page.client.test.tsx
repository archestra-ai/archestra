import { act, render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  MOBILE_HEADER_ACTIONS_CONTAINER_ID,
  MOBILE_HEADER_TITLE_CONTAINER_ID,
} from "@/components/chat/chat-help-link";
import { useHasPermissions } from "@/lib/auth/auth.query";
import { useRouter, useSearchParams } from "@/lib/navigation";

const viewport = vi.hoisted(() => ({ isMobile: false }));

vi.mock("@/lib/hooks/use-mobile", () => ({
  useIsMobile: () => viewport.isMobile,
}));

const queryState = vi.hoisted(() => ({
  value: {
    data: undefined as Record<string, unknown> | undefined,
    isPending: false,
    isError: false,
    error: undefined as Error | undefined,
    refetch: vi.fn(),
  },
}));

const cancelState = vi.hoisted(() => ({
  isPending: false,
  mutate: vi.fn(),
}));

const deleteRunState = vi.hoisted(() => ({
  isPending: false,
  mutate: vi.fn(),
}));

const terminalState = vi.hoisted(() => ({
  props: null as {
    taskId: string;
    title?: string;
    compactControls?: boolean;
    showManualCommand?: boolean;
    showDisconnectedStatus?: boolean;
    onCommandChange?: (command: string | null) => void;
    onError?: () => void;
  } | null,
}));

vi.mock("@/lib/auth/auth.query");

vi.mock("@/lib/navigation");

vi.mock("@/lib/agent-runtime.query", () => ({
  useAgentRunOpenappaReview: () => ({ data: null }),
  useDecideAgentRunOpenappaReview: () => ({ mutate: vi.fn() }),
  useCancelAgentRun: () => cancelState,
  useDeleteAgentRun: () => deleteRunState,
  useDeleteAgentWorkspace: () => ({ isPending: false, mutate: vi.fn() }),
  useContinueAgentRun: () => ({ isPending: false, mutate: vi.fn() }),
  useMyAgentRun: () => queryState.value,
}));

vi.mock("@/components/agent-run-terminal", () => ({
  AgentRunTerminal: (props: NonNullable<typeof terminalState.props>) => {
    terminalState.props = props;
    return <div>Live terminal {props.taskId}</div>;
  },
}));

vi.mock("@/components/agent-run-logs", async (importOriginal) => ({
  ...(await importOriginal<typeof import("@/components/agent-run-logs")>()),
  AgentRunLogs: ({
    title,
    actions,
    compact,
  }: {
    title?: string;
    actions?: import("react").ReactNode;
    compact?: boolean;
  }) => (
    <div>
      <span>{title}</span>
      {actions}
      <div data-compact={compact ? "true" : undefined}>Retained run output</div>
    </div>
  ),
}));

const scheduleState = vi.hoisted(() => ({
  data: undefined as { id: string } | undefined,
}));

vi.mock("@/lib/schedule-trigger.query", () => ({
  useScheduleTrigger: () => scheduleState,
}));

// The schedule panel owns its own data hooks and tests; a marker is enough to
// prove the page places it.
vi.mock("@/components/agent-run-schedule-panel", () => ({
  AgentRunSchedulePanel: ({
    scheduledRun,
  }: {
    scheduledRun: { id: string; triggerId: string };
  }) => <div>Schedule runs for {scheduledRun.id}</div>,
}));

const shareDialogState = vi.hoisted(() => ({ open: false }));

// The share dialog owns its own data hooks and tests, so stub it to a marker
// that just reflects its open state — enough to prove the menu item opens it.
vi.mock("@/components/chat/share-agent-run-dialog", () => ({
  ShareAgentRunDialog: ({ open }: { open: boolean }) => {
    shareDialogState.open = open;
    return open ? <div>Share run dialog</div> : null;
  },
}));

import { AgentRunChatSession } from "./page.client";

describe("AgentRunChatSession", () => {
  beforeEach(() => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams() as ReturnType<typeof useSearchParams>,
    );
    viewport.isMobile = false;
    cancelState.isPending = false;
    cancelState.mutate.mockReset();
    deleteRunState.mutate.mockReset();
    terminalState.props = null;
    shareDialogState.open = false;
    scheduleState.data = undefined;
    vi.mocked(useHasPermissions).mockReturnValue({
      data: true,
    } as ReturnType<typeof useHasPermissions>);
    queryState.value = {
      data: undefined,
      isPending: false,
      isError: false,
      error: undefined,
      refetch: vi.fn(),
    };
  });

  afterEach(() => {
    document.getElementById(MOBILE_HEADER_TITLE_CONTAINER_ID)?.remove();
    document.getElementById(MOBILE_HEADER_ACTIONS_CONTAINER_ID)?.remove();
  });

  it("reattaches to a completed live session and detaches back to its recording", async () => {
    const user = userEvent.setup();
    queryState.value.data = run({
      endedAt: new Date().toISOString(),
      state: "TASK_STATE_COMPLETED",
      terminalRetained: true,
      workspace: {
        state: "idle",
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
        idleAt: null,
        connection: null,
      },
    });
    const { rerender } = render(<AgentRunChatSession taskId="task-1" />);
    await user.click(screen.getAllByRole("button", { name: "Resume" })[0]);
    expect(screen.getByText("Live terminal task-1")).toBeInTheDocument();
    expect(screen.queryByText("Retained run output")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "More run actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Detach" }));
    expect(screen.getByText("Retained run output")).toBeInTheDocument();
    queryState.value.data = {
      ...queryState.value.data,
      terminalRetained: false,
      workspace: {
        state: "suspended",
        expiresAt: new Date(Date.now() + 3600000).toISOString(),
        idleAt: null,
        connection: null,
      },
    };
    rerender(<AgentRunChatSession taskId="task-1" />);
    expect(
      screen.getAllByRole("button", { name: "Resume" })[0],
    ).toBeInTheDocument();
  });

  it("shows the schedule a session started from beside its terminal", async () => {
    const user = userEvent.setup();
    scheduleState.data = { id: "trigger-1" };
    queryState.value.data = run({
      scheduledRun: { id: "scheduled-run-1", triggerId: "trigger-1" },
    });

    render(<AgentRunChatSession taskId="task-1" />);

    expect(
      screen.getByText("Schedule runs for scheduled-run-1"),
    ).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Runs" }));
    expect(
      screen.queryByText("Schedule runs for scheduled-run-1"),
    ).not.toBeInTheDocument();
  });

  it("leaves the schedule out when the viewer cannot read it, and in the embedded view", () => {
    queryState.value.data = run({
      scheduledRun: { id: "scheduled-run-1", triggerId: "trigger-1" },
    });

    const { rerender } = render(<AgentRunChatSession taskId="task-1" />);
    expect(screen.queryByText(/Schedule runs for/)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Runs" }),
    ).not.toBeInTheDocument();

    scheduleState.data = { id: "trigger-1" };
    rerender(<AgentRunChatSession taskId="task-1" embedded />);
    expect(screen.queryByText(/Schedule runs for/)).not.toBeInTheDocument();
  });

  it("opens the shared terminal while the session is being created", () => {
    queryState.value.isPending = true;

    render(<AgentRunChatSession taskId="task-1" />);

    expect(screen.getByText("Live terminal task-1")).toBeInTheDocument();
    expect(screen.queryByText("Starting run…")).not.toBeInTheDocument();
    expect(terminalState.props).toMatchObject({
      showManualCommand: false,
      showDisconnectedStatus: false,
    });
  });

  it("keeps the last run visible when a background refresh fails", () => {
    queryState.value.data = run({
      state: "TASK_STATE_SUBMITTED",
      endedAt: null,
    });
    queryState.value.isError = true;

    render(<AgentRunChatSession taskId="task-1" />);

    expect(screen.getByText("Live terminal task-1")).toBeInTheDocument();
    expect(screen.getByText("Starting")).toBeInTheDocument();
    expect(
      screen.queryByText("Couldn't load this run"),
    ).not.toBeInTheDocument();
  });

  it("does not blame ownership when the run cannot be loaded", () => {
    queryState.value.isError = true;
    queryState.value.error = new Error("Run not found");

    render(<AgentRunChatSession taskId="task-1" />);

    // Rendered as an informational terminal state, not a generic error card.
    expect(screen.getByRole("status")).toBeInTheDocument();
    expect(screen.getByText("Terminal unavailable")).toBeInTheDocument();
    expect(
      screen.getByText(
        "This run could not be loaded. It may have failed to start, been removed, or you may not have access.",
      ),
    ).toBeInTheDocument();
    expect(
      screen.queryByText(
        "Only the person who started this run can attach to it.",
      ),
    ).not.toBeInTheDocument();
    // The old full-page error card is gone.
    expect(
      screen.queryByText("Couldn't load this run"),
    ).not.toBeInTheDocument();
  });

  it("opens the shared live terminal once the run is running", () => {
    queryState.value.data = run({
      state: "TASK_STATE_WORKING",
      endedAt: null,
    });

    render(<AgentRunChatSession taskId="task-1" />);

    expect(screen.getByText("Live terminal task-1")).toBeInTheDocument();
    expect(screen.getByText("Running")).toBeInTheDocument();
    expect(
      screen.getAllByRole("button", { name: "Stop" })[0],
    ).toBeInTheDocument();
    expect(terminalState.props).toMatchObject({
      showManualCommand: false,
      showDisconnectedStatus: false,
    });
  });

  it("refreshes run state when completion wins the terminal attach race", () => {
    queryState.value.data = run({
      state: "TASK_STATE_WORKING",
      endedAt: null,
    });

    render(<AgentRunChatSession taskId="task-1" />);
    act(() => terminalState.props?.onError?.());

    expect(queryState.value.refetch).toHaveBeenCalledOnce();
  });

  it("moves agent and terminal details into the run actions menu", async () => {
    const user = userEvent.setup();
    queryState.value.data = run({
      state: "TASK_STATE_WORKING",
      endedAt: null,
    });

    render(<AgentRunChatSession taskId="task-1" />);
    act(() => terminalState.props?.onCommandChange?.("kubectl exec example"));

    await user.click(screen.getByRole("button", { name: "More run actions" }));

    expect(
      screen.getByRole("menuitem", { name: "View Agent" }),
    ).toHaveAttribute(
      "href",
      "/agents/00000000-0000-4000-8000-000000000001?section=runs",
    );

    await user.click(
      screen.getByRole("menuitem", { name: "View connection details" }),
    );

    expect(
      screen.getByRole("heading", { name: "Terminal connection details" }),
    ).toBeInTheDocument();
    expect(screen.getByText("kubectl exec example")).toBeInTheDocument();
    expect(
      screen.queryByText("Port forwarding command"),
    ).not.toBeInTheDocument();
  });

  it("links the owner to the run's LLM trace when they may read logs", async () => {
    const user = userEvent.setup();
    // The trace is keyed by the session id the runtime sends, not by the
    // run's own session (workspace) id.
    queryState.value.data = run({
      sessionId: "workspace-1",
      llmSessionId: "agent-run-codex-task1234",
    });

    render(<AgentRunChatSession taskId="task-1" />);
    await user.click(screen.getByRole("button", { name: "More run actions" }));

    expect(
      screen.getByRole("menuitem", { name: "View trace" }),
    ).toHaveAttribute("href", "/llm/logs/agent-run-codex-task1234");
  });

  it("leaves the trace out without log:read", async () => {
    const user = userEvent.setup();
    vi.mocked(useHasPermissions).mockReturnValue({
      data: false,
    } as ReturnType<typeof useHasPermissions>);
    queryState.value.data = run({
      sessionId: "workspace-1",
      llmSessionId: "agent-run-codex-task1234",
    });

    render(<AgentRunChatSession taskId="task-1" />);
    await user.click(screen.getByRole("button", { name: "More run actions" }));

    expect(screen.getByRole("menuitem", { name: "View Agent" })).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: "View trace" })).toBeNull();
  });

  it("shows a copyable port forwarding command for a configured workspace", async () => {
    const user = userEvent.setup();
    const command =
      "kubectl port-forward -n archestra-dev pod/active-pod :3000 :9000";
    queryState.value.data = run({
      state: "TASK_STATE_WORKING",
      endedAt: null,
      portForwardCommand: command,
    });
    render(<AgentRunChatSession taskId="task-1" />);
    act(() => terminalState.props?.onCommandChange?.("kubectl exec example"));

    await user.click(screen.getByRole("button", { name: "More run actions" }));
    await user.click(
      screen.getByRole("menuitem", { name: "View connection details" }),
    );

    expect(screen.getByText(command)).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Copy port forwarding command" }),
    ).toBeEnabled();
  });

  it("exposes Share from the actions menu instead of a separate button", async () => {
    const user = userEvent.setup();
    queryState.value.data = run({
      state: "TASK_STATE_WORKING",
      endedAt: null,
    });

    render(<AgentRunChatSession taskId="task-1" />);

    // No standalone Share button in the header anymore.
    expect(
      screen.queryByRole("button", { name: "Share" }),
    ).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: "More run actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Share" }));

    // Selecting it opens the share dialog.
    expect(screen.getByText("Share run dialog")).toBeInTheDocument();
  });

  it("moves the run title, paused details, and resume action into the mobile top bar", async () => {
    viewport.isMobile = true;
    const { titleSlot, actionsSlot } = mobileHeaderSlots();
    queryState.value.data = run({
      state: "TASK_STATE_COMPLETED",
      endedAt: "2099-08-28T18:00:00.000Z",
      workspace: {
        state: "suspended",
        expiresAt: "2100-08-28T18:00:00.000Z",
        idleAt: null,
        connection: null,
      },
    });
    const user = userEvent.setup();

    render(<AgentRunChatSession taskId="task-1" />);

    expect(
      within(titleSlot).getByRole("heading", {
        name: "Nightly dependency audit",
      }),
    ).toBeVisible();
    const trigger = within(actionsSlot).getByRole("button", {
      name: "More run actions",
    });
    expect(screen.queryByRole("button", { name: "Resume" })).toBeNull();
    expect(screen.queryByText("Output")).not.toBeInTheDocument();
    expect(
      screen.queryByText(/Paused to save resources/),
    ).not.toBeInTheDocument();

    await user.click(trigger);

    const menu = screen.getByRole("menu");
    expect(
      within(menu).getByRole("menuitem", { name: "Resume" }),
    ).toBeVisible();
    expect(within(menu).getByText(/Paused to save resources/)).toBeVisible();
    expect(
      within(menu).getByRole("menuitem", { name: "Download logs" }),
    ).toBeVisible();
  });

  it("collapses prominent live-run actions into the mobile top bar menu", async () => {
    viewport.isMobile = true;
    const { actionsSlot } = mobileHeaderSlots();
    queryState.value.data = run({
      state: "TASK_STATE_WORKING",
      attentionState: "auth_required",
      endedAt: null,
    });
    const user = userEvent.setup();

    render(<AgentRunChatSession taskId="task-1" />);

    expect(screen.getByRole("status")).toHaveTextContent(
      "Authentication required",
    );
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    await user.click(
      within(actionsSlot).getByRole("button", { name: "More run actions" }),
    );

    expect(screen.getByRole("menuitem", { name: "Stop" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Run history" })).toBeVisible();
    expect(screen.getByRole("menuitem", { name: "Share" })).toBeVisible();
    expect(
      within(screen.getByRole("menu")).getByText(/Hard stop in/),
    ).toBeVisible();
  });

  it("keeps owner-only workspace advice out of a shared viewer's mobile menu", async () => {
    viewport.isMobile = true;
    const { actionsSlot } = mobileHeaderSlots();
    queryState.value.data = run({
      state: "TASK_STATE_COMPLETED",
      endedAt: "2099-08-28T18:00:00.000Z",
      viewerRole: "shared",
      workspace: {
        state: "suspended",
        expiresAt: "2100-08-28T18:00:00.000Z",
        idleAt: null,
        connection: null,
      },
    });
    const user = userEvent.setup();

    render(<AgentRunChatSession taskId="task-1" />);
    await user.click(
      within(actionsSlot).getByRole("button", { name: "More run actions" }),
    );

    expect(screen.queryByText(/Paused to save resources/)).toBeNull();
    expect(screen.queryByText(/Retained for/)).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Resume" })).toBeNull();
    expect(
      screen.getByRole("menuitem", { name: "Download logs" }),
    ).toBeVisible();
    expect(
      screen.getByRole("menuitem", { name: "View Agent: Codex" }),
    ).toHaveAttribute(
      "href",
      "/agents/00000000-0000-4000-8000-000000000001?section=runs",
    );
  });

  it("keeps retention visible for an idle run without workspace advice", async () => {
    viewport.isMobile = true;
    const { actionsSlot } = mobileHeaderSlots();
    queryState.value.data = run({
      state: "TASK_STATE_COMPLETED",
      endedAt: "2099-08-28T18:00:00.000Z",
      terminalRetained: true,
      workspace: {
        state: "idle",
        expiresAt: "2100-08-28T18:00:00.000Z",
        idleAt: null,
        connection: null,
      },
    });
    const user = userEvent.setup();

    render(<AgentRunChatSession taskId="task-1" />);
    await user.click(
      within(actionsSlot).getByRole("button", { name: "More run actions" }),
    );

    expect(screen.getByText(/Retained for/)).toBeVisible();
  });

  it.each(["TASK_STATE_FAILED", "TASK_STATE_REJECTED"])(
    "keeps %s details open after selecting their mobile menu item",
    async (state) => {
      viewport.isMobile = true;
      const { actionsSlot } = mobileHeaderSlots();
      queryState.value.data = run({
        state,
        statusReason: "Synthetic failure details",
        endedAt: "2099-08-28T18:00:00.000Z",
      });
      const user = userEvent.setup();

      const { rerender } = render(<AgentRunChatSession taskId="task-1" />);
      expect(screen.getByRole("alert")).toHaveTextContent("Run failed");
      await user.click(
        within(actionsSlot).getByRole("button", { name: "More run actions" }),
      );

      expect(
        within(screen.getByRole("menu")).queryByRole("button", {
          name: "View failed details",
        }),
      ).toBeNull();
      await user.click(
        screen.getByRole("menuitem", { name: "View failed details" }),
      );

      expect(screen.queryByRole("menu")).toBeNull();
      expect(
        screen.getByRole("dialog", { name: "Run failed" }),
      ).toHaveTextContent("Synthetic failure details");

      queryState.value.data = run({
        taskId: "task-2",
        state,
        statusReason: "Another run's failure details",
      });
      rerender(<AgentRunChatSession taskId="task-1" />);
      expect(screen.queryByRole("dialog")).toBeNull();
      rerender(<AgentRunChatSession taskId="task-2" />);
      expect(screen.queryByRole("dialog")).toBeNull();

      queryState.value.data = run({
        state,
        statusReason: "Synthetic failure details",
        endedAt: "2099-08-28T18:00:00.000Z",
      });
      rerender(<AgentRunChatSession taskId="task-1" />);
      expect(screen.queryByRole("dialog")).toBeNull();
    },
  );

  it("omits failure alerts and details for an expired failed run", async () => {
    viewport.isMobile = true;
    const { actionsSlot } = mobileHeaderSlots();
    queryState.value.data = run({
      state: "TASK_STATE_FAILED",
      statusReason: "Synthetic failure details",
      endedAt: "2100-09-01T00:00:00.000Z",
    });
    const user = userEvent.setup();

    render(<AgentRunChatSession taskId="task-1" />);
    expect(screen.queryByRole("alert")).toBeNull();
    await user.click(
      within(actionsSlot).getByRole("button", { name: "More run actions" }),
    );

    expect(screen.getByText("Expired")).toBeVisible();
    expect(
      screen.queryByRole("menuitem", { name: "View failed details" }),
    ).toBeNull();
  });

  it("keeps the existing header actions outside the mobile slots on desktop", async () => {
    const { titleSlot, actionsSlot } = mobileHeaderSlots();
    queryState.value.data = run({
      state: "TASK_STATE_WORKING",
      endedAt: null,
    });
    const user = userEvent.setup();

    render(<AgentRunChatSession taskId="task-1" />);

    expect(titleSlot).toBeEmptyDOMElement();
    expect(actionsSlot).toBeEmptyDOMElement();
    expect(screen.getAllByRole("button", { name: "Stop" })).not.toHaveLength(0);
    await user.click(screen.getByRole("button", { name: "More run actions" }));
    expect(screen.queryByRole("menuitem", { name: "Stop" })).toBeNull();
    expect(screen.getByRole("menuitem", { name: "Run history" })).toBeVisible();
  });

  it("restores retained output after the run has ended", () => {
    queryState.value.data = run({
      state: "TASK_STATE_COMPLETED",
      lastModelActivityAt: "2026-08-28T17:30:00.000Z",
      endedAt: "2026-08-28T18:00:00.000Z",
    });

    render(<AgentRunChatSession taskId="task-1" />);

    expect(screen.getByText("Retained run output")).toBeInTheDocument();
    expect(screen.getByText("Completed")).toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Stop" }),
    ).not.toBeInTheDocument();
  });

  it("switches an attached terminal to retained history when the run completes", () => {
    queryState.value.data = run({
      state: "TASK_STATE_WORKING",
      endedAt: null,
    });
    const { rerender } = render(<AgentRunChatSession taskId="task-1" />);
    act(() => terminalState.props?.onCommandChange?.("kubectl exec example"));

    queryState.value.data = run({
      state: "TASK_STATE_COMPLETED",
      lastModelActivityAt: "2026-08-28T17:30:00.000Z",
      endedAt: "2026-08-28T18:00:00.000Z",
    });
    rerender(<AgentRunChatSession taskId="task-1" />);

    expect(screen.queryByText("Live terminal task-1")).not.toBeInTheDocument();
    expect(screen.getByText("Retained run output")).toBeInTheDocument();
  });

  it("shows an ended run's output with no heading above it", () => {
    queryState.value.data = run({
      state: "TASK_STATE_COMPLETED",
      lastModelActivityAt: "2026-08-28T17:30:00.000Z",
      endedAt: "2026-08-28T18:00:00.000Z",
    });
    render(<AgentRunChatSession taskId="task-1" />);

    expect(screen.getByText("Retained run output")).toBeInTheDocument();
    expect(screen.queryByText("Output")).not.toBeInTheDocument();
  });

  it("keeps the terminal's controls in its own bars, and the recording compact on a phone", () => {
    queryState.value.data = run({
      state: "TASK_STATE_WORKING",
      endedAt: null,
    });
    const { rerender } = render(<AgentRunChatSession taskId="task-1" />);
    expect(terminalState.props?.compactControls).toBe(true);
    expect(terminalState.props?.title).toBe("");

    viewport.isMobile = true;
    mobileHeaderSlots();
    rerender(<AgentRunChatSession key="mobile" taskId="task-1" />);
    expect(terminalState.props?.compactControls).toBe(true);

    queryState.value.data = run({
      state: "TASK_STATE_COMPLETED",
      lastModelActivityAt: "2026-08-28T17:30:00.000Z",
      endedAt: "2026-08-28T18:00:00.000Z",
    });
    rerender(<AgentRunChatSession key="mobile" taskId="task-1" />);
    expect(screen.getByText("Retained run output")).toHaveAttribute(
      "data-compact",
      "true",
    );
  });

  it("connects a service-account manager while keeping run mutations owner-only", async () => {
    queryState.value.data = run({
      viewerRole: "shared",
      canAttach: true,
      actorKind: "serviceAccount",
      actorUserId: null,
    });
    render(<AgentRunChatSession taskId="task-1" />);
    expect(screen.getByText("Live terminal task-1")).toBeVisible();
    expect(screen.queryByRole("button", { name: "Stop" })).toBeNull();
    const user = userEvent.setup();
    await user.click(screen.getByRole("button", { name: "More run actions" }));
    expect(screen.queryByRole("menuitem", { name: "Share" })).toBeNull();
    await user.click(screen.getByRole("menuitem", { name: "Run history" }));
    expect(screen.getByText("Retained run output")).toBeVisible();
    expect(screen.queryByText("Read-only")).toBeNull();
  });

  it("gives a shared viewer read-only output without owner controls on a live run", async () => {
    queryState.value.data = run({
      state: "TASK_STATE_WORKING",
      endedAt: null,
      viewerRole: "shared",
    });

    render(<AgentRunChatSession taskId="task-1" />);

    // Read-only log stream instead of the interactive terminal.
    expect(screen.getByText("Retained run output")).toBeInTheDocument();
    expect(screen.queryByText("Live terminal task-1")).not.toBeInTheDocument();
    // While the run is live, the terminal's own header says it is read-only:
    // one panel, not a banner above a second panel, and no heading naming
    // the obvious.
    expect(screen.getByText("Read-only")).toBeInTheDocument();
    expect(screen.queryByText("Live terminal")).not.toBeInTheDocument();
    expect(screen.queryByText("Output")).not.toBeInTheDocument();
    // None of the owner-only controls are rendered.
    expect(
      screen.queryByRole("button", { name: "Stop" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Share" }),
    ).not.toBeInTheDocument();
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "More run actions" }));
    expect(
      screen.getByRole("menuitem", { name: "Download logs" }),
    ).toBeVisible();
    expect(
      screen.getByRole("menuitem", { name: "Download trajectory" }),
    ).toHaveAttribute("aria-disabled", "true");
    expect(screen.queryByRole("menuitem", { name: "Share" })).toBeNull();
    expect(
      screen.queryByRole("menuitem", { name: "Delete saved files" }),
    ).toBeNull();
  });

  it("deletes an ended run from its actions menu and leaves for a new chat", async () => {
    const user = userEvent.setup();
    const push = vi.fn();
    vi.mocked(useRouter).mockReturnValue({ push } as unknown as ReturnType<
      typeof useRouter
    >);
    queryState.value.data = run({ state: "TASK_STATE_WORKING" });
    const { rerender } = render(<AgentRunChatSession taskId="task-1" />);
    await user.click(screen.getByRole("button", { name: "More run actions" }));
    // A live run is stopped first; the server refuses to delete it.
    expect(screen.queryByRole("menuitem", { name: "Delete run" })).toBeNull();
    await user.keyboard("{Escape}");

    queryState.value.data = run({
      state: "TASK_STATE_COMPLETED",
      endedAt: "2099-08-28T18:00:00.000Z",
    });
    rerender(<AgentRunChatSession taskId="task-1" />);
    await user.click(screen.getByRole("button", { name: "More run actions" }));
    await user.click(screen.getByRole("menuitem", { name: "Delete run" }));
    await user.click(screen.getByRole("button", { name: "Delete run" }));

    expect(deleteRunState.mutate).toHaveBeenCalledWith(
      "task-1",
      expect.anything(),
    );
    expect(push).not.toHaveBeenCalled();
    act(() => deleteRunState.mutate.mock.calls[0][1].onSuccess());
    expect(push).toHaveBeenCalledWith("/chat");
  });

  it("shows a shared viewer retained output for an ended run without owner controls", async () => {
    queryState.value.data = run({
      state: "TASK_STATE_COMPLETED",
      lastModelActivityAt: "2026-08-28T17:30:00.000Z",
      endedAt: "2026-08-28T18:00:00.000Z",
      viewerRole: "shared",
    });

    render(<AgentRunChatSession taskId="task-1" />);

    expect(screen.getByText("Retained run output")).toBeInTheDocument();
    await userEvent
      .setup()
      .click(screen.getByRole("button", { name: "More run actions" }));
    expect(
      screen.getByRole("menuitem", { name: "Download logs" }),
    ).toBeVisible();
    expect(
      screen.getByRole("menuitem", { name: "Download trajectory" }),
    ).toBeVisible();
    expect(screen.queryByRole("menuitem", { name: "Share" })).toBeNull();
    expect(screen.queryByRole("menuitem", { name: "Delete run" })).toBeNull();
    // No live terminal to contrast, so no read-only banner once the run has ended.
    expect(screen.queryByText(/read-only mode/i)).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Share" }),
    ).not.toBeInTheDocument();
  });
});

function mobileHeaderSlots() {
  const titleSlot = document.createElement("div");
  titleSlot.id = MOBILE_HEADER_TITLE_CONTAINER_ID;
  const actionsSlot = document.createElement("div");
  actionsSlot.id = MOBILE_HEADER_ACTIONS_CONTAINER_ID;
  document.body.append(titleSlot, actionsSlot);
  return { titleSlot, actionsSlot };
}

function run(overrides: Record<string, unknown>) {
  return {
    taskId: "task-1",
    title: "Nightly dependency audit",
    workloadName: "agent-task-1",
    llmSessionId: "agent-task-1",
    prompt: "Implement the small feature",
    state: "TASK_STATE_SUBMITTED",
    statusReason: null,
    startedAt: "2099-08-28T17:00:00.000Z",
    hardDeadlineAt: "2100-08-31T17:00:00.000Z",
    lastModelActivityAt: "2099-08-28T17:00:00.000Z",
    endedAt: null,
    // The viewer is the run's owner unless a test overrides this — owners get
    // the interactive terminal and the Stop/Share/actions controls.
    viewerRole: "owner",
    agent: {
      id: "00000000-0000-4000-8000-000000000001",
      name: "Codex",
      icon: null,
    },
    ...overrides,
  };
}
