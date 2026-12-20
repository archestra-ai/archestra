import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Bot, Plus } from "lucide-react";
import type * as React from "react";
import { describe, expect, it, vi } from "vitest";
import { NavLabel, NavList, NavProvider, NavRow } from "./nav";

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

describe("NavRow", () => {
  it("marks the current row and shows Beta as plain text", () => {
    render(
      <NavList>
        <NavRow icon={Bot} label="Agents" href="/agents" active />
        <NavRow icon={Bot} label="Guardrails" href="/openappa" note="Beta" />
      </NavList>,
    );
    expect(screen.getByRole("link", { name: "Agents" })).toHaveAttribute(
      "aria-current",
      "page",
    );
    expect(
      screen.getByRole("link", { name: /Guardrails/ }),
    ).not.toHaveAttribute("aria-current");
    expect(screen.getByText("Beta")).toBeInTheDocument();
  });

  it("marks the current area without the page's fill", () => {
    render(
      <NavList>
        <NavRow
          icon={Bot}
          label="Studio"
          href="/agents"
          variant="area"
          current="true"
          active
        />
        <NavRow icon={Bot} label="Agents" href="/agents" active />
      </NavList>,
    );
    const area = screen.getByRole("link", { name: "Studio" });
    expect(area).toHaveAttribute("aria-current", "true");
    expect(area).toHaveAttribute("data-variant", "area");
    expect(screen.getByRole("link", { name: "Agents" })).toHaveAttribute(
      "data-variant",
      "page",
    );
  });

  it("runs onNavigate after a click, unless the row keeps the sheet open", async () => {
    const user = userEvent.setup();
    const onNavigate = vi.fn();
    render(
      <NavProvider collapsed={false} onNavigate={onNavigate}>
        <NavList>
          <NavRow icon={Plus} label="New chat" href="/chat" />
          <NavRow icon={Bot} label="Studio" href="/agents" keepOpen />
        </NavList>
      </NavProvider>,
    );
    await user.click(screen.getByRole("link", { name: "Studio" }));
    expect(onNavigate).not.toHaveBeenCalled();
    await user.click(screen.getByRole("link", { name: "New chat" }));
    expect(onNavigate).toHaveBeenCalledTimes(1);
  });

  it("is a button when it has no link", async () => {
    const user = userEvent.setup();
    const onClick = vi.fn();
    render(
      <NavList>
        <NavRow icon={Bot} label="Search chats" onClick={onClick} />
      </NavList>,
    );
    await user.click(screen.getByRole("button", { name: "Search chats" }));
    expect(onClick).toHaveBeenCalled();
  });

  it("labels a group with a heading", () => {
    render(<NavLabel>MCP</NavLabel>);
    expect(screen.getByRole("heading", { name: "MCP" })).toBeInTheDocument();
  });
});
