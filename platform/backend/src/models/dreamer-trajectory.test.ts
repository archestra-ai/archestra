import { eq, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import { describe, expect, test } from "@/test";
import { dreamerEvidence } from "./dreamer-evidence";
import DreamerRunModel from "./dreamer-run";
import DreamerTrajectoryModel from "./dreamer-trajectory";

describe("DreamerTrajectoryModel", () => {
  const publish = (piece: {
    organizationId: string;
    userId: string;
    pieceKey: string;
  }) =>
    dreamerEvidence.publish({
      piece,
      record: {
        repo: "git@github.com:Acme/App.git",
        project: "App",
        day: "2026-12-01",
        title: "t",
        promptsReviewed: 1,
        minerVersion: "v2",
        tasks: [{ id: "t0", did: "a", skill: null, steps: "" }],
        problems: [],
      },
    });

  const recordOf = async (userId: string, pieceKey: string) => {
    const [record] = await db
      .select({ id: schema.dreamerRecordsTable.id })
      .from(schema.dreamerRecordsTable)
      .where(
        sql`${schema.dreamerRecordsTable.userId} = ${userId}
          and ${schema.dreamerRecordsTable.sessionId} = ${pieceKey}`,
      );
    return record.id;
  };

  const claimedRun = async (organizationId: string) => {
    const run = await DreamerRunModel.create({
      organizationId,
      startedByUserId: null,
      pipelineVersion: "test",
    });
    const claimed = await DreamerRunModel.claim(run.id);
    if (!claimed) throw new Error("the run was not claimed");
    return { id: run.id, claim: claimed.claim };
  };

  const trajectoryIds = async () =>
    (
      await db
        .select({ id: schema.dreamerCuratorTrajectoriesTable.id })
        .from(schema.dreamerCuratorTrajectoriesTable)
    ).map(({ id }) => id);

  const turn = (trajectoryId: string, ordinal: number) =>
    DreamerTrajectoryModel.appendTurn({
      trajectoryId,
      ordinal,
      purpose: "agent",
      input: [{ role: "user", content: "the brief" }],
      output: {
        kind: "answered",
        content: "",
        toolCalls: [],
        usage: { inputTokens: 1, outputTokens: 1 },
      },
    });

  test("a retraction deletes every trajectory that may quote the piece, a finished run's too, with its turns, and keeps the others", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const alice = (await makeUser()).id;
    const bob = (await makeUser()).id;
    await publish({ organizationId, userId: alice, pieceKey: "s1" });
    await publish({ organizationId, userId: bob, pieceKey: "b1" });
    const lease = await claimedRun(organizationId);
    const quoting = await DreamerTrajectoryModel.open({
      lease,
      scopeKey: "repo:github.com/acme/app",
      recordIds: [await recordOf(alice, "s1"), await recordOf(bob, "b1")],
    });
    const other = await DreamerTrajectoryModel.open({
      lease,
      scopeKey: `personal:${bob}`,
      recordIds: [await recordOf(bob, "b1")],
    });
    if (!quoting || !other) throw new Error("a trajectory was not opened");
    await turn(quoting, 0);
    await turn(other, 0);
    // The run finished: its trajectories outlive its state.
    await db
      .update(schema.dreamerRunsTable)
      .set({ status: "done", state: null, claimToken: null })
      .where(eq(schema.dreamerRunsTable.id, lease.id));

    await dreamerEvidence.retract({
      organizationId,
      userId: alice,
      pieceKey: "s1",
      reason: "deleted",
    });

    expect(await trajectoryIds()).toEqual([other]);
    const turns = await db
      .select({ trajectoryId: schema.dreamerCuratorTurnsTable.trajectoryId })
      .from(schema.dreamerCuratorTurnsTable);
    expect(turns).toEqual([{ trajectoryId: other }]);
    await expect(turn(quoting, 1)).rejects.toThrow();
  });

  test("deleting a person deletes the trajectories that may quote them, in every organization", async ({
    makeOrganization,
    makeUser,
  }) => {
    const alice = (await makeUser()).id;
    const bob = (await makeUser()).id;
    const acme = (await makeOrganization()).id;
    const globex = (await makeOrganization()).id;
    await publish({ organizationId: acme, userId: alice, pieceKey: "s1" });
    await publish({ organizationId: globex, userId: alice, pieceKey: "s2" });
    await publish({ organizationId: globex, userId: bob, pieceKey: "b1" });
    const opened = [];
    for (const [organizationId, userId, pieceKey] of [
      [acme, alice, "s1"],
      [globex, alice, "s2"],
      [globex, bob, "b1"],
    ]) {
      opened.push(
        await DreamerTrajectoryModel.open({
          lease: await claimedRun(organizationId),
          scopeKey: "repo:github.com/acme/app",
          recordIds: [await recordOf(userId, pieceKey)],
        }),
      );
    }

    await dreamerEvidence.retractUser(alice);

    expect(await trajectoryIds()).toEqual([opened[2]]);
  });

  test("a run whose claim a retraction took opens no trajectory: nothing may quote its records again", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const userId = (await makeUser()).id;
    const piece = { organizationId, userId, pieceKey: "s1" };
    await publish(piece);
    const recordId = await recordOf(userId, "s1");
    const lease = await claimedRun(organizationId);
    await DreamerRunModel.saveState({
      ...lease,
      state: {
        stage: "grouper",
        refs: { "s1:t0": { recordId, entryId: "t0" } },
      },
      records: [recordId],
    });

    await dreamerEvidence.retract({ ...piece, reason: "deleted" });

    expect(
      await DreamerTrajectoryModel.open({
        lease,
        scopeKey: "repo:github.com/acme/app",
        recordIds: [recordId],
      }),
    ).toBeNull();
    expect(await trajectoryIds()).toEqual([]);
  });

  test("the sweep deletes the trajectories opened before its cutoff, with their turns", async ({
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const lease = await claimedRun(organizationId);
    const old = await DreamerTrajectoryModel.open({
      lease,
      scopeKey: "old",
      recordIds: [],
    });
    const fresh = await DreamerTrajectoryModel.open({
      lease,
      scopeKey: "fresh",
      recordIds: [],
    });
    if (!old || !fresh) throw new Error("a trajectory was not opened");
    await turn(old, 0);
    const cutoff = new Date(Date.now() - 14 * 24 * 60 * 60 * 1000);
    await db
      .update(schema.dreamerCuratorTrajectoriesTable)
      .set({ createdAt: new Date(cutoff.getTime() - 60_000) })
      .where(eq(schema.dreamerCuratorTrajectoriesTable.id, old));

    expect(await DreamerTrajectoryModel.deleteOlderThan(cutoff)).toBe(1);

    expect(await trajectoryIds()).toEqual([fresh]);
    expect(await db.select().from(schema.dreamerCuratorTurnsTable)).toEqual([]);
  });
});
