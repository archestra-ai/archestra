import { STARTUP_GUARD_INSTALL } from "./consts";
import {
  MODEL_ROUTER_SUPPORTED_PROVIDERS,
  PROVIDER_MODEL_TIERS,
  type SupportedProvider,
} from "./model-constants";
import { OPENCODE_FAMILY, openCodeFamilyRecord } from "./opencode-family";
import { OPENCODE_PRIMARY_PROVIDERS } from "./opencode-provider-routes";

export {
  isOpenCodeFamilyClient,
  type OpenCodeFamilyClientId,
} from "./opencode-family";

/** Clients whose proxy requests carry a native conversation identity. */
export const NATIVE_SESSION_CLIENT_LABELS = {
  "claude-code": "Claude Code",
  "claude-desktop": "Claude Desktop",
  "grok-build": "Grok Build",
  codex: "Codex",
  chatgpt: "ChatGPT",
  "copilot-cli": "Copilot CLI",
  pi: "Pi",
  "kimi-code": "Kimi Code",
  cursor: "Cursor",
  opencode: OPENCODE_FAMILY.opencode.label,
  kilo: OPENCODE_FAMILY.kilo.label,
} as const;

export type NativeSessionClientId = keyof typeof NATIVE_SESSION_CLIENT_LABELS;

/**
 * The providers whose proxy route serves the OpenAI Responses API. The Copilot
 * CLI names its conversation only on that wire (as `prompt_cache_key`), so a
 * Copilot setup on one of these selects it in providers.json and Guardrails
 * can follow the session. On every other provider Copilot stays on Chat
 * Completions, which names no conversation.
 */
export const COPILOT_CLI_RESPONSES_PROVIDERS = [
  "openai",
  "azure",
  "github-copilot",
  "xai",
] as const satisfies readonly SupportedProvider[];

export function copilotCliUsesResponsesWire(
  provider: SupportedProvider,
): boolean {
  return (COPILOT_CLI_RESPONSES_PROVIDERS as readonly string[]).includes(
    provider,
  );
}

/**
 * Whether a client's setup can run a model over the API the setup configures.
 * Copilot CLI reaches OpenAI, Azure, GitHub Copilot and xAI through the
 * Responses API, so a model its provider serves only on other endpoints
 * (Claude on GitHub Copilot serves only Chat Completions) cannot answer it. A
 * model with no endpoint list is taken to serve both. Other clients, including
 * Grok Build, are not filtered here.
 */
export function connectionModelServesClient(params: {
  clientId: string;
  provider: SupportedProvider;
  supportedEndpoints?: readonly string[] | null;
}): boolean {
  if (
    params.clientId !== "copilot-cli" ||
    !copilotCliUsesResponsesWire(params.provider)
  ) {
    return true;
  }
  const endpoints = params.supportedEndpoints;
  return !endpoints?.length || endpoints.includes("/responses");
}

/**
 * Connection defaults must be served by the selected provider's catalog: the
 * provider's usual model when it is, else the newest general GPT line on the
 * providers that carry one (OpenAI first of all; GitHub Copilot when its usual
 * Claude model is not in the list, as for a client that reaches it through the
 * Responses API only), else the first model listed. A native API model is used
 * only when the caller opts in and the catalog is empty.
 */
export function defaultConnectionModel({
  provider,
  modelIds,
  allowProviderDefault = false,
}: {
  provider: SupportedProvider;
  modelIds: readonly string[];
  allowProviderDefault?: boolean;
}): string | null {
  const usual = modelIds.find(
    (id) => id === PROVIDER_MODEL_TIERS[provider].normal,
  );
  if (provider === "openai" || provider === "github-copilot") {
    // Compatible routers can return provider-qualified IDs. Keep the original
    // ID for requests; only strip the qualifier when comparing model families.
    const name = (id: string) => id.replace(/^openai[:/]/, "");
    const preferred =
      modelIds.find((id) => /^gpt-6\.1(?:-|$)/.test(name(id))) ??
      modelIds.find((id) => /^gpt-6(?:[.-]|$)/.test(name(id)));
    if (provider === "openai" && preferred) return preferred;
    if (provider === "github-copilot" && !usual && preferred) return preferred;
  }
  return (
    usual ??
    modelIds[0] ??
    (allowProviderDefault ? PROVIDER_MODEL_TIERS[provider].normal : null)
  );
}

