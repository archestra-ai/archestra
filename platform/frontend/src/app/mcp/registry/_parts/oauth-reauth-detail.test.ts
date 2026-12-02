// @vitest-environment node
import { describe, expect, it } from "vitest";
import {
  formatOAuthFailureDetail,
  humanizeOAuthErrorCode,
} from "./oauth-reauth-detail";

describe("humanizeOAuthErrorCode", () => {
  it("falls back to the raw code for an unrecognized/vendor-specific code", () => {
    expect(humanizeOAuthErrorCode("invalid_target")).toBe("invalid_target");
  });
});

describe("formatOAuthFailureDetail", () => {
  it("combines the humanized error code with the failure time", () => {
    const detail = formatOAuthFailureDetail(
      "invalid_grant",
      "2026-06-25T20:36:12.000Z",
    );
    expect(detail).toMatch(
      /^The refresh token is invalid, expired, or has been revoked · failed /,
    );
  });

  it("falls back to a generic reason for a null or empty error code", () => {
    expect(formatOAuthFailureDetail(null, null)).toBe("authentication expired");
    // An empty code must not render a bare "· failed …" with no reason.
    expect(formatOAuthFailureDetail("", "2026-06-25T20:36:12.000Z")).toMatch(
      /^authentication expired · failed /,
    );
  });

  it("drops the timestamp clause when the date is unparseable", () => {
    expect(formatOAuthFailureDetail("invalid_grant", "not-a-date")).toBe(
      "The refresh token is invalid, expired, or has been revoked",
    );
  });
});
