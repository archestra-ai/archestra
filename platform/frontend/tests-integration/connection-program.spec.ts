import type { Download, Locator, Page } from "@playwright/test";
import { expect, test } from "./fixtures";

// Claude Code on a deployment that serves the `archestra` program and has
// Claude Code's plan. The program's download is a card of its own above the
// setup card, on every system. On Windows and Linux the setup card has one
// button: it makes a connect run and opens the program's `archestra://` link
// with it; when nothing takes the run, the page downloads the program, and
// once the program takes the run, the page shows its status. macOS has the
// same button where the deployment serves the macOS app (Archestra.app on a
// disk image), which it downloads in place of the program file; without the app
// macOS gets the command. "Or connect with the CLI" shows the command where the button is. The
// command is one line on every system and names this deployment by the host
// of the page's address. It opens the approval page in a new browser tab,
// whose approval the Connect page hears. After a download for macOS or
// Linux the download card has the line that starts the file, whose first
// copy saves archestra-context.json, the file that names the deployment.

const REQUEST_ID = "program-request-1";
const REQUEST = {
  id: REQUEST_ID,
  clientId: "claude-code",
  platform: "linux",
  exclude: [],
  gateway: null,
  plugins: null,
  deviceName: "work-laptop",
  userCode: "WXYZ-2345",
  expiresAt: "2099-01-01T00:00:00.000Z",
  kind: "batch",
  clients: [
    {
      clientId: "claude-code",
      mode: "new",
      previous: null,
      revokedInArchestra: false,
    },
  ],
};

/** The run the page makes for its click. */
const RUN_ID = "0123456789abcdef0123456789abcdef";
const LATER = "2099-01-01T00:00:00.000Z";
/** The link to the program, with the page's origin (127.0.0.1 and a port). */
const CONNECT_LINK = new RegExp(
  `^archestra://connect\\?url=http%3A%2F%2F127\\.0\\.0\\.1%3A\\d+&app=claude-code&run=${RUN_ID}$`,
);
/** The file that names this deployment: it carries the page's host and port. */
const CONTEXT_FILE = /^archestra-context-127\.0\.0\.1-\d+\.json$/;
/** The link that adds this deployment to a program the person has. */
const ADD_LINK = /^archestra:\/\/context\?url=http%3A%2F%2F127\.0\.0\.1%3A\d+$/;
/** The setup card's command: it names the deployment by the page's host. */
const COMMAND = /^\$ archestra connect claude-code --host 127\.0\.0\.1:\d+$/;
/** The line that starts a file downloaded for macOS or Linux. */
const FIRST_START =
  "$ chmod +x ~/Downloads/archestra && ~/Downloads/archestra setup";
const CARD_NAME = "Download Archestra desktop app";
/** The lines that once told a person how to open a file they downloaded. */
const NOTE_ON_THE_FILE =
  /Open the file you downloaded|Or press|sets itself up|Then press Connect/;
const USE_THE_COMMAND = "Or connect with the CLI";
const USE_THE_BUTTON = "Or use the desktop app";
const connectButton = (band: Locator) =>
  band.getByRole("button", { name: "Connect", exact: true });
/** The card of its own for the program's download. */
const downloadCard = (page: Page) =>
  page.getByRole("region", { name: CARD_NAME });
/** The card's one download of the program. */
const downloadLink = (page: Page) =>
  downloadCard(page).getByRole("link", { name: /^Download for / });
/**
 * The command boxes a person sees under `root`: the hidden box that only
 * keeps the size of the Connect button's box is not one.
 */
const commands = (root: Locator) => root.locator("pre:not([data-sizer] pre)");
/** What the page downloaded, by the path of each file. */
const pathsOf = (downloads: Download[]) =>
  downloads.map((download) => new URL(download.url()).pathname);

test.use({ viewport: { width: 1440, height: 1000 } });

