import { describe, expect, test } from "vitest";
import db, { schema } from "@/database";
import { openappaActor } from "./actor";
import { sessionLineage } from "./lineage";

const organizationId = "org-lineage";
const scope = (session: string) => `user:alice|${session}`;

/** A session the native runtime has recorded, as its first event writes it. */
async function started(session: string, forkedFrom?: string) {
  await db.insert(schema.openappaSessionsTable).values({
    actor: openappaActor(scope(session)),
    root: openappaActor(scope(session)),
    organizationId,
    callerId: "user:alice",
    sessionId: scope(session),
    forkedFrom: forkedFrom ? scope(forkedFrom) : null,
    startDecision: { decision: "ack" },
  });
}

const place = (sessionId: string, traced: string[]) =>
  sessionLineage({ organizationId, sessionId, traced, scope });

const lineage = (forkOf: string | undefined, imports: string[] = []) => ({
  forkOf: forkOf && scope(forkOf),
  imports: imports.map(scope),
});

describe("where a traced stamped history belongs", () => {
  test("a new session replaying another session's calls forks it", async () => {
    await started("parent");

    expect(await place("summarizer", ["parent"])).toEqual(lineage("parent"));
  });

  test("a session whose own calls are in its history continues itself", async () => {
    await started("parent");
    await started("fork", "parent");

    expect(await place("parent", ["parent"])).toEqual(lineage(undefined));
    expect(await place("fork", ["parent", "fork"])).toEqual(lineage(undefined));
  });

  test("a fork of a fork forks the session with the latest calls", async () => {
    await started("parent");
    await started("fork", "parent");

    expect(await place("grandchild", ["parent", "fork"])).toEqual(
      lineage("fork"),
    );
  });

  test("chooses the deepest source regardless of carrier scan order", async () => {
    await started("parent");
    await started("fork", "parent");

    // Text receipts and tool IDs are discovered by independent walkers. Their
    // concatenation order must never demote the child trajectory to its parent.
    expect(await place("grandchild", ["fork", "parent"])).toEqual(
      lineage("fork"),
    );
  });

  test("a fork that has made no calls of its own yet keeps its parent", async () => {
    await started("parent");
    await started("fork", "parent");

    expect(await place("fork", ["parent"])).toEqual(lineage("parent"));
  });

  test("an unrelated session of equal depth is imported; the newest is the head", async () => {
    await started("first");
    await started("second");

    expect(await place("merged", ["first", "second"])).toEqual(
      lineage("second", ["first"]),
    );
    expect(await place("merged", ["second", "first"])).toEqual(
      lineage("first", ["second"]),
    );
  });

  test("the deepest session is the head even when a shallower one is newer", async () => {
    await started("parent");
    await started("fork", "parent");
    await started("other");

    expect(await place("merged", ["parent", "fork", "other"])).toEqual(
      lineage("fork", ["other"]),
    );
  });

  test("a session with a trajectory of its own keeps it and imports the other", async () => {
    await started("parent");
    await started("own");

    expect(await place("own", ["parent"])).toEqual(
      lineage(undefined, ["parent"]),
    );
  });

  test("a fork keeps its origin and imports a session outside its line", async () => {
    await started("parent");
    await started("other");
    await started("fork", "parent");

    expect(await place("fork", ["parent", "other"])).toEqual(
      lineage("parent", ["other"]),
    );
  });

  test("a traced session whose runtime never started is imported, not refused", async () => {
    await started("parent");

    expect(await place("replaying", ["parent", "tool-less"])).toEqual(
      lineage("parent", ["tool-less"]),
    );
    expect(await place("replaying", ["missing"])).toEqual(
      lineage(undefined, ["missing"]),
    );
  });
});
