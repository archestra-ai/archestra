import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Dialog } from "@/components/kit/dialog";
import {
  QuickEditFooter,
  QuickEditVariantProvider,
  QuickEditViewHeader,
} from "./view-header";

describe("QuickEditViewHeader in the kit variant", () => {
  it("goes back, closes the enclosing dialog, and keeps its footer", async () => {
    const user = userEvent.setup();
    const onBack = vi.fn();
    const onOpenChange = vi.fn();
    render(
      <Dialog open onOpenChange={onOpenChange} title="Tools" hideClose>
        <QuickEditVariantProvider variant="kit">
          <QuickEditViewHeader
            backLabel="Settings"
            onBack={onBack}
            title="Add tools"
          />
          <QuickEditFooter>
            <span>2 selected</span>
          </QuickEditFooter>
        </QuickEditVariantProvider>
      </Dialog>,
    );
    expect(screen.getByRole("heading", { name: "Add tools" })).toHaveClass(
      "text-base",
    );
    await user.click(screen.getByRole("button", { name: "Settings" }));
    expect(onBack).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: "Close" }));
    expect(onOpenChange).toHaveBeenCalledWith(false);
    expect(screen.getByText("2 selected")).toBeInTheDocument();
  });
});
