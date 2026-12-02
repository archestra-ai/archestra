import { act, renderHook } from "@testing-library/react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { useSubmitLock } from "./use-submit-lock";

describe("useSubmitLock", () => {
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("ignores a second call while the action's promise is unsettled, and takes the next one after it", async () => {
    let finish = () => {};
    const action = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const { result } = renderHook(() => useSubmitLock(false));

    // The double-click: both calls land before React has heard of a request.
    act(() => {
      result.current(action);
      result.current(action);
    });
    expect(action).toHaveBeenCalledTimes(1);

    await act(async () => {
      finish();
      await vi.runAllTimersAsync();
    });
    act(() => result.current(action));
    expect(action).toHaveBeenCalledTimes(2);
  });

  it("holds an action that returns nothing for as long as its pending flag is set", async () => {
    const action = vi.fn();
    const { result, rerender } = renderHook(
      ({ isPending }) => useSubmitLock(isPending),
      { initialProps: { isPending: false } },
    );

    act(() => {
      result.current(action);
      result.current(action);
    });
    expect(action).toHaveBeenCalledTimes(1);

    // The request the action started shows up as pending a tick later.
    rerender({ isPending: true });
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    act(() => result.current(action));
    expect(action).toHaveBeenCalledTimes(1);

    rerender({ isPending: false });
    act(() => result.current(action));
    expect(action).toHaveBeenCalledTimes(2);
  });

  // A failed save used to leave "Uncaught (in promise)" in the console on
  // top of the error toast the query layer had already shown.
  it("frees the lock when the action fails, without an uncaught rejection", async () => {
    const unhandled = vi.fn();
    process.on("unhandledRejection", unhandled);
    const action = vi.fn(() => Promise.reject(new Error("Could not save")));
    const { result } = renderHook(() => useSubmitLock(false));

    act(() => result.current(action));
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    act(() => result.current(action));
    await act(async () => {
      await vi.runAllTimersAsync();
    });

    expect(action).toHaveBeenCalledTimes(2);
    // Node reports an unhandled rejection a macrotask after it happens.
    vi.useRealTimers();
    await new Promise((resolve) => setTimeout(resolve, 0));
    process.off("unhandledRejection", unhandled);
    expect(unhandled).not.toHaveBeenCalled();
  });

  it("lets the next click through when the action started nothing", async () => {
    // A handler that bails out (failed validation, nothing selected) must not
    // leave the button dead.
    const action = vi.fn();
    const { result } = renderHook(() => useSubmitLock(false));

    act(() => result.current(action));
    await act(async () => {
      await vi.runAllTimersAsync();
    });
    act(() => result.current(action));
    expect(action).toHaveBeenCalledTimes(2);
  });
});
