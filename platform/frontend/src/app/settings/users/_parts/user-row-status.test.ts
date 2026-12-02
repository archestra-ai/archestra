import { describe, expect, it } from "vitest";
import { pendingSignupLabel } from "./user-row-status";

describe("pendingSignupLabel", () => {
  it("names the identity provider for a user SCIM provisioned", () => {
    expect(pendingSignupLabel({ provider: null, scimProvisioned: true })).toBe(
      "Pending (identity provider)",
    );
  });

  it("names the messaging channel that auto-provisioned the user", () => {
    expect(
      pendingSignupLabel({ provider: "ms-teams", scimProvisioned: false }),
    ).toBe("Pending (MS Teams)");
    expect(
      pendingSignupLabel({ provider: "slack", scimProvisioned: false }),
    ).toBe("Pending (Slack)");
  });

  it("says only Pending when the source is unknown", () => {
    expect(pendingSignupLabel({ provider: null, scimProvisioned: false })).toBe(
      "Pending",
    );
  });
});
