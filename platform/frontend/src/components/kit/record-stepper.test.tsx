import { fireEvent, render, screen } from "@testing-library/react";
import { describe, expect, it, vi } from "vitest";
import { RecordStepper } from "./record-stepper";

vi.mock("@/lib/navigation", () => ({ useRouter: () => ({ push: vi.fn() }) }));

describe("RecordStepper", () => {
  it("shows the place in the list and steps with J and K", () => {
    const onNavigate = vi.fn();
    render(
      <>
        <input aria-label="Name" />
        <RecordStepper
          position={2}
          total={7}
          previousHref="/keys/1"
          nextHref="/keys/3"
          onNavigate={onNavigate}
        />
      </>,
    );
    expect(screen.getByText("/ 7", { exact: false })).toBeInTheDocument();
    fireEvent.keyDown(document.body, { key: "j" });
    fireEvent.keyDown(document.body, { key: "k" });
    expect(onNavigate.mock.calls).toEqual([["/keys/3"], ["/keys/1"]]);
  });

  it("leaves J and K to a text field, and disables the arrow at the end", () => {
    const onNavigate = vi.fn();
    render(
      <>
        <input aria-label="Name" />
        <RecordStepper
          position={7}
          total={7}
          previousHref="/keys/6"
          onNavigate={onNavigate}
        />
      </>,
    );
    fireEvent.keyDown(screen.getByLabelText("Name"), { key: "k" });
    fireEvent.keyDown(document.body, { key: "j" });
    expect(onNavigate).not.toHaveBeenCalled();
    expect(screen.getByRole("button", { name: "Next" })).toHaveAttribute(
      "aria-disabled",
      "true",
    );
  });
});
