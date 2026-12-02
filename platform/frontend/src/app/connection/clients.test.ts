// @vitest-environment node
import {
  EXTERNAL_AGENT_ID_HEADER,
  KILO_CLIENT_ID,
  OPENCODE_CLIENT_ID,
  OPENCODE_PASSTHROUGH_PROVIDER_ROUTES,
  openCodePassthroughBaseUrl,
  openCodePassthroughProviders,
} from "@archestra/shared";
import {
  CONNECT_PAGE_CLIENT_IDS,
  CONNECT_PAGE_GENERIC_CLIENT_ID,
  INSTALLER_CLIENT_IDS,
  OAUTH_AGENTS,
} from "@archestra/shared/connection-setup";
import { describe, expect, it } from "vitest";
import {
  type ClientStep,
  CONNECT_CLIENTS,
  type McpBuildParams,
  orderedClients,
  type ProxyBuildParams,
  type ProxyStep,
  visibleClients,
} from "./clients";
import { SKILL_MARKETPLACE_CLIENTS } from "./skills-marketplace-clients";

describe("Connect client catalogue", () => {
  it("lists exactly the clients the connection settings API accepts", () => {
    // The API refuses a shown or default client outside the shared list, so a
    // client added here without it could not be saved in Settings.
    expect(CONNECT_CLIENTS.map((client) => client.id).sort()).toEqual(
      [...CONNECT_PAGE_CLIENT_IDS, CONNECT_PAGE_GENERIC_CLIENT_ID].sort(),
    );
  });
});

describe("shared Grok client connection", () => {
  it("configures the native proxy route and session-correlated MCP instead of duplicating the placeholder", () => {
    const candidates = CONNECT_CLIENTS.filter(
      (client) => client.id === "grok-build",
    );
    expect(candidates).toHaveLength(1);
    const client = candidates[0];
    if (
      client.proxy.kind !== "custom" ||
      client.mcp.kind !== "custom" ||
      !client.mcp.buildConfig
    )
      throw new Error("Grok configuration missing");
    const proxy = client.proxy.build({
      provider: "xai",
      providerLabel: "xAI",
      proxyName: "proxy",
      url: "https://proxy.example/v1/xai/proxy",
      tokenPlaceholder: "synthetic-key",
      appName: "Test Platform",
    });
    expect(proxy.kind).toBe("snippet");
    if (proxy.kind !== "snippet") throw new Error("Expected TOML");
    expect(proxy.code).toContain(
      'base_url = "https://proxy.example/v1/xai/proxy"',
    );
    expect(proxy.code).toContain('"X-Archestra-Agent-Id" = "grok-build"');
    expect(proxy.code).not.toContain("{{session_id}}");
    const mcp = client.mcp.buildConfig({
      url: "https://proxy.example/v1/mcp/gateway",
      token: "synthetic-token",
      serverName: "gateway",
    });
    expect(mcp).toContain('"x-appa-session-id" = "{{session_id}}"');
    expect(mcp).toContain('"Authorization" = "Bearer synthetic-token"');
  });
});

describe("Cursor connection instructions", () => {
  it("installs shared skills in Cursor's discovered skills folder", () => {
    const client = SKILL_MARKETPLACE_CLIENTS.find(
      (candidate) => candidate.id === "cursor",
    );
    if (!client) throw new Error("Missing Cursor marketplace instructions");
    const steps = client.getInstallSteps({
      cloneUrl: "https://example.test/skills/repo.git",
      marketplaceName: "example-skills",
    });
    expect(steps[0].code).toBe(
      "git clone 'https://example.test/skills/repo.git' \"$HOME/.cursor/skills/example-skills\"",
    );
    expect(steps[1].code).toContain("git -C");
    expect(steps[1].body).toContain("Customize → Skills");
  });

  it("enables the custom OpenAI key in the current Cursor settings flow", () => {
    const client = CONNECT_CLIENTS.find(
      (candidate) => candidate.id === "cursor",
    );
    if (!client || client.proxy.kind !== "custom")
      throw new Error("Missing Cursor proxy");
    const instructions = client.proxy.build({
      provider: "openai",
      providerLabel: "OpenAI",
      url: "http://localhost:9000/v1/openai",
      tokenPlaceholder: "<your-key>",
      proxyName: "default_proxy",
      appName: "Example Platform",
    });
    if (instructions.kind !== "steps") throw new Error("Expected Cursor steps");
    const copy = instructions.steps.map((step) => step.body).join("\n");
    expect(copy).toContain('turn on "Use OpenAI API Key"');
    expect(copy).toContain("A Cursor subscription cannot be used");
    expect(copy).not.toContain("click Verify");
  });
});

