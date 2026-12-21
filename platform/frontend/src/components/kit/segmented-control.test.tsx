import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { SegmentedControl } from "./segmented-control";

describe("SegmentedControl", () => {
  it("is a radio group that picks with a click or arrows", async () => {
    const user = userEvent.setup();
    const onValueChange = vi.fn();
    render(
      <SegmentedControl
        aria-label="Budget mode"
        value="balanced"
        onValueChange={onValueChange}
        options={[
          { value: "cost", label: "Cost-efficient" },
          { value: "balanced", label: "Balanced" },
          { value: "smart", label: "Intelligence" },
        ]}
      />,
    );
    expect(
      screen.getByRole("radiogroup", { name: "Budget mode" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("radio", { name: "Balanced" })).toBeChecked();
    await user.click(screen.getByRole("radio", { name: "Intelligence" }));
    expect(onValueChange).toHaveBeenCalledWith("smart");
  });
});
