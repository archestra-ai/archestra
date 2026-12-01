import { describe, expect, it } from "vitest";
import { constructStableRunName } from "./runtime-contract";

// The name also names the run's Kubernetes Service, which must be a DNS-1035 label.
const DNS_1035_LABEL = /^[a-z]([-a-z0-9]*[a-z0-9])?$/;

describe("constructStableRunName", () => {
  it("turns dots in the display name into dashes", () => {
    const name = constructStableRunName("hive.build", "bef44ae3-0000");

    expect(name).toBe("agent-run-hive-build-bef44ae3");
    expect(name).toMatch(DNS_1035_LABEL);
  });

  it("keeps a valid label for names that are mostly punctuation", () => {
    for (const displayName of ["a..b", "a.-.b", ".x.", "...", "v1.2 (beta)"]) {
      const name = constructStableRunName(displayName, "0123456789");
      expect(name).toMatch(DNS_1035_LABEL);
      expect(name.length).toBeLessThanOrEqual(63);
    }
  });
});
