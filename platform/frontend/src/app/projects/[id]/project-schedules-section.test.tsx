import { archestraApiClient } from "@archestra/shared";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import {
  render as rtlRender,
  screen,
  waitFor,
  within,
} from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { HttpResponse, http } from "msw";
import { setupServer } from "msw/node";
import type { ReactElement } from "react";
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

// Radix Select uses browser pointer-capture and scrolling APIs that jsdom omits.
Element.prototype.scrollIntoView = vi.fn();
Element.prototype.hasPointerCapture = vi.fn().mockReturnValue(false);
Element.prototype.setPointerCapture = vi.fn();
Element.prototype.releasePointerCapture = vi.fn();

vi.mock("@/lib/auth/auth.query");
vi.mock("@/lib/config/config.query");

vi.mock("@/lib/navigation");

vi.mock("@/lib/schedule-trigger.query", () => ({
  useScheduleTriggers: vi.fn(),
  useScheduleTrigger: vi.fn(),
  useScheduleTriggerRuns: vi.fn(),
  useScheduleTriggerRun: vi.fn(() => ({ data: undefined })),
  useCreateScheduleTrigger: vi.fn(),
  useUpdateScheduleTrigger: vi.fn(),
  useDeleteScheduleTrigger: vi.fn(),
  useDisableScheduleTrigger: vi.fn(),
  useEnableScheduleTrigger: vi.fn(),
  useRunScheduleTriggerNow: vi.fn(),
}));

vi.mock("@/lib/hooks/use-dialog-url-param", () => ({
  useDialogUrlParam: vi.fn(() => ({
    entity: null,
    open: vi.fn(),
    close: vi.fn(),
  })),
}));

vi.mock("@/components/scheduled-tasks/use-resolve-run-chat", () => ({
  useResolveRunChat: vi.fn(() => ({ resolve: vi.fn(), isResolving: false })),
}));

import {
  useHasPermissions,
  useScopedCapabilities,
  useSession,
} from "@/lib/auth/auth.query";
import { useFeature } from "@/lib/config/config.query";
import { useDialogUrlParam } from "@/lib/hooks/use-dialog-url-param";
import { useRouter, useSearchParams } from "@/lib/navigation";
import {
  type ScheduleTrigger,
  useCreateScheduleTrigger,
  useDeleteScheduleTrigger,
  useDisableScheduleTrigger,
  useEnableScheduleTrigger,
  useRunScheduleTriggerNow,
  useScheduleTrigger,
  useScheduleTriggerRuns,
  useScheduleTriggers,
  useUpdateScheduleTrigger,
} from "@/lib/schedule-trigger.query";
import { ProjectSchedulesSection } from "./project-schedules-section";

const SCHEDULE: ScheduleTrigger = {
  id: "trigger-1",
  organizationId: "org-1",
  name: "Weekly summary",
  agentId: "agent-1",
  projectId: "project-1",
  messageTemplate: "Summarize the week",
  cronExpression: "0 9 * * 1",
  timezone: "UTC",
  enabled: true,
  actorUserId: "user-1",
  lastExecutedAt: null,
  createdAt: "2026-01-01T00:00:00.000Z",
  agent: { id: "agent-1", name: "Reporter", agentType: "agent" },
};