export const CONNECTION_SETUP_WINDOW_MS = 10 * 60 * 1000;

/**
 * Upper bound on skills delivered by one setup, share link, or static
 * marketplace clone. All three read this one value, so including every org
 * skill at /connection is never rejected by a tighter cap further along.
 * The Connect page checks it too, so it can explain a selection over the cap
 * instead of sending a request the backend refuses.
 */
export const CONNECTION_SETUP_MAX_SKILLS = 1111;

/** Setup tokens are render tickets, not credentials — keep them short-lived. */
export const CONNECTION_SETUP_TOKEN_TTL_MS = 15 * 60 * 1000;

/** Upper bound on plugins delivered by one setup or share link. */
export const PLUGIN_DELIVERY_MAX_COUNT = 555;

/** Parts of a setup the user can leave out on the connect page's review step. */
export const CONNECT_SETUP_PARTS = [
  "tools",
  "skills",
  "proxy",
  "plugins",
] as const;

export type ConnectSetupPart = (typeof CONNECT_SETUP_PARTS)[number];

/** Reads a comma-separated `exclude` value, dropping anything unknown. */
export function parseConnectExclude(
  value: string | null | undefined,
): ConnectSetupPart[] {
  const listed = new Set((value ?? "").split(","));
  return CONNECT_SETUP_PARTS.filter((part) => listed.has(part));
}

/**
 * Apps with a setup installer: the installer and disconnect.md accept these,
 * and connect.md points them to the Connect page. The Connect page features
 * them, in this order.
 */
export const INSTALLER_CLIENT_IDS = [
  "claude-code",
  "cursor",
  "codex",
  "chatgpt",
  "claude-desktop",
  "copilot-cli",
  "opencode",
  "kilo",
  "pi",
  "kimi-code",
  "grok-build",
] as const;

export type InstallerClientId = (typeof INSTALLER_CLIENT_IDS)[number];

export const INSTALLER_CLIENT_LABELS: Record<InstallerClientId, string> = {
  "grok-build": "Grok Build",
  "claude-code": "Claude Code",
  "claude-desktop": "Claude Desktop",
  cursor: "Cursor",
  codex: "Codex",
  chatgpt: "ChatGPT",
  pi: "Pi",
  "kimi-code": "Kimi Code",
  "copilot-cli": "Copilot CLI",
  ...openCodeFamilyRecord((client) => client.label),
};

/**
 * Providers whose keys an admin can map to the virtual key a client's setup
 * mints. Cursor sends every model through the Model Router, so any of its
 * providers can back the key; OpenCode and Kilo Code can also take every
 * primary provider.
 */
export const INSTALLER_CLIENT_KEY_PROVIDERS: Record<
  InstallerClientId,
  readonly SupportedProvider[]
> = {
  "grok-build": ["xai", "openai", "anthropic"],
  "claude-code": ["anthropic", "bedrock"],
  "claude-desktop": ["anthropic"],
  cursor: MODEL_ROUTER_SUPPORTED_PROVIDERS,
  codex: ["openai"],
  chatgpt: ["openai"],
  pi: MODEL_ROUTER_SUPPORTED_PROVIDERS,
  "kimi-code": ["kimi-code", "kimi"],
  "copilot-cli": [
    "openai",
    "azure",
    "openrouter",
    "vllm",
    "ollama",
    "groq",
    "mistral",
    "deepseek",
    "xai",
    "cerebras",
  ],
  ...openCodeFamilyRecord(() => OPENCODE_PRIMARY_PROVIDERS),
};

export function isInstallerClientId(id: string): id is InstallerClientId {
  return (INSTALLER_CLIENT_IDS as readonly string[]).includes(id);
}

/**
 * Every client an administrator can show on the Connect page or make its
 * default: the apps with an installer, then the ones the page only gives
 * instructions for. The connection settings API accepts these IDs and no
 * others; the page's own catalogue (`frontend/src/app/connection/clients.ts`)
 * must list exactly these plus the generic tile.
 */
export const CONNECT_PAGE_CLIENT_IDS = [
  ...INSTALLER_CLIENT_IDS,
  "amp",
  "antigravity",
  "droid",
  "hermes-agent",
  "kiro",
  "n8n",
  "openclaw",
] as const;

