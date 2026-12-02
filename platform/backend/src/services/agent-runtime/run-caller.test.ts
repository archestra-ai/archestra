import { describe, expect, test } from "@/test";
import { resolveRunCallers } from "./run-caller";

/** The link a run gets for the workflow its start recorded. */
async function workflowLink(workflowRef: string) {
  const [run] = await resolveRunCallers({
    runs: [
      { callerRun: null, startedVia: { kind: "githubWorkflow", workflowRef } },
    ],
    userId: "viewer",
    organizationId: "org",
  });
  return run.caller?.kind === "githubWorkflow" ? run.caller.url : undefined;
}

describe("a GitHub workflow caller", () => {
  test("opens the workflow file at the branch or tag the ref names", async () => {
    expect(
      await workflowLink(
        "archestra-ai/archestra/.github/workflows/issue-triage.yml@refs/heads/main",
      ),
    ).toBe(
      "https://github.com/archestra-ai/archestra/blob/main/.github/workflows/issue-triage.yml",
    );
    expect(
      await workflowLink(
        "acme/app/.github/workflows/release.yml@refs/tags/v1.2",
      ),
    ).toBe(
      "https://github.com/acme/app/blob/v1.2/.github/workflows/release.yml",
    );
  });

  test("gives no link for a ref it cannot read", async () => {
    expect(await workflowLink("not-a-workflow-ref")).toBeNull();
    expect(
      await workflowLink("acme/app/.github/workflows/x.yml@refs/pull/1/merge"),
    ).toBeNull();
  });
});

describe("resolveRunCallers", () => {
  test("names a readable calling Agent first, else the recorded workflow, else nothing", async ({
    makeOrganization,
    makeUser,
    makeAgent,
  }) => {
    const organization = await makeOrganization();
    const otherOrganization = await makeOrganization();
    const viewer = await makeUser();
    const caller = await makeAgent({ organizationId: organization.id });
    const foreign = await makeAgent({ organizationId: otherOrganization.id });
    const workflow = {
      kind: "githubWorkflow" as const,
      workflowRef: "acme/app/.github/workflows/triage.yml@refs/heads/main",
    };
    const callerRun = (agentId: string) => ({
      agentId,
      agentName: "Issue Triage",
      runId: crypto.randomUUID(),
      runTitle: "Triage #1",
    });

    const [byAgent, byForeignAgent, byWorkflow, byAccount] =
      await resolveRunCallers({
        runs: [
          { id: 1, callerRun: callerRun(caller.id), startedVia: workflow },
          { id: 2, callerRun: callerRun(foreign.id), startedVia: null },
          { id: 3, callerRun: null, startedVia: workflow },
          { id: 4, callerRun: null, startedVia: null },
        ],
        userId: viewer.id,
        organizationId: organization.id,
      });

    expect(byAgent.caller).toMatchObject({ kind: "agent", agentId: caller.id });
    expect(byForeignAgent.caller).toBeNull();
    expect(byWorkflow.caller).toEqual({
      kind: "githubWorkflow",
      workflowRef: workflow.workflowRef,
      url: "https://github.com/acme/app/blob/main/.github/workflows/triage.yml",
    });
    expect(byAccount).toEqual({ id: 4, caller: null });
  });
});