/** Maps a permission check to its mocked result, e.g. `{ read: true, create: false }`. */
function mockSchedulePermissions(granted: {
  read?: boolean;
  create?: boolean;
  update?: boolean;
  delete?: boolean;
}) {
  vi.mocked(useHasPermissions).mockImplementation((permissions) => {
    const actions = permissions.project ?? [];
    const allGranted = actions.every(
      (action) => granted[action as keyof typeof granted] === true,
    );
    return {
      data: allGranted,
      isPending: false,
    } as ReturnType<typeof useHasPermissions>;
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  vi.mocked(useScopedCapabilities).mockReturnValue({
    data: [],
  } as unknown as ReturnType<typeof useScopedCapabilities>);
  // clearAllMocks does not drop mockReturnValue, so restore the "no dialog
  // open" default here rather than leaking one test's override into the next.
  vi.mocked(useDialogUrlParam).mockReturnValue({
    entity: null,
    open: vi.fn(),
    close: vi.fn(),
  } as unknown as ReturnType<typeof useDialogUrlParam>);
  vi.mocked(useSession).mockReturnValue({
    data: { user: { id: "user-1" } },
  } as ReturnType<typeof useSession>);
  vi.mocked(useFeature).mockImplementation((flag) =>
    flag === "agentRuntime" ? true : undefined,
  );
  vi.mocked(useRouter).mockReturnValue({
    push: vi.fn(),
  } as unknown as ReturnType<typeof useRouter>);
  vi.mocked(useSearchParams).mockReturnValue(
    new URLSearchParams() as unknown as ReturnType<typeof useSearchParams>,
  );
  vi.mocked(useScheduleTriggers).mockReturnValue({
    data: { data: [] },
  } as unknown as ReturnType<typeof useScheduleTriggers>);
  vi.mocked(useScheduleTrigger).mockReturnValue({
    data: null,
  } as unknown as ReturnType<typeof useScheduleTrigger>);
  vi.mocked(useScheduleTriggerRuns).mockReturnValue({
    data: { data: [] },
  } as unknown as ReturnType<typeof useScheduleTriggerRuns>);
  vi.mocked(useDeleteScheduleTrigger).mockReturnValue({
    mutate: vi.fn(),
    isPending: false,
  } as unknown as ReturnType<typeof useDeleteScheduleTrigger>);
  vi.mocked(useDisableScheduleTrigger).mockReturnValue({
    mutate: vi.fn(),
    isPending: false,
  } as unknown as ReturnType<typeof useDisableScheduleTrigger>);
  vi.mocked(useEnableScheduleTrigger).mockReturnValue({
    mutate: vi.fn(),
    isPending: false,
  } as unknown as ReturnType<typeof useEnableScheduleTrigger>);
  vi.mocked(useRunScheduleTriggerNow).mockReturnValue({
    mutate: vi.fn(),
    isPending: false,
  } as unknown as ReturnType<typeof useRunScheduleTriggerNow>);
});

describe("ProjectSchedulesSection without project:read", () => {
  beforeEach(() => {
    mockSchedulePermissions({ read: false });
  });

  it("renders nothing", () => {
    render(<ProjectSchedulesSection projectId="project-1" />);

    expect(screen.queryByText("Schedules")).not.toBeInTheDocument();
  });

  it("never mounts the schedule-triggers query", () => {
    render(<ProjectSchedulesSection projectId="project-1" />);

    expect(useScheduleTriggers).not.toHaveBeenCalled();
  });

  it("never fetches a deep-linked ?schedule= trigger", () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("schedule=trigger-1") as unknown as ReturnType<
        typeof useSearchParams
      >,
    );

    render(<ProjectSchedulesSection projectId="project-1" />);

    expect(useScheduleTrigger).not.toHaveBeenCalled();
  });
});

describe("ProjectSchedulesSection with project:read only", () => {
  beforeEach(() => {
    mockSchedulePermissions({ read: true, create: false });
  });

  it("renders the section", () => {
    render(<ProjectSchedulesSection projectId="project-1" />);

    expect(screen.getByText("Schedules")).toBeInTheDocument();
  });

  it("hides the New schedule button without project:create", () => {
    render(<ProjectSchedulesSection projectId="project-1" canCreate />);

    expect(
      screen.queryByRole("button", { name: /new schedule/i }),
    ).not.toBeInTheDocument();
  });
});

