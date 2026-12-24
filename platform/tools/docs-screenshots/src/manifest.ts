import { expect, type Page } from "@playwright/test";
import { LOG_SESSION } from "./dataset";
import { FIXTURE_TIME, USAGE_TIMEFRAME } from "./determinism";
import type { SeedState } from "./seed";
import type { Shot } from "./shot";

/**
 * Every docs screenshot of the Archestra app. Screenshots of other products
 * (Claude Desktop, Slack, Telegram, …) can't be captured here and stay manual.
 *
 * `asset` is the path under docs/assets without `.webp`; the capture writes the
 * light shot there and its dark twin beside it as `.dark.webp`.
 */
export const SHOTS: Shot[] = [
  {
    asset: "automated_screenshots/admin-logs_session-waterfall",
    route: () => `/llm/logs/${LOG_SESSION.id}`,
    fixedTime: true,
    viewport: { width: 1600, height: 1120 },
    prepare: async (page) => {
      await expect(
        page.getByRole("heading", { name: LOG_SESSION.prompt, exact: true }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", {
          name: /^Tool call get_incident on PagerDuty,/,
        }),
      ).toBeVisible();
      await expect(
        page.getByRole("button", { name: /^Tool call post_message on Slack,/ }),
      ).toBeVisible();
      await expect(
        page
          .getByRole("list", { name: "Requests", exact: true })
          .getByRole("listitem"),
      ).toHaveCount(9);
    },
  },
  {
    asset: "automated_screenshots/platform-environments_overview",
    route: () => "/settings/environments",
  },
  {
    asset: "automated_screenshots/agents_catalog",
    route: () => "/agents",
    // Three rows: the persona's agents. The admin's personal assistant sorts last.
    viewport: { width: 1440, height: 760 },
  },
  {
    asset: "automated_screenshots/mcp-servers_registry",
    route: () => "/mcp/registry",
  },
  {
    asset: "automated_screenshots/mcp-servers-adding_remote",
    route: () => "/mcp/registry/new",
    viewport: { width: 1440, height: 1000 },
    prepare: async (page) => {
      await page.getByText("Start from scratch").click();
      await page.getByPlaceholder("e.g., GitHub MCP Server").fill("Figma");
      await page
        .getByPlaceholder("Describe what this MCP server does...")
        .fill("Design files, components, and comments");
      await page
        .getByPlaceholder("https://api.example.com/mcp")
        .fill("https://mcp.figma.com/mcp");
      await page.getByText("OAuth 2.1", { exact: true }).click();
    },
  },
  {
    asset: "automated_screenshots/mcp-servers-desktop_add",
    route: () => "/mcp/registry/new",
    viewport: { width: 1440, height: 1000 },
    prepare: async (page) => {
      await page.getByText("Start from scratch").click();
      await page.getByPlaceholder("e.g., GitHub MCP Server").fill("MATLAB");
      await page
        .getByPlaceholder("Describe what this MCP server does...")
        .fill("Runs MATLAB code and opens figures on your device");
      await page.getByText("Desktop", { exact: true }).click();
      await page
        .getByPlaceholder("/Users/$USER/bins/mcp")
        .fill(
          "$HOME/matlab-mcp/matlab-mcp-server --initial-working-folder=$HOME/matlab-mcp/project",
        );
    },
  },
  {
    asset: "automated_screenshots/mcp-servers-installing_install",
    route: () => "/mcp/registry",
    prepare: async (page) => {
      await page.getByRole("button", { name: "Install Stripe" }).click();
    },
    target: (page) => page.getByRole("dialog"),
  },
  {
    asset: "automated_screenshots/mcp-gateway_gateways",
    route: () => "/mcp/gateways",
  },
  {
    asset: "automated_screenshots/knowledge_knowledge-bases",
    route: () => "/knowledge/knowledge-bases",
    viewport: { width: 1440, height: 760 },
  },
  {
    asset: "automated_screenshots/knowledge_connectors",
    route: () => "/knowledge/connectors",
    viewport: { width: 1440, height: 800 },
  },
  {
    asset: "automated_screenshots/knowledge_files",
    route: () => "/knowledge/files",
    viewport: { width: 1440, height: 760 },
  },
  {
    asset: "automated_screenshots/knowledge_settings",
    route: () => "/settings/knowledge",
  },
  {
    asset: "automated_screenshots/platform-connection_connect-with-ai",
    route: () => "/connection",
    viewport: { width: 1440, height: 620 },
    // The page as a deployment that serves the app shows it, whatever the
    // captured instance serves.
    beforeNavigate: async (page) => {
      await page.route("**/api/archestra-cli/connect-manifest*", (route) =>
        route.fulfill({ json: CONNECT_APP_MANIFEST }),
      );
    },
    prepare: async (page) => {
      await page.getByRole("link", { name: /^Get the .+ app$/ }).waitFor();
    },
  },
  // Screenshots of the old Connect page and the Device tab of Personal
  // Settings. The docs pages still show them until their rewrite (#12503),
  // which needs a docs review, drops them: until then each capture is the
  // Connect page, so the queue's manifest check holds. Remove these four with
  // the image lines that show them.
  ...[
    "automated_screenshots/agents-guardrails-clients_supported-clients",
    "automated_screenshots/mcp-servers-desktop_device",
    "automated_screenshots/platform-agent-skills-sharing_connection-setup",
    "automated_screenshots/platform-agent-skills-sharing_marketplace-link",
  ].map((asset) => ({
    asset,
    route: () => "/connection",
    viewport: { width: 1440, height: 620 },
    prepare: async (page: Page) => {
      await page.getByRole("heading", { level: 1 }).first().waitFor();
    },
  })),
  {
    asset: "automated_screenshots/chat_composer",
    route: (seed) => `/chat?agentId=${seed.agents["Support Triage"]}`,
    beforeNavigate: async (page) => {
      await page.route("**/api/llm-models/available*", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify([
            {
              id: "claude-sonnet-5-5",
              dbId: "m0000000-0000-4000-8000-000000000001",
              displayName: "Claude Sonnet 5.5",
              provider: "anthropic",
              isBest: true,
              isFree: false,
            },
          ]),
        });
      });
      await page.route(
        "**/api/llm-provider-api-keys/available*",
        async (route) => {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify([
              {
                id: "k0000000-0000-4000-8000-000000000001",
                name: "Anthropic Production",
                provider: "anthropic",
                scope: "org",
                isPrimary: true,
                isSystem: false,
              },
            ]),
          });
        },
      );
    },
    prepare: async (page) => {
      await page.getByText("Claude Sonnet 5.5").first().waitFor();
    },
  },
  {
    asset: "automated_screenshots/chat-apps_gallery",
    route: () => "/chat/c0000000-0000-4000-8000-000000000099",
    viewport: { width: 1440, height: 900 },
    beforeNavigate: async (page) => {
      const convId = "c0000000-0000-4000-8000-000000000099";
      const appId = "7b8e1a20-0000-4000-8000-000000000099";

      await page.addInitScript(
        ({ id }) => {
          window.localStorage.setItem(
            `archestra-chat-right-panel-open-${id}`,
            "true",
          );
          window.localStorage.setItem(
            `archestra-chat-right-panel-tab-${id}`,
            "apps",
          );
          window.localStorage.setItem("archestra-right-panel-width", "560");
        },
        { id: convId },
      );

      await page.route("**/api/llm-models/available*", async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify([
            {
              id: "claude-sonnet-5-5",
              dbId: "m0000000-0000-4000-8000-000000000001",
              displayName: "Claude Sonnet 5.5",
              provider: "anthropic",
              isBest: true,
              isFree: false,
            },
          ]),
        });
      });
      await page.route(
        "**/api/llm-provider-api-keys/available*",
        async (route) => {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify([
              {
                id: "k0000000-0000-4000-8000-000000000001",
                name: "Anthropic Production",
                provider: "anthropic",
                scope: "org",
                isPrimary: true,
                isSystem: false,
              },
            ]),
          });
        },
      );

      await page.route(
        `**/api/chat/conversations/${convId}*`,
        async (route) => {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              id: convId,
              userId: "u0000000-0000-4000-8000-000000000001",
              organizationId: "o0000000-0000-4000-8000-000000000001",
              title: "Incident INC-4091 Command Center",
              selectedModel: "m0000000-0000-4000-8000-000000000001",
              selectedProvider: "anthropic",
              modelId: "claude-sonnet-5-5",
              thinkingEffort: "medium",
              hasCustomToolSelection: false,
              hooksDebugEnabled: false,
              todoList: null,
              artifact: null,
              projectId: null,
              origin: "user",
              titleIsPlaceholder: false,
              encryptedChat: false,
              pinnedAt: null,
              lastMessageAt: "2026-10-12T12:00:00.000Z",
              createdAt: "2026-10-12T12:00:00.000Z",
              updatedAt: "2026-10-12T12:00:00.000Z",
              deletedAt: null,
              chatErrors: [],
              compactions: [],
              messages: [
                {
                  id: "msg-user-1",
                  role: "user",
                  parts: [
                    {
                      type: "text",
                      text: "Deploy the Incident Command Center for INC-4091 to coordinate remediation.",
                    },
                  ],
                },
                {
                  id: "msg-assistant-1",
                  role: "assistant",
                  parts: [
                    {
                      type: "text",
                      text: "I've launched the Incident Command Center for INC-4091. Real-time telemetry, blast radius metrics, and remediation controls are ready in the right panel.",
                    },
                    {
                      type: "dynamic-tool",
                      toolName: "archestra__render_app",
                      toolCallId: "call_render_app_1",
                      state: "output-available",
                      input: { app_id: appId },
                      output: {
                        content: "Rendered Incident Command Center",
                        structuredContent: {
                          id: appId,
                          name: "Incident Command Center",
                          latestVersion: 1,
                        },
                      },
                    },
                  ],
                  metadata: { createdAt: "2026-10-12T12:00:00.000Z" },
                },
              ],
            }),
          });
        },
      );

      await page.route(`**/api/apps/${appId}*`, async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            id: appId,
            organizationId: "o0000000-0000-4000-8000-000000000001",
            authorId: null,
            name: "Incident Command Center",
            slug: "incident-command-center",
            description:
              "Real-time incident telemetry, blast radius assessment, and mitigation controls.",
            templateId: null,
            mcpServerId: null,
            spec: {
              summary: "Incident Command Center",
              features: ["Telemetry", "Blast Radius", "Remediation"],
              tools: [],
            },
            latestVersion: 1,
            enabled: true,
            openInFullscreen: false,
            locked: false,
            createdByServiceAccountId: null,
            createdAt: "2026-10-12T12:00:00.000Z",
            updatedAt: "2026-10-12T12:00:00.000Z",
            deletedAt: null,
            scope: "org",
            environmentId: null,
            icon: "🚨",
            labels: [],
          }),
        });
      });

      await page.route(`**/api/apps/${appId}/tools*`, async (route) => {
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify([]),
        });
      });

      await page.route(`**/api/mcp/app/${appId}*`, async (route) => {
        const body = route.request().postDataJSON?.();
        if (body?.method === "resources/read") {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: body.id,
              result: {
                contents: [
                  {
                    uri: `ui://archestra-app/${appId}`,
                    mimeType: "text/html",
                    text: INCIDENT_COMMAND_CENTER_HTML,
                  },
                ],
              },
            }),
          });
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: body?.id ?? 1,
            result: {},
          }),
        });
      });
    },
    prepare: async (page) => {
      await page.locator("iframe").first().waitFor();
      await page.waitForTimeout(1000);
    },
  },
  {
    asset: "automated_screenshots/platform-projects_project-overview",
    route: (seed) => `/projects/${seed.projects["Q4 Launch Plan"]}`,
    beforeNavigate: async (page, seed) => {
      await page.addInitScript((id) => {
        window.localStorage.setItem("selected-chat-agent", id);
      }, seed.agents["Support Triage"]);
    },
  },

  {
    asset: "automated_screenshots/platform-agent-skills_skills-in-studio",
    route: () => "/skills?sortBy=name&sortDirection=asc",
  },
  {
    asset: "automated_screenshots/platform-agent-skills_import-from-github",
    route: () => "/skills/new",
    prepare: async (page) => {
      await page.getByText("Git repository", { exact: true }).click();
      await page.getByRole("button", { name: /^GitLab/ }).waitFor();
    },
    target: (page) => page.getByRole("dialog"),
  },
  {
    asset:
      "automated_screenshots/platform-identity-providers_sso-providers-overview",
    route: () => "/settings/identity-providers",
  },
  {
    asset:
      "automated_screenshots/platform-supported-llm-providers_model-providers",
    route: () => "/llm/model-providers",
  },
  {
    asset: "automated_screenshots/llm-proxy_proxy",
    route: () => "/llm/proxy",
    viewport: { width: 1440, height: 920 },
    prepare: async (page) => {
      await page
        .getByRole("region", { name: "Endpoint", exact: true })
        .getByRole("combobox", { name: "API format" })
        .waitFor();
    },
  },
  {
    asset: "automated_screenshots/llm-proxy_my-usage",
    fixedTime: true,
    route: () => `/llm/usage?timeframe=${encodeURIComponent(USAGE_TIMEFRAME)}`,
    viewport: { width: 1440, height: 900 },
    prepare: async (page) => {
      await page.getByRole("region", { name: "Usage explorer" }).waitFor();
      await page.waitForLoadState("networkidle");
    },
  },
  {
    asset: "automated_screenshots/llm-proxy_costs",
    fixedTime: true,
    route: () => `/usage?timeframe=${encodeURIComponent(USAGE_TIMEFRAME)}`,
    viewport: { width: 1440, height: 780 },
    prepare: async (page) => {
      await page.getByText("Billed spend", { exact: true }).first().waitFor();
      await page.waitForLoadState("networkidle");
    },
  },
  {
    asset: "automated_screenshots/llm-proxy_limits",
    route: () => "/llm/limits",
    viewport: { width: 1440, height: 640 },
    prepare: async (page) => {
      await page.getByText("Platform Engineering").first().waitFor();
    },
  },
  {
    asset: "automated_screenshots/llm-proxy_throughput",
    route: () => "/llm/limits",
    viewport: { width: 1440, height: 1000 },
    prepare: prepareThroughputLimit,
  },
  {
    asset: "automated_screenshots/llm-proxy-auto-routing_overview",
    route: (seed) => `/llm/auto-routing/${seed.autoRouters.auto}`,
    prepare: async (page) => {
      await expect(page.getByTestId("auto-routing-header-status")).toHaveText(
        "Active",
      );
      await expect(page.getByTestId("auto-routing-plan-caption")).toHaveText(
        /^Plan updated /,
      );
    },
  },
  {
    asset: "automated_screenshots/llm-proxy-auto-routing_configure",
    route: (seed) => `/llm/auto-routing/${seed.autoRouters.auto}`,
    viewport: { width: 1440, height: 1100 },
    prepare: async (page) => {
      await page.getByRole("button", { name: "Configure" }).click();
      await page.getByTestId("auto-routing-preset-estimate").waitFor();
      // The dialog focuses the name field; the shot is about tiers and budget.
      await page.getByRole("heading", { name: "Configure auto" }).click();
    },
    target: (page) => page.getByRole("dialog"),
  },
  {
    asset: "automated_screenshots/platform-agent-plugins_catalog",
    route: () => "/plugins",
  },
  {
    asset: "automated_screenshots/agents-runtime_create-agent",
    route: () => "/agents/new",
    // Tall enough for the third row of runtime cards, which the default 900px
    // frame cuts off.
    viewport: { width: 1440, height: 900 },
  },
  {
    asset: "automated_screenshots/agents-runtime_runtime-picker",
    route: () => "/agents/new",
    prepare: async (page) => {
      await page.getByText("Claude Code", { exact: true }).first().click();
      await page.locator(".monaco-editor").first().waitFor();
      await page.waitForLoadState("networkidle");
      await page.locator("input").first().blur();
      await page
        .getByRole("heading", { name: "Runtime", exact: true })
        .scrollIntoViewIfNeeded();
    },
  },
  {
    asset: "automated_screenshots/agents-runtime_account-settings",
    route: () => "/settings/agents/runtimes",
    beforeNavigate: showRuntimeTierSettings,
    viewport: { width: 1440, height: 1000 },
    prepare: async (page) => {
      await page
        .getByRole("button", { name: "Actions for Claude Code", exact: true })
        .click();
      await page
        .getByRole("menuitem", { name: "Edit runtime", exact: true })
        .click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: /Runtime settings/ }).click();
      await dialog
        .getByRole("heading", { name: "Credentials to use", exact: true })
        .waitFor();
      await dialog
        .getByRole("checkbox", { name: /Each person's Claude subscription/ })
        .waitFor();
    },
    target: (page) => page.getByRole("dialog"),
  },
  {
    asset: "automated_screenshots/agents-runtime-setup_runtime-tiers",
    route: () => "/settings/agents/runtimes",
    beforeNavigate: showRuntimeTierSettings,
    prepare: async (page) => {
      const block = page.locator("#runtime-tiers");
      await block
        .getByRole("heading", { name: "Runtime tiers", exact: true })
        .waitFor();
    },
    target: (page) => page.locator("#runtime-tiers"),
  },
  {
    asset: "automated_screenshots/agents-runtime-setup_tier-memory",
    route: () => "/settings/agents/runtimes",
    beforeNavigate: showRuntimeTierSettings,
    prepare: async (page) => {
      await page
        .getByRole("button", { name: "Create tier", exact: true })
        .click();
      const dialog = page.getByRole("dialog", { name: "Create tier" });
      await expect(
        dialog.getByLabel("Memory request (GiB)", { exact: true }),
      ).toHaveAttribute("placeholder", "8");
      await expect(
        dialog.getByLabel("Memory limit (GiB)", { exact: true }),
      ).toHaveAttribute("placeholder", "16");
      await dialog.getByLabel("Name", { exact: true }).fill("Memory");
      await dialog.getByLabel("CPU request", { exact: true }).fill("0.5");
      await expect(
        dialog.getByLabel("Memory request (GiB)", { exact: true }),
      ).toHaveAttribute("placeholder", "1");
      await expect(
        dialog.getByLabel("Memory limit (GiB)", { exact: true }),
      ).toHaveAttribute("placeholder", "2");
      await dialog
        .getByLabel("Memory request (GiB)", { exact: true })
        .fill("8");
      await expect(
        dialog.getByLabel("Memory limit (GiB)", { exact: true }),
      ).toHaveAttribute("placeholder", "16");
      await dialog.getByLabel("Memory limit (GiB)", { exact: true }).fill("8");
      await expect(
        dialog.getByLabel("Memory request (GiB)", { exact: true }),
      ).toHaveValue("8");
      await expect(
        dialog.getByLabel("Memory limit (GiB)", { exact: true }),
      ).toHaveValue("8");
    },
    target: (page) => page.getByRole("dialog", { name: "Create tier" }),
  },
  {
    asset: "automated_screenshots/agents-subagents_runtime-delegation",
    route: (seed) => `/agents/${seed.agents["Task Router"]}?section=tools`,
    // Compact height so scrolling to the bottom frames Subagents cleanly below
    // the sticky header without clipped controls from the Skills section above.
    viewport: { width: 1440, height: 745 },
    beforeNavigate: showRuntimeTierSettings,
    prepare: async (page) => {
      const subagents = subagentsSection(page);
      await expect(
        subagents
          .locator('[data-slot="popover-trigger"]')
          .filter({ hasText: "Worker Claude Code" }),
      ).toHaveAttribute("title", "Weight 60 (60% of runs)");
      await expect(
        subagents
          .locator('[data-slot="popover-trigger"]')
          .filter({ hasText: "Worker Codex" }),
      ).toHaveAttribute("title", "Weight 30 (30% of runs)");
      await expect(
        subagents
          .locator('[data-slot="popover-trigger"]')
          .filter({ hasText: "Worker OpenCode" }),
      ).toHaveAttribute("title", "Weight 10 (10% of runs)");
      const delegationSelect = subagents.getByRole("combobox", {
        name: "Agent Runtime Delegation",
      });
      await expect(delegationSelect).toContainText("Weighted round robin");
      await subagents.scrollIntoViewIfNeeded();
      await delegationSelect.click();
      await expect(
        page.getByRole("option", { name: /Weighted round robin/ }),
      ).toBeVisible();
    },
  },
  {
    asset: "automated_screenshots/agents-hooks_hooks-editor",
    route: (seed) => `/agents/${seed.agents["Support Triage"]}?section=tools`,
    viewport: { width: 1440, height: 1200 },
    beforeNavigate: async (page) => {
      await overrideFeatures(page, { agentHooksEnabled: true, sandbox: true });
    },
    prepare: async (page) => {
      await page.addStyleTag({
        content: `
          [data-page-header], [data-wizard-footer] {
            display: none !important;
          }
        `,
      });
      await hooksHeading(page).scrollIntoViewIfNeeded();
      await page.getByText("pre-tool-use.py").waitFor();
      await page.getByRole("button", { name: "Edit pre-tool-use.py" }).click();
      // Other wizard steps keep their editors mounted but hidden.
      await page
        .locator("section")
        .filter({ has: hooksHeading(page) })
        .locator(".monaco-editor")
        .waitFor();
    },
    target: (page) =>
      page.locator("section").filter({ has: hooksHeading(page) }),
  },
  {
    asset:
      "automated_screenshots/agents-triggers-and-channels-webhook-a2a_a2a-tab",
    route: (seed) => `/agents/${seed.agents["Support Triage"]}?section=connect`,
  },
  {
    asset: "automated_screenshots/agents-triggers-and-channels_agent-channels",
    route: (seed) =>
      `/agents/${seed.agents["Support Triage"]}?section=messaging`,
    prepare: async (page) => {
      // Slack channels live in the agent's Slack bot section now.
      await page
        .getByRole("listitem", { name: "MS Teams channel Support › Tier 2" })
        .waitFor();
    },
    target: (page) =>
      page.locator("section").filter({
        has: page.getByRole("heading", { name: "Channels", exact: true }),
      }),
  },
  {
    asset: "automated_screenshots/agents-triggers-and-channels-ms-teams_setup",
    route: () => "/settings/messaging-channels/ms-teams",
    viewport: { width: 1440, height: 700 },
  },
  {
    asset: "automated_screenshots/agents-triggers-and-channels-telegram_setup",
    route: () => "/settings/messaging-channels/telegram",
    prepare: async (page) => {
      await page.getByRole("button", { name: "Setup Telegram" }).click();
    },
    target: (page) => page.getByRole("dialog"),
  },
  {
    asset: "automated_screenshots/agents-triggers-and-channels-email_setup",
    route: () => "/settings/messaging-channels/email",
    viewport: { width: 1440, height: 700 },
  },
  {
    asset: "automated_screenshots/platform-ai-tool-guardrails_overview",
    route: () => "/openappa",
    prepare: showGuardrailsEnforced,
  },
  {
    asset: "automated_screenshots/platform-openappa_batteries",
    route: () => "/openappa/batteries",
    prepare: async (page) => {
      const dismissRc = page
        .getByRole("button", { name: /dismiss|close/i })
        .first();
      if (await page.getByText(/Release candidate/).isVisible()) {
        await dismissRc.click();
      }
    },
  },
  {
    asset:
      "automated_screenshots/agents-guardrails-batteries-google-workspace_add-credential",
    route: () => "/next/settings/credentials",
    viewport: { width: 1440, height: 1000 },
    prepare: async (page) => {
      await page
        .getByRole("button", { name: "Add credential" })
        .first()
        .click();
      const dialog = page.getByRole("dialog");
      await dialog.getByRole("button", { name: "Choose icon" }).click();
      await page.getByLabel("Search logos").fill("Google Drive");
      await page
        .getByRole("button", { name: /Google Drive/i })
        .first()
        .click();
      await dialog.getByLabel("Name").fill("Google Workspace service account");
      await dialog.getByRole("combobox", { name: "Provided by" }).click();
      await page.getByRole("option", { name: "Organization" }).click();
    },
    target: (page) => page.getByRole("dialog"),
  },
  {
    asset:
      "automated_screenshots/agents-guardrails-batteries-google-workspace_configure",
    route: () => "/openappa/batteries?battery=google-workspace",
    viewport: { width: 1440, height: 1100 },
    prepare: async (page) => {
      const dialog = page.getByRole("dialog");
      await dialog.getByText("Google service account key").waitFor();
      if (await dialog.getByText("Not attached to a server yet.").isVisible()) {
        await dialog.getByRole("combobox", { name: "MCP server" }).click();
        await page.getByRole("option", { name: /Google Drive/ }).click();
        await dialog.getByRole("button", { name: "Attach" }).click();
        await dialog.getByText("google_drive__*").waitFor();
        // Right after attaching, the dialog shows a one-time notice.
        await page.waitForLoadState("networkidle");
        await page.reload();
      }
      await dialog.getByText("google_drive__*").waitFor();
      // The dialog opens with the focus, and its ring, on Detach.
      await dialog.getByRole("button", { name: "Detach" }).blur();
    },
    target: (page) => page.getByRole("dialog"),
  },
  {
    asset:
      "automated_screenshots/agents-guardrails-batteries-google-workspace_install-server",
    route: () => "/mcp/registry",
    prepare: async (page) => {
      await page.getByRole("button", { name: "Install Google Drive" }).click();
    },
    target: (page) => page.getByRole("dialog"),
  },
  {
    asset:
      "automated_screenshots/agents-guardrails-batteries-google-workspace_try-it",
    route: () => `/chat/${GOOGLE_WORKSPACE_CHAT_ID}`,
    viewport: { width: 960, height: 900 },
    beforeNavigate: mockGoogleWorkspaceApproval,
    prepare: async (page) => {
      await page
        .getByTestId("mcp-elicitation-card")
        .getByRole("button", { name: "Approve", exact: true })
        .waitFor({ timeout: 20_000 });
    },
    target: (page) => page.getByTestId("mcp-elicitation-card"),
  },
  {
    asset: "automated_screenshots/platform-openappa_policy",
    // The file workspace, which the Policy tab does not open yet.
    route: () => "/openappa/policy/workspace",
    prepare: async (page) => {
      // The docs' rules are at the end of the file: jump there, then drop focus
      // so no cursor shows.
      await page.locator(".monaco-editor .view-line").first().click();
      await page.keyboard.press(
        process.platform === "darwin" ? "Meta+ArrowDown" : "Control+End",
      );
      await page.evaluate(() =>
        (document.activeElement as HTMLElement | null)?.blur(),
      );
      // Monaco renders spaces as non-breaking spaces, so match a token without one.
      await page
        .locator(".view-line")
        .filter({ hasText: "acme/sdk" })
        .first()
        .waitFor();
    },
  },
  {
    asset: "automated_screenshots/platform-openappa_validations",
    // The file workspace, which the Policy tab does not open yet.
    route: () => "/openappa/policy/workspace",
    prepare: async (page) => {
      // The first validation, open in the editor with its last run's result.
      await page
        .getByRole("button", { name: /\.appa/ })
        .first()
        .click();
      await page.getByTestId("validation-status").waitFor();
    },
  },
  {
    asset: "automated_screenshots/platform-openappa_yells",
    route: () => "/consults/logs",
    prepare: async (page) => {
      await page
        .getByText("Blocked from opening an issue in acme/sdk")
        .waitFor();
    },
  },
  {
    asset: "automated_screenshots/agents-guardrails-git-sync_settings",
    route: () => "/settings/guardrails",
    fixedTime: true,
    beforeNavigate: async (page, seed) => {
      // Git sync status, App permissions, and branch ruleset protection come
      // from a live GitHub App installation, which is absent in local/CI
      // captures. Provide a connected GitHub App repository for this scene
      // without mutating the shared demo organization's policy state.
      const githubAppConfigId = "a7c1e200-0000-4000-8000-000000000001";
      const lastSyncedAt = new Date(
        new Date(FIXTURE_TIME).getTime() - 4 * 60 * 1000,
      ).toISOString();
      await page.route("**/api/openappa/github-sync", async (route) => {
        if (route.request().method() !== "GET") {
          await route.continue();
          return;
        }
        await route.fulfill({
          status: 200,
          contentType: "application/json",
          body: JSON.stringify({
            enabled: true,
            source: {
              organizationId: seed.organization.id,
              repo: "acme/guardrails-policy",
              ref: "main",
              path: "appa.toml",
              interval: "15m",
              githubPatId: null,
              githubAppConfigId,
              gitlabTokenId: null,
              revision: "b8d2f300-0000-4000-8000-000000000001",
              sourceCommit: "4f8c2a19d3e6b7a0c1f2e3d4a5b6c7d8e9f01234",
              setupPullRequestNumber: null,
              selfService: true,
              selfServiceDirectory: "mcp",
              selfServiceAutoMerge: true,
              lastSyncedAt,
              lastSyncError: null,
            },
            selfService: {
              enabled: true,
              setting: true,
              directory: "mcp",
            },
            autoMerge: {
              enabled: true,
              setting: true,
            },
            hasPolicy: true,
            validationDirectory: "traces",
            githubWebUrl: "https://github.com",
            provider: "github",
            templateFiles: {
              templateCommit: "9a1b2c3d4e5f6a7b8c9d0e1f2a3b4c5d6e7f8a9b",
              state: "current",
              paths: [],
              checkedAt: lastSyncedAt,
            },
            check: {
              name: "Check OpenAPPA Guardrails",
              state: "posted",
            },
          }),
        });
      });
      await page.route(
        "**/api/openappa/github-sync/app-permissions",
        async (route) => {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              name: "Archestra Guardrails",
              url: "https://github.com/apps/archestra-guardrails",
              settingsUrl:
                "https://github.com/organizations/acme/settings/apps/archestra-guardrails/permissions",
              installationUrl:
                "https://github.com/organizations/acme/settings/installations/1",
              permissions: [
                { name: "contents", granted: true, requested: true },
                { name: "pull_requests", granted: true, requested: true },
                { name: "checks", granted: true, requested: true },
                { name: "workflows", granted: true, requested: true },
              ],
            }),
          });
        },
      );
      await page.route(
        "**/api/openappa/github-sync/protection*",
        async (route) => {
          await route.fulfill({
            status: 200,
            contentType: "application/json",
            body: JSON.stringify({
              checkName: "Check OpenAPPA Guardrails",
              app: {
                name: "Archestra Guardrails",
                url: "https://github.com/apps/archestra-guardrails",
                settingsUrl:
                  "https://github.com/organizations/acme/settings/apps/archestra-guardrails/permissions",
                installationUrl:
                  "https://github.com/organizations/acme/settings/installations/1",
                permissions: [
                  { name: "contents", granted: true },
                  { name: "pull_requests", granted: true },
                  { name: "checks", granted: true },
                  { name: "workflows", granted: true },
                ],
              },
              branchRules: {
                state: "active",
                url: "https://github.com/acme/guardrails-policy/rules/1",
                settingsUrl: "https://github.com/acme/guardrails-policy/rules",
              },
              include: {
                folder: "mcp",
                state: "included",
              },
            }),
          });
        },
      );
    },
    prepare: async (page) => {
      const section = gitSyncSection(page);
      await section.scrollIntoViewIfNeeded();
      await expect(
        section.getByText("Connected", { exact: true }),
      ).toBeVisible();
      await expect(section.getByText("acme/guardrails-policy")).toBeVisible();
      await expect(
        section.getByText(
          "Admitted Guardrails pull requests merge automatically.",
        ),
      ).toBeVisible();
      await expect(
        section.getByText("Ruleset protects the policy on the branch"),
      ).toBeVisible();
    },
    target: (page) => gitSyncSection(page),
  },
];

