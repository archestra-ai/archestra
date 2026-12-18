import { expect, test } from "./fixtures";

// The Connect page on a deployment that serves the `archestra` app. The page
// has one action, "Get the app": its click downloads the app for this
// browser's system. The CLI's one command is a switch away in the same card, and one
// link lets an app that is on the computer already sign in.
// When the app opens the page for its sign-in, the same card asks to approve
// it. Once the app holds a sign-in, the page says so without a reload and
// lists the reader's agents.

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

/** One computer the app is signed in on, with what its app reports. */
const DEVICES = [
  {
    id: "5b0f4c53-3a0c-4a4e-9a52-0d6f0c8d2b11",
    name: "work-laptop",
    platform: "macos",
    signedInAt: "2026-01-01T00:00:00.000Z",
    lastActiveAt: "2026-01-02T00:00:00.000Z",
    online: true,
    agents: [{ clientId: "claude-code", name: "Claude Code" }],
    programVersion: "0.4.0",
    programUpdate: null,
    programAutoUpdate: true,
    servers: [],
  },
];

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

test("the one action downloads the app for this system, with no dialog", async ({
  page,
  mswControl,
}, testInfo) => {
  await mswControl.use({
    method: "get",
    url: "/api/archestra-cli/connect-manifest",
    body: MANIFEST,
  });
  await page.goto("/connection");

  // Nothing is listed until an agent is connected.
  await expect(page.getByRole("table")).toHaveCount(0);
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
  await expect(page.getByRole("dialog")).toHaveCount(0);

  // The download is taken: the same button signs the app in now, in the
  // same place, and the line under it brings the download back.
  const toCli = page.getByRole("button", { name: "CLI installation" });
  const switchAt = await toCli.boundingBox();
  const signIn = page.getByRole("button", {
    name: "Connect this computer",
  });
  await expect(signIn).toBeVisible();
  await expect(get).toHaveCount(0);
  await expect(page.getByText("Already have the app?")).toHaveCount(0);
  await testInfo.attach("after-the-download", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
  await page.getByRole("button", { name: "Download the app again" }).click();
  await expect(get).toBeVisible();
  await expect(signIn).toHaveCount(0);
  await expect(
    page.getByText("Already have the app? Connect this computer."),
  ).toBeVisible();
  expect(await toCli.boundingBox()).toEqual(switchAt);
});

test("the card switches to the CLI install, and connects a computer that has the app", async ({
  page,
  mswControl,
}, testInfo) => {
  await mswControl.use({
    method: "get",
    url: "/api/archestra-cli/connect-manifest",
    body: MANIFEST,
  });
  await page.goto("/connection");

  const get = page.getByRole("link", { name: GET_THE_APP });

  // A computer that has the app signs in by a link with this address.
  await expect(
    page.getByText("Already have the app? Connect this computer."),
  ).toBeVisible();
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
  // It installs the app and signs it in to this deployment. Playwright's
  // desktop Chrome reports Windows, so the command starts as PowerShell's.
  await expect(prompt.locator("pre")).toContainText(
    "/api/archestra-cli/install.ps1",
  );
  await expect(prompt.locator("pre")).toContainText(
    /login --url http:\/\/127\.0\.0\.1:\d+/,
  );
  // The switch names the way back, and stays where it was.
  expect(await toApp.boundingBox()).toEqual(before);
  await testInfo.attach("cli-installation", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
  // The other systems' command is a toggle away.
  await page.getByRole("tab", { name: "macOS / Linux" }).click();
  await expect(prompt.locator("pre")).toContainText(
    "/api/archestra-cli/install.sh",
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

  // The reader approves the app's sign-in in another tab; the page asks again.
  await mswControl.use({
    method: "get",
    url: "/api/connected-clients",
    body: SIGNED_IN,
  });

  // The page becomes what the agents get, with how each part is connected,
  // and the reader's agents.
  const agents = page.getByRole("region", {
    name: "Your local agents (work-laptop)",
  });
  await expect(agents).toBeVisible();
  await expect(page.getByRole("link", { name: GET_THE_APP })).toHaveCount(0);
  const tiles = page.getByRole("region", { name: "What your agents get" });
  await expect(tiles).toContainText("Connected");
  // An agent's row has its own state only: a dot on its logo, and a word.
  const row = agents.getByRole("row", { name: /Claude Code/ });
  await expect(row).toContainText("Connected");

  // A tile opens what it holds, and that only.
  await tiles.getByRole("button", { name: /MCP tools/ }).click();
  const dialog = page.getByRole("dialog", { name: "MCP servers" });
  await expect(
    dialog.getByRole("textbox", { name: "Search servers" }),
  ).toBeVisible();
  await expect(dialog.getByRole("tab")).toHaveCount(0);
  await page.keyboard.press("Escape");
  await testInfo.attach("connected", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
});

test("the app's sign-in is approved in the main card, with no setup options", async ({
  page,
  mswControl,
}, testInfo) => {
  await mswControl.registerMany([
    {
      method: "get",
      url: "/api/archestra-cli/connect-manifest",
      body: MANIFEST,
    },
    {
      method: "get",
      url: "/api/client-connections/sign-in-1",
      body: {
        id: "sign-in-1",
        clientId: "claude-code",
        platform: "macos",
        exclude: [],
        gateway: null,
        plugins: null,
        deviceName: "work-laptop",
        userCode: "WXYZ-2345",
        expiresAt: "2099-01-01T00:00:00.000Z",
        kind: "batch",
        signIn: true,
        clients: [
          {
            clientId: "claude-code",
            mode: "new",
            previous: null,
            revokedInArchestra: false,
          },
        ],
      },
    },
    {
      method: "post",
      url: "/api/client-connections/sign-in-1/decision",
      body: { status: "approved", clientId: "claude-code", platform: "macos" },
    },
  ]);
  // The address the app opens.
  await page.goto("/connection?platform=macos&connectRequest=sign-in-1");

  // The same page: its main card asks for the approval, in the same shape.
  await expect(
    page.getByRole("region", { name: "The Archestra app" }),
  ).toBeVisible();
  const approval = page.getByRole("region", { name: "Approve the sign-in" });
  await expect(approval).toContainText("WXYZ-2345");
  await expect(approval).toContainText("work-laptop");
  await expect(page.getByRole("link", { name: GET_THE_APP })).toHaveCount(0);
  // One checkbox, for the code: nothing is chosen per agent.
  await expect(page.getByRole("checkbox")).toHaveCount(1);
  await testInfo.attach("approve-the-sign-in", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });

  const approve = approval.getByRole("button", {
    name: "Connect this computer",
  });
  await expect(approve).toBeDisabled();
  await approval.getByRole("checkbox").check();
  await approve.click();

  // Approved: the address is the page's own again, with no request in it,
  // and the computer has its row at once.
  await expect(page).toHaveURL(/\/connection$/);
  await expect(
    page
      .getByRole("region", { name: "Your devices" })
      .getByRole("row", { name: /work-laptop/ }),
  ).toContainText("Connecting…");
  // The page is the reader's agents from here on.
  await expect(
    page.getByRole("region", { name: /^Your local agents/ }),
  ).toBeVisible();
  await expect(approval).toHaveCount(0);
});

test("a page opened for a request that is gone is the usual page, with no request in its address", async ({
  page,
  mswControl,
}, testInfo) => {
  await mswControl.registerMany([
    {
      method: "get",
      url: "/api/archestra-cli/connect-manifest",
      body: MANIFEST,
    },
    // A computer of the reader is signed in, with an agent.
    { method: "get", url: "/api/connected-clients", body: SIGNED_IN },
    { method: "get", url: "/api/connected-devices", body: DEVICES },
    // The request this page was opened for is gone: answered, or expired.
    {
      method: "get",
      url: "/api/client-connections/sign-in-gone",
      status: 410,
      body: { error: { message: "This request expired.", type: "gone" } },
    },
  ]);
  await page.goto("/connection?platform=macos&connectRequest=sign-in-gone");

  await expect(page).toHaveURL(/\/connection$/);
  // The signed-in page: the devices and the agents, and no download.
  await expect(
    page.getByRole("region", { name: "Your devices" }),
  ).toBeVisible();
  await expect(
    page.getByRole("region", { name: /^Your local agents/ }),
  ).toBeVisible();
  await expect(page.getByRole("link", { name: GET_THE_APP })).toHaveCount(0);
  await expect(
    page.getByRole("heading", { name: "Connection request expired" }),
  ).toHaveCount(0);
  await testInfo.attach("gone-request-while-signed-in", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
});

test("a page that asks for an approval says nothing of what is signed in already", async ({
  page,
  mswControl,
}) => {
  await mswControl.registerMany([
    {
      method: "get",
      url: "/api/archestra-cli/connect-manifest",
      body: MANIFEST,
    },
    { method: "get", url: "/api/connected-clients", body: SIGNED_IN },
    { method: "get", url: "/api/connected-devices", body: DEVICES },
    {
      method: "get",
      url: "/api/client-connections/sign-in-2",
      body: {
        id: "sign-in-2",
        clientId: "claude-code",
        platform: "macos",
        exclude: [],
        gateway: null,
        plugins: null,
        deviceName: "home-desktop",
        userCode: "WXYZ-2345",
        expiresAt: "2099-01-01T00:00:00.000Z",
        kind: "batch",
        signIn: true,
        clients: [
          {
            clientId: "claude-code",
            mode: "new",
            previous: null,
            revokedInArchestra: false,
          },
        ],
      },
    },
  ]);
  await page.goto("/connection?platform=macos&connectRequest=sign-in-2");

  await expect(
    page.getByRole("region", { name: "Approve the sign-in" }),
  ).toContainText("Connect home-desktop.");
  // The page from before the sign-in: no devices, no agents, and tiles with
  // no state.
  await expect(page.getByRole("region", { name: "Your devices" })).toHaveCount(
    0,
  );
  await expect(
    page.getByRole("region", { name: /^Your local agents/ }),
  ).toHaveCount(0);
  const ready = page.getByRole("region", { name: "Ready for you now" });
  await expect(ready).toBeVisible();
  await expect(ready).not.toContainText("Connected");
});

test("the signed-in page starts with the reader's devices, and one Revoke ends a whole computer", async ({
  page,
  mswControl,
}, testInfo) => {
  await mswControl.registerMany([
    {
      method: "get",
      url: "/api/archestra-cli/connect-manifest",
      body: MANIFEST,
    },
    { method: "get", url: "/api/connected-clients", body: SIGNED_IN },
    { method: "get", url: "/api/connected-devices", body: DEVICES },
    {
      method: "delete",
      url: `/api/connected-devices/${DEVICES[0].id}`,
      body: { success: true },
    },
  ]);
  await page.goto("/connection");

  // The devices come first, right under the heading of the page.
  const sections = page.locator("section[aria-labelledby]");
  await expect(sections.first()).toHaveAttribute(
    "aria-labelledby",
    "connect-devices-title",
  );
  const devices = page.getByRole("region", { name: "Your devices" });
  const row = devices.getByRole("row", { name: /work-laptop/ });
  await expect(row).toContainText("Now");
  await expect(devices.getByRole("columnheader")).toHaveText([
    "Device",
    /Last active/,
  ]);
  // One device is the whole computer: no separate word of an MCP bridge.
  await expect(devices).not.toContainText(/bridge/i);
  await testInfo.attach("devices", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });

  // One more computer: the last row of the table. Its button connects
  // this computer; then the app as a download or with the CLI's command.
  const newDevice = devices.getByRole("row").last();
  await expect(
    newDevice.getByRole("button", { name: "Connect new device" }),
  ).toBeVisible();
  await expect(
    newDevice.getByRole("button", { name: "Connect this computer" }),
  ).toHaveCount(0);
  await expect(
    newDevice.getByRole("link", { name: "Download app" }),
  ).toHaveAttribute("href", "/api/archestra-cli/windows-x86_64");
  await expect(newDevice.locator("pre")).toHaveCount(0);
  await newDevice.getByRole("button", { name: "CLI install" }).click();
  await expect(newDevice.locator("pre")).toContainText(
    "/api/archestra-cli/install.ps1",
  );
  await testInfo.attach("new-device", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });

  await row.getByRole("button", { name: "Revoke work-laptop" }).click();
  const dialog = page.getByRole("dialog", { name: "Revoke work-laptop?" });
  await expect(dialog).toContainText(
    "Signs this device out of Archestra and disconnects its agents and MCP servers. You can sign in again anytime.",
  );
  await testInfo.attach("revoke-dialog", {
    body: await dialog.screenshot(),
    contentType: "image/png",
  });
  // The computer is revoked: the page reads what is signed in again.
  await mswControl.registerMany([
    { method: "get", url: "/api/connected-devices", body: [] },
    {
      method: "get",
      url: "/api/connected-clients",
      body: { appSignedIn: false, clients: [] },
    },
  ]);
  const revoked = page.waitForRequest(
    (request) =>
      request.method() === "DELETE" &&
      request.url().endsWith(`/api/connected-devices/${DEVICES[0].id}`),
  );
  await dialog.getByRole("button", { name: "Revoke" }).click();
  await revoked;

  // Nothing is signed in any more: the page is the one that offers the app.
  await expect(page.getByRole("link", { name: GET_THE_APP })).toBeVisible();
  await expect(devices).toHaveCount(0);
});
