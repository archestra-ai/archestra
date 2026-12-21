import { act, render, screen } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { describe, expect, it } from "vitest";
import { Field, Input } from "./field";
import { HelpTip } from "./help-tip";

describe("HelpTip", () => {
  it("opens on keyboard focus but not when a script focuses it", async () => {
    const user = userEvent.setup();
    render(
      <>
        <input aria-label="Before" />
        <HelpTip topic="Weight">Share of traffic among members.</HelpTip>
      </>,
    );
    const button = screen.getByRole("button", { name: "About Weight" });
    act(() => button.focus());
    expect(screen.queryByRole("tooltip")).not.toBeInTheDocument();
    act(() => button.blur());
    screen.getByRole("textbox", { name: "Before" }).focus();
    await user.tab();
    expect(await screen.findByRole("tooltip")).toHaveTextContent(
      "Share of traffic among members.",
    );
  });

  it("sits beside a Field's label without joining its name", () => {
    render(
      <Field label="Timeout" help="How long to wait for the first token.">
        <Input />
      </Field>,
    );
    expect(
      screen.getByRole("textbox", { name: "Timeout" }),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: "About Timeout" }),
    ).toBeInTheDocument();
  });
});
