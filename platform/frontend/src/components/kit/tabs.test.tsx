import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type * as React from "react";
import { useState } from "react";
import { describe, expect, it, vi } from "vitest";
import { TabPanel, Tabs } from "./tabs";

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

describe("Tabs", () => {
  it("switches panels without links", async () => {
    const user = userEvent.setup();
    function Example() {
      const [value, setValue] = useState("overview");
      return (
        <Tabs
          aria-label="Agent"
          value={value}
          onValueChange={setValue}
          items={[
            { value: "overview", label: "Overview" },
            { value: "runs", label: "Runs", count: 12 },
          ]}
        >
          <TabPanel value="overview">Settings here</TabPanel>
          <TabPanel value="runs">Run list</TabPanel>
        </Tabs>
      );
    }
    render(<Example />);
    expect(screen.getByRole("tabpanel")).toHaveTextContent("Settings here");
    await user.click(screen.getByRole("tab", { name: "Runs 12" }));
    expect(screen.getByRole("tabpanel")).toHaveTextContent("Run list");
  });

  it("renders links that mark the current page", () => {
    render(
      <Tabs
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
