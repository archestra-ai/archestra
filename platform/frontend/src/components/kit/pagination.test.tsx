import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Pagination } from "./pagination";

describe("Pagination", () => {
  it("shows nothing while every row fits on the smallest page", () => {
    const { container } = render(
      <Pagination
        total={8}
        pageIndex={0}
        pageSize={10}
        onChange={() => {}}
        noun="keys"
      />,
    );
    expect(container).toBeEmptyDOMElement();
  });

  it("steps pages and keeps the page size", async () => {
    const user = userEvent.setup();
    const onChange = vi.fn();
    render(
      <Pagination
        total={45}
        pageIndex={1}
        pageSize={20}
        onChange={onChange}
        noun="keys"
      />,
    );
    expect(screen.getByText("45 keys")).toBeInTheDocument();
    expect(screen.getByText("Page 2 of 3")).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: "Go to next page" }));
    expect(onChange).toHaveBeenLastCalledWith({ pageIndex: 2, pageSize: 20 });
    await user.click(screen.getByRole("button", { name: "Go to first page" }));
    expect(onChange).toHaveBeenLastCalledWith({ pageIndex: 0, pageSize: 20 });
    expect(
      screen.getByRole("button", { name: "Go to last page" }),
    ).toBeEnabled();
  });

  it("hides rows per page on a narrow card and keeps the arrows", () => {
    render(
      <Pagination
        total={45}
        pageIndex={2}
        pageSize={20}
        onChange={() => {}}
        noun="keys"
      />,
    );
    const rows = screen.getByText("Rows per page").parentElement;
    expect(rows).toHaveClass("hidden", "@xl:flex");
    expect(
      screen.getByRole("button", { name: "Go to next page" }),
    ).toBeDisabled();
  });
});
