import {
  ALL_ARCHESTRA_TOKEN_PREFIXES,
  CLAUDE_CODE_CUSTOM_HEADERS_ENV_KEY,
  CLAUDE_CODE_PROXY_ENV_KEYS,
  EXTERNAL_AGENT_ID_HEADER,
  VIRTUAL_KEY_HEADER,
} from "@archestra/shared";
import {
  type ConnectPathRef,
  type ConnectPlan,
  type ConnectStep,
  programVersionAtLeast,
} from "@archestra/shared/connect";
import {
  CLAUDE_APPA_PERMISSIONS_NOTICE,
  CLAUDE_APPA_PERMISSIONS_SKIPPED_WARNING,
  claudeCodeAppaPermissionRules,
  claudeCodeAppaPermissionsAreLiteral,
  claudeCodeSetup,
  claudeCustomHeaderLines,
} from "../agents/claude-code";
import { CLAUDE_CODE_GUARD_CLIENT } from "../guard/clients";
import { CLAUDE_APPA_PERMISSION_TOOL_NAMES } from "../guard/clients/claude-code";
import { buildStartupGuardContext } from "../guard/startup-guard";
import { buildEnding } from "../steps/ending";
import { describeMarketplaceContents } from "../steps/marketplace-copy";
import { legacyServerNames } from "../steps/mcp";
import type {
  SetupScriptContext,
  SetupScriptProxySection,
  SetupScriptSkillsSection,
} from "../types";
import type { ConnectPlanInput } from "./index";
import {
  CLAUDE_CODE_STARTUP_BLOCK,
  CLAUDE_CODE_UTILITY_SUBCOMMANDS,
  claudeCodeStartupWrapper,
  STARTUP_PROMPT_SKIP_FLAGS,
  STARTUP_PROMPT_SKIP_SUBCOMMANDS,
} from "./startup-wrapper";

/**
 * Claude Code's plan for `archestra connect`: the same setup today's script
 * makes, as steps the program applies and can undo. One builder serves
 * macOS, Linux and Windows; only the shells of the launch check differ.
 *
 * Step ids are fixed: a later revision that changes a step keeps its id, so
 * the program can tell an update from a new step.
 */
export function buildClaudeCodePlan(input: ConnectPlanInput): ConnectPlan {
  const grant = input.grant;
  const baseUrl = input.plan.baseUrl;
  // With a CLI grant, the proxy gets a short-lived identity token from
  // Claude Code's `customHeadersHelper`, which older versions do not have:
  // they get the tools and no proxy.
  const proxyTooOld = Boolean(
    grant &&
    input.context.proxy &&
    usesProxyHelper(input.context.proxy) &&
    !(
      grant.appVersion &&
      programVersionAtLeast(
        grant.appVersion,
        CLAUDE_CODE_HEADERS_HELPER_MIN_VERSION,
      )
    ),
  );
  const ctx = proxyTooOld ? { ...input.context, proxy: null } : input.context;
  const steps: ConnectStep[] = [
    ...(proxyTooOld ? [proxyTooOldNote(grant?.appVersion ?? null)] : []),
    ...(ctx.mcp ? toolsSteps(ctx, grant ? baseUrl : null) : []),
    ...(ctx.proxy
      ? grant && usesProxyHelper(ctx.proxy)
        ? grantProxySteps(ctx.proxy, baseUrl)
        : proxySteps(ctx.proxy)
      : []),
    ...(ctx.skills ? skillsSteps(ctx.skills) : []),
    ...(ctx.mcp || ctx.proxy || ctx.skills
      ? launchSteps(ctx, input.plan.baseUrl)
      : []),
  ];
  // A grant signs Claude Code in to the gateway itself: no sign-in to run.
  const ending = buildEnding(
    ctx,
    claudeCodeSetup.label,
    claudeCodeSetup.ending(ctx),
  );
  return {
    ...input.plan,
    needsGit: Boolean(ctx.skills),
    steps,
    ending: {
      parts: ending.parts,
      signIn:
        ending.signIn && !grant
          ? {
              argv: ending.signIn.command,
              howTo: ending.signIn.howTo,
              // `claude mcp login` runs only in a terminal: with no person at
              // one, the program gives it a pseudo-terminal that no one sees.
              // Every connect signs Claude Code out first, and every
              // disconnect does too: `claude mcp logout` clears the sign-in it
              // keeps for the gateway, with no terminal.
              ...(ending.signIn.command
                ? {
                    check: signInCheck(ending.signIn.gatewayName),
                    terminal: true,
                    signOut: signOutCommand(ending.signIn.gatewayName),
                  }
                : {}),
            }
          : null,
      launch: ending.launch?.command ?? null,
      notes: ending.notes,
    },
  };
}

