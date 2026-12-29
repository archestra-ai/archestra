import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { RowList, RowListAdd, RowListItem } from "./row-list";

describe("RowList", () => {
  it("shows its rows and removes one from its ×", async () => {
    const onRemove = vi.fn();
    render(
      <RowList empty="Nobody has access yet.">
        <RowListItem title="Ann" />
        <RowListItem
          title="Platform team"
          trailing="Can use"
          onRemove={onRemove}
          removeLabel="Remove access for Platform team"
        />
      </RowList>,
    );
    expect(screen.getByText("Ann")).toBeInTheDocument();
    expect(screen.getByText("Can use")).toBeInTheDocument();
    expect(
      screen.queryByText("Nobody has access yet."),
    ).not.toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: "Remove access for Platform team" }),
    );
    expect(onRemove).toHaveBeenCalledOnce();
  });

  it("shows the empty text and the add row when there are no rows", async () => {
    const onAdd = vi.fn();
    render(
      <RowList
        empty="Nobody has access yet."
        add={<RowListAdd onClick={onAdd}>Add access</RowListAdd>}
      >
        {[]}
      </RowList>,
    );
    expect(screen.getByText("Nobody has access yet.")).toBeInTheDocument();
    await userEvent.click(screen.getByRole("button", { name: "Add access" }));
    expect(onAdd).toHaveBeenCalledOnce();
  });

  it("opens a row's details from its chevron", async () => {
    render(
      <RowList>
        <RowListItem
          title="fast-pool"
          details="Serves gpt-5"
          detailsLabel="fast-pool"
        />
      </RowList>,
    );
    expect(screen.queryByText("Serves gpt-5")).not.toBeInTheDocument();
    await userEvent.click(
      screen.getByRole("button", { name: "Show fast-pool details" }),
    );
    expect(screen.getByText("Serves gpt-5")).toBeInTheDocument();
  });
});

describe("RowList controls on a new row", () => {
  function Rows({ names }: { names: string[] }) {
    return (
      <RowList add={<RowListAdd>Add access</RowListAdd>}>
        {names.map((name) => (
          <RowListItem key={name} title={name} data-testid={`row-${name}`} />
        ))}
      </RowList>
    );
  }

  it("keeps rows that arrive with the data quiet", () => {
    const { rerender } = render(<Rows names={[]} />);
    rerender(<Rows names={["Ann"]} />);
    expect(screen.getByTestId("row-Ann")).not.toHaveAttribute("data-revealed");
  });

  it("shows a row's controls at once when the person just added it", async () => {
    const { rerender } = render(<Rows names={["Ann"]} />);
    await userEvent.click(screen.getByRole("button", { name: "Add access" }));
    rerender(<Rows names={["Ann", "Ben"]} />);
    expect(screen.getByTestId("row-Ben")).toHaveAttribute("data-revealed");
    expect(screen.getByTestId("row-Ann")).not.toHaveAttribute("data-revealed");
  });
});

describe("RowList drag and drop parts", () => {
  it("puts a handle before the row and rings a drop target", () => {
    render(
      <RowList highlighted>
        <RowListItem
          title="gpt-5"
          handle={<button type="button" aria-label="Move gpt-5" />}
        />
      </RowList>,
    );
    expect(
      screen.getByRole("button", { name: "Move gpt-5" }),
    ).toBeInTheDocument();
    expect(
      screen.getByText("gpt-5").closest("[data-slot=row-list]"),
    ).toHaveAttribute("data-highlighted");
  });

  it("makes a row with href one link to its page, keeping its controls apart", async () => {
    const onClick = vi.fn();
    render(
      <RowList>
        <RowListItem
          href="/settings/auth"
          title="Auth"
          description="Sessions and tokens"
          trailing={
            <button type="button" onClick={onClick}>
              Copy
            </button>
          }
        />
      </RowList>,
    );
    expect(screen.getByRole("link", { name: "Auth" })).toHaveAttribute(
      "href",
      "/settings/auth",
    );
    await userEvent.click(screen.getByRole("button", { name: "Copy" }));
    expect(onClick).toHaveBeenCalled();
  });
});
