import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { DisclosureCard } from "./disclosure";

describe("DisclosureCard", () => {
  it("folds to its header and shows the summary only while folded", async () => {
    const user = userEvent.setup();
    render(
      <DisclosureCard
        title="First"
        summary="3 members"
        actions={<button type="button">Remove order</button>}
      >
        <p>Members here</p>
      </DisclosureCard>,
    );
    const toggle = screen.getByRole("button", { name: /First/ });
    expect(toggle).toHaveAttribute("aria-expanded", "true");
    expect(screen.getByText("Members here")).toBeInTheDocument();
    await user.click(toggle);
    expect(toggle).toHaveAttribute("aria-expanded", "false");
    expect(screen.queryByText("Members here")).not.toBeInTheDocument();
    expect(screen.getByText("3 members")).toBeInTheDocument();
    // Actions sit outside the fold button.
    expect(
      screen.getByRole("button", { name: "Remove order" }),
    ).toBeInTheDocument();
  });
});