test.beforeEach(async ({ mswControl }) => {
  await mswControl.registerMany([
    {
      method: "get",
      url: "/api/archestra-cli/connect-manifest",
      body: {
        format: 1,
        deploymentId: null,
        appName: "Archestra",
        programVersion: "0.2.0",
        programSha256: null,
        appTargets: [],
        minProgramVersion: "0.2.0",
        mcpToolPrefix: "archestra__",
        resultFields: ["parts", "signIn"],
        setupRefresh: true,
        platformVersion: "1.6.0",
        icon: null,
        apps: [
          {
            id: "claude-code",
            label: "Claude Code",
            enabled: true,
            hasPlan: true,
            revision: 1,
            minProgramVersion: null,
            command: "claude",
            detect: [],
            footprint: [],
            quitsApp: false,
          },
        ],
      },
    },
    {
      method: "post",
      url: "/api/client-connections/runs",
      body: { id: RUN_ID, expiresAt: LATER },
    },
    {
      method: "get",
      url: `/api/client-connections/runs/${RUN_ID}`,
      body: { state: "waiting", clientId: "claude-code", expiresAt: LATER },
    },
  ]);
});

test("one Connect button on Windows under the download card; the command on request, and a download for any system", async ({
  page,
}, testInfo) => {
  await page.goto("/connection?clientId=claude-code");
  const band = page.getByRole("region", { name: "Connect", exact: true });
  const card = downloadCard(page);
  const command = commands(band);
  const download = downloadLink(page);

  // Playwright's desktop Chrome reports Windows: the download card, then one
  // button in the setup card, nothing else.
  await expect(card.getByRole("heading", { name: CARD_NAME })).toBeVisible();
  await expect(download).toHaveAttribute(
    "href",
    "/api/archestra-cli/windows-x86_64",
  );
  await expect(download).toHaveAttribute("download", "archestra.exe");
  await expect(
    band.getByRole("heading", { name: "Set up Claude Code on this computer" }),
  ).toBeVisible();
  await expect(connectButton(band)).toBeEnabled();
  await expect(command).toHaveCount(0);
  await expect(band.getByRole("link", { name: /^Download/ })).toHaveCount(0);
  await expect(
    band.getByRole("combobox", { name: "Download for" }),
  ).toHaveCount(0);
  // A person who has the program adds this deployment to it by a link,
  // which a browser on Windows opens, or by its profile.
  await expect(card).toContainText(
    "Already have the app? Add this deployment to it, or download its profile.",
  );
  await expect(
    card.getByRole("link", { name: "Add this deployment to it" }),
  ).toHaveAttribute("href", ADD_LINK);
  await expect(
    card.getByRole("link", { name: "download its profile" }),
  ).toHaveAttribute("href", "/api/archestra-cli/context");
  await testInfo.attach("one-button", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });

  await band.getByRole("button", { name: USE_THE_COMMAND }).click();
  // The command replaces the button, and names this deployment.
  await expect(
    band.getByRole("heading", { name: "Run the command in your terminal" }),
  ).toBeVisible();
  await expect(connectButton(band)).toHaveCount(0);
  await expect(command).toHaveCount(1);
  await expect(command).toHaveText(COMMAND);
  await expect(band).toContainText(
    "First time with this deployment on this computer? Download its profile, then run archestra context add with the file.",
  );
  await expect(
    band.getByRole("link", { name: "Download its profile" }),
  ).toHaveAttribute("download", CONTEXT_FILE);
  // The system is the download card's to pick. The command is the same on
  // every system.
  await expect(
    page.getByRole("combobox", { name: "Download for" }),
  ).toHaveCount(1);
  const target = card.getByRole("combobox", { name: "Download for" });
  await target.click();
  await page.getByRole("option", { name: "macOS, Apple silicon" }).click();
  await expect(download).toHaveAttribute(
    "href",
    "/api/archestra-cli/darwin-arm64",
  );
  await expect(download).toHaveAttribute("download", "archestra");
  await expect(command).toHaveText(COMMAND);
  await target.click();
  await page.getByRole("option", { name: "Windows, x64" }).click();
  await expect(download).toHaveAttribute(
    "href",
    "/api/archestra-cli/windows-x86_64",
  );
  await expect(download).toHaveAttribute("download", "archestra.exe");
  await expect(command).toHaveText(COMMAND);
  await testInfo.attach("program-command", {
    body: await band.screenshot(),
    contentType: "image/png",
  });

  // Back to the button; the download card stays.
  await band.getByRole("button", { name: USE_THE_BUTTON }).click();
  await expect(connectButton(band)).toBeVisible();
  await expect(command).toHaveCount(0);
  await expect(download).toBeVisible();
});

