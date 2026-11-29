import {
  ADMIN_EMAIL,
  DEFAULT_TEAM_NAME,
  MCP_SERVER_TOOL_NAME_SEPARATOR,
  ORGANIZATION_USE_GRANT,
  UI_BASE_URL,
  WIREMOCK_INTERNAL_URL,
} from "../consts";
import { goToPage } from "../fixtures";
import {
  APP_SDK_JSON_SERVER_TASK_COUNT,
  APP_SDK_JSON_SERVER_TOOL_NAME,
  ensureAppSdkJsonTestServerCatalogItem,
  findInstalledServer,
  waitForServerInstallation,
} from "../utils";
import { expect, test } from "./api-fixtures";

// Seed an app, publish a minimal SDK-probe version, open /a/:id, and assert
// through the nested sandbox frames (host page → sandbox proxy iframe → inner
// app iframe) that the app reaches "Ready." — which the probe only shows after
// the injected runtime bridge connected the guest SDK and completed a
// data-store read round-trip. This is the end-to-end proof of the serve-time
// bridge injection in a real browser. (The default template used to carry this
// probe itself; since #6019 it is a pure-UI empty state with no SDK calls, so
// the test publishes its own probe html.)
const SDK_PROBE_HTML = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /><title>e2e SDK probe</title></head>
<body>
  <h1 id="greeting">Connecting…</h1>
  <p id="viewer-email">Waiting for viewer email…</p>
  <p id="status">Waiting for the runtime bridge…</p>
  <script>
    (async () => {
      const greeting = document.getElementById("greeting");
      const status = document.getElementById("status");
      try {
        if (window.archestra && window.archestra.user && window.archestra.user.name) {
          greeting.textContent = "Hello, " + window.archestra.user.name;
        }
        document.getElementById("viewer-email").textContent = window.archestra.user.email || "Email missing";
        await window.archestra.storage.user.get("e2e-probe");
        status.textContent = "Ready.";
      } catch (err) {
        status.textContent = "Bridge failed: " + (err && err.message ? err.message : String(err));
      }
    })();
  </script>
</body>
</html>`;

test("create an app from a template and run it standalone", async ({
  page,
  request,
  makeApiRequest,
}) => {
  // a clean render must forward NO diagnostics to the host — platform noise
  // (e.g. the guest SDK's caught new Function("") CSP probe) once flagged
  // every app with a spurious "1 runtime error" badge
  await page.addInitScript(() => {
    const w = window as unknown as { __appDiagnostics: unknown[] };
    w.__appDiagnostics = [];
    window.addEventListener("message", (event) => {
      const type = (event.data as { type?: string } | null)?.type;
      if (
        type === "mcp-apps:runtime-error" ||
        type === "mcp-apps:csp-violation"
      ) {
        w.__appDiagnostics.push(event.data);
      }
    });
  });

  const name = `e2e-app-${Date.now()}`;
  const createRes = await makeApiRequest({
    request,
    method: "post",
    urlSuffix: "/api/apps",
    data: { name },
  });
  const app = (await createRes.json()) as { id: string; slug: string };
  // Every app gets a URL slug derived from its name; the name is unique per run.
  expect(app.slug).toBe(name.toLowerCase());

  try {
    // Publish the SDK probe as the app's html (forks a new version).
    const patchRes = await makeApiRequest({
      request,
      method: "patch",
      urlSuffix: `/api/apps/${app.id}`,
      data: { html: SDK_PROBE_HTML },
    });
    expect(patchRes.ok()).toBeTruthy();

    // Addressed by its slug, not its id — the run page resolves either.
    await goToPage(page, `/a/${app.slug}`);
    // The standalone runtime is chromeless: the app name is the browser tab
    // title, not on-page text.
    await expect(page).toHaveTitle(name);

    const proxyFrame = page.frameLocator("iframe");
    const appFrame = proxyFrame.frameLocator("iframe");
    await expect(appFrame.getByText("Ready.")).toBeVisible({
      timeout: 20_000,
    });
    // auto-auth: the SDK bootstrap carries the viewer identity and the probe
    // personalizes its heading from archestra.user.name
    await expect(
      appFrame.getByRole("heading", { name: /^Hello, / }),
    ).toBeVisible();
    await expect(appFrame.locator("#viewer-email")).toHaveText(ADMIN_EMAIL);

    const diagnostics = await page.evaluate(
      () =>
        (window as unknown as { __appDiagnostics: unknown[] }).__appDiagnostics,
    );
    expect(diagnostics).toEqual([]);
  } finally {
    await makeApiRequest({
      request,
      method: "delete",
      urlSuffix: `/api/apps/${app.id}`,
      ignoreStatusCheck: true,
    });
  }
});

// Opens as a chat with the app already mounted, and asserts two things the app
// itself has no say in: that the host put it in fullscreen because that is the
// app's saved default (nothing here calls `ui/request-display-mode`), and that
// fullscreen leaves the sidebar on screen — hiding the navigation is the
// sidebar's own collapse control to do.
const FULLSCREEN_PROBE_HTML = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /><title>e2e fullscreen probe</title></head>
<body>
  <h1 id="status">loading…</h1>
  <script>
    window.archestra.ready.then(() => {
      document.getElementById("status").textContent = "Ready.";
    });
  </script>
</body>
</html>`;

