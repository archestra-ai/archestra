import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type { FormEvent } from "react";
import { describe, expect, it, vi } from "vitest";
import { Button } from "@/components/ui/button";
import { StandardDialog, StandardFormDialog } from "./standard-dialog";

describe("StandardDialog", () => {
  it("renders body and footer using the shared shell", () => {
    render(
      <StandardDialog
        open
        onOpenChange={vi.fn()}
        title="Install Server"
        description="Shared shell"
        footer={<Button type="button">Close</Button>}
      >
        <div>Dialog body content</div>
      </StandardDialog>,
    );
    const body = document.body.querySelector('[data-slot="dialog-body"]');
    const footer = document.body.querySelector('[data-slot="dialog-footer"]');

    expect(screen.getByText("Install Server")).toBeInTheDocument();
    expect(screen.getByText("Dialog body content")).toBeInTheDocument();
    expect(body).toContainElement(screen.getByText("Dialog body content"));
    expect(footer).toContainElement(
      screen.getAllByRole("button", { name: "Close" })[0],
    );
  });

  it("pins beforeBody above the scrollable dialog body and reserves scrollbar gutter", () => {
    render(
      <StandardDialog
        open
        onOpenChange={vi.fn()}
        title="Wizard"
        beforeBody={<nav aria-label="Progress">Stepper</nav>}
      >
        <div>Step content</div>
      </StandardDialog>,
    );
    const body = document.body.querySelector('[data-slot="dialog-body"]');
    const stepper = screen.getByRole("navigation", { name: "Progress" });

    expect(stepper).toBeInTheDocument();
    expect(body).not.toContainElement(stepper);
    expect(body).toHaveClass("[scrollbar-gutter:stable]");
  });

  it("submits through the shared form shell", async () => {
    const user = userEvent.setup();
    const onSubmit = vi.fn();

    render(
      <StandardFormDialog
        open
        onOpenChange={vi.fn()}
        title="Request Install"
        description="Shared form shell"
        onSubmit={onSubmit}
        footer={<Button type="submit">Submit</Button>}
      >
        <label htmlFor="request-reason">Reason</label>
        <input id="request-reason" />
      </StandardFormDialog>,
    );

    await user.click(screen.getByRole("button", { name: "Submit" }));

    expect(onSubmit).toHaveBeenCalledOnce();
  });

  it("does not submit an ancestor form", async () => {
    const user = userEvent.setup();
    const onDialogSubmit = vi.fn();
    const onAncestorSubmit = vi.fn((event: FormEvent) =>
      event.preventDefault(),
    );

    render(
      <form onSubmit={onAncestorSubmit}>
        <StandardFormDialog
          open
          onOpenChange={vi.fn()}
          title="Add variable"
          onSubmit={onDialogSubmit}
          footer={<Button type="submit">Add variable</Button>}
        >
          <label htmlFor="variable-key">Key</label>
          <input id="variable-key" />
        </StandardFormDialog>
      </form>,
    );

    await user.click(screen.getByRole("button", { name: "Add variable" }));

    expect(onDialogSubmit).toHaveBeenCalledOnce();
    expect(onAncestorSubmit).not.toHaveBeenCalled();
  });

  // For a dialog that shows a secret once: a stray key or click must not lose
  // it, while the two controls that say "close" still work.
  it("closes only by its buttons when an explicit close is required", async () => {
    const user = userEvent.setup();
    const onOpenChange = vi.fn();
    render(
      <>
        <StandardDialog
          open
          onOpenChange={onOpenChange}
          title="API key created"
          requireExplicitClose
          footer={
            <Button type="button" onClick={() => onOpenChange(false)}>
              Done
            </Button>
          }
        >
          <div>archestra_secret</div>
        </StandardDialog>
        <button type="button">Elsewhere</button>
      </>,
    );
    // Radix starts listening for outside clicks one tick after mount.
    await new Promise((resolve) => setTimeout(resolve, 0));

    await user.keyboard("{Escape}");
    fireEvent.pointerDown(screen.getByText("Elsewhere"));
    expect(onOpenChange).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
  });

  // Guarding used to be opt-in (`isDirty`), and most dialogs never opted in:
  // Invite User, Create limit and others dropped what was typed on Escape.
  describe("a dialog nobody wired an isDirty for", () => {
    const renderDialog = (onOpenChange: (open: boolean) => void) =>
      render(
        <StandardDialog open onOpenChange={onOpenChange} title="Invite user">
          <label htmlFor="invite-email">Email</label>
          <input id="invite-email" />
          <label htmlFor="invite-note">Note</label>
          <input id="invite-note" defaultValue="Welcome" />
          <input aria-label="Filter roles" placeholder="Search roles" />
        </StandardDialog>,
      );

    it("asks before Escape drops typed text, and keeps the text on Keep editing", async () => {
      const user = userEvent.setup();
      const onOpenChange = vi.fn();
      renderDialog(onOpenChange);

      await user.type(screen.getByLabelText("Email"), "new@example.com");
      await user.keyboard("{Escape}");

      expect(onOpenChange).not.toHaveBeenCalled();
      expect(screen.getByText("Discard unsaved changes?")).toBeVisible();
      await user.click(screen.getByRole("button", { name: "Keep editing" }));
      expect(screen.getByLabelText("Email")).toHaveValue("new@example.com");

      await user.keyboard("{Escape}");
      await user.click(screen.getByRole("button", { name: "Discard" }));
      expect(onOpenChange).toHaveBeenCalledWith(false);
    });

    it("closes at once when nothing was typed, or what was typed is gone again", async () => {
      const user = userEvent.setup();
      const onOpenChange = vi.fn();
      renderDialog(onOpenChange);

      // Typed and cleared; a prefilled field put back to what it was; and a
      // search box, which holds no form data.
      await user.type(screen.getByLabelText("Email"), "new@example.com");
      await user.clear(screen.getByLabelText("Email"));
      await user.type(screen.getByLabelText("Note"), "!");
      await user.type(screen.getByLabelText("Note"), "{Backspace}");
      await user.type(screen.getByLabelText("Filter roles"), "admin");
      await user.keyboard("{Escape}");

      expect(onOpenChange).toHaveBeenCalledWith(false);
      expect(screen.queryByText("Discard unsaved changes?")).toBeNull();
    });

    it("leaves the decision to a caller that passes isDirty", async () => {
      const user = userEvent.setup();
      const onOpenChange = vi.fn();
      render(
        <StandardDialog
          open
          onOpenChange={onOpenChange}
          title="Edit team"
          isDirty={false}
        >
          <label htmlFor="team-name">Name</label>
          <input id="team-name" />
        </StandardDialog>,
      );

      // The caller says the form is saved: typed text is not asked about.
      await user.type(screen.getByLabelText("Name"), "Platform");
      await user.keyboard("{Escape}");

      expect(onOpenChange).toHaveBeenCalledWith(false);
    });
  });
});
