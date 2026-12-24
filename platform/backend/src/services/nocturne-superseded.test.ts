import { describe, expect, test } from "vitest";
import type { NocturneProposalIdentity } from "@/models/nocturne-proposal";
import { supersededAmong } from "./nocturne-superseded";

const APP = "github.com/acme/app";

describe("supersededAmong", () => {
  test("a later proposal of the same insight for the same people replaces an open one, whatever it changes", () => {
    const later = identity({
      runSeq: 2,
      changeKind: "new_skill",
      intentKey: "new",
      insightIds: ["i1", "i2"],
    });
    const hidden = (earlier: Partial<NocturneProposalIdentity>) =>
      supersededAmong([identity(earlier), later])(0);

    expect(hidden({ insightIds: ["i1"] })).toBe(true);
    expect(hidden({ insightIds: ["i3"] })).toBe(false);
    expect(hidden({ insightIds: ["i1"], runSeq: 2 })).toBe(false);
    // A person decided on it.
    expect(hidden({ insightIds: ["i1"], settled: true })).toBe(false);
    // For someone else.
    expect(
      hidden({ insightIds: ["i1"], canonicalRepo: "github.com/acme/other" }),
    ).toBe(false);
    expect(
      hidden({ insightIds: ["i1"], scope: "personal", citedPeople: ["alice"] }),
    ).toBe(false);
  });

  test("a proposal a run found still needed stays beside what that run proposed, until a later one replaces it", () => {
    const pieces = [{ pieceKey: "s1", userId: "alice", promptHashes: ["h1"] }];
    const hidden = (
      stoodRunSeq: number | null,
      later: Partial<NocturneProposalIdentity>,
    ) => {
      const old = { insightIds: ["i1", "i2"], pieces, stoodRunSeq };
      return supersededAmong([
        identity(old),
        identity({ runSeq: 2, intentKey: "new", ...later }),
      ])(0);
    };
    for (const same of [
      { insightIds: ["i1"] },
      { intentKey: "old" },
      { pieces },
    ]) {
      expect(hidden(null, same)).toBe(true);
      expect(hidden(2, same)).toBe(false);
      expect(hidden(2, { ...same, runSeq: 3 })).toBe(true);
    }
  });

  test("a withdrawn proposal is hidden unless a person decided on it", () => {
    const [open, settled] = [false, true].map((settled) =>
      supersededAmong([identity({ withdrawn: true, settled })])(0),
    );
    expect(open).toBe(true);
    expect(settled).toBe(false);
  });
});

// === helpers ===

function identity(
  fields: Partial<NocturneProposalIdentity>,
): NocturneProposalIdentity {
  return {
    runSeq: 1,
    changeKind: "rule",
    recipient: null,
    scope: "team",
    canonicalRepo: APP,
    citedPeople: ["alice", "bob"],
    intentKey: "old",
    fingerprint: null,
    issueKeyed: false,
    pieces: [],
    insightIds: [],
    withdrawn: false,
    stoodRunSeq: null,
    settled: false,
    ...fields,
  };
}