/** The tile for any other client. It is always on the page. */
export const CONNECT_PAGE_GENERIC_CLIENT_ID = "generic";

export function isConnectPageClientId(id: string): boolean {
  return (
    id === CONNECT_PAGE_GENERIC_CLIENT_ID ||
    (CONNECT_PAGE_CLIENT_IDS as readonly string[]).includes(id)
  );
}

/**
 * A client's MCP server name that is safe to quote in a prompt or pass in a
 * link: letters, digits, `_`, `.` and `-`. Names with anything else (quotes,
 * spaces, text a crafted link adds) are left out of prompts.
 */
export function isPlainMcpClientServerName(name: string): boolean {
  return /^[A-Za-z0-9_.-]{1,64}$/.test(name);
}

/**
 * The startup guard's file stem under ~/.archestra ("claude" for
 * claude-startup-guard.sh); undefined for apps without a guard (Cursor,
 * Claude Desktop).
 */
export function startupGuardStem(id: string): string | undefined {
  // Native launchers own their guard files and their disconnect lifecycle.
  if (id === "pi" || id === "grok-build") return undefined;
  if (id === "chatgpt") return startupGuardStem("codex");
  const guard = STARTUP_GUARD_INSTALL[id as keyof typeof STARTUP_GUARD_INSTALL];
  return guard?.scriptRelpath
    .replace(/^\.archestra\//, "")
    .replace(/-startup-guard\.sh$/, "");
}

/** Repeated cleanup succeeds after the guard removes itself; real failures still fail. */
export function startupGuardDisconnectCommand(
  clientId: string,
  platform: "bash" | "windows",
): string | null {
  const guard = startupGuardStem(clientId);
  if (!guard) return null;
  if (platform === "windows") {
    const script = `$HOME\\.archestra\\${guard}-startup-guard.ps1`;
    return `if (Test-Path -LiteralPath "${script}" -PathType Leaf) { $env:ARCHESTRA_GUARD_ACTION='disconnect'; try { & "${script}"; if ($LASTEXITCODE -ne 0) { throw "Local cleanup failed (exit $LASTEXITCODE)." } } finally { Remove-Item Env:ARCHESTRA_GUARD_ACTION -ErrorAction SilentlyContinue } } else { Write-Host 'No local cleanup script remains.'; $global:LASTEXITCODE=0 }`;
  }
  const script = `$HOME/.archestra/${guard}-startup-guard.sh`;
  return `if [ -f "${script}" ]; then ARCHESTRA_GUARD_ACTION=disconnect bash "${script}"; else printf '%s\\n' 'No local cleanup script remains.'; fi`;
}

/**
 * Cursor's disconnect command: runs the cleanup helper the Cursor setup
 * leaves beside its Guardrails hook, which removes everything that setup
 * added. Like a startup check's, it succeeds when the helper has already
 * removed itself, and a real failure still fails.
 *
 * Cursor's settings change only while Cursor is closed. With `wait`, for a
 * person in a terminal, the helper waits two minutes for them to quit it.
 * Without, for a chat inside Cursor, it leaves a copy of itself that makes
 * the change when Cursor next closes.
 */
export function cursorDisconnectCommand(
  platform: "bash" | "windows",
  options: { wait: boolean },
): string {
  const wait = options.wait ? " --wait" : "";
  if (platform === "windows") {
    const script = "$HOME\\.cursor\\archestra\\disconnect.cjs";
    return `if (Test-Path -LiteralPath "${script}" -PathType Leaf) { node "${script}"${wait}; if ($LASTEXITCODE -ne 0) { throw "Local cleanup failed (exit $LASTEXITCODE)." } } else { Write-Host 'No local cleanup script remains.'; $global:LASTEXITCODE=0 }`;
  }
  const script = "$HOME/.cursor/archestra/disconnect.cjs";
  return `if [ -f "${script}" ]; then node "${script}"${wait}; else printf '%s\\n' 'No local cleanup script remains.'; fi`;
}

/**
 * What a setup leaves on the user's machine, one short line each, as the
 * Connect page's disconnect dialogs list it. Kept in line with the
 * inventories in frontend/src/app/disconnect.md/route.ts.
 */
export const INSTALLER_CLIENT_FOOTPRINT: Record<InstallerClientId, string[]> = {
  "grok-build": [
    "Managed model, MCP and native skills in ~/.archestra/grok/native/ (dedicated GROK_HOME)",
    "Managed startup screen and grok function in your shell profile",
    "Private restoration snapshot and disconnect script in ~/.archestra/grok/",
  ],
  "claude-code": [
    "MCP server entry (claude mcp add, user scope)",
    "Plugin and skills",
    "~/.claude/settings.json (model routing)",
    "Startup check in your shell profile",
  ],
  cursor: [
    "~/.cursor/mcp.json (gateway, and web search and fetch tools)",
    "~/.cursor/hooks.json (Guardrails hooks)",
    "~/.cursor/permissions.json (MCP allowlist entries)",
    "~/.cursor/archestra/ (Guardrails helper, web tools and cleanup script)",
    "~/.cursor/skills/",
    "Cursor settings: Web Search Tool and Web Fetch Tool switched off",
    "Cursor's command-line agent: its sign-in to the gateway",
  ],
  codex: [
    "~/.codex/config.toml (gateway, model provider, skills marketplace)",
    "Plugins from the skills marketplace",
    "Startup check in your shell profile",
  ],
  chatgpt: [
    "~/.codex/config.toml (gateway, model provider, plugins)",
    "Shared skills installed through the plugin marketplace",
    "Startup check in your shell profile",
  ],
  pi: [
    "arcpi launcher and connection checks on your user PATH",
    "Private restoration snapshot (arcpi --disconnect)",
    "Shared skills association (shared marketplace files are preserved)",
    "~/.pi/agent/extensions/archestra-pi.js (native guardrails and model routing)",
    "~/.pi/agent/mcp.json (gateway)",
    "~/.archestra/pi/connection.json (model settings and access key)",
  ],
  "kimi-code": [
    "~/.kimi-code/config.toml (model routing, permission mode and gateway tool rules)",
    "~/.kimi-code/mcp.json (gateway)",
    "~/.kimi-code/AGENTS.md (instructions block)",
    "Skills in ~/.archestra/kimi-code/skills/",
    "Startup check in your shell profile",
  ],
  "claude-desktop": ["A dedicated Claude Desktop profile"],
  "copilot-cli": [
    "MCP server entry (copilot mcp add)",
    "~/.copilot/settings.json (skills marketplace)",
    "Provider and model settings in ~/.copilot/providers.json and settings.json",
    "Startup check in your shell profile",
  ],
  ...openCodeFamilyRecord((client) => [
    `${client.configFile} (gateway and model routing)`,
    `Skills folder in ~/.config/${client.dir}/skills/`,
    "Routing plugin archestra-llm-proxy.js",
    "~/.archestra state file",
    "Startup check in your shell profile",
  ]),
};

/**
 * The profile id the Claude Desktop installer writes:
 * uuid5(NAMESPACE_URL, "archestra-desktop:managed"). The installer computes it
 * itself; a backend test pins this value to that computation.
 */
export const CLAUDE_DESKTOP_PROFILE_ID = "aa157426-f6a9-5ac5-8471-3b30b42bbe8f";

/**
 * One way the gateway tells an agent apart by its OAuth client; every field
 * given must match. A CIMD agent by its client id (fixed, or a pattern when
 * the metadata URL varies per login), a DCR agent by the name it registers
 * and, when fixed, its redirect. Registered names are self-declared, which is
 * enough here: a sign-in is only ever listed and revoked within its own
 * user's grants, so a borrowed name can only mislabel that user's own agent.
 */
export interface OAuthAgentIdentity {
  clientId?: string;
  clientIdPattern?: string;
  clientNamePattern?: string;
  redirectUri?: string;
}

/**
 * The agents the gateway recognises from their sign-in: the one place to add
 * one. Their ids, names and the backend's sign-in matching all come from
 * here. A recognised sign-in merges with the agent's setup and its proxy
 * traffic into one connected agent. An agent not listed still shows as
 * connected, under the name it registered, and can still be disconnected.
 */
export const OAUTH_AGENTS = {
  "claude-code": {
    label: "Claude Code",
    identities: [
      { clientId: "https://claude.ai/oauth/claude-code-client-metadata" },
    ],
  },
  // CIMD at chatgpt.com/oauth/codex/client.json, with a per-login callback
  // id in the path or not; DCR as "Codex" on a random loopback port (openai/
  // codex rmcp-client, oauth_client_registration.rs).
  codex: {
    label: "Codex",
    identities: [
      {
        clientIdPattern:
          "^https://chatgpt\\.com/oauth/codex/([^/]+/)?client\\.json$",
      },
      { clientNamePattern: "^Codex$" },
    ],
  },
  // The installer's managed profile signs in by DCR: Claude Desktop registers
  // as "Claude Desktop (<version>)" with the one loopback redirect its docs
  // fix for every device (captured from Claude Desktop 2.19675.1). The CIMD
  // is its "hosted" mode: how claude.ai connectors sign in, from Desktop, the
  // web or mobile alike.
  "claude-desktop": {
    label: "Claude Desktop",
    identities: [
      {
        clientNamePattern: "^Claude Desktop \\(.*\\)$",
        redirectUri: "http://127.0.0.1:53280/callback",
      },
      { clientId: "https://claude.ai/oauth/mcp-oauth-client-metadata" },
    ],
  },
  // DCR as "Cursor". The app and the command-line agent of Cursor 3.30
  // register the same pair of redirects, one on cursor.com and one on a
  // loopback port; older apps registered Cursor's own URL scheme.
  cursor: {
    label: "Cursor",
    identities: [
      {
        clientNamePattern: "^Cursor$",
        redirectUri: "https://www.cursor.com/agents/mcp/oauth/callback",
      },
      { redirectUri: "cursor://anysphere.cursor-mcp/oauth/callback" },
    ],
  },
  "copilot-cli": {
    label: "Copilot CLI",
    identities: [
      { clientId: "https://github.com/copilot/cli/client-metadata.json" },
    ],
  },
  // DCR as "kimi-code (<server name>)", with a new loopback port for each
  // sign-in (captured from Kimi Code 2.3.3).
  "kimi-code": {
    label: "Kimi Code",
    identities: [{ clientNamePattern: "^kimi-code \\(.*\\)$" }],
  },
  // OpenCode and Kilo Code: a CIMD document, or DCR under the product name
  // on a configured redirect port (see the family descriptor).
  ...openCodeFamilyRecord((client) => ({
    label: client.label,
    identities: [
      { clientId: client.oauth.clientId },
      { clientNamePattern: client.oauth.clientNamePattern },
    ],
  })),
  // Registers each install as "Amp MCP Client (<server name>)" with this
  // redirect (captured from amp 0.0.1791201662).
  amp: {
    label: "Amp",
    identities: [
      {
        clientNamePattern: "^Amp MCP Client \\(.*\\)$",
        redirectUri: "http://localhost:41592/oauth/callback",
      },
    ],
  },
  droid: {
    label: "Droid",
    identities: [{ clientId: "https://api.factory.ai/mcp/oauth-client" }],
  },
} as const satisfies Record<
  string,
  { label: string; identities: readonly OAuthAgentIdentity[] }
>;

export type OAuthAgentId = keyof typeof OAUTH_AGENTS;

export const OAUTH_RECOGNISED_CLIENT_IDS = Object.keys(
  OAUTH_AGENTS,
) as OAuthAgentId[];

export function isOAuthRecognisedClient(id: string): id is OAuthAgentId {
  return Object.hasOwn(OAUTH_AGENTS, id);
}

/**
 * An agent known only from its OAuth client, by that client's id: how the
 * connected list, the log and disconnect name an agent nobody listed.
 */
export function signedInAgentId(oauthClientId: string): string {
  return `oauth:${oauthClientId}`;
}

/** The OAuth client id behind {@link signedInAgentId}, or null. */
export function oauthClientIdOf(agentId: string): string | null {
  return agentId.startsWith("oauth:") ? agentId.slice("oauth:".length) : null;
}

/** Whether revoking an agent signs it out of the gateway. */
export function revokeSignsOut(agentId: string): boolean {
  return (
    agentId === "chatgpt" ||
    isOAuthRecognisedClient(agentId) ||
    oauthClientIdOf(agentId) !== null
  );
}

/** A known agent's name; null for one known only from its sign-in. */
export function connectAgentLabel(id: string): string | null {
  if (isInstallerClientId(id)) return INSTALLER_CLIENT_LABELS[id];
  return isOAuthRecognisedClient(id) ? OAUTH_AGENTS[id].label : null;
}