test("chat apps wait for the bridge before syncing host context", async ({
  page,
  request,
  makeApiRequest,
}) => {
  const errors: string[] = [];
  page.on("pageerror", (error) => errors.push(error.message));
  let releaseProxy = () => {};
  const proxyReleased = new Promise<void>((resolve) => {
    releaseProxy = resolve;
  });
  let proxyRequested = () => {};
  const proxyStarted = new Promise<void>((resolve) => {
    proxyRequested = resolve;
  });
  await page.route("**/_sandbox/mcp-sandbox-proxy.html", async (route) => {
    proxyRequested();
    await proxyReleased;
    await route.continue();
  });
  const createRes = await makeApiRequest({
    request,
    method: "post",
    urlSuffix: "/api/apps",
    data: { name: `e2e-bridge-context-${Date.now()}` },
  });
  const app = (await createRes.json()) as { id: string };
  const keyRes = await makeApiRequest({
    request,
    method: "post",
    urlSuffix: "/api/llm-provider-api-keys",
    data: {
      name: `e2e-bridge-context-${Date.now()}`,
      provider: "openai",
      apiKey: "sk-synthetic-bridge-context",
      shared: true,
      initialGrants: [ORGANIZATION_USE_GRANT],
      baseUrl: `${WIREMOCK_INTERNAL_URL}/openai/v1`,
    },
  });
  const key = (await keyRes.json()) as { id: string };
  try {
    await makeApiRequest({
      request,
      method: "patch",
      urlSuffix: `/api/apps/${app.id}`,
      data: { html: FULLSCREEN_PROBE_HTML },
    });
    const openRes = await makeApiRequest({
      request,
      method: "post",
      urlSuffix: `/api/apps/${app.id}/open-in-chat`,
    });
    const { conversationId } = (await openRes.json()) as {
      conversationId: string;
    };
    await page.goto(`${UI_BASE_URL}/chat/${conversationId}`, {
      waitUntil: "domcontentloaded",
    });
    await proxyStarted;
    await page.evaluate(async () => {
      document.documentElement.classList.add("dark");
      await new Promise(requestAnimationFrame);
    });
    releaseProxy();
    const appFrame = page.frameLocator("iframe").frameLocator("iframe");
    await expect(appFrame.getByText("Ready.")).toBeVisible();
    await page.getByRole("button", { name: "Enter fullscreen" }).click();
    await expect(
      page.getByRole("button", { name: "Exit fullscreen" }),
    ).toBeVisible();
    await page.getByRole("button", { name: "Exit fullscreen" }).click();
    await page.getByRole("button", { name: "Reload app" }).click();
    await expect(page.locator("iframe")).toHaveCount(1);
    await expect(appFrame.getByText("Ready.")).toBeVisible();
    expect(errors).toEqual([]);
  } finally {
    releaseProxy();
    await makeApiRequest({
      request,
      method: "delete",
      urlSuffix: `/api/llm-provider-api-keys/${key.id}`,
      ignoreStatusCheck: true,
    });
    await makeApiRequest({
      request,
      method: "delete",
      urlSuffix: `/api/apps/${app.id}`,
      ignoreStatusCheck: true,
    });
  }
});