describe("ProjectSchedulesSection with project read+create", () => {
  beforeEach(() => {
    mockSchedulePermissions({
      read: true,
      create: true,
      update: true,
      delete: true,
    });
  });

  it("shows the New schedule button when the caller allows creating", () => {
    render(<ProjectSchedulesSection projectId="project-1" canCreate />);

    expect(
      screen.getByRole("button", { name: /new schedule/i }),
    ).toBeInTheDocument();
  });

  it("hides the New schedule button when the caller disallows creating", () => {
    render(<ProjectSchedulesSection projectId="project-1" canCreate={false} />);

    expect(
      screen.queryByRole("button", { name: /new schedule/i }),
    ).not.toBeInTheDocument();
  });

  it("shows the empty state when there are no schedules", () => {
    render(<ProjectSchedulesSection projectId="project-1" />);

    expect(screen.getByText(/no schedules yet/i)).toBeInTheDocument();
  });

  it("lists multiple schedules with their agents, cadence, and state", () => {
    vi.mocked(useScheduleTriggers).mockReturnValue({
      data: {
        data: [
          SCHEDULE,
          {
            ...SCHEDULE,
            id: "trigger-2",
            name: "Daily report",
            enabled: false,
          },
        ],
      },
    } as unknown as ReturnType<typeof useScheduleTriggers>);

    render(<ProjectSchedulesSection projectId="project-1" />);

    expect(screen.getByText("Weekly summary")).toBeInTheDocument();
    expect(screen.getByText("Daily report")).toBeInTheDocument();
    expect(screen.getAllByText("Reporter")).toHaveLength(2);
    expect(screen.getByText("Active")).toBeInTheDocument();
    // A paused schedule keeps showing the cadence it resumes on.
    expect(screen.getByText("Paused")).toBeInTheDocument();
    expect(screen.getAllByText(/At 09:00/)).toHaveLength(2);
  });

  it("keeps another actor's schedule read-only for a project collaborator", async () => {
    const user = userEvent.setup();
    vi.mocked(useScheduleTriggers).mockReturnValue({
      data: {
        data: [
          {
            ...SCHEDULE,
            actorUserId: "another-user",
            actor: { id: "another-user", name: "Dana", email: null },
          },
        ],
      },
    } as unknown as ReturnType<typeof useScheduleTriggers>);
    render(<ProjectSchedulesSection projectId="project-1" />);
    expect(
      screen.queryByRole("button", { name: "Edit Weekly summary" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Pause Weekly summary" }),
    ).not.toBeInTheDocument();
    expect(
      screen.queryByRole("button", { name: "Permissions" }),
    ).not.toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Actions for Weekly summary" }),
    );
    // Disabled, and it says why instead of leaving the reader to guess.
    const runNow = screen.getByRole("menuitem", { name: /run now/i });
    expect(runNow).toHaveAttribute("data-disabled");
    expect(runNow).toHaveTextContent(
      "Set up by Dana. Only they or an admin can run it.",
    );
    expect(
      screen.queryByRole("menuitem", { name: "Delete schedule" }),
    ).not.toBeInTheDocument();
  });

  it("allows Projects oversight to edit another actor's schedule", () => {
    vi.mocked(useScheduleTriggers).mockReturnValue({
      data: { data: [{ ...SCHEDULE, actorUserId: "another-user" }] },
    } as unknown as ReturnType<typeof useScheduleTriggers>);
    vi.mocked(useScopedCapabilities).mockReturnValue({
      data: [
        {
          organizationId: "org-1",
          resource: "project",
          scope: "*",
          action: "update",
        },
      ],
    } as unknown as ReturnType<typeof useScopedCapabilities>);
    render(<ProjectSchedulesSection projectId="project-1" />);
    expect(
      screen.getByRole("button", { name: "Edit Weekly summary" }),
    ).toBeVisible();
    expect(
      screen.getByRole("button", { name: "Pause Weekly summary" }),
    ).toBeVisible();
  });

  it("opens the latest run chat and provides direct edit and pause controls", async () => {
    const user = userEvent.setup();
    const open = vi.fn();
    vi.mocked(useDialogUrlParam).mockReturnValue({
      entity: null,
      open,
      close: vi.fn(),
    } as unknown as ReturnType<typeof useDialogUrlParam>);
    vi.mocked(useScheduleTriggers).mockReturnValue({
      data: { data: [SCHEDULE] },
    } as unknown as ReturnType<typeof useScheduleTriggers>);
    vi.mocked(useScheduleTriggerRuns).mockReturnValue({
      data: {
        data: [
          {
            id: "latest-run",
            status: "success",
            chatConversationId: "latest-chat",
            runtimeTaskId: null,
          },
        ],
      },
    } as unknown as ReturnType<typeof useScheduleTriggerRuns>);
    render(<ProjectSchedulesSection projectId="project-1" />);
    await user.click(
      screen.getByRole("button", { name: "View runs for Weekly summary" }),
    );
    expect(useRouter().push).toHaveBeenCalledWith(
      "/chat/latest-chat?scheduleTriggerId=trigger-1&scheduleRunId=latest-run",
    );
    await user.click(
      screen.getByRole("button", { name: "Edit Weekly summary" }),
    );
    expect(open).toHaveBeenCalledWith(SCHEDULE);
    await user.click(
      screen.getByRole("button", { name: "Pause Weekly summary" }),
    );
    expect(useDisableScheduleTrigger().mutate).toHaveBeenCalledWith(
      SCHEDULE.id,
    );
    await user.click(
      screen.getByRole("button", { name: "Actions for Weekly summary" }),
    );
    await user.click(screen.getByRole("menuitem", { name: "Run now" }));
    expect(useRunScheduleTriggerNow().mutate).toHaveBeenCalledWith(
      SCHEDULE.id,
      expect.any(Object),
    );
  });

  it("shows a paused schedule's cadence, resumes it from its card, runs it from the menu, and confirms deletion", async () => {
    const user = userEvent.setup();
    vi.mocked(useScheduleTriggers).mockReturnValue({
      data: { data: [{ ...SCHEDULE, enabled: false }] },
    } as unknown as ReturnType<typeof useScheduleTriggers>);
    render(<ProjectSchedulesSection projectId="project-1" />);

    expect(screen.getByText("Paused")).toBeInTheDocument();
    expect(screen.getByText(/At 09:00.*UTC/)).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Resume Weekly summary" }),
    );
    expect(useEnableScheduleTrigger().mutate).toHaveBeenCalledWith(SCHEDULE.id);
    await user.click(
      screen.getByRole("button", { name: "Actions for Weekly summary" }),
    );
    await user.click(screen.getByRole("menuitem", { name: "Run now" }));
    expect(useRunScheduleTriggerNow().mutate).toHaveBeenCalledWith(
      SCHEDULE.id,
      expect.any(Object),
    );
    await user.click(
      screen.getByRole("button", { name: "Actions for Weekly summary" }),
    );
    await user.click(screen.getByRole("menuitem", { name: "Delete schedule" }));
    expect(screen.getByText("Delete Weekly summary?")).toBeInTheDocument();
    expect(useDeleteScheduleTrigger().mutate).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: "Delete" }));
    expect(useDeleteScheduleTrigger().mutate).toHaveBeenCalledWith(
      SCHEDULE.id,
      expect.any(Object),
    );
  });
});

