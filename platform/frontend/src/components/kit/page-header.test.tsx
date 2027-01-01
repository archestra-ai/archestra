import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { describe, expect, it } from "vitest";
import { PageBar, TitleInput } from "./page-header";

describe("PageBar", () => {
  it("puts the primary button last, after the other actions", () => {
    render(
      <PageBar
        title="Agents"
        primaryAction={<button type="button">New agent</button>}
        actions={<button type="button">Permissions</button>}
      />,
    );
    expect(
      screen.getAllByRole("button").map((button) => button.textContent),
    ).toEqual(["Permissions", "New agent"]);
  });
});

describe("TitleInput", () => {
  it("types after a fixed prefix that is part of its name", async () => {
    function Example() {
      const [value, setValue] = useState("");
      return (
        <TitleInput
          value={value}
          onChange={setValue}
          placeholder="support"
          prefix="auto:"
          mono
        />
      );
    }
    render(<Example />);
    const input = screen.getByRole("textbox", { name: "Name, after auto:" });
    await userEvent.type(input, "billing");
    expect(input).toHaveValue("billing");
  });

  it("reads the prefix as the name when nothing follows it", () => {
    const { rerender } = render(
      <TitleInput value="" onChange={() => {}} placeholder="" prefix="auto" />,
    );
    expect(screen.getByText("auto")).toHaveClass("text-strong");
    rerender(
      <TitleInput
        value=""
        onChange={() => {}}
        placeholder="support"
        prefix="auto:"
      />,
    );
    expect(screen.getByText("auto:")).toHaveClass("text-muted-foreground");
  });
});
