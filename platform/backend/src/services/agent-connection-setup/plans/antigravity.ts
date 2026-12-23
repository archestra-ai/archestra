import {
  ANTIGRAVITY_CLIENT_ID,
  EXTERNAL_AGENT_ID_HEADER,
} from "@archestra/shared";
import { TOOL_SEARCH_TOOLS_SHORT_NAME } from "@archestra/shared/archestra-mcp-server";
import type {
  ConnectPathRef,
  ConnectPlan,
  ConnectStep,
} from "@archestra/shared/connect";
import { CLAUDE_APPA_PERMISSION_TOOL_NAMES } from "../guard/clients/claude-code";
import { buildEnding } from "../steps/ending";
import type { SetupScriptMcpSection, SetupScriptProxySection } from "../types";
import type { ConnectPlanInput } from "./index";

/**
 * Antigravity's plan for `archestra connect`. The Antigravity app, its IDE
 * and its CLI (`agy`) read one MCP configuration and one folder of plugins
 * below `~/.gemini/config`, on every system, so one plan connects all three.
 *
 * - Tools: the gateway as a local MCP server. Antigravity runs `archestra
 *   mcp-gateway`, which passes its messages to the gateway with the program's
 *   sign-in: no token is in Antigravity's files, and Antigravity needs no
 *   sign-in of its own. The CLI also gets allow rules for the tool search, the
 *   tool runner and the guardrail helpers. The app keeps its rules in its own
 *   settings, which no documented file holds.
 * - Skills: a plugin that the program keeps up to date. Antigravity's own
 *   `agy plugin install` takes no private marketplace.
 * - LLM proxy: Antigravity's gateway setting, in the user's `config.json`,
 *   which the app, the extension of VS Code and the CLI all read (Google's
 *   docs name another file, which the CLI does not read). It holds one key and
 *   takes the place of the Google sign-in, so only a setup with a virtual key
 *   for Gemini has it: without, Antigravity stays on the person's own plan.
 *
 * Step ids are fixed: a later revision that changes a step keeps its id.
 */
export function buildAntigravityPlan(input: ConnectPlanInput): ConnectPlan {
  const gateway = gatewaySetting(input.context.proxy);
  const refused = gateway !== null && !isAddressAccepted(gateway.url);
  const ctx = {
    ...input.context,
    proxy: gateway && !refused ? input.context.proxy : null,
  };
  const steps: ConnectStep[] = [];
  if (ctx.mcp) {
    steps.push(
      ...(input.grant
        ? toolsSteps({
            appName: ctx.appName,
            mcp: ctx.mcp,
            deployment: input.plan.baseUrl,
          })
        : [TOOLS_NEED_SIGN_IN]),
    );
  }
  if (refused) {
    steps.push(PROXY_NEEDS_HTTPS);
  } else if (gateway) {
    steps.push(...proxySteps(gateway));
  }
  if (ctx.skills) {
    steps.push({
      id: "antigravity.skills",
      part: "skills",
      say: `Adding the shared skills as the "${ctx.skills.marketplaceName}" plugin`,
      type: "antigravityPlugin",
      folder: {
        base: "home",
        rel: `.gemini/config/plugins/${ctx.skills.marketplaceName}`,
      },
      name: ctx.skills.marketplaceName,
      cloneUrl: ctx.skills.cloneUrl,
    });
  }
  const ending = buildEnding(ctx, "Antigravity", {
    signIn: null,
    launch: null,
    notes: (input.grant && ctx.mcp) || ctx.proxy ? [RESTART_NOTE] : [],
  });
  return {
    ...input.plan,
    needsGit: Boolean(ctx.skills),
    steps,
    ending: {
      parts: ending.parts,
      signIn: null,
      launch: null,
      notes: ending.notes,
    },
  };
}

// ===================================================================
// Internal helpers

/** The MCP servers of the app, the IDE and the CLI. */
const MCP_CONFIG: ConnectPathRef = {
  base: "home",
  rel: ".gemini/config/mcp_config.json",
};

const CLI_SETTINGS: ConnectPathRef = {
  base: "home",
  rel: ".gemini/antigravity-cli/settings.json",
};

/** The user's settings of the app, the extension of VS Code and the CLI. */
const USER_CONFIG: ConnectPathRef = {
  base: "home",
  rel: ".gemini/config/config.json",
};

const RESTART_NOTE =
  "If Antigravity is open, quit it and open it again to use the new setup.";