function getCopilotClient() {
  const client = CONNECT_CLIENTS.find((c) => c.id === "copilot-cli");
  if (!client) throw new Error("Copilot CLI client is missing");
  return client;
}

describe("Copilot CLI connection client", () => {
  it("registers the MCP gateway with OAuth or an Authorization bearer token", () => {
    const client = getCopilotClient();
    if (client.mcp.kind !== "custom") {
      throw new Error("Copilot CLI MCP support should be custom");
    }
    const mcp = client.mcp;

    const buildSteps = (params: McpBuildParams): ClientStep[] =>
      typeof mcp.steps === "function" ? mcp.steps(params) : mcp.steps;
    const oauthSteps = buildSteps({
      url: "http://localhost:9000/v1/mcp/default",
      token: null,
      serverName: "archestra",
    });
    const tokenSteps = buildSteps({
      url: "http://localhost:9000/v1/mcp/default",
      token: "archestra_TOKEN",
      serverName: "archestra",
    });

    expect(
      oauthSteps[0].buildCommand?.({
        url: "http://localhost:9000/v1/mcp/default",
        token: null,
        serverName: "archestra",
      }),
    ).toBe(
      "copilot mcp add --transport http 'archestra' 'http://localhost:9000/v1/mcp/default'",
    );
    expect(
      tokenSteps[0].buildCommand?.({
        url: "http://localhost:9000/v1/mcp/default",
        token: "archestra_TOKEN",
        serverName: "archestra",
      }),
    ).toBe(
      "copilot mcp add --transport http --header 'Authorization: Bearer archestra_TOKEN' 'archestra' 'http://localhost:9000/v1/mcp/default'",
    );
  });

  it("neutralizes shell metacharacters in a gateway-derived server name", () => {
    const client = getCopilotClient();
    if (client.mcp.kind !== "custom") {
      throw new Error("Copilot CLI MCP support should be custom");
    }
    const mcp = client.mcp;
    const steps =
      typeof mcp.steps === "function"
        ? mcp.steps({
            url: "http://localhost:9000/v1/mcp/default",
            token: null,
            serverName: "x",
          })
        : mcp.steps;

    // A member-editable gateway name carrying a command-substitution payload
    // must land inside a single-quoted arg, where `$()`/backticks are inert.
    const command = steps[0].buildCommand?.({
      url: "http://localhost:9000/v1/mcp/default",
      token: null,
      serverName: "evil$(curl x|sh)`id`",
    });
    expect(command).toBe(
      "copilot mcp add --transport http 'evil$(curl x|sh)`id`' 'http://localhost:9000/v1/mcp/default'",
    );

    // An embedded single quote is escaped rather than closing the quoting.
    const withQuote = steps[0].buildCommand?.({
      url: "http://localhost:9000/v1/mcp/default",
      token: null,
      serverName: "a'b",
    });
    expect(withQuote).toContain("'a'\\''b'");
  });

  it("renders LLM Proxy settings Copilot CLI can consume", () => {
    const client = getCopilotClient();
    if (client.proxy.kind !== "custom") {
      throw new Error("Copilot CLI proxy support should be custom");
    }

    const instruction = client.proxy.build({
      provider: "azure",
      providerLabel: "Azure OpenAI",
      url: "http://localhost:9000/v1/azure/default",
      tokenPlaceholder: "<your-azure-api-key>",
      proxyName: "default",
      appName: "Archestra",
    });

    expect(instruction.kind).toBe("steps");
    if (instruction.kind !== "steps") return;
    expect(instruction.steps[0].body).toContain(
      "Use a virtual key mapped to Azure OpenAI",
    );
    expect(instruction.steps[0].body).toContain(
      'COPILOT_PROVIDER_TYPE stays "openai"',
    );
    const rendered = instruction.steps
      .map((step) => step.code ?? "")
      .join("\n");
    expect(rendered).toContain('COPILOT_PROVIDER_TYPE="openai"');
    expect(rendered).toContain(
      'COPILOT_PROVIDER_BASE_URL="http://localhost:9000/v1/azure/default"',
    );
    expect(rendered).toContain(
      'COPILOT_PROVIDER_API_KEY="<your-archestra-virtual-key>"',
    );
    expect(rendered).toContain("archestra-copilot-cli-ok");
  });

  it("brands proxy instructions with the deployment's app name", () => {
    const client = getCopilotClient();
    if (client.proxy.kind !== "custom") {
      throw new Error("Copilot CLI proxy support should be custom");
    }

    const instruction = client.proxy.build({
      provider: "azure",
      providerLabel: "Azure OpenAI",
      url: "http://localhost:9000/v1/azure/default",
      tokenPlaceholder: "<your-azure-api-key>",
      proxyName: "default",
      appName: "Acme AI",
    });

    if (instruction.kind !== "steps") {
      throw new Error("Copilot CLI proxy instructions should be steps");
    }
    const prose = instruction.steps
      .map((step) => `${step.title ?? ""} ${step.body ?? ""}`)
      .join("\n");

    expect(prose).toContain("the Acme AI base URL");
    // The vendor brand must not survive into a white-labeled deployment's
    // connect instructions. Code blocks are excluded: they carry literal env
    // var names and placeholders that stay stable across brands.
    expect(prose).not.toContain("Archestra");
  });

  it("uses the Copilot SVG path in the client picker", () => {
    const client = getCopilotClient();

    expect(client.svg).toContain("M19.245 5.364");
    expect(client.iconColor).toBe("#24292f");
    expect(client.iconOverride).toBeUndefined();
  });
});

