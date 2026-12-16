import {
  ALL_ARCHESTRA_TOKEN_PREFIXES,
  CLAUDE_CODE_CUSTOM_HEADERS_ENV_KEY,
  CLAUDE_CODE_PROXY_ENV_KEYS,
  EXTERNAL_AGENT_ID_HEADER,
  VIRTUAL_KEY_HEADER,
} from "@archestra/shared";
import type {
  ConnectPathRef,
  ConnectPlan,
  ConnectStep,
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
  pluginStepId,
  type StartupResource,
  skillsPart,
  startupResources,
} from "./startup-descriptor";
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
  const ctx = input.context;
  const steps: ConnectStep[] = [
    ...(ctx.mcp ? toolsSteps(ctx) : []),
    ...(ctx.proxy ? proxySteps(ctx.proxy) : []),
    ...(ctx.skills ? skillsSteps(ctx.skills) : []),
    ...(ctx.mcp || ctx.proxy || ctx.skills
      ? launchSteps(ctx, input.plan.baseUrl)
      : []),
  ];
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
      signIn: ending.signIn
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

// ===================================================================
// Internal helpers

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
  resources: StartupResource[];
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
  const { origin, resources } = startupResources(ctx, baseUrl);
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
    origin,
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

function toolsSteps(ctx: SetupScriptContext): ConnectStep[] {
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
    {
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
        id: pluginStepId({ appId: "claude-code", pluginName, used }),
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
