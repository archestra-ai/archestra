import { TOOL_SEARCH_TOOLS_SHORT_NAME } from "@archestra/shared/archestra-mcp-server";
import type {
  ConnectPathRef,
  ConnectPlan,
  ConnectStep,
} from "@archestra/shared/connect";
import { CLAUDE_APPA_PERMISSION_TOOL_NAMES } from "../guard/clients/claude-code";
import { buildEnding } from "../steps/ending";
import { describeMarketplaceContents } from "../steps/marketplace-copy";
import type { SetupScriptMcpSection, SetupScriptSkillsSection } from "../types";
import type { ConnectPlanInput } from "./index";
import { pluginStepId } from "./startup-descriptor";

/**
 * Antigravity's plan for `archestra connect`. The Antigravity app, its IDE
 * and its CLI (`agy`) read one MCP configuration and one folder of plugins
 * below `~/.gemini/config`, on every system, so one plan connects all three.
 *
 * - Tools: the gateway as a local MCP server. Antigravity runs `archestra
 *   mcp-gateway`, which passes its messages to the gateway with the program's
 *   sign-in: no token is in Antigravity's files, and Antigravity needs no
 *   sign-in of its own. The CLI also gets allow rules for the tool search, the
 *   tool runner and the guardrail helpers. The app keeps its rules in its own settings, which
 *   no documented file holds.
 * - Skills, and each plugin of the organization: a folder among
 *   Antigravity's plugins, which the program keeps up to date. Antigravity
 *   loads a folder that is put there, and its own `agy plugin install` takes
 *   no private marketplace. A plugin that cannot be added, as when the
 *   person has one of that name, leaves the rest of the setup in place.
 * - LLM proxy: none. The app and the IDE send their model requests to
 *   Antigravity's own service, and no setting changes that.
 *
 * Step ids are fixed: a later revision that changes a step keeps its id.
 */
export function buildAntigravityPlan(input: ConnectPlanInput): ConnectPlan {
  const ctx = { ...input.context, proxy: null };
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
  if (ctx.skills) steps.push(...skillsSteps(ctx.skills));
  const ending = buildEnding(ctx, "Antigravity", {
    signIn: null,
    launch: null,
    notes: input.grant && ctx.mcp ? [RESTART_NOTE] : [],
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

const RESTART_NOTE =
  "If Antigravity is open, quit it and open it again to load the tools.";

const TOOLS_NEED_SIGN_IN: ConnectStep = {
  id: "antigravity.mcp",
  part: "tools",
  type: "note",
  level: "warn",
  byHand: true,
  text: "Antigravity takes these tools only through archestra's sign-in on this computer. Run `archestra login`, then connect Antigravity again.",
};

function skillsSteps(skills: SetupScriptSkillsSection): ConnectStep[] {
  const { cloneUrl, marketplaceName } = skills;
  const folder = (name: string): ConnectPathRef => ({
    base: "home",
    rel: `.gemini/config/plugins/${name}`,
  });
  const steps: ConnectStep[] = [];
  if (describeMarketplaceContents(skills).hasSkills) {
    steps.push({
      id: "antigravity.skills",
      part: "skills",
      say: `Adding the shared skills as the "${marketplaceName}" plugin`,
      type: "antigravityPlugin",
      folder: folder(marketplaceName),
      name: marketplaceName,
      cloneUrl,
    });
  }
  const used = new Set<string>();
  for (const pluginName of skills.pluginNames ?? []) {
    steps.push({
      id: pluginStepId({ appId: "antigravity", pluginName, used }),
      part: "plugins",
      say: `Adding the "${pluginName}" plugin`,
      type: "antigravityPlugin",
      folder: folder(pluginName),
      name: pluginName,
      cloneUrl,
      whole: true,
      onFailure: {
        warn: `Could not add the "${pluginName}" plugin. Run \`archestra connect antigravity\` to see why.`,
      },
    });
  }
  return steps;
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
