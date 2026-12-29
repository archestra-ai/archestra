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

describe("Chip status tones", () => {
  it("says a status in words, with a dot or a hollow ring", () => {
    const { container } = render(
      <>
        <Chip tone="success" dot>
          Active
        </Chip>
        <Chip tone="neutral" dot="hollow">
          Off
        </Chip>
      </>,
    );
    expect(
      screen.getByText("Active").closest("[data-slot=chip]"),
    ).toHaveAttribute("data-tone", "success");
    const dots = container.querySelectorAll("[data-slot=chip-dot]");
    expect(dots).toHaveLength(2);
    expect(dots[0]).toHaveAttribute("aria-hidden");
  });
});
