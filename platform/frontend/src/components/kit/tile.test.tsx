import { render, screen } from "@testing-library/react";
import type * as React from "react";
import { describe, expect, it, vi } from "vitest";
import { Tile, TileGrid } from "./tile";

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

describe("Tile", () => {
  it("lays out a heading, a linked title, its line and one action", () => {
    render(
      <TileGrid title="Pinned">
        <Tile
          title="Support agent"
          href="/next/agents/1"
          description="Answers tickets"
          actions={<button type="button">Start run</button>}
          menu={<button type="button" aria-label="More actions" />}
        />
      </TileGrid>,
    );
    expect(screen.getByRole("heading", { name: "Pinned" })).toBeInTheDocument();
    expect(screen.getByRole("link", { name: "Support agent" })).toHaveAttribute(
      "href",
      "/next/agents/1",
    );
    expect(screen.getByText("Answers tickets")).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "Start run" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "More actions" }),
    ).toBeInTheDocument();
  });
});
