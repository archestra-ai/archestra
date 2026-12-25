import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { EditCard, FactCard } from "./card";

describe("FactCard", () => {
  it("shows the facts and opens the editor from Edit", async () => {
    const onEdit = vi.fn();
    render(<FactCard onEdit={onEdit}>Unlimited budget</FactCard>);
    expect(screen.getByText("Unlimited budget")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Edit" }));
    expect(onEdit).toHaveBeenCalledOnce();
  });
});

describe("EditCard", () => {
  it("returns to the facts from Cancel", async () => {
    const onCancel = vi.fn();
    render(
      <EditCard onCancel={onCancel}>
        <input aria-label="Spend cap" />
      </EditCard>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    expect(onCancel).toHaveBeenCalledOnce();
  });
});