function getClient(id: string) {
  const client = CONNECT_CLIENTS.find((c) => c.id === id);
  if (!client) throw new Error(`${id} client is missing`);
  return client;
}

function mcpCommands(id: string, params: McpBuildParams): string[] {
  const client = getClient(id);
  if (client.mcp.kind !== "custom") {
    throw new Error(`${id} MCP support should be custom`);
  }
  const steps =
    typeof client.mcp.steps === "function"
      ? client.mcp.steps(params)
      : client.mcp.steps;
  return steps.flatMap((step) =>
    step.buildCommand ? [step.buildCommand(params)] : [],
  );
}

function proxySteps(
  id: string,
  overrides: Partial<ProxyBuildParams> & Pick<ProxyBuildParams, "provider">,
): ProxyStep[] {
  const client = getClient(id);
  if (client.proxy.kind !== "custom") {
    throw new Error(`${id} proxy support should be custom`);
  }
  const instruction = client.proxy.build({
    providerLabel: overrides.provider,
    url: `http://localhost:9000/v1/${overrides.provider}`,
    tokenPlaceholder: `<your-${overrides.provider}-api-key>`,
    proxyName: "llm_proxy",
    appName: "Archestra",
    ...overrides,
  });
  if (instruction.kind !== "steps") {
    throw new Error(`${id} proxy instructions should be steps`);
  }
  return instruction.steps;
}

function jsonSnippet(steps: ProxyStep[]) {
  const code = steps.find((step) => step.language === "json")?.code;
  if (!code) throw new Error("expected a JSON config snippet");
  return JSON.parse(code);
}

