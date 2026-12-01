import { act, fireEvent, render, screen, within } from "@testing-library/react";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as clipboard from "@/lib/clipboard";
import { CopyButton } from "./copy-button";

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

describe("CopyButton", () => {
  it("keeps focus and stays enabled across repeat clicks while announcing distinct status updates", async () => {
    vi.useFakeTimers();
    const spy = vi
      .spyOn(clipboard, "copyToClipboard")
      .mockResolvedValue(undefined);

    render(<CopyButton text="https://example.com/hook" />);
    const button = screen.getByRole("button", { name: "Copy to clipboard" });
    button.focus();
    expect(button).toHaveFocus();

    await act(async () => {
      fireEvent.click(button);
    });
    // Flush requestAnimationFrame for the live-region update.
    act(() => {
      vi.advanceTimersByTime(20);
    });

    expect(spy).toHaveBeenCalledTimes(1);
    expect(button).not.toBeDisabled();
    expect(button).toHaveFocus();
    const statusRegion = screen.getByRole("status");
    const firstAnnouncement = statusRegion.textContent;
    expect(firstAnnouncement?.trim()).toBe("Copied");

    // A second copy while feedback is still shown re-copies and differentiates
    // the live-region text with a no-break space so VoiceOver announces it again.
    await act(async () => {
      fireEvent.click(button);
    });
    act(() => {
      vi.advanceTimersByTime(20);
    });

    expect(spy).toHaveBeenCalledTimes(2);
    expect(statusRegion.textContent).not.toBe(firstAnnouncement);
    expect(statusRegion.textContent?.trim()).toBe("Copied");

    act(() => {
      vi.advanceTimersByTime(2000);
    });
    expect(statusRegion.textContent).toBe("");
    expect(
      screen.getByRole("button", { name: "Copy to clipboard" }),
    ).toBeInTheDocument();
  });

  it("surfaces failure feedback when copying fails", async () => {
    vi.useFakeTimers();
    vi.spyOn(console, "error").mockImplementation(() => {});
    vi.spyOn(clipboard, "copyToClipboard").mockRejectedValue(
      new Error("Clipboard denied"),
    );

    const { container } = render(<CopyButton text="secret" behavior="text" />);
    await act(async () => {
      fireEvent.click(
        screen.getByRole("button", { name: "Copy to clipboard" }),
      );
    });
    act(() => {
      vi.advanceTimersByTime(20);
    });

    expect(within(container).getByText("Copy failed")).toBeVisible();
    expect(screen.getByRole("status").textContent?.trim()).toBe("Copy failed");
  });
});
