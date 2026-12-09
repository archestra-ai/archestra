import { act, renderHook } from "@testing-library/react";
import { toast } from "sonner";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { useResolveRunChat } from "@/components/scheduled-tasks/use-resolve-run-chat";
import { useRouter } from "@/lib/navigation";
import {
  type ScheduleTriggerRun,
  useRunScheduleTriggerNow,
  useScheduleTriggerRun,
} from "@/lib/schedule-trigger.query";
import { useStartScheduleRun } from "./use-start-schedule-run";

vi.mock("@/lib/navigation");
vi.mock("@/lib/schedule-trigger.query", () => ({
  useRunScheduleTriggerNow: vi.fn(),
  useScheduleTriggerRun: vi.fn(),
}));
vi.mock("@/components/scheduled-tasks/use-resolve-run-chat", () => ({
  useResolveRunChat: vi.fn(),
}));

const push = vi.fn();
const resolve = vi.fn();
let created: ScheduleTriggerRun;
// What the run poll currently returns for the awaited run.
let polled: ScheduleTriggerRun | undefined;

function run(overrides: Partial<ScheduleTriggerRun> = {}): ScheduleTriggerRun {
  return {
    id: "run-1",
    triggerId: "trigger-1",
    status: "running",
    chatConversationId: null,
    runtimeTaskId: null,
    ...overrides,
  } as ScheduleTriggerRun;
}

beforeEach(() => {
  vi.clearAllMocks();
  created = run();
  polled = undefined;
  vi.mocked(useRouter).mockReturnValue({ push } as never);
  vi.mocked(useResolveRunChat).mockReturnValue({
    resolve,
    isResolving: false,
  });
  vi.mocked(useRunScheduleTriggerNow).mockReturnValue({
    isPending: false,
    mutate: (
      _id: string,
      options: { onSuccess: (run: ScheduleTriggerRun) => void },
    ) => options.onSuccess(created),
  } as never);
  vi.mocked(useScheduleTriggerRun).mockImplementation(
    (_triggerId, runId) =>
      ({ data: runId ? polled : undefined }) as ReturnType<
        typeof useScheduleTriggerRun
      >,
  );
});

const inProject = { projectId: "project-1" };
const runtimeAgent = {
  id: "agent-1",
  name: "Runtime agent",
  agentType: "agent",
  usesRuntime: true,
};

describe("useStartScheduleRun", () => {
  it("waits for a project run's runtime task instead of creating a chat", () => {
    const { result, rerender } = renderHook(() =>
      useStartScheduleRun("trigger-1", inProject),
    );

    act(() => result.current.start());
    rerender();
    expect(resolve).not.toHaveBeenCalled();
    expect(push).not.toHaveBeenCalled();
    expect(result.current.isPending).toBe(true);

    polled = run();
    rerender();
    expect(push).not.toHaveBeenCalled();

    polled = run({ runtimeTaskId: "task-1" });
    rerender();
    expect(push).toHaveBeenCalledWith("/chat/runs/task-1");
    expect(resolve).not.toHaveBeenCalled();
    expect(result.current.isPending).toBe(false);
  });

  it("stops polling and leaves the user on the schedule when the run takes too long to link", () => {
    vi.useFakeTimers();
    const notice = vi.spyOn(toast, "info").mockImplementation(() => 1);
    try {
      const { result, rerender } = renderHook(() =>
        useStartScheduleRun("trigger-1", inProject),
      );
      act(() => result.current.start());
      polled = run();
      rerender();
      act(() => vi.advanceTimersByTime(60_000));

      expect(result.current.isPending).toBe(false);
      expect(useScheduleTriggerRun).toHaveBeenLastCalledWith(
        "trigger-1",
        null,
        expect.anything(),
      );
      expect(notice).toHaveBeenCalledWith(
        "Run queued. You can follow it in the run history.",
      );

      polled = run({ runtimeTaskId: "late-task" });
      rerender();
      expect(push).not.toHaveBeenCalled();
      expect(resolve).not.toHaveBeenCalled();
    } finally {
      notice.mockRestore();
      vi.useRealTimers();
    }
  });

  it("opens the chat the handler links to a project run", () => {
    const { result, rerender } = renderHook(() =>
      useStartScheduleRun("trigger-1", inProject),
    );

    act(() => result.current.start());
    polled = run({ chatConversationId: "conversation-1" });
    rerender();

    expect(push).toHaveBeenCalledWith(
      "/chat/conversation-1?scheduleTriggerId=trigger-1&scheduleRunId=run-1",
    );
    expect(resolve).not.toHaveBeenCalled();
  });

  it("opens a chat for a project run that ended without a link", () => {
    const { result, rerender } = renderHook(() =>
      useStartScheduleRun("trigger-1", inProject),
    );

    act(() => result.current.start());
    polled = run({ status: "failed" });
    rerender();

    expect(resolve).toHaveBeenCalledWith("trigger-1", "run-1");
    expect(result.current.isPending).toBe(false);
  });

  it("waits for the runtime task of a run outside a project", () => {
    const { result, rerender } = renderHook(() =>
      useStartScheduleRun("trigger-1", {
        projectId: null,
        agent: runtimeAgent,
      }),
    );

    act(() => result.current.start());
    rerender();
    expect(resolve).not.toHaveBeenCalled();
    expect(result.current.isPending).toBe(true);

    polled = run({ runtimeTaskId: "task-1" });
    rerender();
    expect(push).toHaveBeenCalledWith("/chat/runs/task-1");
    expect(resolve).not.toHaveBeenCalled();
  });

  it("opens a chat right away for a chat run outside a project", () => {
    const { result } = renderHook(() =>
      useStartScheduleRun("trigger-1", {
        projectId: null,
        agent: { ...runtimeAgent, usesRuntime: false },
      }),
    );

    act(() => result.current.start());

    expect(resolve).toHaveBeenCalledWith("trigger-1", "run-1");
    expect(result.current.isPending).toBe(false);
  });
});
