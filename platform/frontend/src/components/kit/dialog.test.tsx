import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ConfirmDialog, Dialog } from "./dialog";

describe("Dialog", () => {
  it("is named by its title and described by its description", () => {
    render(
      <Dialog
        open
        onOpenChange={() => {}}
        title="Rename key"
        description="Apps keep working."
      >
        Body
      </Dialog>,
    );
    const dialog = screen.getByRole("dialog", { name: "Rename key" });
    expect(dialog).toHaveAccessibleDescription("Apps keep working.");
  });

  it("closes on Esc, unless it is not dismissible", async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    const { rerender } = render(
      <Dialog
        open
        onOpenChange={onOpenChange}
        title="Saving"
        dismissible={false}
      >
        Body
      </Dialog>,
    );
    await user.keyboard("{Escape}");
    expect(onOpenChange).not.toHaveBeenCalled();
    rerender(
      <Dialog open onOpenChange={onOpenChange} title="Saving">
        Body
      </Dialog>,
    );
    await user.keyboard("{Escape}");
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });
});

describe("ConfirmDialog", () => {
  it("confirms once and cancels through onOpenChange", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const onOpenChange = vi.fn();
    render(
      <ConfirmDialog
        open
        onOpenChange={onOpenChange}
        title="Delete Production?"
        onConfirm={onConfirm}
      />,
    );
    // Cancel holds focus, so Enter does not delete.
    expect(screen.getByRole("button", { name: "Cancel" })).toHaveFocus();
    await user.click(screen.getByRole("button", { name: "Delete" }));
    expect(onConfirm).toHaveBeenCalledTimes(1);
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  it("refuses to confirm while pending", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    render(
      <ConfirmDialog
        open
        onOpenChange={() => {}}
        title="Delete Production?"
        onConfirm={onConfirm}
        isPending
      />,
    );
    const button = screen.getByRole("button", { name: "Deleting…" });
    expect(button).toBeDisabled();
    await user.click(button);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("arms the confirm only after its delay, counting down", async () => {
    vi.useFakeTimers();
    try {
      const onConfirm = vi.fn();
      render(
        <ConfirmDialog
          open
          onOpenChange={() => {}}
          title="Delete OpenAI key?"
          onConfirm={onConfirm}
          confirmDelayMs={3000}
        />,
      );
      expect(screen.getByRole("button", { name: "Delete (3)" })).toBeDisabled();
      act(() => {
        vi.advanceTimersByTime(3100);
      });
      expect(screen.getByRole("button", { name: "Delete" })).toBeEnabled();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the confirm off while what it depends on loads", () => {
    render(
      <ConfirmDialog
        open
        onOpenChange={() => {}}
        title="Delete OpenAI key?"
        onConfirm={() => {}}
        confirmDisabled
      />,
    );
    expect(screen.getByRole("button", { name: "Delete" })).toBeDisabled();
  });
});