test("the download card installs the CLI with a terminal command on request, and the setup card follows with its command", async ({
  page,
}, testInfo) => {
  await page.goto("/connection?clientId=claude-code");
  const band = page.getByRole("region", { name: "Connect", exact: true });
  await expect(connectButton(band)).toBeEnabled();

  await downloadCard(page)
    .getByRole("button", { name: "Or install with the CLI" })
    .click();
  const card = page.getByRole("region", { name: "Install Archestra CLI" });
  await expect(
    card.getByRole("heading", { name: "Install Archestra CLI" }),
  ).toBeVisible();
  // PowerShell first on Windows: it installs, then adds this deployment.
  const install = commands(card);
  await expect(install).toHaveCount(1);
  await expect(install).toContainText(
    /irm http:\/\/127\.0\.0\.1:\d+\/api\/archestra-cli\/install\.ps1 \| iex/,
  );
  await expect(install).toContainText(
    /archestra\.exe" `\s+context add http:\/\/127\.0\.0\.1:\d+$/,
  );
  await expect(card.getByRole("link", { name: /^Download for / })).toHaveCount(
    0,
  );
  // The setup card's next step is its command, with no profile to download.
  await expect(
    band.getByRole("heading", { name: "Run the command in your terminal" }),
  ).toBeVisible();
  await expect(commands(band)).toHaveText(COMMAND);
  await expect(band).not.toContainText("First time with this deployment");
  await testInfo.attach("cli-install-windows", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });

  await card
    .getByRole("button", { name: "Use the macOS / Linux command" })
    .click();
  await expect(install).toContainText(
    /^\$ curl -fsSL http:\/\/127\.0\.0\.1:\d+\/api\/archestra-cli\/install\.sh/,
  );
  await expect(install).toContainText(
    /~\/\.archestra\/bin\/archestra context add http:\/\/127\.0\.0\.1:\d+$/,
  );
  await testInfo.attach("cli-install-shell", {
    body: await card.screenshot(),
    contentType: "image/png",
  });

  // Back to the app: the download, and the setup card's button.
  await card
    .getByRole("button", { name: "Or download the desktop app" })
    .click();
  await expect(downloadLink(page)).toBeVisible();
  await expect(connectButton(band)).toBeVisible();
  await testInfo.attach("app-download", {
    body: await downloadCard(page).screenshot(),
    contentType: "image/png",
  });
});