const TOOLS_NEED_SIGN_IN: ConnectStep = {
  id: "antigravity.mcp",
  part: "tools",
  type: "note",
  level: "warn",
  byHand: true,
  text: "Antigravity takes these tools only through archestra's sign-in on this computer. Run `archestra login`, then connect Antigravity again.",
};

const PROXY_NEEDS_HTTPS: ConnectStep = {
  id: "antigravity.proxy",
  part: "proxy",
  type: "note",
  level: "warn",
  byHand: true,
  text: "Antigravity sends its model requests only to an https:// address, so they do not go through the LLM proxy.",
};

interface GatewaySetting {
  enabled: true;
  url: string;
  apiKey: string;
  wireProtocol: "genai";
  customHeaders: Record<string, string>;
}

/** Null: the setup has no key that Antigravity can send. */
function gatewaySetting(
  proxy: SetupScriptProxySection | null,
): GatewaySetting | null {
  if (proxy?.provider !== "gemini" || !proxy.virtualKey) return null;
  return {
    enabled: true,
    url: proxy.url,
    apiKey: proxy.virtualKey,
    wireProtocol: "genai",
    customHeaders: { [EXTERNAL_AGENT_ID_HEADER]: ANTIGRAVITY_CLIENT_ID },
  };
}

/** Antigravity refuses `http://`, but for an address of the same computer. */
function isAddressAccepted(address: string): boolean {
  const { protocol, hostname } = new URL(address);
  return (
    protocol === "https:" ||
    hostname === "localhost" ||
    hostname === "[::1]" ||
    /^127\.\d+\.\d+\.\d+$/.test(hostname)
  );
}

function proxySteps(gateway: GatewaySetting): ConnectStep[] {
  return [
    {
      id: "antigravity.proxy",
      part: "proxy",
      say: "Routing Antigravity through the Gemini proxy",
      type: "jsonSet",
      file: USER_CONFIG,
      at: ["gateway"],
      value: { ...gateway },
    },
    {
      id: "antigravity.proxy.note",
      part: "proxy",
      type: "note",
      level: "info",
      text: "Antigravity now uses your organization's Gemini models, not your Google plan.",
    },
  ];
}

function toolsSteps(params: {
  appName: string;
  mcp: SetupScriptMcpSection;
  deployment: string;
}): ConnectStep[] {
  const { appName, mcp, deployment } = params;
  const rules = allowRules(mcp);
  return [
    {
      id: "antigravity.mcp",
      part: "tools",
      say: `Adding ${appName} tools as "${mcp.serverName}"`,
      type: "localGateway",
      file: MCP_CONFIG,
      at: ["mcpServers", mcp.serverName],
      url: mcp.url,
      deployment,
    },
    rules
      ? {
          id: "antigravity.permissions",
          part: "tools",
          say: "Allowing the tools in Antigravity's CLI",
          type: "jsonListAdd",
          file: CLI_SETTINGS,
          at: ["permissions", "allow"],
          values: rules,
        }
      : {
          id: "antigravity.permissions",
          part: "tools",
          type: "note",
          level: "warn",
          text: "The gateway's name cannot be used in a permission rule, so Antigravity's CLI asks before it uses these tools.",
        },
    {
      id: "antigravity.permissions.app",
      part: "tools",
      type: "note",
      level: "info",
      text: `The Antigravity app asks before it uses these tools. To allow them, open its Settings, then Permissions, and allow "${mcp.serverName}".`,
    },
  ];
}

/**
 * What Claude Code's setup allows, and the tool search: as Cursor, the CLI
 * asks about each tool that no rule names, so about every search.
 */
const ALLOWED_TOOL_NAMES: readonly string[] = [
  TOOL_SEARCH_TOOLS_SHORT_NAME,
  ...CLAUDE_APPA_PERMISSION_TOOL_NAMES,
];

/**
 * Exact allow rules (`mcp(server/tool)`) for the tool search, the tool runner
 * and the guardrail helpers: the gateway checks access and guardrails on
 * every call either way. Null: a name that a rule cannot hold.
 */
function allowRules(mcp: SetupScriptMcpSection): string[] | null {
  if (
    !/^[a-zA-Z0-9_.-]+$/.test(mcp.serverName) ||
    !/^[a-zA-Z0-9_]+__$/.test(mcp.toolPrefix)
  ) {
    return null;
  }
  return ALLOWED_TOOL_NAMES.map(
    (name) => `mcp(${mcp.serverName}/${mcp.toolPrefix}${name})`,
  );
}
