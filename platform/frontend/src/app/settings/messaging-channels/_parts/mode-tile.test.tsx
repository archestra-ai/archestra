import { render, screen } from "@testing-library/react";
import { Globe } from "lucide-react";
import { describe, expect, it } from "vitest";
import { ModeTile } from "./mode-tile";

describe("ModeTile", () => {
  it("exposes selection state via aria-pressed", () => {
    const { rerender } = render(
      <ModeTile
        selected={false}
        onSelect={() => {}}
        icon={Globe}
        title="Webhook"
        description="Requires a public URL"
      />,
    );
    expect(screen.getByRole("button")).toHaveAttribute("aria-pressed", "false");

    rerender(
      <ModeTile
        selected
        onSelect={() => {}}
        icon={Globe}
        title="Webhook"
        description="Requires a public URL"
      />,
    );
    expect(screen.getByRole("button")).toHaveAttribute("aria-pressed", "true");
  });
});