test("the Connect button opens the link with a connect run, downloads Archestra when nothing takes it, and follows the run the program takes", async ({
  page,
  mswControl,
}, testInfo) => {
  const downloads: Download[] = [];
  page.on("download", (download) => downloads.push(download));
  await page.goto("/connection?clientId=claude-code");
  const band = page.getByRole("region", { name: "Connect", exact: true });
  const status = page.getByRole("region", { name: "Connection status" });
  const openedLinks = () =>
    page
      .locator('iframe[src^="archestra:"]')
      .evaluateAll((frames) =>
        frames.map((frame) => frame.getAttribute("src")),
      );

  await connectButton(band).click();
  await expect.poll(openedLinks).toEqual([expect.stringMatching(CONNECT_LINK)]);
  expect(page.url()).toMatch(/\/connection\?clientId=claude-code$/);
  // Nothing takes the run: the page downloads the program, whose address
  // names the run, and says how to open it.
  await expect
    .poll(() => downloads.map((download) => download.suggestedFilename()))
    .toEqual(["archestra.exe"]);
  expect(new URL(downloads[0].url()).pathname).toBe(
    "/api/archestra-cli/windows-x86_64",
  );
  expect(new URL(downloads[0].url()).searchParams.get("run")).toBe(RUN_ID);
  // The browser shows the file by itself: the card says nothing about it.
  const card = downloadCard(page);
  await expect(card).not.toContainText(NOTE_ON_THE_FILE);
  await expect(commands(card)).toHaveCount(0);
  // While the run waits, the card's download names it too; there is no
  // other download or link to try again.
  await expect(downloadLink(page)).toHaveAttribute(
    "href",
    `/api/archestra-cli/windows-x86_64?run=${RUN_ID}`,
  );
  await expect(page.getByText("Nothing happened?")).toHaveCount(0);
  await expect(
    page.getByRole("button", { name: "Try the link again" }),
  ).toHaveCount(0);
  await expect(status).toHaveCount(0);
  await testInfo.attach("one-button-download", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });

  // The downloaded program starts and takes the run: its approval waits.
  await mswControl.registerMany([
    {
      method: "get",
      url: `/api/client-connections/runs/${RUN_ID}`,
      body: {
        state: "approval",
        clientId: "claude-code",
        expiresAt: LATER,
        approval: { expiresAt: LATER },
      },
    },
  ]);
  await expect(status).toContainText("Connecting Claude Code");
  await expect(status).toContainText(
    "Approve in the tab that opensWaiting for you",
  );
  await expect(card).not.toContainText(NOTE_ON_THE_FILE);
  await expect(downloadLink(page)).toHaveAttribute(
    "href",
    "/api/archestra-cli/windows-x86_64",
  );

  // Approved, set up, signed in: the connected card, with the parts.
  await mswControl.registerMany([
    {
      method: "get",
      url: `/api/client-connections/runs/${RUN_ID}`,
      body: {
        state: "done",
        clientId: "claude-code",
        expiresAt: LATER,
        plan: {
          signIn: {
            howTo: 'Start claude, run /mcp, pick "archestra" and sign in.',
          },
        },
        result: {
          clientId: "claude-code",
          outcome: "applied",
          parts: [
            { part: "tools", label: "Tools", state: "done" },
            { part: "proxy", label: "LLM proxy", state: "done" },
          ],
          signIn: { state: "done", at: "2026-12-12T10:00:00Z" },
          reportedAt: new Date().toISOString(),
        },
      },
    },
  ]);
  await expect(status).toContainText(
    "Connected. Next, ask Claude Code what it can do now",
  );
  await expect(status).toContainText("ToolsConnected");
  await expect(status).toContainText("LLM proxyConnected");
  await expect(status).toContainText("MCP gatewaySigned in");
  expect(downloads).toHaveLength(1);
  await testInfo.attach("one-button-connected", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
});

test.describe("on Linux", () => {
  test.use({
    userAgent:
      "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36",
  });

  test("one Connect button; with nothing to take the run, the download and the line that starts the file", async ({
    page,
  }) => {
    const downloads: Download[] = [];
    page.on("download", (download) => downloads.push(download));
    await page.goto("/connection?clientId=claude-code");
    const band = page.getByRole("region", { name: "Connect", exact: true });
    const card = downloadCard(page);
    await expect(
      band.getByRole("heading", {
        name: "Set up Claude Code on this computer",
      }),
    ).toBeVisible();
    await expect(commands(band)).toHaveCount(0);
    await expect(commands(card)).toHaveCount(0);
    // Linux opens the program's links as Windows does.
    await expect(
      card.getByRole("link", { name: "Add this deployment to it" }),
    ).toHaveAttribute("href", ADD_LINK);

    await connectButton(band).click();
    // The dev server answers the download with its HTML page, to which the
    // browser adds ".html" for a file name without an extension: the
    // address names what the page downloaded.
    await expect
      .poll(() =>
        downloads.map((download) => {
          const url = new URL(download.url());
          return `${url.pathname}?run=${url.searchParams.get("run")}`;
        }),
      )
      .toEqual([`/api/archestra-cli/linux-x86_64?run=${RUN_ID}`]);
    // A click opens no downloaded program on Linux: the download card has
    // the one line that starts the file. The setup card stays the button's.
    await expect(
      card.getByText("Start the file you downloaded once, in a terminal:"),
    ).toBeVisible();
    await expect(commands(card)).toHaveText(FIRST_START);
    await expect(commands(band)).toHaveCount(0);
    await expect(connectButton(band)).toBeVisible();
  });
});

