import {
  CODEX_CLIENT_ID,
  EXTERNAL_AGENT_ID_HEADER,
  REQUIRED_OPENAPPA_TOOL_SHORT_NAMES,
  TOOL_ASK_USER_SHORT_NAME,
  VIRTUAL_KEY_HEADER,
} from "@archestra/shared";
import type {
  ConnectPathRef,
  ConnectPlan,
  ConnectStep,
} from "@archestra/shared/connect";
import { CODEX_HELPER_APPROVALS_NOTICE, codexSetup } from "../agents/codex";
import { CODEX_GUARD_CLIENT } from "../guard/clients/codex";
import { buildEnding } from "../steps/ending";
import { legacyServerNames } from "../steps/mcp";
import type {
  SetupScriptContext,
  SetupScriptMcpSection,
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
  CODEX_HELP_AND_VERSION,
  CODEX_STARTUP_BLOCK,
  CODEX_UTILITY_SUBCOMMANDS,
  codexStartupWrapper,
  STARTUP_PROMPT_SKIP_SUBCOMMANDS,
} from "./startup-wrapper";

/**
 * Codex's plan for `archestra connect`: the setup today's script makes, as
 * steps the program applies and can undo. Codex keeps everything in
 * `config.toml`, so the plan edits that file itself, key by key, where the
 * script ran `codex mcp add` and `codex login` (the first starts a sign-in
 * on its own, the second changes the sign-in of every Codex run). One
 * builder serves macOS, Linux and Windows; only the shells of the
 * launcher differ. The launcher is quiet: with the LLM proxy it only starts
 * Codex with its tool calls direct, so the proxy sees each one.
 *
 * Step ids are fixed: a later revision that changes a step keeps its id, so
 * the program can tell an update from a new step.
 */
