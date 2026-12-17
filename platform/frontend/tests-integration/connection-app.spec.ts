import { expect, test } from "./fixtures";

// The Connect page on a deployment that serves the `archestra` app. The page
// has one action, "Get the app": its click downloads the app for the
// reader's system and opens two steps, where another system and the terminal
// install are a pick away, and one link lets the app on the computer sign in.
// Once the app holds a sign-in, the page says so without a reload and lists
// the reader's agents.

/** The link to the app, with the page's origin (127.0.0.1 and a port). */
const CONNECT_LINK =
  /^archestra:\/\/connect\?url=http%3A%2F%2F127\.0\.0\.1%3A\d+$/;
const GET_THE_APP = "Get the Archestra app";

const app = (id: string, label: string) => ({
  id,
  label,
  enabled: true,
  hasPlan: true,
  revision: 1,
  minProgramVersion: null,
  command: id,
  detect: [],
  footprint: [],
  quitsApp: false,
});

const MANIFEST = {
  format: 1,
  deploymentId: null,
  appName: "Archestra",
  programVersion: "0.4.0",
  programSha256: null,
  appTargets: ["darwin-arm64", "darwin-x86_64"],
  minProgramVersion: "0.2.0",
  mcpToolPrefix: "archestra__",
  resultFields: ["parts", "signIn"],
  startFields: ["exclude"],
  setupRefresh: true,
  cliGrant: true,
  platformVersion: "1.6.0",
  icon: null,
  apps: [app("claude-code", "Claude Code"), app("codex", "Codex")],
};

const SIGNED_IN = {
  appSignedIn: true,
  clients: [
    {
      clientId: "claude-code",
      name: "Claude Code",
      lastConnectedAt: "2026-01-02T00:00:00.000Z",
      deviceNames: ["work-laptop"],
      lastSeenAt: null,
      parts: [
        { part: "tools", label: "MCP gateway", state: "done" },
        { part: "skills", label: "Skills", state: "done" },
      ],
    },
  ],
};

test.use({ viewport: { width: 1440, height: 1000 } });

test("a deployment that does not serve the app offers no download", async ({
  page,
}) => {
  await page.goto("/connection");
  await expect(
    page.getByRole("heading", { name: /Bring the agents on your computer/ }),
  ).toBeVisible();
  await expect(
    page.getByText("The Archestra app is not available here yet"),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: GET_THE_APP })).toHaveCount(0);
  // What the organization has ready shows either way.
  await expect(
    page.getByRole("region", { name: "Ready for you now" }),
  ).toBeVisible();
});

test("the one action downloads the app for this system and opens the steps", async ({
  page,
  mswControl,
}, testInfo) => {
  await mswControl.use({
    method: "get",
    url: "/api/archestra-cli/connect-manifest",
    body: MANIFEST,
  });
  await page.goto("/connection");

  // Before anything is connected the table is an example, under one line.
  await expect(
    page.getByRole("heading", { name: "After you connect" }),
  ).toBeVisible();
  await expect(
    page.getByText("Your agents and computers show up here"),
  ).toBeVisible();
  await testInfo.attach("before-the-app", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });

  // Playwright's desktop Chrome reports Windows.
  const get = page.getByRole("link", { name: GET_THE_APP });
  await expect(get).toHaveAttribute(
    "href",
    "/api/archestra-cli/windows-x86_64",
  );
  const downloaded = page.waitForEvent("download");
  await get.click();
  expect(new URL((await downloaded).url()).pathname).toBe(
    "/api/archestra-cli/windows-x86_64",
  );

  const dialog = page.getByRole("dialog", { name: GET_THE_APP });
  await expect(dialog).toBeVisible();
  await expect(dialog).toContainText("Open archestra.exe");
  await expect(dialog.getByRole("status")).toHaveText(
    "Waiting for the app to sign in…",
  );
  // The app learns this deployment from the link: its address and no more.
  await expect(
    dialog.getByRole("link", { name: "Connect this computer" }),
  ).toHaveAttribute("href", CONNECT_LINK);

  // Another system is a pick away: a Mac gets the app on its disk image.
  await dialog.getByRole("combobox", { name: "Platform" }).click();
  await page.getByRole("option", { name: "macOS, Apple silicon" }).click();
  const forMac = dialog.getByRole("link", { name: "Download" });
  await expect(forMac).toHaveAttribute(
    "href",
    "/api/archestra-cli/darwin-arm64/app",
  );
  await expect(forMac).toHaveAttribute("download", "Archestra.dmg");
  await expect(dialog).toContainText("drag Archestra to Applications");
  await testInfo.attach("the-steps", {
    body: await dialog.screenshot(),
    contentType: "image/png",
  });
});

