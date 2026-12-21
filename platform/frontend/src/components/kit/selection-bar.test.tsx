import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { SelectionAction, SelectionBar } from "./selection-bar";

describe("SelectionBar", () => {
  it("renders nothing with nothing selected", () => {
    const { container } = render(<SelectionBar count={0} onClear={() => {}} />);
    expect(container).toBeEmptyDOMElement();
  });

  it("counts, clears, offers every matching row and acts", async () => {
    const user = userEvent.setup();
    const onClear = vi.fn();
    const onSelectAll = vi.fn();
    const onDelete = vi.fn();
    render(
      <SelectionBar
        count={20}
        onClear={onClear}
        selectAllMatching={{
          total: 240,
          active: false,
          pageFullySelected: true,
          onSelectAll,
        }}
      >
        <SelectionAction destructive onClick={onDelete}>
          Delete
        </SelectionAction>
      </SelectionBar>,
    );
    expect(screen.getByRole("status")).toHaveTextContent("20 selected");
    await user.click(screen.getByRole("button", { name: "Select all 240" }));
    expect(onSelectAll).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: "Clear" }));
    expect(onClear).toHaveBeenCalledOnce();
    await user.click(screen.getByRole("button", { name: "Delete" }));
    expect(onDelete).toHaveBeenCalledOnce();
  });

  it("reads all matching once taken", () => {
    render(
      <SelectionBar
        count={20}
        onClear={() => {}}
        selectAllMatching={{
          total: 240,
          active: true,
          pageFullySelected: true,
          onSelectAll: () => {},
        }}
      />,
    );
    expect(screen.getByRole("status")).toHaveTextContent("All 240 selected");
    expect(
      screen.queryByRole("button", { name: /Select all/ }),
    ).not.toBeInTheDocument();
  });
});
