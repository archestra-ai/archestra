import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Switch } from "./switch";

describe("Switch", () => {
  it("flips from its inline label", () => {
    render(<Switch label="Primary key" />);
    const control = screen.getByRole("switch", { name: "Primary key" });
    expect(control.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(screen.getByText("Primary key"));
    expect(control.getAttribute("aria-checked")).toBe("true");
  });
});