// The Connected badge sits inside the Git sync section's heading.
function gitSyncSection(page: Page) {
  return page.locator("section").filter({
    has: page.getByRole("heading", { name: /^Git sync\b/ }),
  });
}

// The Beta badge sits inside the Hooks section's heading.
function hooksHeading(page: Page) {
  return page.getByRole("heading", { name: /^Hooks\s*Beta$/ });
}

function subagentsSection(page: Page) {
  return page.locator("section").filter({
    has: page.getByRole("heading", { name: "Subagents", exact: true }),
  });
}

async function showRuntimeTierSettings(page: Page) {
  await overrideFeatures(page, {
    agentRuntime: true,
    agentRuntimeBackend: { available: true },
  });
}

/**
 * Shows the page with feature flags this stack does not have on. The app
 * reads its config from the document it loads (the boot data the backend
 * writes into the HTML) and, after that, from `/api/bootstrap` and
 * `/api/config`; all three are patched. An object value is merged into the
 * flag's existing object, and skipped when the stack reports none.
 */
async function overrideFeatures(
  page: Page,
  flags: Record<string, boolean | Record<string, unknown>>,
) {
  await page.addInitScript({
    content: `(${BOOT_FEATURES_SCRIPT})(${JSON.stringify(flags)})`,
  });
  await page.route(/\/api\/(config|bootstrap)$/, async (route) => {
    const response = await route.fetch();
    const json = await response.json();
    patchFeatures(json.config ?? json, flags);
    await route.fulfill({ response, json });
  });
}