/**
 * The first Claude Code version with `customHeadersHelper`, which a CLI
 * grant needs for the LLM proxy.
 */
const CLAUDE_CODE_HEADERS_HELPER_MIN_VERSION = "2.1.341";

// ===================================================================
// Internal helpers

/**
 * The arguments of `archestra token` that print the gateway's headers for
 * one Claude Code connection, and those that print the proxy's identity
 * header. `--url` names the deployment whose grant the program holds.
 */
function mcpHelperArgs(baseUrl: string, mcpUrl: string): string[] {
  return [
    "token",
    "--url",
    baseUrl,
    "--for",
    "mcp",
    "--resource",
    mcpUrl,
    "--format",
    "headers",
  ];
}

function llmHelperArgs(baseUrl: string): string[] {
  return ["token", "--url", baseUrl, "--for", "llm", "--format", "headers"];
}

/**
 * A grant replaces only the identity a passthrough setup sends: the person's
 * own Claude sign-in stays the provider credential. A setup that injects a
 * key of Archestra, or routes through Bedrock, keeps its steps.
 */
function usesProxyHelper(proxy: SetupScriptProxySection): boolean {
  return proxy.authMode === "provider-key" && proxy.provider !== "bedrock";
}

function proxyTooOldNote(appVersion: string | null): ConnectStep {
  const found = appVersion ? `This is Claude Code ${appVersion}. ` : "";
  return {
    id: "claude-code.proxy.too-old",
    type: "note",
    level: "warn",
    text: `${found}The LLM proxy needs Claude Code ${CLAUDE_CODE_HEADERS_HELPER_MIN_VERSION} or later, so only the tools are set up. Update Claude Code, then run archestra connect claude-code again.`,
  };
}

/**
 * How the program asks Claude Code whether the gateway is signed in.
 * Claude Code 2.1.340 prints, for `claude mcp get <name>`, a line
 * "Status: ✔ Connected" when it is, and "Status: ! Needs authentication"
 * when it is not ("Status: ✘ Failed to connect" says nothing about it).
 */
function signInCheck(gatewayName: string) {
  return {
    argv: ["claude", "mcp", "get", gatewayName],
    prefix: "Status:",
    signedIn: ["Connected"],
    signedOut: ["Needs authentication"],
  };
}

/**
 * How the program signs Claude Code out of the gateway. Claude Code
 * 2.1.340 finds the sign-in by the name and the address of the server in
 * its settings, so the program runs it while the server is there: after a
 * connect's steps, and before a disconnect's. Where the deployment names a
 * revocation endpoint, Claude Code revokes the tokens there too.
 */
function signOutCommand(gatewayName: string) {
  return ["claude", "mcp", "logout", gatewayName];
}
// ===================================================================

/**
 * What the launch check reads at each start: the startup check's descriptor
 * (`archestra-cli/src/startup_check/descriptor.rs`).
 */
interface ClaudeCodeStartupDescriptor {
  format: 1;
  clientId: "claude-code";
  label: string;
  command: string;
  promptName: string;
  appName: string;
  origin: string;
  toolPrefix: string | null;
  utilitySubcommands: string[];
  nonInteractiveArgs: string[];
  resources: Array<{
    part: "tools" | "proxy" | "skills" | "plugins";
    label: string;
    failName: string;
    query: "mcp" | "llm" | null;
    ref: string | null;
  }>;
  prompt: { skipSubcommands: string[]; skipFlags: string[] } | null;
  instructions: { url: string; token: string } | null;
  refresh: { marketplace: string; plugins: string[] } | null;
  permissions: {
    serverName: string;
    toolNames: string[];
    stepId: string;
  } | null;
}

