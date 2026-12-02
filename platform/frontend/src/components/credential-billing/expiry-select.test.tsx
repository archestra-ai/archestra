import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { ExpirySelect, formatExpiry } from "./expiry-select";

function Harness() {
  const [value, setValue] = useState<Date | null>(
    new Date(Date.now() + 30 * 86400000),
  );
  return (
    <>
      <ExpirySelect value={value} onChange={setValue} />
      <output aria-label="Saved expiration">
        {value?.toISOString() ?? "never"}
      </output>
    </>
  );
}

function EmptyHarness() {
  const [value, setValue] = useState<Date | null>(null);
  return (
    <>
      <ExpirySelect value={value} onChange={setValue} />
      <output aria-label="Saved expiration">
        {value?.toISOString() ?? "never"}
      </output>
    </>
  );
}

describe("ExpirySelect", () => {
  it("shows custom expiry times in the local hour cycle", () => {
    const date = new Date(2026, 6, 1, 17, 5);
    expect(formatExpiry(date, "en-US")).toMatch(/05:05\sPM$/);
    expect(formatExpiry(date, "en-GB")).toMatch(/17:05$/);
  });

  beforeEach(() => {
    // Freeze calendar time while leaving user-event and popover timers real.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date("2026-01-15T12:00:00Z"));
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it("switches between a custom date and presets without adding another field", async () => {
    const user = userEvent.setup();
    render(<Harness />);
    expect(screen.getByRole("button", { name: "Expires" })).toHaveTextContent(
      "30 days",
    );
    await user.click(screen.getByRole("button", { name: "Expires" }));
    fireEvent.change(screen.getByLabelText("Time"), {
      target: { value: "13:45" },
    });
    expect(screen.getByLabelText("Saved expiration").textContent).toContain(
      ":45:00",
    );
    await user.click(screen.getByRole("button", { name: "Done" }));
    expect(screen.getByRole("button", { name: "Expires" })).toHaveTextContent(
      "01:45 PM",
    );
    expect(screen.queryByLabelText("Time")).not.toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Expires" }));
    await user.click(screen.getByRole("button", { name: "Never" }));
    expect(screen.getByLabelText("Saved expiration")).toHaveTextContent(
      "never",
    );
    await user.click(screen.getByRole("button", { name: "Expires" }));
    const before = Date.now();
    await user.click(screen.getByRole("button", { name: "7 days" }));
    const saved = new Date(
      screen.getByLabelText("Saved expiration").textContent ?? "",
    ).getTime();
    expect(saved - before).toBe(7 * 86400000);
  });

  it("names a preset with its date but no time, so the trigger stays short", () => {
    render(<Harness />);
    const date = new Date(Date.now() + 30 * 86400000).toLocaleDateString(
      undefined,
      { month: "short", day: "numeric", year: "numeric" },
    );
    const trigger = screen.getByRole("button", { name: "Expires" });
    expect(trigger).toHaveTextContent("30 days");
    expect(trigger).toHaveTextContent(`· ${date}`);
    expect(trigger.textContent).not.toMatch(/\d:\d\d/);
  });

  it("starts a first picked day at a time that is still ahead", async () => {
    const user = userEvent.setup();
    // Half past the hour: the current hour's start is already behind.
    vi.setSystemTime(new Date(2026, 0, 15, 9, 30));
    render(<EmptyHarness />);

    await user.click(screen.getByRole("button", { name: "Expires" }));
    expect(screen.getByLabelText("Time")).toHaveValue("10:00");
    await user.click(screen.getByRole("button", { name: /15/ }));

    const saved = new Date(
      screen.getByLabelText("Saved expiration").textContent ?? "",
    );
    expect(saved.getTime()).toBeGreaterThan(Date.now());
    expect([saved.getHours(), saved.getMinutes()]).toEqual([10, 0]);
  });
});