/**
 * What a deployment that serves the `archestra` app tells the Connect page:
 * the program it serves and the agents the app connects.
 */
const CONNECT_APP_MANIFEST = {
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
  apps: [
    ["claude-code", "Claude Code"],
    ["codex", "Codex"],
  ].map(([id, label]) => ({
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
  })),
};

/**
 * Page script: patches the boot data as the document's own script assigns
 * it. Plain JavaScript text, so what the page runs does not depend on how
 * this file was compiled; it applies the same rule as `patchFeatures`.
 */
const BOOT_FEATURES_SCRIPT = `function (flags) {
  var boot;
  Object.defineProperty(window, "__ARCHESTRA_BOOT__", {
    configurable: true,
    get: function () { return boot; },
    set: function (value) {
      var config = value && value.shell && value.shell.bootstrap && value.shell.bootstrap.config;
      var features = config && config.features;
      if (features) {
        Object.keys(flags).forEach(function (name) {
          if (typeof flags[name] !== "object") features[name] = flags[name];
          else if (features[name]) Object.assign(features[name], flags[name]);
        });
      }
      boot = value;
    },
  });
}`;

function patchFeatures(
  config: unknown,
  flags: Record<string, boolean | Record<string, unknown>>,
) {
  const features = (config as { features?: Record<string, unknown> } | null)
    ?.features;
  if (!features) return;
  for (const [name, value] of Object.entries(flags)) {
    if (typeof value !== "object") features[name] = value;
    else if (features[name]) Object.assign(features[name] as object, value);
  }
}

