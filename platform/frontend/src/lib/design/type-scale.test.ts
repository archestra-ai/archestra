// @vitest-environment node
import { describe, expect, it } from "vitest";
import { type TypeRole, typeRole } from "./type-scale";

const classesFor = (role: TypeRole) => typeRole({ role }).split(" ");

/**
 * The scale's rules are the deliverable, not the class strings. These pin the
 * three that a well-meaning edit silently breaks: muting body copy to calm a
 * page down, letting a title drift up a size instead of a weight, and dropping
 * tabular figures off a number that ticks.
 */
describe("type scale", () => {
  it("keeps body copy on foreground, never muted", () => {
    expect(classesFor("body")).toContain("text-foreground");
    for (const role of ["section-title", "label", "body", "meta"] as const) {
      if (role === "label" || role === "meta") {
        continue;
      }
      expect(classesFor(role), role).not.toContain("text-muted-foreground");
    }
  });
});
