import { isSameResourceName } from "@archestra/shared";
import { describe, expect, test } from "vitest";
import { nameClaimKey, providerKeyBaseUrlKey } from "./name-claim";

describe("nameClaimKey", () => {
  // The index compares these strings as stored. A change of either value
  // means rows saved before it hold keys new saves no longer produce: raise
  // NAME_KEY_VERSION instead of updating the value.
  test("keeps the format rows already store", () => {
    expect(nameClaimKey("  M Team  01 ")).toBe(
      "v2:6f6ac709327cfa3597a4cb9479a251f0486b849277dab3f181f5795c290b7b8f",
    );
    expect(nameClaimKey("A-vllm-1", ["http://127.0.0.1:18466/v1"])).toBe(
      "v2:4be74c5765818b705a8956bdc9c3781418632ff3fa589915651a990e53884c4a",
    );
  });

  // The name check and the index must agree on every pair: a pair the check
  // calls the same but the index tells apart can be saved twice in a race,
  // and the reverse refuses a name that is free.
  test("is equal for two names exactly when the name check calls them the same", () => {
    const names = [
      "Ops Team",
      "  ops   team ",
      "OPS\tTEAM",
      "Ops\u00A0Team",
      "Ops-Team",
      "Straße",
      "STRASSE",
      "strasse",
      "İstanbul",
      "istanbul",
      "i\u0307stanbul",
      "ΟΔΟΣ",
      "οδος",
      "οδοσ",
      "Команда Альфа",
      "КОМАНДА  АЛЬФА",
      "команда альфа",
      "团队\u3000一",
      "团队 一",
      "团队一",
      "ＡＢＣ Team",
      "abc team",
      "ﬁle Ops",
      "file ops",
      "فريق العمل",
      "فريق  العمل",
      "👩\u200D🚀 Crew",
      "👩\u200D🚀  crew",
      "👩🚀 Crew",
      "\uFEFFEdge\uFEFF",
      "edge",
      "Line\nBreak",
      "line break",
    ];
    const disagreements: string[] = [];
    for (const left of names) {
      for (const right of names) {
        const sameName = isSameResourceName(left, right);
        const sameKey = nameClaimKey(left) === nameClaimKey(right);
        if (sameName !== sameKey) {
          disagreements.push(`${JSON.stringify([left, right])}: ${sameName}`);
        }
      }
    }
    expect(disagreements).toEqual([]);
    // The corpus must hold both outcomes, or the loop above proves nothing.
    expect(nameClaimKey("Straße")).not.toBe(nameClaimKey("STRASSE"));
    expect(nameClaimKey("团队\u3000一")).toBe(nameClaimKey("团队 一"));
  });

  test("gives a blank name no key, so it holds nothing", () => {
    expect(nameClaimKey("")).toBeNull();
    expect(nameClaimKey(" \t\u3000 ")).toBeNull();
    expect(nameClaimKey("", ["organization"])).toBeNull();
  });

  test("keeps the parts of the scope and the name apart", () => {
    expect(nameClaimKey("c", ["a", "b"])).not.toBe(nameClaimKey("b c", ["a"]));
    expect(nameClaimKey("Ops", ["org-1"])).not.toBe(
      nameClaimKey("Ops", ["org-2"]),
    );
    expect(nameClaimKey("Ops", ["org-1"])).not.toBe(nameClaimKey("Ops"));
  });

  // A name's own key can be far longer than a b-tree entry may be.
  test("has one length for a name of any length", () => {
    expect(nameClaimKey("n".repeat(1_000_000))).toHaveLength(67);
    expect(nameClaimKey("n")).toHaveLength(67);
  });
});

describe("providerKeyBaseUrlKey", () => {
  test("reads Base URLs that reach the same server as one", () => {
    const key = providerKeyBaseUrlKey("https://llm.example.test/v1");
    expect(providerKeyBaseUrlKey("https://llm.example.test/v1/")).toBe(key);
    expect(providerKeyBaseUrlKey("  https://llm.example.test/v1//  ")).toBe(
      key,
    );
    expect(providerKeyBaseUrlKey("https://llm.example.test/v2")).not.toBe(key);
  });

  test("reads no Base URL and an empty one as the same", () => {
    expect(providerKeyBaseUrlKey(null)).toBe("");
    expect(providerKeyBaseUrlKey(undefined)).toBe("");
    expect(providerKeyBaseUrlKey(" ")).toBe("");
  });
});
