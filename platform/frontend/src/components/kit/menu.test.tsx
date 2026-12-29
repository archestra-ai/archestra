import { render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it, vi } from "vitest";
import { Button } from "./button";
import { Menu, MenuContent, MenuItem, MenuTrigger } from "./menu";

describe("Menu", () => {
  it("opens from its trigger and fires the chosen item", async () => {
    const user = userEvent.setup();
    const onDelete = vi.fn();
    render(
      <Menu>
        <MenuTrigger asChild>
          <Button aria-label="More actions">…</Button>
        </MenuTrigger>
        <MenuContent>
          <MenuItem asChild description="Opens the old page">
            <a href="/old">Open</a>
          </MenuItem>
          <MenuItem destructive onSelect={onDelete}>
            Delete
          </MenuItem>
        </MenuContent>
      </Menu>,
    );
    await user.click(screen.getByRole("button", { name: "More actions" }));
    const link = screen.getByRole("menuitem", { name: /Open/ });
    expect(link.tagName).toBe("A");
    expect(link).toHaveTextContent("Opens the old page");
    await user.click(screen.getByRole("menuitem", { name: "Delete" }));
    expect(onDelete).toHaveBeenCalledTimes(1);
    expect(screen.queryByRole("menu")).not.toBeInTheDocument();
  });

  it("keeps a refused item reachable, says why, and does nothing", async () => {
    const user = userEvent.setup();
    const onDelete = vi.fn();
    render(
      <Menu>
        <MenuTrigger asChild>
          <Button aria-label="More actions">…</Button>
        </MenuTrigger>
        <MenuContent>
          <MenuItem
            destructive
            reason="Built-in gateways can't be deleted"
            onSelect={onDelete}
          >
            Delete
          </MenuItem>
        </MenuContent>
      </Menu>,
    );
    await user.click(screen.getByRole("button", { name: "More actions" }));
    const item = screen.getByRole("menuitem", { name: /Delete/ });
    expect(item).toHaveAttribute("aria-disabled", "true");
    expect(item).toHaveTextContent("Built-in gateways can't be deleted");
    await user.click(item);
    expect(onDelete).not.toHaveBeenCalled();
    expect(screen.getByRole("menu")).toBeInTheDocument();
  });
});
