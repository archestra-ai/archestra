import { sql } from "drizzle-orm";
import db, { schema } from "@/database";
import { describe, expect, test } from "@/test";
import OpenAppaUnenforcedModel from "./openappa-unenforced";

const DAY_MS = 24 * 60 * 60 * 1000;
/** A reason this release never writes, as rows of an earlier release carry. */
const EARLIER_REASON = sql`'earlier-release'`;

describe("OpenAppaUnenforcedModel.deleteOlderThan", () => {
  test("deletes the records written before the cutoff, in batches, and keeps newer ones", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const old = new Date(Date.now() - 40 * DAY_MS);
    await db.insert(schema.openappaUnenforcedSessionsTable).values([
      { organizationId: org.id, sessionId: "old-1", createdAt: old },
      { organizationId: org.id, sessionId: "old-2", createdAt: old },
      { organizationId: org.id, sessionId: "old-3", createdAt: old },
      { organizationId: org.id, sessionId: "new" },
      // A record an earlier release wrote with another reason expires like any other.
      {
        organizationId: org.id,
        sessionId: "earlier-release",
        reason: EARLIER_REASON,
        createdAt: old,
      },
    ]);
    await db.insert(schema.openappaUnenforcedCallsTable).values([
      {
        organizationId: org.id,
        sessionId: "governed",
        toolCallId: "old-call",
        reason: "made",
        createdAt: old,
      },
      {
        organizationId: org.id,
        sessionId: "governed",
        toolCallId: "new-call",
        reason: "child",
        childNativeId: "worker",
      },
    ]);

    const deleted = await OpenAppaUnenforcedModel.deleteOlderThan(
      new Date(Date.now() - 30 * DAY_MS),
      2,
    );

    expect(deleted).toEqual({ sessions: 4, calls: 1 });
    expect(
      await OpenAppaUnenforcedModel.findSessions({
        organizationId: org.id,
        sessionIds: ["old-1", "old-2", "old-3", "new", "earlier-release"],
      }),
    ).toEqual([
      { sessionId: "new", parentId: null, reason: "enforcement_off" },
    ]);
    expect(
      await OpenAppaUnenforcedModel.findCalls({
        organizationId: org.id,
        sessionIds: ["governed"],
        toolCallIds: ["old-call", "new-call"],
      }),
    ).toEqual([
      expect.objectContaining({ toolCallId: "new-call", reason: "child" }),
    ]);
  });
});

describe("OpenAppaUnenforcedModel.findCalls", () => {
  test("finds a call by its id or by the child it started, only in the named sessions", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const other = await makeOrganization();
    await OpenAppaUnenforcedModel.recordCalls({
      organizationId: org.id,
      sessionId: "lead",
      toolCallIds: ["bash-1"],
      reason: "made",
    });
    await OpenAppaUnenforcedModel.recordCalls({
      organizationId: org.id,
      sessionId: "lead",
      toolCallIds: ["spawn-1"],
      reason: "child",
      childNativeId: "worker",
    });
    await OpenAppaUnenforcedModel.recordCalls({
      organizationId: org.id,
      sessionId: "other-lead",
      toolCallIds: ["bash-2"],
      reason: "made",
    });
    await OpenAppaUnenforcedModel.recordCalls({
      organizationId: other.id,
      sessionId: "lead",
      toolCallIds: ["bash-3"],
      reason: "made",
    });

    const found = await OpenAppaUnenforcedModel.findCalls({
      organizationId: org.id,
      sessionIds: ["lead"],
      toolCallIds: ["bash-1", "bash-2", "bash-3", "unknown"],
      childNativeIds: ["worker"],
    });

    expect(found).toHaveLength(2);
    expect(found).toEqual(
      expect.arrayContaining([
        { toolCallId: "bash-1", reason: "made", childNativeId: null },
        { toolCallId: "spawn-1", reason: "child", childNativeId: "worker" },
      ]),
    );
  });
});

