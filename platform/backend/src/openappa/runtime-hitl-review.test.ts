import { vi } from "vitest";
import db, { schema } from "@/database";
import { AgentRunModel } from "@/models";
import { expect, test } from "@/test";
import { setupTestCacheManager } from "@/test/cache-manager";
import { seedRuntimeRun } from "@/test/runtime-run";
import { openappaActor } from "./actor";
import {
  consumeHitlRuling,
  getHitlInspectableAskUserArguments,
  peekHitlDecision,
  recordHitlRuling,
  resolveHitlInspectableAnswer,
  runtimeWorkspaceOfReview,
  stageHitlReview,
} from "./hitl-review";
import {
  awaitRuntimeHitlReview,
  decideRuntimeHitlReview,
  readRuntimeHitlReview,
} from "./runtime-hitl-review";
import type { OpenAppaSession } from "./service";

setupTestCacheManager();

const OFFER = "offer-1";
const REVIEW = {
  offerId: OFFER,
  text: "Review this call.",
  tool: "mcp/tracker/create_issue",
  arguments: '{"title":"Hello"}',
  scope: [],
};

type Fixtures = {
  makeOrganization: () => Promise<{ id: string }>;
  makeUser: () => Promise<{ id: string }>;
  makeAgent: (input: { organizationId: string }) => Promise<{ id: string }>;
};

async function run({ makeOrganization, makeUser, makeAgent }: Fixtures) {
  const organizationId = (await makeOrganization()).id;
  const userId = (await makeUser()).id;
  const agentId = (await makeAgent({ organizationId })).id;
  return seedRuntimeRun({ organizationId, userId, agentId });
}

function stage(session: OpenAppaSession, review = REVIEW) {
  return stageHitlReview({ session, prepareSummary: false, review });
}

/** A subagent's session as the guardrails runtime stores it under its parent. */
async function childOf(parent: OpenAppaSession): Promise<OpenAppaSession> {
  const child = {
    organization_id: parent.organization_id,
    ...(parent.caller_id ? { caller_id: parent.caller_id } : {}),
    session_id: `${parent.session_id}:worker`,
    parent_id: parent.session_id,
  };
  for (const each of [parent, child])
    await db
      .insert(schema.openappaSessionsTable)
      .values({
        organizationId: each.organization_id,
        actor: openappaActor(each.session_id),
        sessionId: each.session_id,
        callerId: each.caller_id,
        parentId: each.parent_id,
        root: openappaActor(parent.session_id),
        startDecision: { decision: "ack" },
      })
      .onConflictDoNothing();
  return child;
}

test("no answer from a run's own client approves its call", async ({
  makeOrganization,
  makeUser,
  makeAgent,
}) => {
  const { session } = await run({ makeOrganization, makeUser, makeAgent });
  await stage(session);

  expect(
    await recordHitlRuling({ session, offerId: OFFER, ruling: "approve" }),
  ).toBe(false);

  const card = await getHitlInspectableAskUserArguments({
    session,
    offerIds: [OFFER],
  });
  expect(
    await resolveHitlInspectableAnswer({
      session,
      offerId: OFFER,
      answer: "approve",
      carriedReviewText: true,
      claimDigest: card?.digest ?? "",
    }),
  ).toEqual({ status: "closed" });
  expect(await peekHitlDecision({ session, offerId: OFFER })).toBeUndefined();
});

test("a subagent of a run cannot approve through its client either", async ({
  makeOrganization,
  makeUser,
  makeAgent,
}) => {
  const { session, workspace } = await run({
    makeOrganization,
    makeUser,
    makeAgent,
  });
  const child = await childOf(session);
  const grandchild = {
    ...(await childOf(child)),
    // The stamp is not trusted: the stored lineage names the run.
    parent_id: undefined,
  };
  for (const each of [child, grandchild]) {
    expect((await runtimeWorkspaceOfReview(each))?.id).toBe(workspace.id);
    await stage(each);
    expect(
      await recordHitlRuling({
        session: each,
        offerId: OFFER,
        ruling: "approve",
      }),
    ).toBe(false);
  }
});

