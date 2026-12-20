import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Chip } from "./chip";

describe("Chip", () => {
  it("shows a fact without any button", () => {
    render(<Chip>Never used</Chip>);
    expect(screen.getByText("Never used")).toBeInTheDocument();
    expect(screen.queryByRole("button")).not.toBeInTheDocument();
  });

  it("opens from its body and removes from its ×", async () => {
    const onOpen = vi.fn();
    const onRemove = vi.fn();
    render(
      <Chip
        size="md"
        onClick={onOpen}
        remove={{ label: "Remove Type filter", onClick: onRemove }}
      >
        Type
      </Chip>,
    );
    await userEvent.click(screen.getByRole("button", { name: "Type" }));
    expect(onOpen).toHaveBeenCalledOnce();
    await userEvent.click(
      screen.getByRole("button", { name: "Remove Type filter" }),
    );
    expect(onRemove).toHaveBeenCalledOnce();
  });
});
