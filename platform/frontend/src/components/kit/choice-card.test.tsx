import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import type * as React from "react";
import { describe, expect, it, vi } from "vitest";
import { ChoiceCard, ChoiceCards, ChoiceGrid } from "./choice-card";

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

describe("ChoiceCard", () => {
  it("is a button, or a link with href", async () => {
    const onClick = vi.fn();
    render(
      <ChoiceGrid>
        <ChoiceCard
          title="Git repository"
          description="Import and sync"
          onClick={onClick}
        />
        <ChoiceCard title="Blank template" href="/next/skills/new?blank" />
      </ChoiceGrid>,
    );
    await userEvent.click(
      screen.getByRole("button", { name: /Git repository/ }),
    );
    expect(onClick).toHaveBeenCalledOnce();
    expect(
      screen.getByRole("link", { name: /Blank template/ }),
    ).toHaveAttribute("href", "/next/skills/new?blank");
  });
});

describe("ChoiceCards", () => {
  it("picks one card as a radio", async () => {
    const onValueChange = vi.fn();
    render(
      <ChoiceCards
        aria-label="Tool access"
        value="all"
        onValueChange={onValueChange}
        options={[
          {
            value: "all",
            title: "All",
            description: "Every tool you can reach",
          },
          {
            value: "manual",
            title: "Manual",
            description: "Only the tools added here",
          },
        ]}
      />,
    );
    expect(screen.getByRole("radio", { name: /All/ })).toBeChecked();
    await userEvent.click(screen.getByRole("radio", { name: /Manual/ }));
    expect(onValueChange).toHaveBeenCalledWith("manual");
  });

  it("with multiple, turns each card on and off as a checkbox", async () => {
    const onValueChange = vi.fn();
    render(
      <ChoiceCards
        multiple
        aria-label="APIs"
        value={["mcp"]}
        onValueChange={onValueChange}
        options={[
          { value: "mcp", title: "MCP Gateway" },
          { value: "llm", title: "LLM Proxy" },
        ]}
      />,
    );
    expect(screen.getByRole("checkbox", { name: /MCP Gateway/ })).toBeChecked();
    await userEvent.click(screen.getByRole("checkbox", { name: /LLM Proxy/ }));
    expect(onValueChange).toHaveBeenLastCalledWith(["mcp", "llm"]);
    await userEvent.click(
      screen.getByRole("checkbox", { name: /MCP Gateway/ }),
    );
    expect(onValueChange).toHaveBeenLastCalledWith([]);
  });
});