describe("ProjectSchedulesSection paused schedule someone else set up", () => {
  beforeEach(() => {
    mockSchedulePermissions({ read: true, create: true, update: true });
  });

  it("keeps Run now in the actions menu with the reason it is unavailable", async () => {
    const user = userEvent.setup();
    vi.mocked(useScheduleTriggers).mockReturnValue({
      data: {
        data: [
          {
            ...SCHEDULE,
            enabled: false,
            actorUserId: "another-user",
            actor: { id: "another-user", name: "Dana", email: null },
          },
        ],
      },
    } as unknown as ReturnType<typeof useScheduleTriggers>);
    render(<ProjectSchedulesSection projectId="project-1" />);

    expect(
      screen.queryByRole("button", { name: "Run Weekly summary now" }),
    ).not.toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: "Actions for Weekly summary" }),
    );
    const runNow = screen.getByRole("menuitem", { name: /run now/i });
    expect(runNow).toHaveAttribute("data-disabled");
    expect(runNow).toHaveTextContent(
      "Set up by Dana. Only they or an admin can run it.",
    );
  });
});

describe("ProjectSchedulesSection default agent", () => {
  beforeEach(() => {
    mockSchedulePermissions({ read: true, create: true });
    // Only this block opens the dialog, so it's the only one that needs the
    // form's own mutations.
    const idleMutation = { mutateAsync: vi.fn(), isPending: false };
    vi.mocked(useCreateScheduleTrigger).mockReturnValue(
      idleMutation as unknown as ReturnType<typeof useCreateScheduleTrigger>,
    );
    vi.mocked(useUpdateScheduleTrigger).mockReturnValue(
      idleMutation as unknown as ReturnType<typeof useUpdateScheduleTrigger>,
    );
  });

  /** The dialog has several comboboxes (cron, timezone); scope to the agent's. */
  function agentPicker() {
    const field = screen
      .getByText("Agent", { selector: "label" })
      .closest("div") as HTMLElement;
    return within(field).getByRole("combobox");
  }

  function schedulePicker() {
    const field = screen.getByText("Schedule", {
      selector: "label",
    }).parentElement;
    return within(field as HTMLElement).getByRole("combobox", {
      name: "Schedule",
    });
  }

  it("preselects the project's default agent when creating a schedule", async () => {
    render(
      <ProjectSchedulesSection
        projectId="project-1"
        canCreate
        defaultAgentId="agent-2"
      />,
    );

    await userEvent.click(
      screen.getByRole("button", { name: /new schedule/i }),
    );

    await waitFor(() => expect(agentPicker()).toHaveTextContent("Test1 Agent"));
    expect(schedulePicker()).toHaveTextContent("Daily");
    expect(
      screen.queryByRole("switch", { name: "Active" }),
    ).not.toBeInTheDocument();
    const nameInput = screen.getByRole("textbox", { name: "Name" });
    const promptInput = screen.getByRole("textbox", { name: "Task prompt" });
    expect(nameInput).not.toBeRequired();
    expect(promptInput).toBeRequired();
    // Left unnamed, the server names it.
    await userEvent.type(promptInput, "Write a report");
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    const created = vi.mocked(useCreateScheduleTrigger().mutateAsync).mock
      .calls[0][0];
    expect(created).toMatchObject({ enabled: true, projectId: "project-1" });
    expect(created).not.toHaveProperty("name");
    await userEvent.click(schedulePicker());
    await userEvent.click(screen.getByRole("option", { name: "Every hour" }));
    expect(screen.getByText("Timezone")).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Create" }));
    expect(useCreateScheduleTrigger().mutateAsync).toHaveBeenLastCalledWith(
      expect.objectContaining({ enabled: true, cronExpression: "0 * * * *" }),
    );
  });

  it("leaves the agent unselected when the project pins none", async () => {
    render(<ProjectSchedulesSection projectId="project-1" canCreate />);

    await userEvent.click(
      screen.getByRole("button", { name: /new schedule/i }),
    );

    expect(agentPicker()).toHaveTextContent("Select an agent");
  });

  it("keeps an existing schedule's own agent when editing", async () => {
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams("schedule=trigger-1") as unknown as ReturnType<
        typeof useSearchParams
      >,
    );
    vi.mocked(useScheduleTrigger).mockReturnValue({
      data: SCHEDULE,
    } as unknown as ReturnType<typeof useScheduleTrigger>);
    vi.mocked(useDialogUrlParam).mockReturnValue({
      entity: SCHEDULE,
      open: vi.fn(),
      close: vi.fn(),
    } as unknown as ReturnType<typeof useDialogUrlParam>);

    // The project pins agent-2; the schedule is bound to agent-1 and must keep it.
    render(
      <ProjectSchedulesSection
        projectId="project-1"
        canCreate
        defaultAgentId="agent-2"
      />,
    );

    await waitFor(() => expect(agentPicker()).toHaveTextContent("Reporter"));
    expect(
      within(agentPicker()).getByLabelText("Dedicated runtime"),
    ).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(useUpdateScheduleTrigger().mutateAsync).toHaveBeenLastCalledWith({
      id: SCHEDULE.id,
      body: expect.objectContaining({
        enabled: true,
        cronExpression: SCHEDULE.cronExpression,
      }),
    });
    // The Active switch pauses it; the cadence stays as it was.
    await userEvent.click(screen.getByRole("switch", { name: "Active" }));
    expect(
      screen.getByText("Paused. Runs only when you start it."),
    ).toBeVisible();
    await userEvent.click(screen.getByRole("button", { name: "Save" }));
    expect(useUpdateScheduleTrigger().mutateAsync).toHaveBeenLastCalledWith({
      id: SCHEDULE.id,
      body: expect.objectContaining({
        enabled: false,
        cronExpression: SCHEDULE.cronExpression,
      }),
    });
  });
});

