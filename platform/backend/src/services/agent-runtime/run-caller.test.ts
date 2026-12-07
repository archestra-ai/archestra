import { A2AContextModel, A2ATaskModel, AgentRunModel } from "@/models";
import { describe, expect, test } from "@/test";
import type { AgentRunStartedVia } from "@/types";
import { resolveRunCallers, resolveRunProvenance } from "./run-caller";

const slackThread: AgentRunStartedVia = {
  kind: "chat",
  provider: "slack",
  bindingId: "00000000-0000-4000-8000-0000000000b1",
  channelId: "C0TRIAGE",
  channelName: "eng-triage",
  workspaceId: "T0ACME",
  threadId: "1764590400.000100",
};

/** The caller a run gets for what its start recorded, and nothing else. */
async function callerFor(startedVia: AgentRunStartedVia) {
  const agentId = "00000000-0000-4000-8000-0000000000a1";
  const [run] = await resolveRunCallers({
    runs: [{ agentId, callerRun: null, startedVia }],
    userId: "viewer",
    organizationId: "org",
  });
  return run.caller;
}

describe("a recorded start", () => {
  test("links a GitHub workflow to its file at the branch or tag it names", async () => {
    await expect(
      callerFor({
        kind: "githubWorkflow",
        workflowRef:
          "archestra-ai/archestra/.github/workflows/issue-triage.yml@refs/heads/main",
      }),
    ).resolves.toMatchObject({
      url: "https://github.com/archestra-ai/archestra/blob/main/.github/workflows/issue-triage.yml",
    });
    await expect(
      callerFor({
        kind: "githubWorkflow",
        workflowRef: "acme/app/.github/workflows/release.yml@refs/tags/v1.2",
      }),
    ).resolves.toMatchObject({
      url: "https://github.com/acme/app/blob/v1.2/.github/workflows/release.yml",
    });
    for (const workflowRef of [
      "not-a-workflow-ref",
      "acme/app/.github/workflows/x.yml@refs/pull/1/merge",
    ]) {
      await expect(
        callerFor({ kind: "githubWorkflow", workflowRef }),
      ).resolves.toMatchObject({ url: null });
    }
  });

  test("links a Slack thread, and names other chats, emails and schedules", async () => {
    await expect(callerFor(slackThread)).resolves.toEqual({
      kind: "chat",
      provider: "slack",
      channelId: "C0TRIAGE",
      channelName: "eng-triage",
      url: "https://app.slack.com/client/T0ACME/C0TRIAGE/thread/C0TRIAGE-1764590400.000100",
    });
    await expect(
      callerFor({ ...slackThread, provider: "ms-teams" }),
    ).resolves.toMatchObject({ kind: "chat", url: null });
    await expect(
      callerFor({ ...slackThread, workspaceId: null }),
    ).resolves.toMatchObject({ kind: "chat", url: null });
    await expect(
      callerFor({
        kind: "email",
        fromAddress: "pat@example.com",
        subject: "Billing export fails",
      }),
    ).resolves.toEqual({
      kind: "email",
      fromAddress: "pat@example.com",
      subject: "Billing export fails",
    });
    await expect(
      callerFor({
        kind: "schedule",
        triggerId: "00000000-0000-4000-8000-0000000000c1",
        triggerName: "Nightly triage",
        projectId: null,
      }),
    ).resolves.toEqual({
      kind: "schedule",
      triggerId: "00000000-0000-4000-8000-0000000000c1",
      triggerName: "Nightly triage",
      projectId: null,
      agentId: "00000000-0000-4000-8000-0000000000a1",
    });
  });
});