function claudeCodeStartupDescriptor(
  ctx: SetupScriptContext,
  baseUrl: string,
): ClaudeCodeStartupDescriptor {
  const guard = buildStartupGuardContext(ctx);
  const resources: ClaudeCodeStartupDescriptor["resources"] = [];
  if (guard.proxy) {
    resources.push({
      part: "proxy",
      label: `LLM proxy (${guard.proxy.providerLabel})`,
      failName: `LLM proxy (${guard.proxy.ref ?? guard.proxy.providerLabel})`,
      query: guard.proxy.ref ? "llm" : null,
      ref: guard.proxy.ref,
    });
  }
  if (guard.mcp) {
    const label = ctx.skills?.connectionPlugin
      ? "Connection plugin"
      : "MCP gateway";
    resources.push({
      part: "tools",
      label: `${label} (${guard.mcp.serverName})`,
      failName: `${label} (${guard.mcp.ref ?? guard.mcp.serverName})`,
      query: guard.mcp.ref ? "mcp" : null,
      ref: guard.mcp.ref,
    });
  }
  if (ctx.skills && !(ctx.mcp && ctx.skills.connectionPlugin)) {
    const label = `${describeMarketplaceContents(ctx.skills).label} (${ctx.skills.marketplaceName})`;
    resources.push({
      part: skillsPart(ctx.skills),
      label,
      failName: label,
      query: null,
      ref: null,
    });
  }
  const literal = ctx.mcp
    ? claudeCodeAppaPermissionsAreLiteral(ctx.mcp)
    : false;
  return {
    format: 1,
    clientId: "claude-code",
    label: CLAUDE_CODE_GUARD_CLIENT.label,
    command: CLAUDE_CODE_GUARD_CLIENT.binary,
    promptName: CLAUDE_CODE_GUARD_CLIENT.promptName,
    appName: ctx.appName,
    origin: guard.healthUrl
      ? new URL(guard.healthUrl).origin
      : new URL(baseUrl).origin,
    toolPrefix: ctx.mcp?.toolPrefix ?? null,
    utilitySubcommands: [...CLAUDE_CODE_UTILITY_SUBCOMMANDS],
    nonInteractiveArgs: [...CLAUDE_CODE_GUARD_CLIENT.nonInteractiveArgPatterns],
    resources,
    prompt: ctx.mcp
      ? {
          skipSubcommands: [...STARTUP_PROMPT_SKIP_SUBCOMMANDS],
          skipFlags: [...STARTUP_PROMPT_SKIP_FLAGS],
        }
      : null,
    instructions:
      ctx.mcp && ctx.managedInstructionsSource
        ? {
            url: ctx.managedInstructionsSource.url,
            token: ctx.managedInstructionsSource.token,
          }
        : null,
    refresh: ctx.skills
      ? {
          marketplace: ctx.skills.marketplaceName,
          plugins: [
            ...(describeMarketplaceContents(ctx.skills).hasSkills
              ? [ctx.skills.marketplaceName]
              : []),
            ...(ctx.skills.pluginNames ?? []),
          ],
        }
      : null,
    permissions:
      ctx.mcp && literal
        ? {
            serverName: ctx.mcp.serverName,
            toolNames: [...CLAUDE_APPA_PERMISSION_TOOL_NAMES],
            stepId: PERMISSIONS_STEP_ID,
          }
        : null,
  };
}

/** `.claude.json`: user-scope MCP servers and the per-folder ones. */
const CLAUDE_JSON: ConnectPathRef = {
  base: "claudeConfigHome",
  rel: ".claude.json",
};

/** `settings.json`: permissions, the proxy env and enabled plugins. */
const SETTINGS: ConnectPathRef = {
  base: "claudeConfigDir",
  rel: "settings.json",
};

const DESCRIPTOR_FILE: ConnectPathRef = {
  base: "archestraDir",
  rel: "connect/startup/claude-code.json",
};

const PERMISSIONS_STEP_ID = "claude-code.permissions";

const [ANTHROPIC_BASE_URL_KEY, ANTHROPIC_AUTH_TOKEN_KEY, GATEWAY_HINT_KEY] =
  CLAUDE_CODE_PROXY_ENV_KEYS.anthropic;

const [
  CLAUDE_USE_BEDROCK_KEY,
  AWS_REGION_KEY,
  BEDROCK_BASE_URL_KEY,
  AWS_BEARER_TOKEN_KEY,
] = CLAUDE_CODE_PROXY_ENV_KEYS.bedrock;