const roster = [
  {
    id: "agent-1",
    name: "Reporter",
    agentType: "agent",
    scope: "org",
    runtime: { credentials: [] },
  },
  { id: "agent-2", name: "Test1 Agent", agentType: "agent", scope: "org" },
];
const agentServer = setupServer(
  http.get("http://localhost:9000/api/agents/options", ({ request }) =>
    HttpResponse.json({
      data: roster.filter((agent) =>
        new URL(request.url).searchParams
          .get("ids")
          ?.split(",")
          .includes(agent.id),
      ),
      pagination: { limit: 1000, hasNext: false, nextCursor: null },
    }),
  ),
  http.get("http://localhost:9000/api/agents/options/page", () =>
    HttpResponse.json({
      data: roster,
      pagination: { limit: 20, hasNext: false, nextCursor: null },
    }),
  ),
);
beforeAll(() => {
  archestraApiClient.setConfig({ baseUrl: "http://localhost:9000" });
  agentServer.listen({ onUnhandledRequest: "error" });
});
afterEach(() => agentServer.resetHandlers());
afterAll(() => {
  agentServer.close();
  archestraApiClient.setConfig({ baseUrl: "" });
});
function render(ui: ReactElement) {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false } },
  });
  return rtlRender(
    <QueryClientProvider client={client}>{ui}</QueryClientProvider>,
  );
}