test("an app whose default is fullscreen opens filling the page, with the sidebar still there", async ({
  page,
  request,
  makeApiRequest,
}) => {
  const name = `e2e-fullscreen-app-${Date.now()}`;
  const createRes = await makeApiRequest({
    request,
    method: "post",
    urlSuffix: "/api/apps",
    data: { name },
  });
  const app = (await createRes.json()) as { id: string };

  try {
    const patchRes = await makeApiRequest({
      request,
      method: "patch",
      urlSuffix: `/api/apps/${app.id}`,
      data: { html: FULLSCREEN_PROBE_HTML, openInFullscreen: true },
    });
    expect(patchRes.ok()).toBeTruthy();
    expect((await patchRes.json()).openInFullscreen).toBe(true);

    const openRes = await makeApiRequest({
      request,
      method: "post",
      urlSuffix: `/api/apps/${app.id}/open-in-chat`,
    });
    const { conversationId } = (await openRes.json()) as {
      conversationId: string;
    };
    await goToPage(page, `/chat/${conversationId}`);

    // Fullscreen without the app asking for it: only the saved default and the
    // host's own control can produce this.
    const exitFullscreen = page.getByRole("button", {
      name: "Exit fullscreen",
    });
    await expect(exitFullscreen).toBeVisible({ timeout: 30_000 });

    // The sidebar is untouched, and the app starts where the sidebar ends
    // rather than covering it.
    const sidebar = page.locator('[data-slot="sidebar-container"]').first();
    await expect(sidebar).toBeVisible();
    const sidebarBox = await sidebar.boundingBox();
    const appBox = await page.locator("iframe").first().boundingBox();
    expect(sidebarBox).not.toBeNull();
    expect(appBox).not.toBeNull();
    expect(appBox?.x).toBeGreaterThanOrEqual(
      (sidebarBox?.x ?? 0) + (sidebarBox?.width ?? 0),
    );

    // Leaving fullscreen is the viewer's to keep: the default must not snap it
    // back the moment they exit.
    await exitFullscreen.click();
    await expect(
      page.getByRole("button", { name: "Enter fullscreen" }),
    ).toBeVisible();
  } finally {
    await makeApiRequest({
      request,
      method: "delete",
      urlSuffix: `/api/apps/${app.id}`,
      ignoreStatusCheck: true,
    });
  }
});

// Two `hidden` elements, both with a display override. `#reset-hides` uses an
// ordinary rule the injected base sheet's `[hidden]` reset must still beat;
// `#stuck-visible` fights back with `!important` and stays painted — the footgun
// the SDK render lint is the backstop for. The lint must flag only the latter.
const HIDDEN_LINT_HTML = `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /><title>e2e hidden lint probe</title>
<style>
  #reset-hides { display: flex; position: fixed; inset: 0; }
  #stuck-visible { display: flex !important; position: fixed; inset: 0; }
</style></head>
<body>
  <div id="reset-hides" hidden>the base reset must hide this</div>
  <div id="stuck-visible" hidden>stuck visible despite the hidden attribute</div>
  <p id="status">loading…</p>
  <script>
    window.archestra.ready.then(() => {
      document.getElementById("status").textContent = "Ready.";
    });
  </script>
</body>
</html>`;

