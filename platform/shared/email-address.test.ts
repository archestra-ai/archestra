import { describe, expect, it } from "vitest";
import { getEmailLengthProblem } from "./email-address";

describe("getEmailLengthProblem", () => {
  it("accepts an address at both limits", () => {
    const local = "a".repeat(64);
    expect(getEmailLengthProblem(`${local}@example.com`)).toBeNull();
    const address = `${local}@${"d".repeat(185)}.com`;
    expect(address).toHaveLength(254);
    expect(getEmailLengthProblem(address)).toBeNull();
  });

  it("names the limit that is passed", () => {
    expect(getEmailLengthProblem(`${"a".repeat(65)}@example.com`)).toBe(
      "The part before the @ must be at most 64 characters",
    );
    expect(
      getEmailLengthProblem(`${"a".repeat(64)}@${"d".repeat(186)}.com`),
    ).toBe("Email address must be at most 254 characters");
  });
});
