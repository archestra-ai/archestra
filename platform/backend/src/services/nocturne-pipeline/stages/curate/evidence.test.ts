import { describe, expect, test } from "vitest";
import {
  type CuratorStage,
  type RunEntry,
  STATE_VERSION,
} from "../../run/state";
import { windowInsights } from "./evidence";

describe("windowInsights", () => {
  test("an insight keeps only the quotes of its entries inside the window", () => {
    const entry = (id: string, person: string, day: string): RunEntry => ({
      id,
      kind: "problem",
      session: `${id.slice(0, 8)}-0001`,
      day,
      repo: "",
      project: "no repo",
      person,
      text: "The deploy login expired",
      quote: "it failed again",
      needed: "",
      skill: "",
      content_hash: `hash-${id}`,
    });
    const recent = entry("aaaa1111:p0", "alice", "2026-12-10");
    const old = entry("bbbb2222:p0", "bob", "2026-08-01");
    const state: CuratorStage = {
      version: STATE_VERSION,
      stage: "curator",
      evidence: {},
      refs: {},
      entries: [recent, old],
      sampled: [],
      insights: [
        {
          id: "insight-1",
          what: "The deploy login expires",
          kind: "problem",
          description: "It expires before releases.",
          quotes: [
            { entry: recent.id, piece: recent.session, text: "recent words" },
            { entry: old.id, piece: old.session, text: "old words" },
          ],
          entries: [recent.id, old.id],
          existing: false,
          added: [recent.id, old.id],
          revised: false,
        },
      ],
    };

    const [insight] = windowInsights({ now: "2026-12-18" }, state);

    expect(insight.entries.map((e) => e.id)).toEqual([recent.id]);
    expect(insight.quotes.map((q) => q.entry)).toEqual([recent.id]);
  });
});