export function buildCodexPlan(input: ConnectPlanInput): ConnectPlan {
  const ctx = input.context;
  if (ctx.skills?.connectionPlugin) {
    // Only the ChatGPT desktop app's setup has a connection plugin.
    throw new Error("A Codex plan cannot install a connection plugin");
  }
  const steps: ConnectStep[] = [
    ...(ctx.mcp ? toolsSteps(ctx, ctx.mcp) : []),
    ...(ctx.proxy ? proxySteps(ctx.proxy) : []),
    ...(ctx.skills ? skillsSteps(ctx.skills) : []),
    ...(ctx.mcp || ctx.proxy || ctx.skills
      ? launchSteps(ctx, input.plan.baseUrl)
      : []),
  ];
  // Today's Windows script signs in through a helper of its startup guard;
  // the plan has no such helper, so every system runs Codex's own command.
  const ending = buildEnding(ctx, codexSetup.label, {
    ...codexSetup.ending(ctx),
    signIn: ctx.mcp
      ? {
          command: ["codex", "mcp", "login", ctx.mcp.serverName],
          howTo: `Run codex mcp login ${ctx.mcp.serverName} and finish the sign-in in your browser.`,
        }
      : null,
  });
  return {
    ...input.plan,
    needsGit: Boolean(ctx.skills),
    steps,
    ending: {
      // The launcher shows nothing: the ending does not name it.
      parts: ending.parts.filter((part) => part.name !== "Launch check"),
      signIn: ending.signIn
        ? {
            argv: ending.signIn.command,
            howTo: ending.signIn.howTo,
            ...(ending.signIn.command
              ? {
                  check: signInCheck(ending.signIn.gatewayName),
                  // `codex mcp login` waits for the browser in a terminal.
                  terminal: true,
                  signOut: [
                    "codex",
                    "mcp",
                    "logout",
                    ending.signIn.gatewayName,
                  ],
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
 * How the program asks Codex whether the gateway is signed in. `codex mcp
 * list` prints one row per server, sorted by name, that starts with the
 * name and ends with the Auth column: "Not logged in", "OAuth",
 * "Bearer token", "Unsupported" or "Unknown".
 */
function signInCheck(gatewayName: string) {
  return {
    argv: ["codex", "mcp", "list"],
    prefix: gatewayName,
    signedIn: ["OAuth", "Bearer token"],
    signedOut: ["Not logged in"],
  };
}

/**
 * What the launch check reads at each start: the startup check's descriptor
 * (`archestra-cli/src/startup_check/descriptor.rs`), with the fields Codex
 * adds to Claude Code's.
 */
interface CodexStartupDescriptor {
  format: 1;
  clientId: "codex";
  label: string;
  command: string;
  promptName: string;
  appName: string;
  origin: string;
  toolPrefix: string | null;
  utilitySubcommands: string[];
  nonInteractiveArgs: string[];
  resources: StartupResource[];
  /**
   * `codexDeveloperInstructions`: the check passes the prompt as
   * `-c developer_instructions=…`, after the instructions config.toml has.
   */
  prompt: {
    skipSubcommands: string[];
    skipFlags: string[];
    style: "codexDeveloperInstructions";
  } | null;
  instructions: { url: string; token: string } | null;
  /** `commands`: the argv lists after `codex`, run in order. */
  refresh: {
    marketplace: string;
    plugins: string[];
    commands: string[][];
  } | null;
  permissions: null;
  /**
   * With the LLM proxy, the check turns off Codex's code mode and web
   * search, so each MCP tool call goes through the proxy as its own call.
   */
  directTools: boolean;
  /**
   * The launch shows nothing and asks the deployment nothing: it only makes
   * the tool calls direct. A program from before the field runs the whole
   * check.
   */
  quiet: true;
}

function codexStartupDescriptor(
  ctx: SetupScriptContext,
  baseUrl: string,
): CodexStartupDescriptor {
  const { origin, resources } = startupResources(ctx, baseUrl);
  const skills = ctx.skills;
  return {
    format: 1,
    clientId: "codex",
    label: CODEX_GUARD_CLIENT.label,
    command: CODEX_GUARD_CLIENT.binary,
    promptName: CODEX_GUARD_CLIENT.promptName,
    appName: ctx.appName,
    origin,
    toolPrefix: ctx.mcp?.toolPrefix ?? null,
    utilitySubcommands: [...CODEX_UTILITY_SUBCOMMANDS],
    nonInteractiveArgs: [...CODEX_GUARD_CLIENT.nonInteractiveArgPatterns],
    resources,
    prompt: ctx.mcp
      ? {
          skipSubcommands: [...STARTUP_PROMPT_SKIP_SUBCOMMANDS],
          skipFlags: [...CODEX_HELP_AND_VERSION],
          style: "codexDeveloperInstructions",
        }
      : null,
    instructions:
      ctx.mcp && ctx.managedInstructionsSource
        ? {
            url: ctx.managedInstructionsSource.url,
            token: ctx.managedInstructionsSource.token,
          }
        : null,
    refresh: skills
      ? {
          marketplace: skills.marketplaceName,
          plugins: [...(skills.pluginNames ?? [])],
          commands: [
            ["plugin", "marketplace", "upgrade", skills.marketplaceName],
            ...(skills.pluginNames ?? []).flatMap((pluginName) => {
              const ref = `${pluginName}@${skills.marketplaceName}`;
              return [
                ["plugin", "remove", ref],
                ["plugin", "add", ref],
              ];
            }),
          ],
        }
      : null,
    permissions: null,
    directTools: Boolean(ctx.proxy),
    quiet: true,
  };
}

/** Codex's settings: the gateway, the model provider, plugins. */
const CONFIG: ConnectPathRef = { base: "codexHome", rel: "config.toml" };

const DESCRIPTOR_FILE: ConnectPathRef = {
  base: "archestraDir",
  rel: "connect/startup/codex.json",
};

function toolsSteps(
  ctx: SetupScriptContext,
  mcp: SetupScriptMcpSection,
): ConnectStep[] {
  return [
    ...legacyServerNames(mcp).map((name, index): ConnectStep => ({
      id: `codex.mcp.legacy.${index}`,
      part: "tools",
      type: "tomlRemove",
      file: CONFIG,
      at: ["mcp_servers", name],
      owned: true,
    })),
    {
      id: "codex.mcp",
      part: "tools",
      say: `Adding ${ctx.appName} tools as "${mcp.serverName}"`,
      type: "tomlSet",
      file: CONFIG,
      at: ["mcp_servers", mcp.serverName],
      // `required`: Codex waits for the gateway before `codex exec`'s first
      // request. The guardrail helpers run without a question each time,
      // as Codex's "Always allow" would write it; other tools still ask.
      // Codex writes the person's own "Always allow" under `tools` too: it
      // stays on a connect again and goes with the table on a disconnect.
      appKeys: [["tools"]],
      value: {
        url: mcp.url,
        required: true,
        tools: Object.fromEntries(
          [...REQUIRED_OPENAPPA_TOOL_SHORT_NAMES, TOOL_ASK_USER_SHORT_NAME].map(
            (name) => [
              `${mcp.toolPrefix}${name}`,
              { approval_mode: "approve" },
            ],
          ),
        ),
      },
    },
    {
      id: "codex.mcp.notice",
      part: "tools",
      type: "note",
      level: "ok",
      text: CODEX_HELPER_APPROVALS_NOTICE,
    },
  ];
}

function proxySteps(proxy: SetupScriptProxySection): ConnectStep[] {
  // A virtual key lives in the provider's table, so a disconnect takes it
  // away with the provider, and Codex's own sign-in is left alone.
  const steps: ConnectStep[] = [
    {
      id: "codex.proxy.provider",
      part: "proxy",
      say: `Routing Codex through the ${proxy.providerLabel} proxy`,
      type: "tomlSet",
      file: CONFIG,
      at: ["model_providers", proxy.proxyName],
      value: {
        name: proxy.proxyName,
        base_url: proxy.url,
        wire_api: "responses",
        requires_openai_auth: !proxy.virtualKey,
        ...(proxy.virtualKey
          ? { experimental_bearer_token: proxy.virtualKey }
          : {}),
        http_headers: {
          [EXTERNAL_AGENT_ID_HEADER]: CODEX_CLIENT_ID,
          ...(proxy.passthroughVirtualKey
            ? { [VIRTUAL_KEY_HEADER]: proxy.passthroughVirtualKey }
            : {}),
        },
      },
    },
    {
      id: "codex.proxy.select",
      part: "proxy",
      type: "tomlSet",
      file: CONFIG,
      at: ["model_provider"],
      value: proxy.proxyName,
    },
  ];
  if (!proxy.virtualKey) {
    steps.push({
      id: "codex.proxy.note",
      part: "proxy",
      type: "note",
      level: "info",
      text: "Codex keeps using your ChatGPT or OpenAI API-key sign-in.",
    });
  }
  return steps;
}

function skillsSteps(skills: SetupScriptSkillsSection): ConnectStep[] {
  const marketplace = skills.marketplaceName;
  const steps: ConnectStep[] = [
    {
      id: "codex.marketplace",
      part: skillsPart(skills),
      say: `Registering the "${marketplace}" marketplace`,
      type: "codexMarketplace",
      name: marketplace,
      cloneUrl: skills.cloneUrl,
    },
  ];
  // Codex installs no skills from a command: the ending says how to add them.
  const used = new Set<string>();
  for (const pluginName of skills.pluginNames ?? []) {
    const ref = `${pluginName}@${marketplace}`;
    steps.push({
      id: pluginStepId({ appId: "codex", pluginName, used }),
      part: "plugins",
      type: "command",
      argv: ["codex", "plugin", "add", ref],
      onFailure: {
        warn: `Could not install plugin — run 'codex plugin add ${ref}'.`,
      },
      present: { file: CONFIG, at: ["plugins", ref] },
      undo: {
        argv: ["codex", "plugin", "remove", ref],
        cleanup: [{ type: "jsonRemove", file: CONFIG, at: ["plugins", ref] }],
      },
    });
  }
  return steps;
}

function launchSteps(ctx: SetupScriptContext, baseUrl: string): ConnectStep[] {
  const descriptor = codexStartupDescriptor(ctx, baseUrl);
  return [
    {
      id: "codex.startup.descriptor",
      part: "launch",
      type: "fileWrite",
      path: DESCRIPTOR_FILE,
      content: `${JSON.stringify(descriptor, null, 2)}\n`,
      mode: "private",
    },
    {
      id: "codex.startup.wrapper",
      part: "launch",
      type: "profileBlock",
      block: CODEX_STARTUP_BLOCK,
      shells:
        ctx.platform === "windows"
          ? { powershell: codexStartupWrapper("powershell") }
          : {
              bash: codexStartupWrapper("bash"),
              zsh: codexStartupWrapper("zsh"),
            },
    },
  ];
}