test("the render lint flags a hidden element an app override left visible", async ({
  page,
  request,
  makeApiRequest,
}) => {
  await page.addInitScript(() => {
    const w = window as unknown as { __appDiagnostics: unknown[] };
    w.__appDiagnostics = [];
    window.addEventListener("message", (event) => {
      const type = (event.data as { type?: string } | null)?.type;
      if (
        type === "mcp-apps:runtime-error" ||
        type === "mcp-apps:csp-violation"
      ) {
        w.__appDiagnostics.push(event.data);
      }
    });
  });

  const name = `e2e-app-${Date.now()}`;
  const createRes = await makeApiRequest({
    request,
    method: "post",
    urlSuffix: "/api/apps",
    data: { name },
  });
  const app = (await createRes.json()) as { id: string };

  // The SDK scans twice by design (at DOMContentLoaded and again after `ready`),
  // so the raw postMessage stream carries the same diagnostic more than once; the
  // host store dedups on type+message before it reaches the model. This probe
  // reads the raw stream, so dedup by message here to assert on the distinct
  // offender set the store would keep.
  const hiddenOverridden = () =>
    page.evaluate(() => {
      const seen = new Set<string>();
      return (
        window as unknown as {
          __appDiagnostics: { errorType?: string; message?: string }[];
        }
      ).__appDiagnostics.filter((d) => {
        if (d.errorType !== "render-check") return false;
        const message = d.message ?? "";
        if (!message.includes("[hidden-overridden]")) return false;
        if (seen.has(message)) return false;
        seen.add(message);
        return true;
      });
    });

  try {
    const patchRes = await makeApiRequest({
      request,
      method: "patch",
      urlSuffix: `/api/apps/${app.id}`,
      data: { html: HIDDEN_LINT_HTML },
    });
    expect(patchRes.ok()).toBeTruthy();

    await goToPage(page, `/a/${app.id}`);
    await expect(page).toHaveTitle(name);
    const appFrame = page.frameLocator("iframe").frameLocator("iframe");
    await expect(appFrame.getByText("Ready.")).toBeVisible({ timeout: 20_000 });

    // The lint runs a couple frames after the handshake, so poll until it forwards.
    await expect.poll(hiddenOverridden, { timeout: 10_000 }).not.toEqual([]);
    const lint = await hiddenOverridden();
    // Only the `!important` override is stuck visible; the reset-hidden element
    // must not be flagged.
    expect(lint).toHaveLength(1);
    expect(lint[0].message).toContain("stuck-visible");
    expect(lint[0].message).not.toContain("reset-hides");
  } finally {
    await makeApiRequest({
      request,
      method: "delete",
      urlSuffix: `/api/apps/${app.id}`,
      ignoreStatusCheck: true,
    });
  }
});

// Probe for the `archestra.tools.call` unwrapping contract: the fixture tool
// returns `{"tasks":[...]}` serialized into content[0].text, so `call` must
// resolve with the parsed object (the probe reads `result.tasks.length`
// directly off the resolved value).
const buildToolsCallProbeHtml = (toolName: string) => `<!DOCTYPE html>
<html lang="en">
<head><meta charset="UTF-8" /><title>e2e tools.call probe</title></head>
<body>
  <h1>tools.call unwrap probe</h1>
  <p id="unwrapped">Calling…</p>
  <script>
    (async () => {
      const unwrapped = document.getElementById("unwrapped");
      const toolName = ${JSON.stringify(toolName)};
      try {
        const result = await window.archestra.tools.call(toolName, {});
        unwrapped.textContent = "unwrapped-tasks:" + result.tasks.length;
      } catch (err) {
        unwrapped.textContent =
          "call-failed: " + (err && err.message ? err.message : String(err));
      }
    })();
  </script>
</body>
</html>`;