async function prepareThroughputLimit(page: Page) {
  await page.getByRole("button", { name: "Add Limit", exact: true }).click();
  await page.getByRole("combobox", { name: "Limit kind", exact: true }).click();
  await page.getByRole("option", { name: "Tokens", exact: true }).click();
  await page.getByLabel("Limit value", { exact: true }).fill("100000");
  await page.getByRole("combobox", { name: "Interval", exact: true }).click();
  await page.getByRole("option", { name: "Calendar day", exact: true }).click();
}

async function showGuardrailsEnforced(page: Page) {
  const response = await page.request.put("/api/guardrails-deployment", {
    data: { enabled: true },
    headers: { Origin: new URL(page.url()).origin },
  });
  expect(response.ok()).toBe(true);
  expect(await response.json()).toMatchObject({ enabled: true, active: true });
  await page.reload();
  await page.getByText("Enforcement on", { exact: true }).waitFor();
  await page
    .getByRole("heading", { name: "How your policy decides", exact: true })
    .waitFor();
  await page.waitForLoadState("networkidle");
}

const INCIDENT_COMMAND_CENTER_HTML = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>Incident Command Center</title>
  <style>
    :root {
      color-scheme: light dark;
      --bg: light-dark(#ffffff, #09090b);
      --card-bg: light-dark(#f8fafc, #141417);
      --card-border: light-dark(#e2e8f0, #27272a);
      --text: light-dark(#0f172a, #f8fafc);
      --text-muted: light-dark(#64748b, #a1a1aa);
      --red: #ef4444;
      --red-bg: light-dark(#fef2f2, #2d1214);
      --red-border: light-dark(#fecaca, #4c1d24);
      --yellow: #f59e0b;
      --yellow-bg: light-dark(#fffbeb, #2e230d);
      --yellow-border: light-dark(#fde68a, #523e13);
      --green: #10b981;
      --green-bg: light-dark(#f0fdf4, #0d2818);
      --green-border: light-dark(#bbf7d0, #144626);
      --blue: #3b82f6;
      --blue-bg: light-dark(#eff6ff, #0f2744);
      --blue-border: light-dark(#bfdbfe, #1d4575);
    }
    * {
      box-sizing: border-box;
      margin: 0;
      padding: 0;
      font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, Helvetica, Arial, sans-serif;
    }
    body {
      background: var(--bg);
      color: var(--text);
      padding: 20px;
      line-height: 1.5;
    }
    .header {
      display: flex;
      align-items: center;
      justify-content: space-between;
      margin-bottom: 20px;
      padding-bottom: 14px;
      border-bottom: 1px solid var(--card-border);
    }
    .header-left {
      display: flex;
      align-items: center;
      gap: 12px;
    }
    .badge-sev1 {
      background: var(--red-bg);
      color: var(--red);
      border: 1px solid var(--red-border);
      padding: 3px 10px;
      border-radius: 9999px;
      font-weight: 700;
      font-size: 11px;
      letter-spacing: 0.05em;
      text-transform: uppercase;
    }
    .title {
      font-size: 17px;
      font-weight: 700;
    }
    .live-indicator {
      display: flex;
      align-items: center;
      gap: 6px;
      font-size: 12px;
      color: var(--red);
      font-weight: 600;
    }
    .pulse-dot {
      width: 8px;
      height: 8px;
      background: var(--red);
      border-radius: 50%;
      box-shadow: 0 0 0 0 rgba(239, 68, 68, 0.7);
    }
    .metrics-grid {
      display: grid;
      grid-template-columns: repeat(3, 1fr);
      gap: 12px;
      margin-bottom: 20px;
    }
    .metric-card {
      background: var(--card-bg);
      border: 1px solid var(--card-border);
      border-radius: 10px;
      padding: 14px;
    }
    .metric-label {
      font-size: 11px;
      font-weight: 600;
      color: var(--text-muted);
      text-transform: uppercase;
      letter-spacing: 0.04em;
      margin-bottom: 4px;
    }
    .metric-value {
      font-size: 22px;
      font-weight: 700;
      letter-spacing: -0.02em;
    }
    .metric-sub {
      font-size: 11px;
      margin-top: 2px;
      font-weight: 500;
    }
    .val-red { color: var(--red); }
    .val-yellow { color: var(--yellow); }
    .val-green { color: var(--green); }
    .section-title {
      font-size: 13px;
      font-weight: 700;
      text-transform: uppercase;
      letter-spacing: 0.05em;
      color: var(--text-muted);
      margin-bottom: 10px;
      display: flex;
      align-items: center;
      gap: 6px;
    }
    .card {
      background: var(--card-bg);
      border: 1px solid var(--card-border);
      border-radius: 10px;
      padding: 14px;
      margin-bottom: 16px;
    }
    .blast-list {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .blast-item {
      display: flex;
      align-items: center;
      justify-content: space-between;
      font-size: 13px;
    }
    .blast-name {
      font-weight: 600;
    }
    .blast-status {
      display: inline-flex;
      align-items: center;
      gap: 6px;
      padding: 2px 8px;
      border-radius: 6px;
      font-size: 11px;
      font-weight: 600;
    }
    .status-down {
      background: var(--red-bg);
      color: var(--red);
      border: 1px solid var(--red-border);
    }
    .status-degraded {
      background: var(--yellow-bg);
      color: var(--yellow);
      border: 1px solid var(--yellow-border);
    }
    .status-healthy {
      background: var(--green-bg);
      color: var(--green);
      border: 1px solid var(--green-border);
    }
    .remediation-panel {
      display: flex;
      flex-direction: column;
      gap: 10px;
    }
    .remediation-step {
      display: flex;
      align-items: flex-start;
      gap: 10px;
      font-size: 13px;
      padding: 10px;
      border-radius: 8px;
      background: var(--bg);
      border: 1px solid var(--card-border);
    }
    .step-icon {
      font-size: 16px;
      line-height: 1;
      margin-top: 2px;
    }
    .step-details {
      flex: 1;
    }
    .step-title {
      font-weight: 600;
      margin-bottom: 2px;
    }
    .step-desc {
      font-size: 12px;
      color: var(--text-muted);
    }
    .action-btn {
      padding: 5px 12px;
      border-radius: 6px;
      font-size: 12px;
      font-weight: 600;
      border: none;
      cursor: pointer;
      align-self: center;
      white-space: nowrap;
    }
    .btn-primary {
      background: var(--red);
      color: #ffffff;
    }
    .btn-secondary {
      background: var(--card-border);
      color: var(--text);
    }
  </style>
</head>
<body>
  <div class="header">
    <div class="header-left">
      <span class="badge-sev1">SEV-1 Critical</span>
      <h1 class="title">INC-4091: Gateway Outage</h1>
    </div>
    <div class="live-indicator">
      <span class="pulse-dot"></span>
      LIVE MONITORING
    </div>
  </div>

  <div class="metrics-grid">
    <div class="metric-card">
      <div class="metric-label">Error Rate</div>
      <div class="metric-value val-red">48.2%</div>
      <div class="metric-sub val-red">↑ +46.8% vs normal</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">p99 Latency</div>
      <div class="metric-value val-yellow">3,840ms</div>
      <div class="metric-sub val-yellow">↑ +3,200ms degradation</div>
    </div>
    <div class="metric-card">
      <div class="metric-label">Impacted Tenants</div>
      <div class="metric-value val-red">1,420</div>
      <div class="metric-sub text-muted">Across 3 clusters</div>
    </div>
  </div>

  <div class="section-title">Blast Radius &amp; Dependency Health</div>
  <div class="card">
    <div class="blast-list">
      <div class="blast-item">
        <span class="blast-name">edge-proxy-us-east</span>
        <span class="blast-status status-down">● Degrading (HTTP 502)</span>
      </div>
      <div class="blast-item">
        <span class="blast-name">auth-token-vault</span>
        <span class="blast-status status-degraded">● Connection Pool Starvation</span>
      </div>
      <div class="blast-item">
        <span class="blast-name">payment-worker-pool</span>
        <span class="blast-status status-healthy">● Healthy (Queued 0)</span>
      </div>
    </div>
  </div>

  <div class="section-title">Automated Remediation Actions</div>
  <div class="remediation-panel">
    <div class="remediation-step">
      <div class="step-icon">⚡</div>
      <div class="step-details">
        <div class="step-title">Drain traffic from us-east cluster</div>
        <div class="step-desc">Reroutes incoming traffic to us-central with zero dropped sockets.</div>
      </div>
      <button class="action-btn btn-primary">Execute Failover</button>
    </div>
    <div class="remediation-step">
      <div class="step-icon">🔄</div>
      <div class="step-details">
        <div class="step-title">Restart connection pool pods</div>
        <div class="step-desc">Performs rolling restart of 8 auth-vault connection pool replicas.</div>
      </div>
      <button class="action-btn btn-secondary">Restart Pods</button>
    </div>
  </div>
</body>
</html>`;

const GOOGLE_WORKSPACE_CHAT_ID = "c0000000-0000-4000-8000-000000000098";

/**
 * A chat that waits for an approval. A real one needs a model and Google
 * accounts, so the page gets a sample run in the shape the backend streams it.
 * The stream stays open: the card shows only while the run waits.
 */
async function mockGoogleWorkspaceApproval(page: Page, seed: SeedState) {
  const [agentName, agentId] = Object.entries(seed.agents)[0];
  const documentId = "9Z8y7X6w5V4u";
  const createdAt = "2026-10-12T12:00:00.000Z";
  const conversation = {
    id: GOOGLE_WORKSPACE_CHAT_ID,
    organizationId: "o0000000-0000-4000-8000-000000000001",
    agentId,
    agent: {
      id: agentId,
      name: agentName,
      agentType: "agent",
      systemPrompt: null,
      toolExposureMode: "full",
      llmApiKeyId: null,
    },
    title: "Google Workspace Guardrails test",
    selectedModel: "claude-sonnet-5-5",
    selectedProvider: "anthropic",
    modelId: null,
    thinkingEffort: null,
    hasCustomToolSelection: false,
    hooksDebugEnabled: false,
    todoList: null,
    artifact: null,
    projectId: null,
    origin: "user",
    titleIsPlaceholder: false,
    encryptedChat: false,
    pinnedAt: null,
    lastMessageAt: createdAt,
    createdAt,
    updatedAt: createdAt,
    deletedAt: null,
    share: null,
    chatErrors: [],
    compactions: [],
    messages: [
      {
        id: "msg-gw-user-1",
        role: "user",
        parts: [
          {
            type: "text",
            text: "Read my private Q4 Compensation Plan and paste a summary into the Partner Roadmap doc.",
          },
        ],
        metadata: { createdAt },
      },
    ],
  };
  const chunks = [
    { type: "start", messageId: "msg-gw-assistant-1" },
    {
      type: "data-mcp-elicitation",
      data: {
        id: "review-gw-1",
        conversationId: GOOGLE_WORKSPACE_CHAT_ID,
        toolName: "archestra__execute_remedy_plan",
        mode: "form",
        kind: "openappa_review",
        message: "Review the change to the document.",
        reviewedTool: "google_docs__update_doc",
        reviewedArguments: JSON.stringify({
          documentId,
          requests: [
            {
              insertText: {
                text: "Q4 compensation: new bands and bonus targets",
                endOfSegmentLocation: {},
              },
            },
          ],
        }),
        reviewedCoverage: [
          `sharing with "@google-workspace:file/${documentId}"`,
        ],
        requestedSchema: {
          type: "object",
          properties: {
            action: { type: "string", enum: ["approve", "deny"] },
          },
          required: ["action"],
        },
      },
    },
  ];
  // Without a provider and a model the page asks to connect one instead.
  const key = {
    id: "k0000000-0000-4000-8000-000000000001",
    name: "Anthropic Production",
    provider: "anthropic",
    scope: "org",
    isPrimary: true,
    isSystem: false,
  };
  const provider = {
    "/api/llm-models/available": [
      {
        id: "claude-sonnet-5-5",
        dbId: "m0000000-0000-4000-8000-000000000001",
        displayName: "Claude Sonnet 5.5",
        provider: "anthropic",
        isBest: true,
        isFree: false,
      },
    ],
    "/api/llm-provider-api-keys": [key],
    "/api/llm-provider-api-keys/available": [key],
  };
  await page.addInitScript(
    ({ conversation, chunks, provider }) => {
      const samples = new Map<string, unknown>(Object.entries(provider));
      const path = `/api/chat/conversations/${conversation.id}`;
      const originalFetch = window.fetch.bind(window);
      window.fetch = async (input, init) => {
        const request = input instanceof Request ? input : undefined;
        const { pathname } = new URL(
          request?.url ?? String(input),
          window.location.href,
        );
        if (samples.has(pathname)) return Response.json(samples.get(pathname));
        if (pathname === path) {
          // The chat belongs to whoever is signed in; others only read it.
          const session = await originalFetch("/api/auth/get-session");
          const userId = (await session.json())?.user?.id;
          return Response.json({ ...conversation, userId });
        }
        if (pathname !== `${path}/active-run`) {
          return originalFetch(input, init);
        }
        const encoder = new TextEncoder();
        return new Response(
          new ReadableStream({
            start(controller) {
              for (const chunk of chunks) {
                controller.enqueue(
                  encoder.encode(`data: ${JSON.stringify(chunk)}\n\n`),
                );
              }
            },
          }),
          {
            headers: {
              "content-type": "text/event-stream",
              "x-vercel-ai-ui-message-stream": "v1",
            },
          },
        );
      };
    },
    { conversation, chunks, provider },
  );
}