test.describe("on macOS", () => {
  test.use({
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36",
  });

  test("the command only: the CLI opens no links on a Mac", async ({
    page,
  }) => {
    await page.goto("/connection?clientId=claude-code");
    const band = page.getByRole("region", { name: "Connect", exact: true });
    const card = downloadCard(page);
    // The download card's, for a Mac (the browser tells the processor).
    await expect(downloadLink(page)).toHaveAttribute(
      "href",
      /^\/api\/archestra-cli\/darwin-/,
    );
    await expect(
      band.getByRole("heading", { name: "Run the command in your terminal" }),
    ).toBeVisible();
    await expect(commands(band)).toHaveText(COMMAND);
    await expect(connectButton(band)).toHaveCount(0);
    // No button, so nothing to switch to.
    await expect(
      band.getByRole("button", { name: USE_THE_BUTTON }),
    ).toHaveCount(0);
    await expect(
      band.getByRole("button", { name: USE_THE_COMMAND }),
    ).toHaveCount(0);
    // No link to the program either: its profile adds this deployment.
    await expect(card).toContainText(
      "Already have the app? Download the profile of this deployment.",
    );
    await expect(
      card.getByRole("link", { name: "Add this deployment to it" }),
    ).toHaveCount(0);
    await expect(
      card.getByRole("link", {
        name: "Download the profile of this deployment",
      }),
    ).toHaveAttribute("href", "/api/archestra-cli/context");
  });

  test("Download saves the program, and the first copy of the line that starts it saves archestra-context.json", async ({
    page,
  }, testInfo) => {
    // The page's own downloads go past the mocks and the test's routes, so
    // the dev server answers them; their addresses name the files.
    const downloads: Download[] = [];
    page.on("download", (download) => downloads.push(download));
    const saved = () => pathsOf(downloads);
    const program = expect.stringMatching(/^\/api\/archestra-cli\/darwin-/);
    const contextFile = "/api/archestra-cli/context";

    await page.goto("/connection?clientId=claude-code");
    const band = page.getByRole("region", { name: "Connect", exact: true });
    const card = downloadCard(page);
    // Nothing about a downloaded file before a download.
    await expect(commands(card)).toHaveCount(0);
    await expect(page.getByText(/Copying the command also saves/)).toHaveCount(
      0,
    );
    // One gesture, one file, from the download card.
    await downloadLink(page).click();
    await expect.poll(saved).toEqual([program]);
    // A click opens no downloaded program on a Mac: the card has the one
    // line that starts the file.
    await expect(commands(card)).toHaveText(FIRST_START);
    await expect(card).toContainText(
      /Copying the command also saves archestra-context-127\.0\.0\.1-\d+\.json to your Downloads folder\. It tells the app which Archestra this is\./,
    );

    // The copy, a gesture of its own, brings the file that names this
    // deployment.
    const copy = card.getByRole("button", { name: /^(Copy|Copied)$/ });
    await copy.click();
    await expect.poll(saved).toEqual([program, contextFile]);
    await testInfo.attach("program-copy-saves-context-file", {
      body: await card.screenshot(),
      contentType: "image/png",
    });

    // Once while the page is open: a second copy saves nothing. The first
    // copy's file came within moments.
    await copy.click();
    await page.waitForTimeout(1000);
    expect(saved()).toEqual([program, contextFile]);

    // A copy of the setup card's command saves no file: that command names
    // the deployment itself.
    await band.getByRole("button", { name: /^(Copy|Copied)$/ }).click();
    await page.waitForTimeout(1000);
    expect(saved()).toEqual([program, contextFile]);

    // The link saves the file for a person who types the line.
    await card
      .getByRole("link", {
        name: /^Download archestra-context-127\.0\.0\.1-\d+\.json$/,
      })
      .click();
    await expect.poll(saved).toEqual([program, contextFile, contextFile]);
  });
});

