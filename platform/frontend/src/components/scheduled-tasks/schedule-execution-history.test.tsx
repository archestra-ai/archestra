import { cleanup, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { afterEach, expect, it, vi } from "vitest";
import {
  SYNTHETIC_SCHEDULES,
  syntheticRuns,
} from "@/mocks/data/scheduled-runs";
import { ScheduleExecutionHistory } from "./schedule-execution-history";

vi.mock("./use-resolve-run-chat", () => ({
  useResolveRunChat: () => ({ resolve: vi.fn(), isResolving: false }),
}));

afterEach(() => {
  cleanup();
  vi.useRealTimers();
});
it("separates years using the schedule timezone without repeating a year on every row", () => {
  vi.useFakeTimers({ toFake: ["Date"] });
  vi.setSystemTime(new Date("2026-10-23T12:00:00Z"));
  const schedule = SYNTHETIC_SCHEDULES[0];
  const seed = syntheticRuns(schedule.id)[0];
  const runs = [
    { ...seed, id: "new-year", startedAt: "2026-01-01T06:00:00Z" },
    { ...seed, id: "old-year", startedAt: "2026-01-01T01:00:00Z" },
  ];
  render(
    <ScheduleExecutionHistory
      schedule={schedule}
      runs={runs}
      filter="all"
      onFilterChange={vi.fn()}
      onRetry={vi.fn()}
      loadingMore={false}
      hasNextPage={false}
      totalRuns={2}
      onLoadMore={vi.fn()}
      isLoading={false}
      isError={false}
      moreError={false}
    />,
  );
  expect(screen.getByRole("heading", { name: "2025" })).toBeInTheDocument();
  expect(
    screen.queryByRole("heading", { name: "2026" }),
  ).not.toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: /Jan 1, 2026/ }),
  ).toBeInTheDocument();
  expect(
    screen.getByRole("button", { name: /Dec 31, 2025/ }),
  ).toBeInTheDocument();
});

it("describes a manual schedule without its leftover cron or timezone", () => {
  const schedule = {
    ...SYNTHETIC_SCHEDULES[0],
    enabled: false,
    cronExpression: "0 9 * * 1-5",
  };
  render(
    <ScheduleExecutionHistory
      schedule={schedule}
      runs={[]}
      filter="all"
      onFilterChange={vi.fn()}
      onRetry={vi.fn()}
      loadingMore={false}
      hasNextPage={false}
      totalRuns={0}
      onLoadMore={vi.fn()}
      isLoading={false}
      isError={false}
      moreError={false}
    />,
  );
  expect(screen.getByText("Runs only when you start it")).toBeInTheDocument();
  expect(screen.queryByText(/Monday through Friday/)).not.toBeInTheDocument();
  expect(screen.queryByText("Paused")).not.toBeInTheDocument();
  expect(
    screen.getByRole("heading", { name: schedule.name }).parentElement,
  ).toHaveTextContent("Manual");
  const next = screen.getByText("Next").nextElementSibling;
  expect(next).toHaveTextContent("Manual");
  expect(next).toHaveAttribute("title", "Manual");
});

it("marks the run being viewed instead of offering to open it again", async () => {
  const user = userEvent.setup();
  const schedule = SYNTHETIC_SCHEDULES[0];
  const seed = syntheticRuns(schedule.id)[0];
  const runs = [
    {
      ...seed,
      id: "viewed-run",
      startedAt: "2026-10-22T09:00:00Z",
      runtimeTaskId: "viewed-task",
    },
    {
      ...seed,
      id: "other-run",
      startedAt: "2026-10-21T09:00:00Z",
      runtimeTaskId: "other-task",
    },
  ];
  render(
    <ScheduleExecutionHistory
      schedule={schedule}
      runs={runs}
      currentRunId="viewed-run"
      filter="all"
      onFilterChange={vi.fn()}
      onRetry={vi.fn()}
      loadingMore={false}
      hasNextPage={false}
      totalRuns={2}
      onLoadMore={vi.fn()}
      isLoading={false}
      isError={false}
      moreError={false}
    />,
  );
  const [viewed, other] = screen.getAllByRole("button", {
    name: /Show run details/,
  });
  expect(viewed).toHaveAttribute("aria-current", "true");
  expect(viewed).toHaveAccessibleName(/You're viewing this run/);
  expect(other).not.toHaveAttribute("aria-current");
  expect(other).not.toHaveAccessibleName(/viewing/);

  await user.click(viewed);
  expect(screen.getByText("You're viewing this run.")).toBeInTheDocument();
  expect(
    screen.queryByRole("link", { name: /Open run/ }),
  ).not.toBeInTheDocument();

  await user.click(other);
  expect(screen.getByRole("link", { name: /Open run/ })).toHaveAttribute(
    "href",
    "/chat/runs/other-task",
  );
});