test("the card picks the system, switches to the CLI install, and connects a computer that has the app", async ({
  page,
  mswControl,
}, testInfo) => {
  await mswControl.use({
    method: "get",
    url: "/api/archestra-cli/connect-manifest",
    body: MANIFEST,
  });
  await page.goto("/connection");

  // The system is a pick away on the page, before any download.
  const get = page.getByRole("link", { name: GET_THE_APP });
  await page.getByRole("combobox", { name: "Platform" }).click();
  await page.getByRole("option", { name: "Linux, ARM64" }).click();
  await expect(get).toHaveAttribute("href", "/api/archestra-cli/linux-arm64");
  await expect(get).toHaveAttribute("download", "archestra");

  // A computer that has the app connects by a link with this address.
  await expect(
    page.getByRole("link", { name: "Connect this computer" }),
  ).toHaveAttribute("href", CONNECT_LINK);

  // The CLI's one command takes the download's place in the card: no dialog.
  const toCli = page.getByRole("button", { name: "CLI installation" });
  const toApp = page.getByRole("button", { name: "Desktop app" });
  const before = await toCli.boundingBox();
  await toCli.click();
  const prompt = page.getByRole("region", { name: "CLI installation" });
  await expect(page.getByRole("dialog")).toHaveCount(0);
  await expect(get).toHaveCount(0);
  // It installs the app and signs it in to this deployment.
  await expect(prompt.locator("pre")).toContainText(
    "/api/archestra-cli/install.sh",
  );
  await expect(prompt.locator("pre")).toContainText(
    /archestra login --url http:\/\/127\.0\.0\.1:\d+/,
  );
  // The switch names the way back, and stays where it was.
  expect(await toApp.boundingBox()).toEqual(before);
  await testInfo.attach("cli-installation", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
  await page.getByRole("tab", { name: "Windows" }).click();
  await expect(prompt.locator("pre")).toContainText(
    "/api/archestra-cli/install.ps1",
  );

  // And back to the download.
  await toApp.click();
  await expect(get).toBeVisible();
  expect(await toCli.boundingBox()).toEqual(before);
});

test("the page shows the app as connected once it signs in, without a reload", async ({
  page,
  mswControl,
}, testInfo) => {
  await mswControl.use({
    method: "get",
    url: "/api/archestra-cli/connect-manifest",
    body: MANIFEST,
  });
  await page.goto("/connection");
  const downloaded = page.waitForEvent("download");
  await page.getByRole("link", { name: GET_THE_APP }).click();
  await downloaded;
  const dialog = page.getByRole("dialog", { name: GET_THE_APP });
  await expect(dialog).toBeVisible();

  // The reader approves the app's sign-in in another tab; the page asks again.
  await mswControl.use({
    method: "get",
    url: "/api/connected-clients",
    body: SIGNED_IN,
  });

  await expect(
    page.getByRole("heading", { name: "The Archestra app is connected" }),
  ).toBeVisible();
  await expect(dialog).toHaveCount(0);
  await expect(page.getByRole("link", { name: GET_THE_APP })).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "Your agents" }),
  ).toBeVisible();
  const row = page.getByRole("row", { name: /Claude Code/ });
  await expect(row).toContainText("On work-laptop");
  await expect(
    page.getByText("Your agents and computers show up here"),
  ).toHaveCount(0);
  await testInfo.attach("connected", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
});