test.describe("on macOS, where the deployment serves the app", () => {
  test.use({
    userAgent:
      "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/145.0.0.0 Safari/537.36",
  });

  test.beforeEach(async ({ mswControl }) => {
    await mswControl.registerMany([
      {
        method: "get",
        url: "/api/archestra-cli/connect-manifest",
        body: {
          format: 1,
          deploymentId: null,
          appName: "Archestra",
          programVersion: "0.2.0",
          programSha256: null,
          appTargets: ["darwin-arm64", "darwin-x86_64"],
          minProgramVersion: "0.2.0",
          mcpToolPrefix: "archestra__",
          resultFields: ["parts", "signIn"],
          setupRefresh: true,
          platformVersion: "1.6.0",
          icon: null,
          apps: [
            {
              id: "claude-code",
              label: "Claude Code",
              enabled: true,
              hasPlan: true,
              revision: 1,
              minProgramVersion: null,
              command: "claude",
              detect: [],
              footprint: [],
              quitsApp: false,
            },
          ],
        },
      },
    ]);
  });

  test("one Connect button; with nothing to take the run, the app's download and where to open it", async ({
    page,
  }, testInfo) => {
    const downloads: Download[] = [];
    page.on("download", (download) => downloads.push(download));
    await page.goto("/connection?clientId=claude-code");
    const band = page.getByRole("region", { name: "Connect", exact: true });
    const card = downloadCard(page);
    const app = /^\/api\/archestra-cli\/darwin-(arm64|x86_64)\/app$/;

    // As on Windows: the download card, then one button, no command.
    await expect(
      band.getByRole("heading", {
        name: "Set up Claude Code on this computer",
      }),
    ).toBeVisible();
    await expect(connectButton(band)).toBeEnabled();
    await expect(commands(band)).toHaveCount(0);
    await expect(downloadLink(page)).toHaveAttribute("href", app);
    await expect(downloadLink(page)).toHaveAttribute(
      "download",
      "Archestra.dmg",
    );
    // The app takes the program's links.
    await expect(
      card.getByRole("link", { name: "Add this deployment to it" }),
    ).toHaveAttribute("href", ADD_LINK);
    await testInfo.attach("macos-one-button", {
      body: await page.screenshot({ fullPage: true }),
      contentType: "image/png",
    });

    await connectButton(band).click();
    await expect
      .poll(() => pathsOf(downloads))
      .toEqual([expect.stringMatching(app)]);
    expect(new URL(downloads[0].url()).searchParams.get("run")).toBe(RUN_ID);
    // The card says to open the disk image, then the app. No terminal on
    // the way.
    await expect(card).toContainText(
      "Double-click Archestra.dmg in your Downloads folder, drag Archestra to Applications, then open it from there. When macOS asks, choose Open.",
    );
    await expect(commands(card)).toHaveCount(0);
    await expect(commands(band)).toHaveCount(0);
    await expect(connectButton(band)).toBeVisible();
    await testInfo.attach("macos-one-button-download", {
      body: await page.screenshot({ fullPage: true }),
      contentType: "image/png",
    });
  });
});