test(
  "app SDK tools.call unwraps a JSON-as-text tool result",
  {
    tag: "@needs-kubernetes",
  },
  async ({
    page,
    request,
    makeApiRequest,
    installMcpServer,
    uninstallMcpServer,
    getTeamByName,
  }) => {
    // Installing the local fixture MCP server (npm install inside the pod)
    // dominates the runtime — same budget as the orchestrator local-server suite.
    test.setTimeout(240_000);

    const defaultTeam = await getTeamByName(request, DEFAULT_TEAM_NAME);
    if (!defaultTeam) {
      throw new Error("Default Team not found");
    }

    const catalogItem = await ensureAppSdkJsonTestServerCatalogItem(request);

    // A crashed earlier run can leave a broken install behind; reuse a healthy
    // one, replace anything else.
    let server = await findInstalledServer(
      request,
      catalogItem.id,
      defaultTeam.id,
    );
    if (server) {
      try {
        await waitForServerInstallation(request, server.id);
      } catch {
        await uninstallMcpServer(request, server.id);
        // Give K8s time to tear the deployment down before reinstalling.
        await new Promise((resolve) => setTimeout(resolve, 5000));
        server = undefined;
      }
    }
    if (!server) {
      const installResponse = await installMcpServer(request, {
        name: catalogItem.name,
        catalogId: catalogItem.id,
        scope: "team",
        teamId: defaultTeam.id,
      });
      server = (await installResponse.json()) as {
        id: string;
        catalogId: string;
      };
    }
    const serverId = server.id;

    try {
      await waitForServerInstallation(request, serverId);

      // Tool discovery persists the tool rows; poll until the fixture tool shows
      // up so we get its id (for assignment) and full prefixed name (for the call).
      const expectedToolSuffix = `${MCP_SERVER_TOOL_NAME_SEPARATOR}${APP_SDK_JSON_SERVER_TOOL_NAME}`;
      let fixtureTool: { id: string; name: string } | undefined;
      await expect
        .poll(
          async () => {
            const toolsResponse = await makeApiRequest({
              request,
              method: "get",
              urlSuffix: `/api/mcp_server/${serverId}/tools`,
            });
            const tools = (await toolsResponse.json()) as Array<{
              id: string;
              name: string;
            }>;
            fixtureTool = tools.find((tool) =>
              tool.name.endsWith(expectedToolSuffix),
            );
            return fixtureTool !== undefined;
          },
          { timeout: 30_000, intervals: [500, 1000, 2000] },
        )
        .toBe(true);
      if (!fixtureTool) {
        throw new Error(
          `Tool "*${expectedToolSuffix}" was not discovered on server ${serverId}`,
        );
      }

      const appName = `e2e-app-tools-${Date.now()}`;
      const createRes = await makeApiRequest({
        request,
        method: "post",
        urlSuffix: "/api/apps",
        data: { name: appName },
      });
      const app = (await createRes.json()) as { id: string };

      try {
        // Dynamic credential resolution: the viewer's Default Team install is
        // picked at call time, so no server pin is needed on the assignment.
        const assignRes = await makeApiRequest({
          request,
          method: "post",
          urlSuffix: `/api/apps/${app.id}/tools/${fixtureTool.id}`,
          data: { credentialResolutionMode: "dynamic" },
        });
        expect(assignRes.ok()).toBeTruthy();

        const patchRes = await makeApiRequest({
          request,
          method: "patch",
          urlSuffix: `/api/apps/${app.id}`,
          data: { html: buildToolsCallProbeHtml(fixtureTool.name) },
        });
        expect(patchRes.ok()).toBeTruthy();

        await goToPage(page, `/a/${app.id}`);
        const appFrame = page.frameLocator("iframe").frameLocator("iframe");
        await expect(
          appFrame.getByText(
            `unwrapped-tasks:${APP_SDK_JSON_SERVER_TASK_COUNT}`,
          ),
        ).toBeVisible({ timeout: 30_000 });
      } finally {
        await makeApiRequest({
          request,
          method: "delete",
          urlSuffix: `/api/apps/${app.id}`,
          ignoreStatusCheck: true,
        });
      }
    } finally {
      await uninstallMcpServer(request, serverId);
    }
  },
);