const TOKEN_PREFIXES = [...ALL_ARCHESTRA_TOKEN_PREFIXES];

/** The header lines an earlier setup wrote, by name. */
const OWN_HEADER_NAMES = [
  EXTERNAL_AGENT_ID_HEADER.toLowerCase(),
  VIRTUAL_KEY_HEADER.toLowerCase(),
];

/**
 * `grantBaseUrl`: the setup belongs to a CLI grant on that deployment, and
 * Claude Code gets the gateway's token from `archestra token` at each
 * connection.
 */
function toolsSteps(
  ctx: SetupScriptContext,
  grantBaseUrl: string | null,
): ConnectStep[] {
  const mcp = ctx.mcp;
  if (!mcp) return [];
  const legacy = legacyServerNames(mcp);
  const steps: ConnectStep[] = [
    // A stale per-folder entry shadows the user entry wherever claude runs,
    // so every folder is cleared, not only the one setup runs in.
    ...[mcp.serverName, ...legacy].map((name, index): ConnectStep => ({
      id: `claude-code.mcp.local.${index}`,
      part: "tools",
      type: "jsonRemove",
      file: CLAUDE_JSON,
      at: ["projects", { anyKey: true }, "mcpServers", name],
      owned: true,
    })),
    ...legacy.map((name, index): ConnectStep => ({
      id: `claude-code.mcp.legacy.${index}`,
      part: "tools",
      type: "jsonRemove",
      file: CLAUDE_JSON,
      at: ["mcpServers", name],
      owned: true,
    })),
    // With a grant, Claude Code gets the gateway token from the program at
    // each connection: one step writes the entry with its helper.
    grantBaseUrl
      ? {
          id: "claude-code.mcp",
          part: "tools",
          say: `Adding ${ctx.appName} tools as "${mcp.serverName}"`,
          type: "jsonSetProgramCommand",
          file: CLAUDE_JSON,
          at: ["mcpServers", mcp.serverName],
          args: mcpHelperArgs(grantBaseUrl, mcp.url),
          within: {
            value: { type: "http", url: mcp.url },
            key: "headersHelper",
          },
        }
      : {
          id: "claude-code.mcp",
          part: "tools",
          say: `Adding ${ctx.appName} tools as "${mcp.serverName}"`,
          type: "jsonSet",
          file: CLAUDE_JSON,
          at: ["mcpServers", mcp.serverName],
          value: { type: "http", url: mcp.url },
        },
  ];
  if (!claudeCodeAppaPermissionsAreLiteral(mcp)) {
    steps.push({
      id: PERMISSIONS_STEP_ID,
      part: "tools",
      type: "note",
      level: "warn",
      text: CLAUDE_APPA_PERMISSIONS_SKIPPED_WARNING,
    });
    return steps;
  }
  steps.push(
    {
      id: PERMISSIONS_STEP_ID,
      part: "tools",
      say: "Allowing gateway tools and the guardrail (APPA) helpers in Claude Code",
      type: "jsonListAdd",
      file: SETTINGS,
      at: ["permissions", "allow"],
      values: claudeCodeAppaPermissionRules(mcp),
    },
    {
      id: "claude-code.permissions.notice",
      part: "tools",
      type: "note",
      level: "ok",
      text: CLAUDE_APPA_PERMISSIONS_NOTICE,
    },
  );
  return steps;
}

