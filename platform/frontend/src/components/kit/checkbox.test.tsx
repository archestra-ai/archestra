import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Checkbox } from "./checkbox";

describe("Checkbox", () => {
  it("toggles from its inline label", () => {
    render(<Checkbox label="Remember me" />);
    const box = screen.getByRole("checkbox", { name: "Remember me" });
    expect(box.getAttribute("aria-checked")).toBe("false");
    fireEvent.click(screen.getByText("Remember me"));
    expect(box.getAttribute("aria-checked")).toBe("true");
  });
});