describe("resolveRunCallers", () => {
  test("names a readable calling Agent first, else what the start recorded, else nothing", async ({
    makeOrganization,
    makeUser,
    makeAgent,
  }) => {
    const organization = await makeOrganization();
    const otherOrganization = await makeOrganization();
    const viewer = await makeUser();
    const caller = await makeAgent({ organizationId: organization.id });
    const foreign = await makeAgent({ organizationId: otherOrganization.id });
    const callerRun = (agentId: string) => ({
      agentId,
      agentName: "Issue Triage",
      runId: crypto.randomUUID(),
      runTitle: "Triage #1",
      workloadName: "agent-run-issue-triage-1",
    });
    const agentId = caller.id;

    const [byAgent, byForeignAgent, byChat, byAccount] =
      await resolveRunCallers({
        runs: [
          { agentId, callerRun: callerRun(caller.id), startedVia: slackThread },
          { agentId, callerRun: callerRun(foreign.id), startedVia: null },
          { agentId, callerRun: null, startedVia: slackThread },
          { agentId, callerRun: null, startedVia: null },
        ],
        userId: viewer.id,
        organizationId: organization.id,
      });

    expect(byAgent.caller).toEqual({
      kind: "agent",
      agentId: caller.id,
      agentName: "Issue Triage",
      runId: expect.any(String),
      runTitle: "Triage #1",
    });
    expect(byForeignAgent.caller).toBeNull();
    expect(byChat.caller).toMatchObject({ kind: "chat", provider: "slack" });
    expect(byAccount).toEqual({ agentId, caller: null });
  });
});

