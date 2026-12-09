import type { Page } from "@playwright/test";
import { expect, test } from "./fixtures";

const accountUrl = "/api/agent-runtime/claude-code/account";
const awaitingCode = {
  state: "awaiting_code",
  flowId: "00000000-0000-4000-8000-000000000001",
  authorizationUrl: "https://claude.ai/oauth/authorize",
};

test.beforeEach(async ({ mswControl, request }) => {
  const config = (await (
    await request.get("/internal-test/api/api/config")
  ).json()) as { features: Record<string, unknown> };
  await mswControl.registerMany([
    {
      method: "get",
      url: "/api/config",
      body: { ...config, features: { ...config.features, agentRuntime: true } },
    },
    {
      method: "get",
      url: "/api/agent-runs",
      body: { data: [], pagination: {} },
    },
    { method: "get", url: accountUrl, body: { state: "disconnected" } },
  ]);
});

test("a connected Claude Code user connects their Claude subscription in the dialog Model Providers opens", async ({
  page,
  mswControl,
}, testInfo) => {
  const starts: string[] = [];
  page.on("request", (request) => {
    if (request.method() === "POST" && request.url().endsWith(accountUrl))
      starts.push(request.url());
  });
  const status = page.getByRole("region", { name: "Connection status" });
  const card = page.getByRole("region", {
    name: "Use your Claude subscription",
  });

  await page.goto("/connection?clientId=claude-code");
  await page
    .getByRole("region", { name: "Connect", exact: true })
    .getByRole("button", { name: "Copy", exact: true })
    .click();
  await expect(status).toContainText("Waiting for approval");
  await expect(card).toHaveCount(0);
  await page.getByRole("button", { name: "Done? Show the next step" }).click();

  // The card Model Providers shows for Claude, under the Connected card.
  const connect = card.getByRole("button", { name: "Connect", exact: true });
  await expect(connect).toBeEnabled();
  await expect(card).toContainText("Not connected");
  await expect(card.getByRole("note")).toHaveText(
    "This subscription works only with Claude Code agent runtimes.",
  );
  expect(starts).toEqual([]);
  const statusBox = await status.boundingBox();
  const cardBox = await card.boundingBox();
  if (!statusBox || !cardBox)
    throw new Error("The Connected card and the subscription card must show");
  expect(statusBox.y + statusBox.height).toBeLessThanOrEqual(cardBox.y);
  await page.screenshot({
    path: testInfo.outputPath("subscription-card.png"),
    fullPage: true,
  });

  await mswControl.registerMany([
    { method: "post", url: accountUrl, body: awaitingCode },
    { method: "get", url: accountUrl, body: awaitingCode },
  ]);
  await connect.focus();
  await page.keyboard.press("Enter");

  // Its dialog, as on Model Providers: the sign-in starts as it opens.
  const dialog = page.getByRole("dialog", { name: "Connect Claude Code" });
  await expect(
    dialog.getByRole("link", { name: "Open Claude" }),
  ).toHaveAttribute("href", awaitingCode.authorizationUrl);
  expect(starts).toHaveLength(1);
  await dialog.screenshot({ path: testInfo.outputPath("sign-in-dialog.png") });

  await dialog.getByLabel("Authorization code").fill("example-code");
  await mswControl.registerMany([
    {
      method: "post",
      url: `${accountUrl}/complete`,
      body: { state: "connected" },
    },
    { method: "get", url: accountUrl, body: { state: "connected" } },
  ]);
  await dialog.getByRole("button", { name: "Complete sign-in" }).click();

  await expect(page.getByRole("dialog")).toHaveCount(0);
  // The same card, its status row now saying so.
  await expect(card).toContainText("Connected");
  await expect(card).not.toContainText("Not connected");
  await expect(
    card.getByRole("button", { name: "Manage", exact: true }),
  ).toBeVisible();
  await expect(
    card.getByRole("button", { name: "Disconnect", exact: true }),
  ).toBeVisible();
});

test("a vendor's Connect opens the sign-in dialog Model Providers opens, and the card fits a phone", async ({
  page,
}, testInfo) => {
  await page.setViewportSize({ width: 390, height: 844 });
  await page.goto("/connection?clientId=codex");
  await page
    .getByRole("region", { name: "Connect", exact: true })
    .getByRole("button", { name: "Copy", exact: true })
    .click();
  await page.getByRole("button", { name: "Done? Show the next step" }).click();

  const card = page.getByRole("region", {
    name: "Use your ChatGPT subscription",
  });
  const connect = card.getByRole("button", { name: "Connect", exact: true });
  await expect(connect).toBeEnabled();
  await expectNoSidewaysScroll(page);
  const box = await card.boundingBox();
  if (!box) throw new Error("The subscription card must show");
  expect(box.x).toBeGreaterThanOrEqual(0);
  expect(box.x + box.width).toBeLessThanOrEqual(390);
  await card.screenshot({ path: testInfo.outputPath("card-phone.png") });

  await connect.focus();
  await page.keyboard.press("Enter");
  const dialog = page.getByRole("dialog", { name: "Sign in with ChatGPT" });
  await expect(
    dialog.getByRole("button", { name: "Sign in with ChatGPT" }),
  ).toBeVisible();
  await dialog.screenshot({ path: testInfo.outputPath("sign-in-dialog.png") });

  // Closing it hands the keyboard back to Connect.
  await page.keyboard.press("Escape");
  await expect(dialog).toHaveCount(0);
  await expect(connect).toBeFocused();
});

async function expectNoSidewaysScroll(page: Page) {
  expect(
    await page.evaluate(
      () =>
        document.documentElement.scrollWidth -
        document.documentElement.clientWidth,
    ),
  ).toBeLessThanOrEqual(0);
}
