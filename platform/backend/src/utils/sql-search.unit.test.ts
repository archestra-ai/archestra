import { describe, expect, test } from "vitest";
import { escapeLikePattern } from "./sql-search";

describe("sql-search utils", () => {
  test("escapes LIKE pattern wildcard characters", () => {
    expect(escapeLikePattern("100%_match\\path")).toBe(
      "100\\%\\_match\\\\path",
    );
  });
});