describe("resolveRunProvenance", () => {
  test("walks every Agent run back to the Slack thread that started the chain, for any turn", async ({
    makeOrganization,
    makeUser,
    makeAgent,
  }) => {
    const organization = await makeOrganization();
    const viewer = await makeUser();
    const agent = (name: string) =>
      makeAgent({ organizationId: organization.id, name });
    const concierge = await agent("Slack Concierge");
    const triage = await agent("Issue Triage");
    const fixer = await agent("Issue Fixer");
    const start = turnStarter({ organizationId: organization.id, viewer });

    const conciergeRun = await start({
      agentId: concierge.id,
      workloadName: "agent-run-concierge",
      title: "Billing export fails",
      startedVia: slackThread,
    });
    const triageRun = await start({
      agentId: triage.id,
      workloadName: "agent-run-triage",
      title: "Triage billing export",
      originLlmSessionId: "agent-run-concierge",
    });
    await start({
      agentId: fixer.id,
      workloadName: "agent-run-fixer",
      title: "Fix billing export",
      originLlmSessionId: "agent-run-triage",
    });
    // Someone followed up in the fixer's session: the chain is unchanged.
    await start({
      agentId: fixer.id,
      workloadName: "agent-run-fixer",
      title: "Fix billing export",
    });

    const { caller, trace } = await resolveRunProvenance({
      workloadName: "agent-run-fixer",
      userId: viewer.id,
      organizationId: organization.id,
    });

    expect(trace).toEqual({
      steps: [
        expect.objectContaining({ kind: "chat", channelName: "eng-triage" }),
        {
          kind: "agent",
          agentId: concierge.id,
          agentName: "Slack Concierge",
          runId: conciergeRun,
          runTitle: "Billing export fails",
        },
        {
          kind: "agent",
          agentId: triage.id,
          agentName: "Issue Triage",
          runId: triageRun,
          runTitle: "Triage billing export",
        },
      ],
      truncated: false,
    });
    expect(caller).toEqual(trace.steps[2]);
  });

  test("ends at the account behind the first run, or at an Agent the viewer cannot read", async ({
    makeOrganization,
    makeUser,
    makeAgent,
  }) => {
    const organization = await makeOrganization();
    const otherOrganization = await makeOrganization();
    const viewer = await makeUser({ name: "Sam Chen" });
    const triage = await makeAgent({ organizationId: organization.id });
    const fixer = await makeAgent({ organizationId: organization.id });
    const foreign = await makeAgent({ organizationId: otherOrganization.id });
    const start = turnStarter({ organizationId: organization.id, viewer });

    await start({ agentId: triage.id, workloadName: "agent-run-by-hand" });
    await start({
      agentId: fixer.id,
      workloadName: "agent-run-after-hand",
      originLlmSessionId: "agent-run-by-hand",
    });
    await start({ agentId: foreign.id, workloadName: "agent-run-hidden" });
    await start({
      agentId: fixer.id,
      workloadName: "agent-run-after-hidden",
      originLlmSessionId: "agent-run-hidden",
    });
    const provenance = (workloadName: string) =>
      resolveRunProvenance({
        workloadName,
        userId: viewer.id,
        organizationId: organization.id,
      });

    const byHand = await provenance("agent-run-after-hand");
    expect(byHand.trace.steps).toEqual([
      {
        kind: "account",
        actorKind: "user",
        actorId: viewer.id,
        name: "Sam Chen",
      },
      expect.objectContaining({ kind: "agent", agentId: triage.id }),
    ]);
    const afterHidden = await provenance("agent-run-after-hidden");
    expect(afterHidden).toMatchObject({
      caller: null,
      trace: { steps: [{ kind: "hidden" }], truncated: false },
    });
  });

  test("names each session a run started once, and only counts those in Agents the viewer cannot read", async ({
    makeOrganization,
    makeUser,
    makeAgent,
  }) => {
    const organization = await makeOrganization();
    const otherOrganization = await makeOrganization();
    const viewer = await makeUser();
    const fixer = await makeAgent({
      organizationId: organization.id,
      name: "Issue Fixer",
    });
    const tester = await makeAgent({
      organizationId: organization.id,
      name: "Test Runner",
    });
    const foreign = await makeAgent({ organizationId: otherOrganization.id });
    const start = turnStarter({ organizationId: organization.id, viewer });

    await start({ agentId: fixer.id, workloadName: "agent-run-fixer" });
    const testRun = await start({
      agentId: tester.id,
      workloadName: "agent-run-tester",
      title: "Prove the CSV fix",
      originLlmSessionId: "agent-run-fixer",
    });
    // A follow-up turn of the same session is still one run.
    await start({
      agentId: tester.id,
      workloadName: "agent-run-tester",
      originLlmSessionId: "agent-run-fixer",
    });
    await start({
      agentId: foreign.id,
      workloadName: "agent-run-hidden-child",
      originLlmSessionId: "agent-run-fixer",
    });

    const { startedRuns } = await resolveRunProvenance({
      workloadName: "agent-run-fixer",
      userId: viewer.id,
      organizationId: organization.id,
    });

    expect(startedRuns).toEqual({
      runs: [
        {
          agentId: tester.id,
          agentName: "Test Runner",
          runId: testRun,
          runTitle: "Prove the CSV fix",
          startedAt: expect.any(Date),
        },
      ],
      hiddenCount: 1,
      truncated: false,
    });
  });
});

/** Starts turns of runs in one organization, all by `viewer`. */
function turnStarter(params: {
  organizationId: string;
  viewer: { id: string };
}) {
  return async (turn: {
    agentId: string;
    workloadName: string;
    title?: string;
    originLlmSessionId?: string;
    startedVia?: AgentRunStartedVia;
  }) => {
    const context = await A2AContextModel.create({
      actorKind: "user",
      actorId: params.viewer.id,
    });
    const task = await A2ATaskModel.create({
      contextId: context.id,
      agentId: turn.agentId,
      state: "TASK_STATE_WORKING",
    });
    await AgentRunModel.create({
      organizationId: params.organizationId,
      taskId: task.id,
      agentId: turn.agentId,
      actorKind: "user",
      actorId: params.viewer.id,
      actorUserId: params.viewer.id,
      workloadName: turn.workloadName,
      backend: "kubernetes",
      runtimeScope: "test",
      title: turn.title ?? "Run",
      originLlmSessionId: turn.originLlmSessionId,
      startedVia: turn.startedVia,
    });
    return task.id;
  };
}
