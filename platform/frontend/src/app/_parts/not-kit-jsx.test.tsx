import { render, screen } from "@testing-library/react";
import { describe, expect, it } from "vitest";
import { Td, Th } from "@/components/kit/table";
import {
  jsx,
  markClassName,
  OWN_BOX_CLASS,
  OWN_LOOK_CLASS,
} from "./not-kit-jsx";

describe("markClassName", () => {
  it.each([
    "font-mono",
    "text-xs",
    "text-[11px]",
    "text-sm/6",
    "border-b",
    "rounded-lg",
    "bg-muted",
    "md:hover:text-sm",
    "[&>svg:first-child]:!text-sm",
  ])("marks %s as a look of its own", (className) => {
    expect(markClassName(className)).toBe(`${className} ${OWN_LOOK_CLASS}`);
  });

  it.each(["h-auto", "py-2", "text-muted-foreground"])(
    "marks %s as a box of its own",
    (className) => {
      expect(markClassName(className)).toBe(`${className} ${OWN_BOX_CLASS}`);
    },
  );

  it("leaves layout alone", () => {
    const className =
      "flex min-w-0 gap-2 mt-4 w-40 text-right truncate hidden @lg:table-cell";
    expect(markClassName(className)).toBe(className);
  });
});

describe("jsx", () => {
  it("marks a kit component through the className it passes on", () => {
    render(
      <table>
        <tbody>
          <tr>
            {jsx(Th, { className: "h-auto", children: "Header" })}
            {jsx(Td, { className: "font-mono", children: "Styled" })}
            {jsx(Td, { className: "w-40", children: "Plain" })}
          </tr>
        </tbody>
      </table>,
    );
    expect(screen.getByText("Header")).toHaveClass(OWN_BOX_CLASS);
    expect(screen.getByText("Header")).toHaveAttribute("data-kit");
    expect(screen.getByText("Styled")).toHaveClass(OWN_LOOK_CLASS);
    expect(screen.getByText("Plain")).not.toHaveClass(OWN_LOOK_CLASS);
  });
});
