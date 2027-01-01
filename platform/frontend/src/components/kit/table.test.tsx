import { render, screen, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import {
  Table,
  TableBody,
  TableCard,
  TableEmpty,
  TableHeader,
  TableRowName,
  TableRowNote,
  TableRowSelect,
  TableSelectAll,
  Td,
  Th,
  Tr,
} from "./table";

describe("Table", () => {
  it("sorts from a heading and marks the sorted column", async () => {
    const user = userEvent.setup();
    const onSort = vi.fn();
    render(
      <TableCard>
        <Table>
          <TableHeader>
            <Th sort={{ direction: "asc", onSort }}>Name</Th>
            <Th className="hidden @lg:table-cell">Uses</Th>
          </TableHeader>
          <TableBody>
            <Tr>
              <Td>Alpha</Td>
              <Td className="hidden @lg:table-cell">3</Td>
            </Tr>
          </TableBody>
        </Table>
      </TableCard>,
    );
    const name = screen.getByRole("columnheader", { name: /Name/ });
    expect(name).toHaveAttribute("aria-sort", "ascending");
    await user.click(within(name).getByRole("button"));
    expect(onSort).toHaveBeenCalledWith("desc");
    // Columns that drop as the card narrows carry the same class on both.
    expect(screen.getByRole("columnheader", { name: "Uses" })).toHaveClass(
      "@lg:table-cell",
    );
    expect(screen.getByRole("cell", { name: "3" })).toHaveClass(
      "@lg:table-cell",
    );
  });

  it("selects rows and all rows from their boxes", async () => {
    const user = userEvent.setup();
    const onRow = vi.fn();
    const onAll = vi.fn();
    render(
      <>
        <TableSelectAll
          checked={false}
          anySelected={false}
          onCheckedChange={onAll}
        />
        <TableRowSelect
          icon={<span />}
          label="Select Alpha"
          checked={false}
          anySelected={false}
          onCheckedChange={onRow}
        />
        <TableRowSelect
          icon={<span />}
          label="Select Beta"
          checked={false}
          anySelected={false}
          disabledReason="Built in"
        />
      </>,
    );
    await user.click(screen.getByRole("checkbox", { name: "Select Alpha" }));
    expect(onRow).toHaveBeenCalledWith(true);
    await user.click(screen.getByRole("checkbox", { name: "Select all" }));
    expect(onAll).toHaveBeenCalledWith(true);
    // A row that can't be selected has no box.
    expect(
      screen.queryByRole("checkbox", { name: "Select Beta" }),
    ).not.toBeInTheDocument();
  });

  it("selects all from a sortable heading without sorting it", async () => {
    const user = userEvent.setup();
    const onSort = vi.fn();
    const onAll = vi.fn();
    render(
      <TableCard>
        <Table>
          <TableHeader>
            <Th
              sort={{ direction: null, onSort }}
              leading={
                <TableSelectAll
                  checked={false}
                  anySelected={false}
                  onCheckedChange={onAll}
                />
              }
            >
              Name
            </Th>
          </TableHeader>
        </Table>
      </TableCard>,
    );
    await user.click(screen.getByRole("checkbox", { name: "Select all" }));
    expect(onAll).toHaveBeenCalledWith(true);
    expect(onSort).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /Name/ }));
    expect(onSort).toHaveBeenCalledWith("asc");
  });

  it("offers the way back when a filter matches nothing", () => {
    render(
      <TableEmpty
        title="No skills match"
        description="Try another search."
        action={<button type="button">Clear filters</button>}
      />,
    );
    expect(screen.getByText("No skills match")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Clear filters" }),
    ).toBeInTheDocument();
  });
});

describe("TableRowName", () => {
  it("links to the record only when it has somewhere to go", () => {
    render(
      <>
        <TableRowName href="/servers/docs">Docs</TableRowName>
        <TableRowName>Laptop server</TableRowName>
        <TableRowNote tone="danger">Couldn't install</TableRowNote>
      </>,
    );
    expect(screen.getByRole("link", { name: "Docs" })).toHaveAttribute(
      "href",
      "/servers/docs",
    );
    expect(screen.getByText("Laptop server").closest("a")).toBeNull();
    expect(screen.getByText("Couldn't install")).toHaveClass("text-danger");
  });
});
