import { render, screen } from "@testing-library/react";
import { Plus } from "lucide-react";
import { describe, expect, it } from "vitest";
import { Button } from "./button";

describe("Button", () => {
  it("wraps bare label text alongside icons in a button-label span for text-box trimming", () => {
    render(
      <Button size="sm">
        <Plus />
        Invite user
      </Button>,
    );

    const button = screen.getByRole("button", { name: "Invite user" });
    const label = button.querySelector('[data-slot="button-label"]');
    expect(label).not.toBeNull();
    expect(label).toHaveTextContent(/^Invite user$/);
  });

  it("coalesces adjacent string and number children into a single label span", () => {
    const count = 3;
    render(<Button>Delete ({count})</Button>);

    const button = screen.getByRole("button", { name: "Delete (3)" });
    const labels = button.querySelectorAll('[data-slot="button-label"]');
    expect(labels).toHaveLength(1);
    expect(labels[0]).toHaveTextContent(/^Delete \(3\)$/);
  });

  it("leaves icon-only buttons free of extra label wrappers", () => {
    render(
      <Button size="icon-sm" aria-label="Add item">
        <Plus />
      </Button>,
    );

    const button = screen.getByRole("button", { name: "Add item" });
    expect(button.querySelector('[data-slot="button-label"]')).toBeNull();
  });

  it("preserves asChild link semantics while wrapping bare label text", () => {
    render(
      <Button asChild size="sm">
        <a href="/settings/roles/new">
          <Plus />
          Create custom role
        </a>
      </Button>,
    );

    const link = screen.getByRole("link", { name: "Create custom role" });
    expect(link).toHaveAttribute("data-slot", "button");
    expect(link.querySelector('[data-slot="button-label"]')).toHaveTextContent(
      /^Create custom role$/,
    );
  });
});
