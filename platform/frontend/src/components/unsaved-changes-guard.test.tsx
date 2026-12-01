import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import Link from "next/link";
import { useRouter } from "next/navigation";
import { useState } from "react";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { FormDialog } from "./form-dialog";

vi.mock("next/navigation");

describe("FormDialog in-dialog link unsaved-changes guard", () => {
  const push = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    vi.mocked(useRouter).mockReturnValue({
      push,
      replace: vi.fn(),
      back: vi.fn(),
      forward: vi.fn(),
      refresh: vi.fn(),
      prefetch: vi.fn(),
    } as unknown as ReturnType<typeof useRouter>);
  });

  it("prompts before an in-app link inside a dirty dialog navigates away", async () => {
    const user = userEvent.setup();

    function Harness() {
      const [open, setOpen] = useState(true);
      const [name, setName] = useState("");
      return (
        <FormDialog
          open={open}
          onOpenChange={setOpen}
          isDirty={name.length > 0}
          title="Create team"
        >
          <label>
            Team name
            <input value={name} onChange={(e) => setName(e.target.value)} />
          </label>
          <Link href="/settings/identity-providers">
            Add an identity provider
          </Link>
        </FormDialog>
      );
    }

    render(<Harness />);

    await user.type(screen.getByLabelText("Team name"), "Platform");
    await user.click(
      screen.getByRole("link", { name: "Add an identity provider" }),
    );

    expect(
      await screen.findByText("Discard unsaved changes?"),
    ).toBeInTheDocument();
    expect(push).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: "Keep editing" }));
    expect(screen.queryByText("Discard unsaved changes?")).toBeNull();
    expect(screen.getByLabelText("Team name")).toHaveValue("Platform");
    expect(push).not.toHaveBeenCalled();

    await user.click(
      screen.getByRole("link", { name: "Add an identity provider" }),
    );
    await user.click(await screen.findByRole("button", { name: "Discard" }));

    expect(push).toHaveBeenCalledWith("/settings/identity-providers");
  });
});