test("a session no run opened keeps approving through its client", async ({
  makeOrganization,
}) => {
  const session = {
    organization_id: (await makeOrganization()).id,
    caller_id: "user:someone",
    session_id: "user:someone|laptop-session",
  };
  await stage(session);
  expect(
    await recordHitlRuling({ session, offerId: OFFER, ruling: "approve" }),
  ).toBe(true);
});

test("a run waits, shows its review, and spends the owner's approval once", async ({
  makeOrganization,
  makeUser,
  makeAgent,
}) => {
  const { session, workspace, taskId } = await run({
    makeOrganization,
    makeUser,
    makeAgent,
  });
  await stage(session);
  const wait = (waitMs: number) =>
    awaitRuntimeHitlReview({ workspace, session, offerId: OFFER, waitMs });

  expect(await wait(0)).toBe("pending");
  expect((await AgentRunModel.findByTaskId(taskId))?.attentionState).toBe(
    "input_required",
  );
  const shown = await readRuntimeHitlReview(workspace);
  expect(shown).toMatchObject({
    offerId: OFFER,
    tool: "tracker__create_issue",
    arguments: '{"title":"Hello"}',
    coverage: [],
  });

  const waiting = wait(20_000);
  expect(
    await decideRuntimeHitlReview({
      workspace,
      offerId: OFFER,
      digest: shown?.digest ?? "",
      decision: "approve",
    }),
  ).toEqual({ status: "recorded", awaited: true });
  expect(await waiting).toBe("decided");
  expect(await readRuntimeHitlReview(workspace)).toBeUndefined();
  expect((await AgentRunModel.findByTaskId(taskId))?.attentionState).toBeNull();
  expect(await consumeHitlRuling({ session, offerId: OFFER })).toBe("approve");
  expect(await consumeHitlRuling({ session, offerId: OFFER })).toBeUndefined();
});

test("an approval counts only for the call it was shown for", async ({
  makeOrganization,
  makeUser,
  makeAgent,
}) => {
  const { session, workspace } = await run({
    makeOrganization,
    makeUser,
    makeAgent,
  });
  await stage(session);
  await awaitRuntimeHitlReview({
    workspace,
    session,
    offerId: OFFER,
    waitMs: 0,
  });
  const shown = await readRuntimeHitlReview(workspace);
  await stage(session, { ...REVIEW, arguments: '{"title":"Something else"}' });

  expect(
    await decideRuntimeHitlReview({
      workspace,
      offerId: OFFER,
      digest: shown?.digest ?? "",
      decision: "approve",
    }),
  ).toEqual({ status: "not_pending" });
  expect(await peekHitlDecision({ session, offerId: OFFER })).toBeUndefined();
});

test("asking again keeps the first deadline, after which the review closes", async ({
  makeOrganization,
  makeUser,
  makeAgent,
}) => {
  const { session, workspace } = await run({
    makeOrganization,
    makeUser,
    makeAgent,
  });
  await stage(session);
  const ask = () =>
    awaitRuntimeHitlReview({ workspace, session, offerId: OFFER, waitMs: 0 });
  expect(await ask()).toBe("pending");
  const first = (await readRuntimeHitlReview(workspace))?.expiresAt;
  expect(await ask()).toBe("pending");
  expect((await readRuntimeHitlReview(workspace))?.expiresAt).toEqual(first);

  vi.useFakeTimers({
    toFake: ["Date"],
    now: (first?.getTime() ?? 0) + 1,
  });
  try {
    expect(await ask()).toBe("decided");
  } finally {
    vi.useRealTimers();
  }
  expect(await peekHitlDecision({ session, offerId: OFFER })).toEqual({
    ruling: "none",
    closure: "unanswered",
  });
});
