import { expect, test } from "./fixtures";

const taskId = "12345678-abcd-4000-8000-123456789abc";
const reviewUrl = `/api/agent-runs/${taskId}/openappa-review`;

test("the run owner answers the review the run waits on", async ({
  page,
  mswControl,
  request,
}) => {
  await mswControl.registerMany([
    ...(await runPage(request, "owner")),
    {
      method: "get",
      url: reviewUrl,
      body: {
        offerId: "offer-1",
        digest: "digest-1",
        text: "Review this call.",
        tool: "tracker__create_issue",
        arguments: '{"title":"Hello"}',
        coverage: ["Everyone can read the issue"],
        expiresAt: "2099-01-01T00:00:00Z",
      },
    },
    {
      method: "post",
      url: reviewUrl,
      body: { offerId: "offer-1", decision: "approve" },
    },
  ]);
  await page.goto(`/chat/runs/${taskId}`);
  const card = page.getByRole("region", { name: "Approval needed" });
  await expect(card).toContainText("tracker__create_issue");
  await expect(card).toContainText("title: Hello");
  // What approving also accepts sits with the full arguments.
  await expect(card).not.toContainText("Everyone can read the issue");
  await card.getByRole("button", { name: "Details" }).click();
  await expect(
    page.getByRole("region", { name: "Approval details" }),
  ).toContainText("Everyone can read the issue");

  const posted = page.waitForRequest(
    (call) => call.method() === "POST" && call.url().endsWith(reviewUrl),
  );
  await card.getByRole("button", { name: "Approve", exact: true }).click();
  // The answer names the review as it was shown.
  expect((await posted).postDataJSON()).toEqual({
    offerId: "offer-1",
    digest: "digest-1",
    decision: "approve",
  });
  await mswControl.use({ method: "get", url: reviewUrl, body: null });
  await expect(card).toBeHidden();
});

test("a viewer who cannot attach to the run is not asked", async ({
  page,
  mswControl,
  request,
}) => {
  let asked = false;
  page.on("request", (call) => {
    if (call.url().endsWith(reviewUrl)) asked = true;
  });
  await mswControl.registerMany(await runPage(request, "viewer"));
  await page.goto(`/chat/runs/${taskId}`);
  await expect(
    page.getByRole("heading", { name: "Weekly report" }),
  ).toBeVisible();
  await expect(
    page.getByRole("button", { name: "Approve", exact: true }),
  ).toHaveCount(0);
  expect(asked).toBe(false);
});

async function runPage(
  request: import("@playwright/test").APIRequestContext,
  viewerRole: "owner" | "viewer",
) {
  const config = await (
    await request.get("/internal-test/api/api/config")
  ).json();
  return [
    {
      method: "get" as const,
      url: "/api/config",
      body: { ...config, features: { ...config.features, agentRuntime: true } },
    },
    {
      method: "get" as const,
      url: "/api/agent-runs",
      body: { data: [], pagination: {} },
    },
    {
      method: "get" as const,
      url: `/api/agent-runs/${taskId}`,
      body: {
        taskId,
        sessionId: taskId,
        title: "Weekly report",
        viewerRole,
        canAttach: viewerRole === "owner",
        state: "TASK_STATE_WORKING",
        attentionState: "input_required",
        startedAt: new Date().toISOString(),
        endedAt: null,
        hardDeadlineAt: "2099-01-01T00:00:00Z",
        agent: { id: "demo-agent", name: "Demo agent", icon: null },
        workspace: null,
      },
    },
  ];
}
