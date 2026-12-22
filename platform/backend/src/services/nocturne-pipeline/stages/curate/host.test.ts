import type { CuratorTurnRecord } from "@/services/nocturne-curator-ipc";
import { describe, expect, test } from "@/test";
import type { RunContext } from "../../run/context";
import { ScopeHost } from "./host";
import type { ScopeProgress } from "./progress";

describe("ScopeHost turns", () => {
  test("a resumed scope gets each lane's turns back by their place in the lane", async () => {
    const scope = scopeOf();
    const first = hostOf(scope);
    await answer(first, "main", 0, "brief");
    // Two subagents at once: their turns interleave.
    await answer(first, "main.2", 0, "task 2");
    await answer(first, "main.1", 0, "task 1");
    await answer(first, "main.2", 1, "task 2, more");

    const resumed = hostOf(scope);
    const replayed = async (lane: string, nth: number, hash: string) => {
      const placed = await resumed.place({ lane, nth }, hash);
      return placed.kind === "placed" && placed.kept?.kind === "answered"
        ? [placed.ordinal, placed.kept.turn.content]
        : placed;
    };
    expect(await replayed("main", 0, "brief")).toEqual([0, "brief"]);
    expect(await replayed("main.1", 0, "task 1")).toEqual([2, "task 1"]);
    expect(await replayed("main.2", 1, "task 2, more")).toEqual([
      3,
      "task 2, more",
    ]);
    expect(await replayed("main", 1, "next")).toEqual({
      kind: "placed",
      ordinal: 4,
    });
  });

  test("an agent alone that leaves its kept turns goes on from there, without what came after", async () => {
    const scope = scopeOf();
    const first = hostOf(scope);
    for (const nth of [0, 1, 2])
      await answer(first, "main", nth, `turn ${nth}`);

    const resumed = hostOf(scope);
    await resumed.place({ lane: "main", nth: 0 }, "turn 0");
    expect(await resumed.place({ lane: "main", nth: 1 }, "other")).toEqual({
      kind: "placed",
      ordinal: 1,
    });
    expect(scope.turns.map(({ hash }) => hash)).toEqual(["turn 0"]);
  });

  test("one with subagents that leaves them starts the scope over, and keeps nothing its agents still answer", async () => {
    const scope = scopeOf();
    const first = hostOf(scope);
    await answer(first, "main", 0, "brief");
    await answer(first, "main.1", 0, "task 1");

    const resumed = hostOf(scope);
    expect(await resumed.place({ lane: "main.1", nth: 1 }, "late")).toEqual({
      kind: "placed",
      ordinal: 2,
    });
    expect(await resumed.place({ lane: "main", nth: 0 }, "other")).toEqual({
      kind: "diverged",
    });
    await resumed.record(2, "late", answered("late"), askedBy("main.1"));
    expect(scope.turns).toEqual([]);
    expect(await resumed.admit()).toBe(false);
  });
});

// === helpers ===

/** Only what keeping turns reads is filled in. */
function scopeOf(): ScopeProgress {
  return {
    key: "personal:alice",
    repo: null,
    owner: "alice",
    owners: [],
    context: { citations: {} },
    turns: [],
    receipts: [],
  } as unknown as ScopeProgress;
}

function hostOf(scope: ScopeProgress): ScopeHost {
  return new ScopeHost({
    run: { runId: "run", organizationId: "org" } as RunContext,
    progress: { scopes: [scope], setups: {} },
    scope,
    trajectoryId: null,
    repo: null,
    texts: {},
    save: async () => {},
    ledgerWrites: { last: Promise.resolve() },
  });
}

function answered(content: string) {
  return {
    kind: "answered" as const,
    turn: { content, toolCalls: [] } as unknown as CuratorTurnRecord,
  };
}

function askedBy(lane: string) {
  return { lane, purpose: "agent" as const, input: [] };
}

/** Ask the lane's next turn, whose conversation and answer are `text`. */
async function answer(
  host: ScopeHost,
  lane: string,
  nth: number,
  text: string,
): Promise<void> {
  const placed = await host.place({ lane, nth }, text);
  if (placed.kind !== "placed") throw new Error("the scope started over");
  await host.record(placed.ordinal, text, answered(text), askedBy(lane));
}
