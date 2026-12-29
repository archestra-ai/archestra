import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { stalledTurnReason, watchForStalledTurn } from "./stall-watch";

const MINUTE = 60_000;
const START = new Date("2026-01-01T00:00:00Z").getTime();

function watch(params: {
  timeoutMinutes?: number;
  modelAt: () => Date | null | Promise<Date | null>;
  terminalAt?: () => Date | null | Promise<Date | null>;
}) {
  const lastTerminalActivityAt = vi.fn(
    async () => (await params.terminalAt?.()) ?? null,
  );
  const stallWatch = watchForStalledTurn({
    taskId: "task-1",
    timeoutMinutes: params.timeoutMinutes ?? 60,
    lastModelActivityAt: async () => params.modelAt(),
    lastTerminalActivityAt,
  });
  return { stallWatch, lastTerminalActivityAt };
}

describe("watchForStalledTurn", () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(START);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("stops a turn whose agent has reached no model for the whole timeout", async () => {
    const { stallWatch } = watch({ modelAt: () => new Date(START) });

    await vi.advanceTimersByTimeAsync(59 * MINUTE);
    expect(stallWatch.signal.aborted).toBe(false);
    expect(stallWatch.stalledMinutes()).toBeNull();

    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(stallWatch.signal.aborted).toBe(true);
    expect(stallWatch.stalledMinutes()).toBe(60);
  });

  it("leaves a turn alone while its agent keeps reaching its model", async () => {
    // A long command between two model requests is ordinary work.
    const { stallWatch, lastTerminalActivityAt } = watch({
      modelAt: () => new Date(Date.now() - 20 * MINUTE),
    });

    await vi.advanceTimersByTimeAsync(8 * 60 * MINUTE);

    expect(stallWatch.signal.aborted).toBe(false);
    // The terminal is read in the pod, so only once the model has gone quiet.
    expect(lastTerminalActivityAt).not.toHaveBeenCalled();
    stallWatch.stop();
  });

  it("leaves alone a run whose model traffic does not pass the platform", async () => {
    const { stallWatch } = watch({ modelAt: () => null });

    await vi.advanceTimersByTimeAsync(8 * 60 * MINUTE);

    expect(stallWatch.signal.aborted).toBe(false);
    stallWatch.stop();
  });

  it("counts a person using the run's terminal as activity", async () => {
    const { stallWatch } = watch({
      modelAt: () => new Date(START),
      terminalAt: () => new Date(Date.now() - 5 * MINUTE),
    });

    await vi.advanceTimersByTimeAsync(3 * 60 * MINUTE);

    expect(stallWatch.signal.aborted).toBe(false);
    stallWatch.stop();
  });

  it("measures the stall from the later of the model and the terminal", async () => {
    const { stallWatch } = watch({
      modelAt: () => new Date(START),
      terminalAt: () => new Date(START + 30 * MINUTE),
    });

    await vi.advanceTimersByTimeAsync(89 * MINUTE);
    expect(stallWatch.signal.aborted).toBe(false);

    await vi.advanceTimersByTimeAsync(2 * MINUTE);
    expect(stallWatch.signal.aborted).toBe(true);
    expect(stallWatch.stalledMinutes()).toBe(60);
  });

  it("does not treat a signal it could not read as a stall", async () => {
    let fail = true;
    const { stallWatch } = watch({
      modelAt: () => {
        if (fail) throw new Error("database unavailable");
        return new Date(START);
      },
    });

    await vi.advanceTimersByTimeAsync(2 * 60 * MINUTE);
    expect(stallWatch.signal.aborted).toBe(false);

    fail = false;
    await vi.advanceTimersByTimeAsync(MINUTE);
    expect(stallWatch.signal.aborted).toBe(true);
  });

  it("is off when the timeout is 0", async () => {
    const { stallWatch } = watch({
      timeoutMinutes: 0,
      modelAt: () => new Date(START),
    });

    await vi.advanceTimersByTimeAsync(24 * 60 * MINUTE);

    expect(stallWatch.signal.aborted).toBe(false);
  });

  it("stops checking once the turn has ended", async () => {
    const modelAt = vi.fn(() => new Date(START));
    const { stallWatch } = watch({ modelAt });

    stallWatch.stop();
    await vi.advanceTimersByTimeAsync(3 * 60 * MINUTE);

    expect(modelAt).not.toHaveBeenCalled();
    expect(stallWatch.signal.aborted).toBe(false);
  });
});

describe("stalledTurnReason", () => {
  it("says how long the agent was quiet and that its files are kept", () => {
    expect(stalledTurnReason(120)).toBe(
      "The agent made no model request for 120 minutes, so the turn was stopped. Its files are kept: continue the run to pick up where it stopped.",
    );
  });
});
