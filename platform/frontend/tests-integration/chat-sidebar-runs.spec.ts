import type { archestraApiTypes } from "@archestra/shared";
import { MY_AGENT_RUNS_PAGE_SIZE } from "@archestra/shared/document-seed";
import { expect, test } from "./fixtures";

type Run = archestraApiTypes.GetMyAgentRunsResponses["200"]["data"][number];

for (const pinned of [false, true]) {
  test(`loads older ${pinned ? "pinned" : "recent"} runs at the end of their list`, async ({
    page,
    request,
    mswControl,
  }) => {
    const config = await (
      await request.get("/internal-test/api/api/config")
    ).json();
    const firstPage = Array.from({ length: MY_AGENT_RUNS_PAGE_SIZE }, (_, i) =>
      makeRun({ taskId: `run-${i + 1}`, pinned }),
    );
    const olderRun = makeRun({ taskId: "older-run", pinned });
    const loaderName = pinned
      ? "Loading more pinned runs"
      : "Loading more runs";
    await mswControl.registerMany([
      {
        method: "get",
        url: "/api/config",
        body: {
          ...config,
          features: { ...config.features, agentRuntime: true },
        },
      },
      {
        method: "get",
        url: "/api/agent-runs",
        body: { data: [], pagination: { hasNext: false } },
      },
      {
        method: "get",
        url: "/api/agent-runs",
        query: { pinned: String(pinned), offset: "0" },
        body: { data: firstPage, pagination: { hasNext: true } },
      },
      {
        method: "get",
        url: "/api/agent-runs",
        query: {
          pinned: String(pinned),
          offset: String(MY_AGENT_RUNS_PAGE_SIZE),
        },
        body: { data: [olderRun], pagination: { hasNext: false } },
      },
    ]);
    await page.goto("/chat");
    if (pinned) {
      // The pinned are in the main list, five at first.
      const section = page.getByRole("region", { name: "Pinned" });
      await expect(section.getByText(firstPage[0].title)).toBeVisible();
      await section.getByRole("button", { name: /^Show \d+ more$/ }).click();
      await page
        .getByRole("status", { name: loaderName })
        .scrollIntoViewIfNeeded();
      await expect(section.getByText(olderRun.title)).toBeVisible();
      return;
    }
    await page.getByRole("button", { name: "Past chats" }).click();
    await expect(
      page.getByText(firstPage[0].title, { exact: true }),
    ).toBeVisible();
    const loader = page.getByRole("status", { name: loaderName });
    await expect(loader).toBeAttached();
    await expect(page.getByText(olderRun.title, { exact: true })).toHaveCount(
      0,
    );
    await loader.scrollIntoViewIfNeeded();
    await expect(page.getByText(olderRun.title, { exact: true })).toBeVisible();
    await expect(
      page.getByText(firstPage[0].title, { exact: true }),
    ).toBeAttached();
    await expect(loader).toHaveCount(0);
  });
}

function makeRun({
  taskId,
  pinned,
}: {
  taskId: string;
  pinned: boolean;
}): Run & { title: string } {
  const time = new Date().toISOString();
  return {
    id: taskId,
    taskId,
    sessionId: taskId,
    agentId: "sidebar-agent",
    organizationId: "test-org",
    actorKind: "user",
    actorId: "test-user-admin",
    actorUserId: "test-user-admin",
    title: `${pinned ? "Pinned" : "Recent"} ${taskId}`,
    pinnedAt: pinned ? time : null,
    startedAt: time,
    endedAt: time,
    stateChangedAt: time,
    state: "TASK_STATE_COMPLETED",
    workloadName: "sidebar-run",
    backend: "kubernetes",
    runtimeScope: "test",
    virtualApiKeyId: null,
    gatewayTokenId: null,
    oauthClientId: null,
    hardDeadlineAt: time,
    lastModelActivityAt: null,
    attentionState: null,
    statusReason: null,
    failure: null,
    projectId: null,
    llmSessionId: taskId,
    prompt: "Review the sidebar pagination",
    projectName: null,
    projectIcon: null,
    terminalRetained: false,
    runtimeLimits: null,
    agent: { id: "sidebar-agent", name: "Sidebar agent", icon: null },
  };
}