test("the approval in the tab the command opens moves the Connect page's waiting card on", async ({
  page,
  context,
  mswControl,
}, testInfo) => {
  await page.goto("/connection?clientId=claude-code");
  const band = page.getByRole("region", { name: "Connect", exact: true });
  const status = page.getByRole("region", { name: "Connection status" });

  // Playwright's desktop Chrome reports Windows: the command is on request.
  await band.getByRole("button", { name: USE_THE_COMMAND }).click();
  await band.getByRole("button", { name: "Copy", exact: true }).click();
  await expect(status).toContainText(
    "The command opens a browser page. Approve there and this card moves on by itself.",
  );
  // Nothing to approve on the Connect page itself.
  await expect(
    page.getByRole("button", { name: "Approve connection" }),
  ).toHaveCount(0);
  await testInfo.attach("program-waiting", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });

  // The command runs and opens its approval page in a new tab.
  await mswControl.registerMany([
    {
      method: "get",
      url: `/api/client-connections/${REQUEST_ID}`,
      body: REQUEST,
    },
    {
      method: "post",
      url: `/api/client-connections/${REQUEST_ID}/decision`,
      body: { status: "approved", clientId: "claude-code", platform: "linux" },
    },
  ]);
  const decisions: unknown[] = [];
  const tab = await context.newPage();
  tab.on("request", (request) => {
    if (
      request.method() === "POST" &&
      new URL(request.url()).pathname ===
        `/api/client-connections/${REQUEST_ID}/decision`
    )
      decisions.push(request.postDataJSON());
  });
  await tab.goto(`/connection?platform=linux&connectRequest=${REQUEST_ID}`);
  await expect(tab.getByText("WXYZ-2345")).toBeVisible();
  await tab
    .getByRole("checkbox", {
      name: "This code matches the code Archestra shows.",
    })
    .check();
  const approve = tab.getByRole("button", { name: "Approve connection" });
  await expect(approve).toBeEnabled();
  await approve.click();
  await expect(
    tab.getByRole("heading", { name: "Archestra finishes the setup" }),
  ).toBeVisible();
  expect(decisions).toEqual([
    {
      decision: "approve",
      setups: [{ clientId: "claude-code", setupId: "setup-1" }],
    },
  ]);
  await tab.close();

  // The Connect page heard the approval.
  await expect(status).toContainText(
    "Connected. Next, ask Claude Code what it can do now",
  );
  await expect(status).toContainText(
    "Once the terminal says setup is done, open a new terminal and run claude. Then paste this into the new Claude Code session.",
  );
  await testInfo.attach("program-connected", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
});

test("Manage lists an app that is disconnected on its computer, does not count it, and Forget revokes it", async ({
  page,
  mswControl,
}, testInfo) => {
  const connected = {
    clientId: "codex",
    name: "Codex CLI",
    lastConnectedAt: "2026-12-10T09:00:00.000Z",
    deviceNames: ["home-mac"],
    lastSeenAt: null,
  };
  await mswControl.registerMany([
    {
      method: "get",
      url: "/api/connected-clients",
      body: [
        {
          clientId: "claude-code",
          name: "Claude Code",
          lastConnectedAt: "2026-12-12T09:00:00.000Z",
          deviceNames: ["work-laptop"],
          lastSeenAt: null,
          // What the program reported before it took the setup off.
          parts: [{ part: "tools", label: "Tools", state: "done" }],
          signIn: { state: "done" },
          disconnectedAt: "2026-12-14T09:00:00.000Z",
        },
        connected,
      ],
    },
    {
      method: "delete",
      url: "/api/connected-clients/claude-code",
      body: { success: true },
    },
  ]);
  const forgotten: string[] = [];
  page.on("request", (sent) => {
    if (sent.method() === "DELETE")
      forgotten.push(new URL(sent.url()).pathname);
  });

  await page.goto("/connection?clientId=claude-code");
  // The one that is connected counts; the disconnected one does not.
  await expect(page.getByText("1 connected")).toBeVisible();
  await page.getByRole("button", { name: "Manage" }).click();
  const dialog = page.getByRole("dialog", { name: "Manage connected agents" });
  const claude = dialog
    .getByRole("listitem")
    .filter({ hasText: "Claude Code" });
  await expect(
    claude.getByText(
      "Disconnected on work-laptop. It can connect again without approval.",
    ),
  ).toBeVisible();
  await expect(claude.getByText(/^Connected/)).toHaveCount(0);
  await expect(claude.getByText("Tools")).toHaveCount(0);
  await expect(claude.getByRole("button", { name: "Disconnect" })).toHaveCount(
    0,
  );
  const codex = dialog.getByRole("listitem").filter({ hasText: "Codex CLI" });
  await expect(codex.getByText(/^Connected .* on home-mac$/)).toBeVisible();
  await expect(codex.getByRole("button", { name: "Disconnect" })).toBeVisible();
  await testInfo.attach("manage-disconnected", {
    body: await dialog.screenshot(),
    contentType: "image/png",
  });

  // Forget revokes at once: no cleanup steps, and the row goes.
  await mswControl.use({
    method: "get",
    url: "/api/connected-clients",
    body: [connected],
  });
  await claude.getByRole("button", { name: "Forget" }).click();
  await expect(claude).toHaveCount(0);
  expect(forgotten).toEqual(["/api/connected-clients/claude-code"]);
  await expect(dialog).toBeVisible();
  await expect(codex).toBeVisible();
});

