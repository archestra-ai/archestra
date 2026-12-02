import { act, fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { DeleteConfirmDialog } from "./delete-confirm-dialog";

describe("DeleteConfirmDialog", () => {
  it("lets Enter activate the focused Cancel button", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    const onOpenChange = vi.fn();
    render(
      <DeleteConfirmDialog
        open
        onOpenChange={onOpenChange}
        title="Confirm change?"
        description="This change affects everyone."
        isPending={false}
        onConfirm={onConfirm}
      />,
    );
    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(cancel).toHaveFocus();
    await user.keyboard("{Enter}");
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("requires a complete phrase and explicit activation of the confirm button", async () => {
    const user = userEvent.setup();
    const onConfirm = vi.fn();
    render(
      <DeleteConfirmDialog
        open
        onOpenChange={vi.fn()}
        title="Remove Slack bot"
        description="It stops answering."
        isPending={false}
        onConfirm={onConfirm}
        confirmLabel="Remove"
        confirmationPhrase="my_assistant"
      />,
    );

    const remove = screen.getByRole("button", { name: "Remove" });
    const input = screen.getByRole("textbox");
    expect(remove).toBeDisabled();

    fireEvent.change(input, { target: { value: "my_assist" } });
    fireEvent.keyDown(input, { key: "Enter" });
    expect(remove).toBeDisabled();
    expect(onConfirm).not.toHaveBeenCalled();

    fireEvent.change(input, { target: { value: "my_assistant" } });
    expect(remove).toBeEnabled();
    input.focus();
    await user.keyboard("{Enter}");
    expect(onConfirm).not.toHaveBeenCalled();
    remove.focus();
    expect(fireEvent.keyDown(remove, { key: "Enter", repeat: true })).toBe(
      false,
    );
    await user.keyboard("{Enter}");
    expect(onConfirm).toHaveBeenCalledTimes(1);
  });

  it("holds the confirm button for the cooldown after opening", () => {
    vi.useFakeTimers();
    try {
      const onConfirm = vi.fn();
      render(
        <DeleteConfirmDialog
          open
          onOpenChange={vi.fn()}
          title="Delete API Key"
          description="The virtual key below will be deleted too."
          isPending={false}
          onConfirm={onConfirm}
          confirmLabel="Delete API Key"
          confirmDelayMs={3000}
        />,
      );

      const confirm = screen.getByRole("button", { name: "Delete API Key" });
      expect(confirm).toBeDisabled();
      fireEvent.click(confirm);
      expect(onConfirm).not.toHaveBeenCalled();

      act(() => {
        vi.advanceTimersByTime(2999);
      });
      expect(confirm).toBeDisabled();
      act(() => {
        vi.advanceTimersByTime(1);
      });
      expect(confirm).toBeEnabled();
      fireEvent.click(confirm);
      expect(onConfirm).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });
  it("confirms once for a double click, and again for a later click", async () => {
    const onConfirm = vi.fn();
    const user = userEvent.setup();
    render(
      <DeleteConfirmDialog
        open
        onOpenChange={vi.fn()}
        title="Delete plugin?"
        description="Installed copies stay."
        // The caller's pending flag has not reached the dialog yet: this is
        // the render the second click of a double click lands in.
        isPending={false}
        onConfirm={onConfirm}
      />,
    );
    const remove = screen.getByRole("button", { name: "Delete" });

    await user.dblClick(remove);
    expect(onConfirm).toHaveBeenCalledTimes(1);

    // A refused attempt leaves the dialog open, and it can be tried again
    // at once: nothing waits on a timer.
    await user.click(remove);
    expect(onConfirm).toHaveBeenCalledTimes(2);
  });

  it("cancels immediately on Escape without a discard prompt after typing into confirmationPhrase", async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    render(
      <DeleteConfirmDialog
        open
        onOpenChange={onOpenChange}
        title="Remove Slack bot"
        description="It stops answering."
        isPending={false}
        onConfirm={vi.fn()}
        confirmLabel="Remove"
        confirmationPhrase="my_assistant"
      />,
    );

    const input = screen.getByRole("textbox");
    await user.type(input, "my_assist");
    await user.keyboard("{Escape}");

    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(
      screen.queryByText("Discard unsaved changes?"),
    ).not.toBeInTheDocument();
  });

  it("suppresses Safari IME confirmation Enter (keyCode 229) inside the dialog form", () => {
    render(
      <DeleteConfirmDialog
        open
        onOpenChange={vi.fn()}
        title="Delete role"
        description="Removes the custom role."
        isPending={false}
        onConfirm={vi.fn()}
        confirmationPhrase="角色"
      />,
    );

    const input = screen.getByRole("textbox");
    expect(
      fireEvent.keyDown(input, {
        key: "Enter",
        isComposing: false,
        keyCode: 229,
      }),
    ).toBe(false);
  });

  it("blocks Cancel and Escape while the confirmation is pending", async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    render(
      <DeleteConfirmDialog
        open
        onOpenChange={onOpenChange}
        title="View the app as Member 01?"
        description="Permissions reflect their role."
        isPending={true}
        onConfirm={vi.fn()}
        confirmLabel="View as user"
        pendingLabel="Switching..."
      />,
    );

    const cancel = screen.getByRole("button", { name: "Cancel" });
    expect(cancel).toBeDisabled();
    expect(screen.getByRole("button", { name: "Switching..." })).toBeDisabled();

    fireEvent.click(cancel);
    await user.keyboard("{Escape}");
    expect(onOpenChange).not.toHaveBeenCalled();
  });

  it("latches description and pending button state when closing so exit transitions do not flicker", () => {
    const { rerender } = render(
      <DeleteConfirmDialog
        open
        onOpenChange={vi.fn()}
        title="Delete role"
        description='Delete "Reviewer"? This cannot be undone.'
        isPending={true}
        onConfirm={vi.fn()}
      />,
    );
    expect(screen.getByRole("button", { name: "Deleting..." })).toBeDisabled();

    // Simulate the mutation settling and target clearing in the same commit
    // while reopening on a new target later resets cleanly.
    rerender(
      <DeleteConfirmDialog
        open={false}
        onOpenChange={vi.fn()}
        title="Delete role"
        description='Delete ""? This cannot be undone.'
        isPending={false}
        onConfirm={vi.fn()}
      />,
    );

    rerender(
      <DeleteConfirmDialog
        open
        onOpenChange={vi.fn()}
        title="Delete role"
        description='Delete "Auditor"? This cannot be undone.'
        isPending={false}
        onConfirm={vi.fn()}
      />,
    );
    expect(
      screen.getByText('Delete "Auditor"? This cannot be undone.'),
    ).toBeVisible();
    expect(screen.getByRole("button", { name: "Delete" })).toBeEnabled();
  });
});
