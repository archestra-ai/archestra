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

  it("leaves icon-only buttons free of extra label wrappers", () => {
    render(
      <Button size="icon-sm" aria-label="Add item">
        <Plus />
      </Button>,
    );

    const button = screen.getByRole("button", { name: "Add item" });
    expect(button.querySelector('[data-slot="button-label"]')).toBeNull();
  });
});
