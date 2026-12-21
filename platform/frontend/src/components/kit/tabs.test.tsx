import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type * as React from "react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { PageTabs } from "./tabs";

vi.mock("@/components/link", () => ({
  default: ({
    href,
    children,
    ...props
  }: React.ComponentProps<"a"> & { href: string }) => (
    <a href={href} {...props}>
      {children}
    </a>
  ),
}));

describe("PageTabs", () => {
  it("presses the current button and calls back on another", async () => {
    const user = userEvent.setup();
    function Example() {
      const [value, setValue] = useState("overview");
      return (
        <>
          <PageTabs
            aria-label="Agent"
            value={value}
            onValueChange={setValue}
            items={[
              { value: "overview", label: "Overview" },
              { value: "runs", label: "Runs", count: 12 },
            ]}
          />
          <p>{value}</p>
        </>
      );
    }
    render(<Example />);
    expect(screen.getByRole("button", { name: "Overview" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
    await user.click(screen.getByRole("button", { name: "Runs 12" }));
    expect(screen.getByText("runs")).toBeInTheDocument();
    expect(screen.getByRole("button", { name: "Runs 12" })).toHaveAttribute(
      "aria-pressed",
      "true",
    );
  });

  it("renders links that mark the current page", () => {
    render(
      <PageTabs
        aria-label="Skill"
        value="usage"
        items={[
          { value: "overview", label: "Overview", href: "/next/skills/1" },
          { value: "usage", label: "Usage", href: "/next/skills/1?tab=usage" },
        ]}
      />,
    );
    expect(
      screen.getByRole("navigation", { name: "Skill" }),
    ).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Usage" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(screen.getByRole("link", { name: "Overview" })).not.toHaveAttribute(
      "aria-current",
    );
  });
});