function proxySteps(proxy: SetupScriptProxySection): ConnectStep[] {
  const bedrock = proxy.provider === "bedrock";
  const withKey = Boolean(proxy.virtualKey);
  const steps: ConnectStep[] = [];
  const setEnv = (id: string, key: string, value: string): ConnectStep => ({
    id,
    part: "proxy",
    type: "jsonSet",
    file: SETTINGS,
    at: ["env", key],
    value,
  });
  const removeStale = (id: string, key: string): ConnectStep => ({
    id,
    part: "proxy",
    type: "jsonRemove",
    file: SETTINGS,
    at: ["env", key],
    when: { stringStartsWith: TOKEN_PREFIXES },
    owned: true,
  });
  const note = (
    id: string,
    level: "ok" | "info",
    text: string,
  ): ConnectStep => ({ id, part: "proxy", type: "note", level, text });

  if (bedrock) {
    if (!withKey) {
      steps.push(
        removeStale("claude-code.proxy.stale-bearer", AWS_BEARER_TOKEN_KEY),
      );
    }
    steps.push(
      {
        ...setEnv("claude-code.proxy.use-bedrock", CLAUDE_USE_BEDROCK_KEY, "1"),
        say: "Routing Claude Code through the Bedrock proxy",
      },
      setEnv("claude-code.proxy.region", AWS_REGION_KEY, "us-east-1"),
      setEnv(
        "claude-code.proxy.bedrock-base-url",
        BEDROCK_BASE_URL_KEY,
        proxy.url,
      ),
      setEnv("claude-code.proxy.hint", GATEWAY_HINT_KEY, "1"),
    );
    if (proxy.virtualKey) {
      steps.push(
        setEnv(
          "claude-code.proxy.bearer",
          AWS_BEARER_TOKEN_KEY,
          proxy.virtualKey,
        ),
      );
    }
  } else {
    steps.push({
      ...removeStale("claude-code.proxy.stale-api-key", "ANTHROPIC_API_KEY"),
      say: `Routing Claude Code through the ${proxy.providerLabel} proxy`,
    });
    if (!withKey) {
      steps.push(
        removeStale(
          "claude-code.proxy.stale-auth-token",
          ANTHROPIC_AUTH_TOKEN_KEY,
        ),
      );
    }
    steps.push(
      setEnv("claude-code.proxy.base-url", ANTHROPIC_BASE_URL_KEY, proxy.url),
      setEnv("claude-code.proxy.hint", GATEWAY_HINT_KEY, "1"),
    );
    if (proxy.virtualKey) {
      steps.push(
        setEnv(
          "claude-code.proxy.auth-token",
          ANTHROPIC_AUTH_TOKEN_KEY,
          proxy.virtualKey,
        ),
      );
    }
  }
  steps.push({
    id: "claude-code.proxy.headers",
    part: "proxy",
    type: "jsonStringLines",
    file: SETTINGS,
    at: ["env", CLAUDE_CODE_CUSTOM_HEADERS_ENV_KEY],
    dropNames: OWN_HEADER_NAMES,
    lines: claudeCustomHeaderLines(proxy),
  });
  if (bedrock) {
    steps.push(
      note(
        "claude-code.proxy.region-note",
        "info",
        "Update AWS_REGION in the settings.json env block if you use a different region.",
      ),
    );
  }
  if (!withKey) {
    steps.push(
      note(
        "claude-code.proxy.note",
        "info",
        `Your existing ${bedrock ? "AWS" : proxy.providerLabel} credentials keep working — only the base URL changed.`,
      ),
    );
  }
  return steps;
}

/**
 * The proxy of a passthrough setup under a CLI grant: the base URL, and a
 * `customHeadersHelper` that prints the identity header with a short-lived
 * token. No key is written: a stored key of an earlier setup is removed.
 */
function grantProxySteps(
  proxy: SetupScriptProxySection,
  baseUrl: string,
): ConnectStep[] {
  const setEnv = (id: string, key: string, value: string): ConnectStep => ({
    id,
    part: "proxy",
    type: "jsonSet",
    file: SETTINGS,
    at: ["env", key],
    value,
  });
  const removeStale = (id: string, key: string): ConnectStep => ({
    id,
    part: "proxy",
    type: "jsonRemove",
    file: SETTINGS,
    at: ["env", key],
    when: { stringStartsWith: TOKEN_PREFIXES },
    owned: true,
  });
  return [
    {
      ...removeStale("claude-code.proxy.stale-api-key", "ANTHROPIC_API_KEY"),
      say: `Routing Claude Code through the ${proxy.providerLabel} proxy`,
    },
    removeStale("claude-code.proxy.stale-auth-token", ANTHROPIC_AUTH_TOKEN_KEY),
    setEnv("claude-code.proxy.base-url", ANTHROPIC_BASE_URL_KEY, proxy.url),
    setEnv("claude-code.proxy.hint", GATEWAY_HINT_KEY, "1"),
    {
      // Only the agent's name: the identity comes from the helper.
      id: "claude-code.proxy.headers",
      part: "proxy",
      type: "jsonStringLines",
      file: SETTINGS,
      at: ["env", CLAUDE_CODE_CUSTOM_HEADERS_ENV_KEY],
      dropNames: OWN_HEADER_NAMES,
      lines: claudeCustomHeaderLines({ ...proxy, passthroughVirtualKey: null }),
    },
    {
      id: "claude-code.proxy.headers-helper",
      part: "proxy",
      type: "jsonSetProgramCommand",
      file: SETTINGS,
      at: ["customHeadersHelper"],
      args: llmHelperArgs(baseUrl),
    },
    {
      id: "claude-code.proxy.note",
      part: "proxy",
      type: "note",
      level: "info",
      text: `Your existing ${proxy.providerLabel} credentials keep working — only the base URL changed.`,
    },
  ];
}