describe("legacy records exempt nothing", () => {
  test("no read returns a session or call an earlier release wrote with another reason", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    await db.insert(schema.openappaUnenforcedSessionsTable).values([
      { organizationId: org.id, sessionId: "root:off", parentId: "root" },
      {
        organizationId: org.id,
        sessionId: "root:off:worker",
        parentId: "root:off",
        reason: EARLIER_REASON,
      },
      {
        organizationId: org.id,
        sessionId: "root:worker",
        parentId: "root",
      },
    ]);
    await db.insert(schema.openappaUnenforcedCallsTable).values([
      {
        organizationId: org.id,
        sessionId: "root",
        toolCallId: "denied-run",
        reason: EARLIER_REASON,
      },
      {
        organizationId: org.id,
        sessionId: "root",
        toolCallId: "spawn",
        reason: EARLIER_REASON,
        childNativeId: "earlier-child",
      },
    ]);

    expect(
      await OpenAppaUnenforcedModel.findSessions({
        organizationId: org.id,
        sessionIds: ["root:off:worker"],
      }),
    ).toEqual([]);
    // The legacy sibling at another depth does not make the id ambiguous.
    expect(
      await OpenAppaUnenforcedModel.findFamilyMembers({
        organizationId: org.id,
        rootSessionId: "root",
        nativeId: "worker",
      }),
    ).toEqual([
      { sessionId: "root:worker", parentId: "root", reason: "enforcement_off" },
    ]);
    expect(
      await OpenAppaUnenforcedModel.findCalls({
        organizationId: org.id,
        sessionIds: ["root"],
        toolCallIds: ["denied-run", "spawn"],
        childNativeIds: ["earlier-child"],
      }),
    ).toEqual([]);
    expect(
      await OpenAppaUnenforcedModel.hasCalls({
        organizationId: org.id,
        sessionId: "root",
      }),
    ).toBe(false);
  });

  test("an enforcement-off observation replaces an earlier release's row, and nothing replaces an observation", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    const old = new Date(Date.now() - 40 * DAY_MS);
    await db.insert(schema.openappaUnenforcedSessionsTable).values({
      organizationId: org.id,
      sessionId: "root:child",
      reason: EARLIER_REASON,
      createdAt: old,
    });

    await OpenAppaUnenforcedModel.recordSession({
      organizationId: org.id,
      sessionId: "root:child",
      parentId: "root",
    });
    await OpenAppaUnenforcedModel.recordSession({
      organizationId: org.id,
      sessionId: "root:child",
      parentId: "elsewhere",
    });

    expect(
      await OpenAppaUnenforcedModel.findSessions({
        organizationId: org.id,
        sessionIds: ["root:child"],
      }),
    ).toEqual([
      { sessionId: "root:child", parentId: "root", reason: "enforcement_off" },
    ]);
    // The observation is fresh, so the retention sweep keeps it.
    expect(
      await OpenAppaUnenforcedModel.deleteOlderThan(
        new Date(Date.now() - 30 * DAY_MS),
      ),
    ).toEqual({ sessions: 0, calls: 0 });
  });
});

describe("OpenAppaUnenforcedModel.recordCalls", () => {
  test("replaces a colliding row an earlier release wrote and leaves an observed call as it is", async ({
    makeOrganization,
  }) => {
    const org = await makeOrganization();
    await db.insert(schema.openappaUnenforcedCallsTable).values([
      {
        organizationId: org.id,
        sessionId: "lead",
        toolCallId: "earlier-call",
        reason: EARLIER_REASON,
      },
      {
        organizationId: org.id,
        sessionId: "lead",
        toolCallId: "spawn",
        reason: "child",
        childNativeId: "worker",
      },
    ]);
    await OpenAppaUnenforcedModel.recordCalls({
      organizationId: org.id,
      sessionId: "lead",
      toolCallIds: ["made-call"],
      reason: "made",
    });

    const recorded = await OpenAppaUnenforcedModel.recordCalls({
      organizationId: org.id,
      sessionId: "lead",
      toolCallIds: ["earlier-call", "spawn", "made-call"],
      reason: "made",
    });

    expect(recorded).toEqual(["earlier-call"]);
    const found = await OpenAppaUnenforcedModel.findCalls({
      organizationId: org.id,
      sessionIds: ["lead"],
      toolCallIds: ["earlier-call", "spawn", "made-call"],
    });
    expect(found).toHaveLength(3);
    expect(found).toEqual(
      expect.arrayContaining([
        { toolCallId: "earlier-call", reason: "made", childNativeId: null },
        { toolCallId: "spawn", reason: "child", childNativeId: "worker" },
        { toolCallId: "made-call", reason: "made", childNativeId: null },
      ]),
    );
  });
});