describe("OpenCode connection client", () => {
  const url = "http://localhost:9000/v1/mcp/default";

  it("registers the gateway for OAuth and then runs OpenCode's sign-in", () => {
    expect(
      mcpCommands("opencode", { url, token: null, serverName: "archestra" }),
    ).toEqual([
      "opencode mcp add 'archestra' --url 'http://localhost:9000/v1/mcp/default'",
      "opencode mcp auth 'archestra'",
      "opencode mcp list",
    ]);
  });

  it("passes a static token as an OpenCode KEY=VALUE header and skips the OAuth sign-in", () => {
    const commands = mcpCommands("opencode", {
      url,
      token: "archestra_TOKEN",
      serverName: "archestra",
    });

    // `opencode mcp add --header` splits on "=", not the "Name: value" form
    // other CLIs take.
    expect(commands[0]).toBe(
      "opencode mcp add 'archestra' --url 'http://localhost:9000/v1/mcp/default' --header 'Authorization=Bearer archestra_TOKEN'",
    );
    expect(commands.some((c) => c.startsWith("opencode mcp auth"))).toBe(false);
  });

  it("keeps a gateway-derived server name inert in every command", () => {
    const commands = mcpCommands("opencode", {
      url,
      token: null,
      serverName: "evil$(curl x|sh)`id`",
    });

    expect(commands[0]).toContain("'evil$(curl x|sh)`id`'");
    expect(commands[1]).toBe("opencode mcp auth 'evil$(curl x|sh)`id`'");
  });

  it.each(["anthropic", "openai", "gemini", "groq"] as const)(
    "routes only the selected credentialed provider when reviewing %s",
    (provider) => {
      const config = jsonSnippet(proxySteps("opencode", { provider }));
      const rootUrl = `http://localhost:9000/v1`;
      const route = OPENCODE_PASSTHROUGH_PROVIDER_ROUTES.find(
        (candidate) => candidate.provider === provider,
      );
      expect(route).toBeDefined();
      if (!route) throw new Error(`Missing OpenCode route for ${provider}`);
      expect(config.enabled_providers).toEqual([route.openCodeProviderId]);
      expect(Object.keys(config.provider)).toEqual([route.openCodeProviderId]);
      const entry = config.provider[route.openCodeProviderId];
      expect(entry.options).toMatchObject({
        baseURL: openCodePassthroughBaseUrl(rootUrl, route),
        headers: { [EXTERNAL_AGENT_ID_HEADER]: OPENCODE_CLIENT_ID },
      });
      expect(entry).not.toHaveProperty("apiKey");
      expect(entry).not.toHaveProperty("npm");
      expect(entry).not.toHaveProperty("models");
    },
  );

  it("keeps the supported provider list in sync with the routed catalog", () => {
    const client = CONNECT_CLIENTS.find(({ id }) => id === "opencode");
    if (!client || client.proxy.kind !== "custom") {
      throw new Error("OpenCode custom proxy support is missing");
    }
    expect(client.proxy.supportedProviders).toEqual(
      openCodePassthroughProviders(),
    );
  });

  it("brands proxy instructions with the deployment's app name", () => {
    for (const provider of ["anthropic", "openai", "groq"] as const) {
      const prose = proxySteps("opencode", { provider, appName: "Acme AI" })
        .map((step) => `${step.title} ${step.body ?? ""}`)
        .join("\n");

      expect(prose).toContain("Acme AI");
      expect(prose).not.toContain("Archestra");
    }
  });
});