test("approves a request of the program for two apps on the approval page, once for both", async ({
  page,
  mswControl,
}, testInfo) => {
  const id = "program-request-2";
  const request = {
    ...REQUEST,
    id,
    clients: [
      REQUEST.clients[0],
      // Connected before: its row starts from that setup, which used the
      // team's gateway and left model routing and skills out.
      {
        clientId: "codex",
        mode: "update",
        previous: {
          setupId: "0f5b8f3a-1111-4c6d-8e7f-9a0b1c2d3e4f",
          source: "receipt",
          mcpGatewayId: "gw-team",
          provider: null,
          proxyAuth: "provider-key",
          model: null,
          baseUrl: "http://127.0.0.1:3000/v1",
          includeSkills: false,
          skillIds: [],
          pluginIds: null,
        },
        revokedInArchestra: false,
      },
    ],
  };
  await mswControl.registerMany([
    {
      method: "get",
      url: "/api/agents/options/page",
      body: {
        data: [
          {
            id: "gw-team",
            name: "Team Gateway",
            slug: "team-gateway",
            agentType: "mcp_gateway",
            icon: null,
            scope: "org",
            authorId: null,
            isPersonalGateway: false,
          },
        ],
        pagination: { limit: 20, nextCursor: null, hasNext: false },
      },
    },
    { method: "get", url: `/api/client-connections/${id}`, body: request },
    {
      method: "post",
      url: `/api/client-connections/${id}/decision`,
      body: { status: "approved", clientId: "claude-code", platform: "linux" },
    },
  ]);
  const setups = new Map<string, Record<string, unknown>>();
  const decisions: unknown[] = [];
  page.on("request", (sent) => {
    if (sent.method() !== "POST") return;
    const path = new URL(sent.url()).pathname;
    if (path === "/api/connection-setups") {
      const body = sent.postDataJSON() as Record<string, unknown>;
      setups.set(body.clientId as string, body);
    }
    if (path === `/api/client-connections/${id}/decision`)
      decisions.push(sent.postDataJSON());
  });

  // The program's link names the request, not an app.
  await page.goto(`/connection?platform=linux&connectRequest=${id}`);
  await expect(
    page.getByRole("heading", { name: "Connect your apps to Archestra" }),
  ).toBeVisible();
  const claude = page.getByRole("region", { name: "Claude Code" });
  const codex = page.getByRole("region", { name: "Codex CLI" });
  await expect(claude.getByText("Not connected")).toBeVisible();
  await expect(codex.getByText("Update available")).toBeVisible();
  await expect(
    codex.getByText("Starts from the choices of its current setup."),
  ).toBeVisible();

  await page
    .getByRole("checkbox", {
      name: "This code matches the code Archestra shows.",
    })
    .check();
  const approve = page.getByRole("button", { name: "Approve connection" });
  await expect(approve).toBeEnabled();
  await testInfo.attach("program-batch-approval", {
    body: await page.screenshot({ fullPage: true }),
    contentType: "image/png",
  });
  // Each row made its own setup, from its own choices.
  expect(setups.get("claude-code")).toMatchObject({ platform: "linux" });
  expect(setups.get("codex")).toMatchObject({
    platform: "linux",
    mcpGatewayId: "gw-team",
  });
  expect(setups.get("codex")).not.toHaveProperty("provider");
  expect(setups.get("codex")).not.toHaveProperty("skills");

  await approve.click();
  await expect(
    page.getByRole("heading", { name: "Archestra finishes the setup" }),
  ).toBeVisible();
  expect(decisions).toEqual([
    {
      decision: "approve",
      setups: [
        { clientId: "claude-code", setupId: "setup-1" },
        { clientId: "codex", setupId: "setup-1" },
      ],
    },
  ]);
});
