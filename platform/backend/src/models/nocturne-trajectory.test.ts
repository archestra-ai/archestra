import { randomUUID } from "node:crypto";
import { eq, sql } from "drizzle-orm";
import db, { schema } from "@/database";
import { describe, expect, test } from "@/test";
import { publishOver } from "@/test/nocturne-evidence";
import { nocturneEvidence } from "./nocturne-evidence";
import NocturneRunModel from "./nocturne-run";
import NocturneTrajectoryModel from "./nocturne-trajectory";
import { nocturneTransaction } from "./nocturne-write";

describe("NocturneTrajectoryModel", () => {
  const publish = (piece: {
    organizationId: string;
    userId: string;
    pieceKey: string;
  }) =>
    publishOver({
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
        friction: 0,
        promptHashes: [],
      },
    });

  const recordOf = async (userId: string, pieceKey: string) => {
    const [record] = await db
      .select({ id: schema.nocturneRecordsTable.id })
      .from(schema.nocturneRecordsTable)
      .where(
        sql`${schema.nocturneRecordsTable.userId} = ${userId}
          and ${schema.nocturneRecordsTable.sessionId} = ${pieceKey}`,
      );
    return record.id;
  };

  const claimedRun = async (organizationId: string) => {
    const run = await NocturneRunModel.create({
      organizationId,
      startedByUserId: null,
      pipelineVersion: "test",
    });
    const claimed = await NocturneRunModel.claim(run.id);
    if (!claimed) throw new Error("the run was not claimed");
    return { id: run.id, claim: claimed.claim };
  };

  const trajectoryIds = async () =>
    (
      await db
        .select({ id: schema.nocturneCuratorTrajectoriesTable.id })
        .from(schema.nocturneCuratorTrajectoriesTable)
    ).map(({ id }) => id);

  const turn = (trajectoryId: string, ordinal: number) =>
    NocturneTrajectoryModel.appendTurn({
      trajectoryId,
      ordinal,
      lane: "main",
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
    const quoting = await NocturneTrajectoryModel.open({
      lease,
      scopeKey: "repo:github.com/acme/app",
      recordIds: [await recordOf(alice, "s1"), await recordOf(bob, "b1")],
      labels: [],
      proposalIds: [],
    });
    const other = await NocturneTrajectoryModel.open({
      lease,
      scopeKey: `personal:${bob}`,
      recordIds: [await recordOf(bob, "b1")],
      labels: [],
      proposalIds: [],
    });
    if (!quoting || !other) throw new Error("a trajectory was not opened");
    await turn(quoting, 0);
    await turn(other, 0);
    // The run finished: its trajectories outlive its state.
    await db
      .update(schema.nocturneRunsTable)
      .set({ status: "done", state: null, claimToken: null })
      .where(eq(schema.nocturneRunsTable.id, lease.id));

    await nocturneEvidence.retract({
      organizationId,
      userId: alice,
      pieceKey: "s1",
      reason: "deleted",
    });

    expect(await trajectoryIds()).toEqual([other]);
    const turns = await db
      .select({ trajectoryId: schema.nocturneCuratorTurnsTable.trajectoryId })
      .from(schema.nocturneCuratorTurnsTable);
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
        await NocturneTrajectoryModel.open({
          lease: await claimedRun(organizationId),
          scopeKey: "repo:github.com/acme/app",
          recordIds: [await recordOf(userId, pieceKey)],
          labels: [],
          proposalIds: [],
        }),
      );
    }

    await nocturneEvidence.retractUser(alice);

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
    await NocturneRunModel.saveState({
      ...lease,
      state: {
        stage: "grouper",
        refs: { "s1:t0": { recordId, entryId: "t0" } },
      },
      records: [recordId],
    });

    await nocturneEvidence.retract({ ...piece, reason: "deleted" });

    expect(
      await NocturneTrajectoryModel.open({
        lease,
        scopeKey: "repo:github.com/acme/app",
        recordIds: [recordId],
        labels: [],
        proposalIds: [],
      }),
    ).toBeNull();
    expect(await trajectoryIds()).toEqual([]);
  });

  test("a scope opened again keeps the sources of its earlier attempt: its turns stay, and so may their quotes", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const alice = (await makeUser()).id;
    const bob = (await makeUser()).id;
    await publish({ organizationId, userId: alice, pieceKey: "s1" });
    await publish({ organizationId, userId: bob, pieceKey: "b1" });
    const lease = await claimedRun(organizationId);
    const scope = {
      lease,
      scopeKey: "repo:github.com/acme/app",
      labels: [],
      proposalIds: [],
    };
    const first = await NocturneTrajectoryModel.open({
      ...scope,
      recordIds: [await recordOf(alice, "s1")],
    });
    if (!first) throw new Error("a trajectory was not opened");
    // An attempt that logged its end and stopped before the run kept it.
    await NocturneTrajectoryModel.setOutcome({
      trajectoryId: first,
      outcome: { kind: "failed", reason: "aborted" },
    });
    const again = await NocturneTrajectoryModel.open({
      ...scope,
      recordIds: [await recordOf(bob, "b1")],
    });
    expect(again).toBe(first);
    // The scope runs again: the earlier attempt's end no longer holds.
    const [reopened] = await db
      .select({ outcome: schema.nocturneCuratorTrajectoriesTable.outcome })
      .from(schema.nocturneCuratorTrajectoriesTable);
    expect(reopened.outcome).toBeNull();

    await nocturneEvidence.retract({
      organizationId,
      userId: alice,
      pieceKey: "s1",
      reason: "deleted",
    });

    expect(await trajectoryIds()).toEqual([]);
  });

  test("the rejected feedback a brief quotes brings its label's pieces, which outlive their records", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const alice = (await makeUser()).id;
    const targetId = randomUUID();
    await db.insert(schema.nocturneLabelsTable).values({
      organizationId,
      targetType: "proposal",
      targetId,
      label: "bad",
      feedback: "quotes s1",
      pieces: [{ userId: alice, pieceKey: "s1", promptHashes: null }],
    });
    await NocturneTrajectoryModel.open({
      lease: await claimedRun(organizationId),
      scopeKey: "repo:github.com/acme/app",
      recordIds: [],
      labels: [{ targetType: "proposal", targetId }],
      proposalIds: [],
    });
    expect(await trajectoryIds()).toHaveLength(1);

    // No record of the piece is left; its tombstone still withdraws it.
    await nocturneEvidence.retract({
      organizationId,
      userId: alice,
      pieceKey: "s1",
      reason: "deleted",
    });

    expect(await trajectoryIds()).toEqual([]);
  });

  test("the sweep deletes trajectories past retention, and those a withdrawal that did not purge left behind", async ({
    makeOrganization,
    makeUser,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const alice = (await makeUser()).id;
    const bob = (await makeUser()).id;
    await publish({ organizationId, userId: alice, pieceKey: "s1" });
    await publish({ organizationId, userId: bob, pieceKey: "b1" });
    const lease = await claimedRun(organizationId);
    const open = async (scopeKey: string, recordIds: string[]) => {
      const id = await NocturneTrajectoryModel.open({
        lease,
        scopeKey,
        recordIds,
        labels: [],
        proposalIds: [],
      });
      if (!id) throw new Error("a trajectory was not opened");
      return id;
    };
    const old = await open("old", []);
    const withdrawn = await open("withdrawn", [await recordOf(alice, "s1")]);
    const kept = await open("kept", [await recordOf(bob, "b1")]);
    await turn(old, 0);
    await db
      .update(schema.nocturneCuratorTrajectoriesTable)
      .set({ createdAt: sql`now() - interval '15 days'` })
      .where(eq(schema.nocturneCuratorTrajectoriesTable.id, old));
    // A delete outside the evidence boundary tombstones the piece, as an
    // older version's withdrawal would, without purging.
    await nocturneTransaction((tx) =>
      tx
        .delete(schema.nocturneRecordsTable)
        .where(eq(schema.nocturneRecordsTable.userId, alice)),
    );
    expect(await trajectoryIds()).toHaveLength(3);
    // Left behind, yet no admin reads it.
    expect(
      await NocturneTrajectoryModel.findById({ organizationId, id: withdrawn }),
    ).toBeNull();
    expect(
      (
        await NocturneTrajectoryModel.findForRun({
          organizationId,
          runId: lease.id,
        })
      ).map(({ id }) => id),
    ).not.toContain(withdrawn);

    expect(await NocturneTrajectoryModel.sweep()).toBe(2);

    expect(await trajectoryIds()).toEqual([kept]);
    expect(withdrawn).not.toBe(kept);
    expect(await db.select().from(schema.nocturneCuratorTurnsTable)).toEqual(
      [],
    );
  });

  test("a host answer goes to the latest logged turn that made the call, once, and nowhere when none did", async ({
    makeOrganization,
  }) => {
    const organizationId = (await makeOrganization()).id;
    const lease = await claimedRun(organizationId);
    const id = await NocturneTrajectoryModel.open({
      lease,
      scopeKey: "repo:github.com/acme/app",
      recordIds: [],
      labels: [],
      proposalIds: [],
    });
    if (!id) throw new Error("a trajectory was not opened");
    const asks = (ordinal: number, callId: string) =>
      NocturneTrajectoryModel.appendTurn({
        trajectoryId: id,
        ordinal,
        lane: "main",
        purpose: "agent",
        input: null,
        output: {
          kind: "answered",
          content: "",
          toolCalls: [{ id: callId, name: "submit_proposal", arguments: {} }],
          usage: { inputTokens: 1, outputTokens: 1 },
        },
      });
    // Turn 1 was logged, superseded after a restart by a turn 1 that asked
    // another call, then turn 2 was asked.
    await asks(1, "old-call");
    await asks(1, "new-call");
    await turn(id, 2);
    const answer = (callId: string) =>
      NocturneTrajectoryModel.appendHostResult({
        trajectoryId: id,
        ordinal: 1,
        hostResult: {
          callId,
          tool: "submit_proposal",
          result: { status: "accepted" },
        },
      });

    await answer("new-call");
    await answer("new-call");
    await answer("never-asked");

    const trajectory = await NocturneTrajectoryModel.findById({
      organizationId,
      id,
    });
    expect(
      trajectory?.turns.map(({ ordinal, hostResults }) => [
        ordinal,
        hostResults.map(({ callId }) => callId),
      ]),
    ).toEqual([
      [1, []],
      [1, ["new-call"]],
      [2, []],
    ]);
    expect(trajectory).toMatchObject({
      turnCount: 3,
      inputTokens: 3,
      outputTokens: 3,
    });
  });
});
