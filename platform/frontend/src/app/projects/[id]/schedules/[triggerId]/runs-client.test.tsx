import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useParams, usePathname, useSearchParams } from "@/lib/navigation";

const { runNowMutate } = vi.hoisted(() => ({ runNowMutate: vi.fn() }));

vi.mock("@/lib/navigation");

vi.mock("@/lib/hooks/use-app-name", () => ({
  useAppName: () => "Archestra",
}));

vi.mock("@/components/scheduled-tasks/schedule-runs-list", () => ({
  ScheduleRunsList: () => <div>Schedule runs</div>,
}));

vi.mock("@/lib/projects/projects.query", () => ({
  useProject: vi.fn(),
}));

vi.mock("@/lib/schedule-trigger.query", () => ({
  useRunScheduleTriggerNow: vi.fn(),
  useScheduleTrigger: vi.fn(),
  useScheduleTriggerRun: vi.fn(() => ({ data: null })),
}));
vi.mock("@/components/scheduled-tasks/use-resolve-run-chat", () => ({
  useResolveRunChat: () => ({ resolve: vi.fn(), isResolving: false }),
}));

import { useProject } from "@/lib/projects/projects.query";
import {
  useRunScheduleTriggerNow,
  useScheduleTrigger,
} from "@/lib/schedule-trigger.query";
import { ProjectScheduleRunsClient } from "./runs-client";

describe("ProjectScheduleRunsClient", () => {
  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useParams).mockReturnValue({
      id: "project-1",
      triggerId: "trigger-1",
    });
    vi.mocked(usePathname).mockReturnValue(
      "/projects/project-1/schedules/trigger-1/runs",
    );
    vi.mocked(useSearchParams).mockReturnValue(
      new URLSearchParams() as ReturnType<typeof useSearchParams>,
    );
    vi.mocked(useProject).mockReturnValue({
      data: { name: "Roadmap" },
    } as ReturnType<typeof useProject>);
    vi.mocked(useScheduleTrigger).mockReturnValue({
      data: {
        name: "Daily report",
        enabled: true,
        cronExpression: "0 9 * * *",
        timezone: "UTC",
        agent: { name: "Reporter" },
      },
      isLoading: false,
    } as ReturnType<typeof useScheduleTrigger>);
    vi.mocked(useRunScheduleTriggerNow).mockReturnValue({
      mutate: runNowMutate,
      isPending: false,
    } as unknown as ReturnType<typeof useRunScheduleTriggerNow>);
  });

  it("keeps the schedule context visible and runs the current schedule", async () => {
    const user = userEvent.setup();

    render(<ProjectScheduleRunsClient />);

    expect(
      screen.getByRole("heading", { name: "Daily report — Runs" }),
    ).toBeInTheDocument();
    expect(screen.getByText("Reporter · At 09:00 · UTC")).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Roadmap" })).toHaveAttribute(
      "href",
      "/projects/project-1",
    );

    await user.click(screen.getByRole("button", { name: "Start New Run" }));

    expect(runNowMutate).toHaveBeenCalledWith("trigger-1", expect.any(Object));
  });

  it("describes a paused schedule with the cadence it resumes on", () => {
    vi.mocked(useScheduleTrigger).mockReturnValue({
      data: {
        name: "Daily report",
        cronExpression: "0 9 * * *",
        timezone: "UTC",
        enabled: false,
        agent: { name: "Reporter" },
      },
      isLoading: false,
    } as ReturnType<typeof useScheduleTrigger>);

    render(<ProjectScheduleRunsClient />);

    expect(
      screen.getByText(/Reporter ·.*09:00.*UTC/).parentElement,
    ).toHaveTextContent("· Paused");
  });
});
