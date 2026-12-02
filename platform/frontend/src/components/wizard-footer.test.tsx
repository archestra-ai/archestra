import { fireEvent, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { useState } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { WizardFooter } from "./wizard-footer";

/**
 * A page of two steps. The bar's Next stays the same button on both; step 2
 * shows a checkbox where the pointer may find itself after the step change.
 */
function TwoSteps() {
  const [step, setStep] = useState(1);
  const [checked, setChecked] = useState(false);
  const [cancelled, setCancelled] = useState(false);
  return (
    <div>
      <p>Step {step}</p>
      {cancelled && <p>Cancelled</p>}
      {step > 1 && (
        <label>
          <input
            type="checkbox"
            checked={checked}
            onChange={(event) => setChecked(event.target.checked)}
          />
          Send a copy
        </label>
      )}
      <WizardFooter>
        <button type="button" onClick={() => setCancelled(true)}>
          Cancel
        </button>
        <button type="button" onClick={() => setStep((value) => value + 1)}>
          Next
        </button>
      </WizardFooter>
    </div>
  );
}

/** The pointer is on the button: its click reports a spot inside it. */
function placeUnderPointer(button: HTMLElement) {
  vi.spyOn(button, "getBoundingClientRect").mockReturnValue(
    new DOMRect(850, 380, 100, 40),
  );
  return { clientX: 900, clientY: 400 };
}

describe("WizardFooter", () => {
  // A gesture ends at the next separate press, on any page: without one, a
  // test would start inside the gesture the test before it left open.
  afterEach(() => {
    fireEvent.mouseDown(document.body);
  });

  it("ignores the second click of a double click that lands on something else", () => {
    render(<TwoSteps />);
    const pointer = placeUnderPointer(
      screen.getByRole("button", { name: "Next" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Next" }), {
      ...pointer,
      detail: 1,
    });
    const copy = screen.getByRole("checkbox", { name: "Send a copy" });

    // Counted as a repeat by the browser.
    fireEvent.click(copy, { ...pointer, detail: 2 });
    fireEvent.click(screen.getByRole("button", { name: "Cancel" }), {
      ...pointer,
      detail: 3,
    });
    expect(copy).not.toBeChecked();
    expect(screen.queryByText("Cancelled")).toBeNull();

    // A click of its own, later and elsewhere, acts.
    fireEvent.click(copy, { clientX: 300, clientY: 200, detail: 1 });
    expect(copy).toBeChecked();
  });

  it("ignores a click with no click count that follows at the very spot", () => {
    render(<TwoSteps />);
    const pointer = placeUnderPointer(
      screen.getByRole("button", { name: "Next" }),
    );
    fireEvent.click(screen.getByRole("button", { name: "Next" }), {
      ...pointer,
      detail: 1,
    });
    const copy = screen.getByRole("checkbox", { name: "Send a copy" });

    fireEvent.click(copy, { ...pointer, detail: 1 });
    expect(copy).not.toBeChecked();
  });

  it("lets a repeat click on the same button act, so Next twice goes two steps on", () => {
    render(<TwoSteps />);
    const next = screen.getByRole("button", { name: "Next" });
    const pointer = placeUnderPointer(next);

    fireEvent.click(next, { ...pointer, detail: 1 });
    fireEvent.click(next, { ...pointer, detail: 2 });
    expect(screen.getByText("Step 3")).toBeVisible();
  });

  it("does not hold back the next click after one that reports no position", async () => {
    // A click made by a script or an assistive tool reports the window's
    // corner, not a spot on the button: the click after it is not a repeat,
    // however soon it comes and wherever it reports.
    const user = userEvent.setup();
    render(<TwoSteps />);

    await user.click(screen.getByRole("button", { name: "Next" }));
    const copy = screen.getByRole("checkbox", { name: "Send a copy" });
    await user.click(copy);
    expect(copy).toBeChecked();
    await user.click(screen.getByRole("button", { name: "Cancel" }));
    expect(screen.getByText("Cancelled")).toBeVisible();
  });

  it("leaves a click from the keyboard alone", () => {
    render(<TwoSteps />);
    // `detail` 0: Enter or Space on the button.
    fireEvent.click(screen.getByRole("button", { name: "Next" }), {
      detail: 0,
    });
    const copy = screen.getByRole("checkbox", { name: "Send a copy" });
    fireEvent.click(copy, { detail: 0 });
    expect(copy).toBeChecked();
  });
});
