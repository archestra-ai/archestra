import { fireEvent, render, screen } from "@testing-library/react";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { FilterBar, FilterSingleChoice } from "./filter-bar";

const TYPES = [
  { value: "all", label: "All types" },
  { value: "passthrough", label: "Passthrough keys" },
];

function Harness({ ownerVisible }: { ownerVisible: boolean }) {
  const [type, setType] = useState("all");
  return (
    <FilterBar
      search={{ value: "", onChange: () => {}, placeholder: "Search" }}
      categories={[
        {
          id: "type",
          label: "Type",
          summary: TYPES.find((option) => option.value === type)?.label ?? "",
          active: type !== "all",
          onClear: () => setType("all"),
          panel: (
            <FilterSingleChoice
              options={TYPES}
              value={type}
              onChange={setType}
            />
          ),
        },
        {
          id: "owner",
          label: "Owner",
          summary: "Anyone",
          active: false,
          visible: ownerVisible,
          onClear: () => {},
          panel: null,
        },
      ]}
    />
  );
}

function openMenu() {
  fireEvent.click(screen.getByRole("button", { name: "Filter" }));
}

describe("FilterBar", () => {
  it("shows a picked option as a chip whose × clears it", () => {
    render(<Harness ownerVisible />);
    expect(
      screen.queryByRole("button", { name: "Remove Type filter" }),
    ).toBeNull();

    openMenu();
    fireEvent.click(screen.getByRole("menuitem", { name: /Type/ }));
    fireEvent.click(
      screen.getByRole("menuitemradio", { name: "Passthrough keys" }),
    );

    const remove = screen.getByRole("button", { name: "Remove Type filter" });
    expect(screen.getByText("Passthrough keys")).toBeTruthy();

    fireEvent.click(remove);
    expect(
      screen.queryByRole("button", { name: "Remove Type filter" }),
    ).toBeNull();
  });

  it("leaves a filter out of the menu while it is not visible", () => {
    const { rerender } = render(<Harness ownerVisible={false} />);
    openMenu();
    expect(screen.queryByRole("menuitem", { name: /Owner/ })).toBeNull();
    expect(screen.getByRole("menuitem", { name: /Type/ })).toBeTruthy();

    rerender(<Harness ownerVisible />);
    expect(screen.getByRole("menuitem", { name: /Owner/ })).toBeTruthy();
  });

  it("leads with the Filter button when the list has no search", () => {
    render(
      <FilterBar
        categories={[
          {
            id: "status",
            label: "Status",
            summary: "All statuses",
            active: false,
            onClear: () => {},
            panel: null,
          },
        ]}
      />,
    );
    expect(screen.queryByRole("searchbox")).toBeNull();
    expect(screen.queryByRole("textbox")).toBeNull();
    expect(screen.getByRole("button", { name: "Filter" })).toBeTruthy();
  });
});
