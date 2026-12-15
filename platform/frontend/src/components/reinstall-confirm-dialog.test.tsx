import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { ReinstallConfirmDialog } from "./reinstall-confirm-dialog";

describe("ReinstallConfirmDialog", () => {
  function renderDialog(
    props: Partial<Parameters<typeof ReinstallConfirmDialog>[0]> = {},
  ) {
    const onCancel = vi.fn();
    const onConfirm = vi.fn();
    const hostSubmit = vi.fn((event: React.FormEvent) =>
      event.preventDefault(),
    );
    render(
      <>
        <form onSubmit={hostSubmit}>
          <button type="submit">Save</button>
        </form>
        <ReinstallConfirmDialog
          mode="rename"
          newName="Nimbus Notes"
          affectedServerCount={1}
          isSubmitting={false}
          onCancel={onCancel}
          onConfirm={onConfirm}
          {...props}
        />
      </>,
    );
    return { onCancel, onConfirm, hostSubmit };
  }

  it("asks in a dialog that names what the rename does to the tools", () => {
    renderDialog();

    const dialog = screen.getByRole("dialog", {
      name: "Rename server — connected MCP clients must reload",
    });
    expect(dialog).toHaveTextContent("Tools become nimbus_notes__…");
    expect(dialog).toHaveTextContent(
      "Connected MCP clients must reload their tool list",
    );
  });

  it("confirms once, and leaves the host form alone", async () => {
    const { onConfirm, onCancel, hostSubmit } = renderDialog();

    await userEvent.click(
      screen.getByRole("button", { name: "Save and rename" }),
    );

    expect(onConfirm).toHaveBeenCalledTimes(1);
    expect(onCancel).not.toHaveBeenCalled();
    expect(hostSubmit).not.toHaveBeenCalled();
  });

  it("cancels from the button and from Escape", async () => {
    const { onCancel, onConfirm } = renderDialog();

    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledTimes(1);

    await userEvent.keyboard("{Escape}");
    expect(onCancel).toHaveBeenCalledTimes(2);
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("can't be confirmed twice or dismissed while the save is under way", async () => {
    const { onCancel, onConfirm } = renderDialog({ isSubmitting: true });

    const confirm = screen.getByRole("button", { name: "Saving…" });
    expect(confirm).toBeDisabled();
    await userEvent.keyboard("{Escape}");

    expect(onCancel).not.toHaveBeenCalled();
    expect(onConfirm).not.toHaveBeenCalled();
  });

  it("a restart names how many installs go offline", () => {
    renderDialog({ mode: "auto", affectedServerCount: 3 });

    const dialog = screen.getByRole("dialog", {
      name: "Restart 3 installs now?",
    });
    expect(dialog).toHaveTextContent("Each will briefly go offline");
    expect(
      screen.getByRole("button", { name: "Save and restart" }),
    ).toBeEnabled();
  });
});
