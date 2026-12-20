import { fireEvent, render, screen } from "@testing-library/react";
import { createRef } from "react";
import { describe, expect, it } from "vitest";
import { Field, Input, Textarea } from "./field";

describe("Field", () => {
  it("labels the control and describes it with the hint", () => {
    render(
      <Field label="Name" hint="Shown in the list.">
        <Input />
      </Field>,
    );

    const input = screen.getByRole("textbox", { name: "Name" });
    expect(input.getAttribute("aria-invalid")).toBeNull();
    const describedBy = input.getAttribute("aria-describedby") ?? "";
    expect(document.getElementById(describedBy)?.textContent).toBe(
      "Shown in the list.",
    );
  });

  it("marks the control invalid and points at the error", () => {
    render(
      <Field label="Notes" hint="Hint" error="Too long">
        <Textarea />
      </Field>,
    );

    const textarea = screen.getByRole("textbox", { name: "Notes" });
    expect(textarea.getAttribute("aria-invalid")).toBe("true");
    const ids = (textarea.getAttribute("aria-describedby") ?? "").split(" ");
    expect(ids.map((id) => document.getElementById(id)?.textContent)).toEqual([
      "Hint",
      "Too long",
    ]);
  });

  it("forwards the ref, as react-hook-form's register needs", () => {
    const ref = createRef<HTMLInputElement>();
    render(
      <Field label="Name">
        <Input ref={ref} name="name" />
      </Field>,
    );
    expect(ref.current?.name).toBe("name");
  });
});

describe("Input prefix and suffix", () => {
  it("keeps fixed text inside the field and wires the input to its Field", () => {
    render(
      <Field label="Budget" error="Too high">
        <Input prefix="$" suffix="/ day" inputMode="decimal" />
      </Field>,
    );
    const input = screen.getByRole("textbox", { name: "Budget" });
    expect(input).toHaveAttribute("aria-invalid", "true");
    const group = input.closest("[data-slot=input-group]");
    expect(group).toHaveTextContent("$");
    expect(group).toHaveTextContent("/ day");
  });
});

describe("Input secret", () => {
  it("masks the value, keeps password managers off and refuses copying", () => {
    render(
      <Field label="Client secret">
        <Input secret defaultValue="s3cr3t" />
      </Field>,
    );
    const input = screen.getByRole("textbox", { name: "Client secret" });
    expect(input).toHaveAttribute("type", "text");
    expect(input).toHaveClass("secret-masked");
    expect(input).toHaveAttribute("autocomplete", "off");
    expect(input).toHaveAttribute("data-1p-ignore");
    expect(fireEvent.copy(input)).toBe(false);
  });
});