describe("Kilo Code connection client", () => {
  const url = "http://localhost:9000/v1/mcp/default";

  it("registers the gateway with kilo and runs its sign-in", () => {
    expect(
      mcpCommands("kilo", { url, token: null, serverName: "archestra" }),
    ).toEqual([
      "kilo mcp add 'archestra' --url 'http://localhost:9000/v1/mcp/default'",
      "kilo mcp auth 'archestra'",
      "kilo mcp list",
    ]);
  });

  it("passes a static token as a KEY=VALUE header and skips the sign-in", () => {
    const commands = mcpCommands("kilo", {
      url,
      token: "archestra_TOKEN",
      serverName: "archestra",
    });

    expect(commands).toEqual([
      "kilo mcp add 'archestra' --url 'http://localhost:9000/v1/mcp/default' --header 'Authorization=Bearer archestra_TOKEN'",
      "kilo mcp list",
    ]);
  });

  it("routes the selected provider and attributes requests to Kilo Code", () => {
    const steps = proxySteps("kilo", { provider: "gemini" });
    const config = jsonSnippet(steps);

    expect(steps[0]?.title).toBe("Open ~/.config/kilo/kilo.jsonc");
    expect(config).toEqual({
      enabled_providers: ["google"],
      provider: {
        google: {
          options: {
            baseURL: "http://localhost:9000/v1/gemini/v1beta",
            headers: { [EXTERNAL_AGENT_ID_HEADER]: KILO_CLIENT_ID },
          },
        },
      },
    });
    expect(steps.at(-1)?.code).toBe(
      'kilo run -m google/<model-id> "Reply with exactly: kilo-proxy-ok"',
    );
  });

  it("clones shared skills into the folder Kilo Code loads them from", () => {
    const client = SKILL_MARKETPLACE_CLIENTS.find(({ id }) => id === "kilo");
    if (!client) throw new Error("Missing Kilo Code marketplace instructions");
    const steps = client.getInstallSteps({
      cloneUrl: "https://example.test/skills/repo.git",
      marketplaceName: "example-skills",
    });

    expect(steps.map((step) => step.code)).toEqual([
      'git clone https://example.test/skills/repo.git "$HOME/.config/kilo/skills/example-skills"',
      'git -C "$HOME/.config/kilo/skills/example-skills" pull',
    ]);
  });

  it("brands proxy instructions with the deployment's app name", () => {
    const prose = proxySteps("kilo", { provider: "openai", appName: "Acme AI" })
      .map((step) => `${step.title} ${step.body ?? ""}`)
      .join("\n");

    expect(prose).toContain("Acme AI");
    expect(prose).not.toContain("Archestra");
  });
});

describe("Connect page apps and the shared agent list", () => {
  // Agents are added once, in the shared list; this catches an app the page
  // would have no logo or steps for.
  it("has an app for every agent the installer sets up or the gateway recognises", () => {
    const apps = new Set(CONNECT_CLIENTS.map((c) => c.id));
    for (const id of [...INSTALLER_CLIENT_IDS, ...Object.keys(OAUTH_AGENTS)]) {
      expect(apps.has(id), `${id} has no Connect page app`).toBe(true);
    }
  });

  it("keeps recognised client identities while clarifying the Codex CLI display name", () => {
    for (const [id, agent] of Object.entries(OAUTH_AGENTS)) {
      expect(CONNECT_CLIENTS.find((c) => c.id === id)?.label).toBe(
        id === "codex" ? "Codex CLI" : agent.label,
      );
    }
  });
});

describe("Connect agent ordering", () => {
  it("keeps the catalogue order when no order is stored", () => {
    expect(visibleClients(null).map((c) => c.id)).toEqual(
      CONNECT_CLIENTS.map((c) => c.id),
    );
  });

  it("ignores unavailable and repeated IDs, appends new agents, and keeps generic last", () => {
    const clients = orderedClients([
      "cursor",
      "removed-client",
      "generic",
      "codex",
      "cursor",
    ]);
    expect(clients.map((c) => c.id)).toEqual([
      "cursor",
      "codex",
      ...CONNECT_CLIENTS.filter(
        (c) => c.id !== "cursor" && c.id !== "codex",
      ).map((c) => c.id),
    ]);
  });

  it("filters visibility without changing the saved order or restoring hidden agents", () => {
    expect(
      visibleClients(
        ["codex", "claude-code"],
        ["cursor", "codex", "claude-code"],
      ).map((c) => c.id),
    ).toEqual(["codex", "claude-code", "generic"]);
    expect(visibleClients([], ["codex"]).map((c) => c.id)).toEqual(["generic"]);
  });
});