function skillsSteps(skills: SetupScriptSkillsSection): ConnectStep[] {
  const marketplace = skills.marketplaceName;
  const { hasSkills } = describeMarketplaceContents(skills);
  const install = (params: {
    id: string;
    part: "skills" | "plugins";
    ref: string;
    warn: string;
  }): ConnectStep => ({
    id: params.id,
    part: params.part,
    type: "command",
    argv: ["claude", "plugin", "install", params.ref],
    onFailure: { warn: params.warn },
    present: { file: SETTINGS, at: ["enabledPlugins", params.ref] },
    undo: {
      argv: ["claude", "plugin", "uninstall", params.ref],
      cleanup: [
        {
          type: "jsonRemove",
          file: SETTINGS,
          at: ["enabledPlugins", params.ref],
        },
      ],
    },
  });
  const steps: ConnectStep[] = [
    {
      id: "claude-code.marketplace",
      part: skillsPart(skills),
      say: `Installing the "${marketplace}" marketplace`,
      type: "claudeCodeMarketplace",
      name: marketplace,
      cloneUrl: skills.cloneUrl,
      autoUpdate: true,
    },
  ];
  if (hasSkills) {
    const ref = `${marketplace}@${marketplace}`;
    steps.push(
      install({
        id: "claude-code.skills",
        part: "skills",
        ref,
        warn: `Could not install the skills automatically — run 'claude plugin install ${ref}' or open /plugin inside Claude Code.`,
      }),
    );
  }
  const used = new Set<string>();
  for (const pluginName of skills.pluginNames ?? []) {
    const ref = `${pluginName}@${marketplace}`;
    steps.push(
      install({
        id: pluginStepId(pluginName, used),
        part: "plugins",
        ref,
        warn: `Could not install plugin — run 'claude plugin install ${ref}'.`,
      }),
    );
  }
  return steps;
}

function launchSteps(ctx: SetupScriptContext, baseUrl: string): ConnectStep[] {
  const descriptor = claudeCodeStartupDescriptor(ctx, baseUrl);
  return [
    {
      id: "claude-code.startup.descriptor",
      part: "launch",
      type: "fileWrite",
      path: DESCRIPTOR_FILE,
      content: `${JSON.stringify(descriptor, null, 2)}\n`,
      mode: "private",
    },
    {
      id: "claude-code.startup.wrapper",
      part: "launch",
      type: "profileBlock",
      block: CLAUDE_CODE_STARTUP_BLOCK,
      shells:
        ctx.platform === "windows"
          ? { powershell: claudeCodeStartupWrapper("powershell") }
          : {
              bash: claudeCodeStartupWrapper("bash"),
              zsh: claudeCodeStartupWrapper("zsh"),
            },
    },
    {
      id: "claude-code.startup.notice",
      part: "launch",
      type: "note",
      level: "ok",
      text: "Launch check added. It runs each time you start claude.",
    },
  ];
}

/** A marketplace with only plugins belongs to the plugins part. */
function skillsPart(skills: SetupScriptSkillsSection): "skills" | "plugins" {
  return describeMarketplaceContents(skills).hasSkills ? "skills" : "plugins";
}

/** `claude-code.plugin.<slug>`, unique in the plan and valid as a step id. */
function pluginStepId(pluginName: string, used: Set<string>): string {
  const slug =
    pluginName
      .toLowerCase()
      .replace(/[^a-z0-9._-]+/g, "-")
      .replace(/^[^a-z0-9]+/, "")
      .slice(0, 96) || "plugin";
  let id = `claude-code.plugin.${slug}`;
  for (let n = 2; used.has(id); n++) id = `claude-code.plugin.${slug}-${n}`;
  used.add(id);
  return id;
}
