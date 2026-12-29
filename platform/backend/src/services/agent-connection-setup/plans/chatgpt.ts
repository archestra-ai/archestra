import {
  CODEX_CLIENT_ID,
  EXTERNAL_AGENT_ID_HEADER,
  REQUIRED_OPENAPPA_TOOL_SHORT_NAMES,
  TOOL_ASK_USER_SHORT_NAME,
  VIRTUAL_KEY_HEADER,
} from "@archestra/shared";
import {
  CHATGPT_MODEL_CATALOG_FILE,
  type ConnectPathRef,
  type ConnectPlan,
  type ConnectStep,
} from "@archestra/shared/connect";
import { CODEX_HELPER_APPROVALS_NOTICE } from "../agents/codex";
import { buildEnding } from "../steps/ending";
import { legacyServerNames } from "../steps/mcp";
import type {
  SetupScriptContext,
  SetupScriptMcpSection,
  SetupScriptProxySection,
  SetupScriptSkillsSection,
} from "../types";
import { gatewayHelper, hasHeadersHelper, ownSignInSteps } from "./codex";
import type { ConnectPlanInput } from "./index";

/**
 * The ChatGPT desktop app's plan for `archestra connect`: the setup today's
 * script makes, as steps the program applies and can undo.
 *
 * The app's Work and Codex tabs run Codex on the computer and read Codex's
 * `config.toml`, so the plan changes that file, as Codex's plan does. Three
 * things differ from Codex's plan:
 *
 * - The gateway comes with the connection plugin of the setup's marketplace
 *   (`<marketplace>@<marketplace>`), which also carries the shared skills.
 *   The plan installs it with `codex plugin add` and writes no
 *   `[mcp_servers.<name>]` table.
 * - The app is not started from a shell, so no launcher can pass it
 *   arguments. With the LLM proxy, the plan writes the direct tool calls
 *   into `config.toml`: no web search of Codex's own, no code mode, and a
 *   model catalog that says so for every model.
 * - Nothing is checked at a launch, so the plan has no launch part. The
 *   marketplace, its plugin and the model catalog stay as the connect left
 *   them until the next connect.
 *
 * With a CLI grant and a Codex that runs `http_headers_helper`, the gateway
 * gets its token from the program at each connection, as in Codex's plan:
 * a table of the gateway's name in `[mcp_servers]` carries the helper and
 * stands in for the plugin's gateway, which Codex then does not use. The
 * setup has no sign-in to run. Without the helper the gateway is the
 * plugin's, and the app signs in with `codex mcp login`.
 *
 * Step ids are fixed: a later revision that changes a step keeps its id, so
 * the program can tell an update from a new step.
 */
export function buildChatGptPlan(input: ConnectPlanInput): ConnectPlan {
  const ctx = input.context;
  const plugin = ctx.skills?.connectionPlugin
    ? connectionPlugin(ctx.skills)
    : null;
  if (ctx.skills && !plugin) {
    // Every ChatGPT setup with a marketplace has the connection plugin: the
    // redemption makes it so.
    throw new Error("A ChatGPT plan needs the connection plugin");
  }
  const grant = input.grant;
  const helper =
    grant && ctx.mcp && hasHeadersHelper(grant.appVersion)
      ? gatewayHelper({
          platform: ctx.platform,
          baseUrl: input.plan.baseUrl,
          mcpUrl: ctx.mcp.url,
        })
      : null;
  const steps: ConnectStep[] = [
    ...(ctx.mcp ? gatewaySteps(ctx.mcp, plugin, helper) : []),
    ...(ctx.proxy ? proxySteps(ctx.proxy) : []),
    ...(ctx.skills && plugin
      ? pluginSteps(ctx, ctx.skills, plugin, helper)
      : []),
  ];
  const ending = buildEnding(ctx, LABEL, {
    proxyDetail: ctx.proxy
      ? `ChatGPT's local conversations now use the ${ctx.appName} LLM proxy${
          ctx.proxy.virtualKey
            ? " with a virtual key made for you"
            : `; your ${ctx.proxy.providerLabel} sign-in is unchanged`
        }`
      : undefined,
    // The program's helper signs the app in to the gateway itself.
    signIn:
      ctx.mcp && !helper
        ? {
            command: ["codex", "mcp", "login", ctx.mcp.serverName],
            howTo: `Run codex mcp login ${ctx.mcp.serverName} and finish the sign-in in your browser.`,
          }
        : null,
    launch: null,
    notes: ctx.proxy ? [RESTART_NOTE, MODEL_LIST_NOTE] : [RESTART_NOTE],
  });
  return {
    ...input.plan,
    needsGit: Boolean(ctx.skills),
    steps,
    ending: {
      // The plugin is one installation, so the shared ending's line for a
      // marketplace does not fit it: its line is that of the part the
      // plugin belongs to.
      parts: ending.parts.flatMap((part) => {
        if (part.name === TOOLS_LINE && plugin && ctx.skills?.hasSkills) {
          return [
            { ...part, detail: `${part.detail}, with your shared skills` },
          ];
        }
        if (!MARKETPLACE_LINES.has(part.name)) return [part];
        // With the gateway, the plugin is the Tools part, skills included:
        // a line of their own would stay when Tools is turned off.
        if (!plugin || ctx.mcp) return [];
        return [
          ctx.skills?.hasSkills
            ? {
                name: "Skills",
                detail: `Installed with the "${plugin.name}" plugin`,
              }
            : {
                name: "Plugins",
                detail: `Installed the "${plugin.name}" plugin`,
              },
        ];
      }),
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
      launch: null,
      notes: ending.notes,
    },
  };
}

// ===================================================================
// Internal helpers

const LABEL = "ChatGPT";

/** The name the shared ending gives the line of the gateway. */
const TOOLS_LINE = "Tools";

/** The names the shared ending gives the line of a marketplace. */
const MARKETPLACE_LINES = new Set(["Skills", "Plugins", "Skills, plugins"]);

/** The app reads Codex's settings when it starts a local conversation. */
const RESTART_NOTE =
  "Restart ChatGPT, then start a new local Work or Codex conversation.";

/**
 * With the model catalog in place, Codex downloads no model list of its
 * own: the catalog is the list of the connect.
 */
const MODEL_LIST_NOTE =
  "The model list is the one of today. To list a model that comes later, disconnect ChatGPT, start it once, then connect again.";

/** Codex's settings, which the desktop app reads too. */
const CONFIG: ConnectPathRef = { base: "codexHome", rel: "config.toml" };

const CATALOG: ConnectPathRef = {
  base: "codexHome",
  rel: CHATGPT_MODEL_CATALOG_FILE,
};

/** The plugin that carries the gateway and the shared skills. */
interface ConnectionPlugin {
  name: string;
  /** `<plugin>@<marketplace>`, as `codex plugin add` takes it. */
  ref: string;
}

function connectionPlugin(skills: SetupScriptSkillsSection): ConnectionPlugin {
  const name = skills.marketplaceName;
  return { name, ref: `${name}@${name}` };
}

/**
 * How the program asks Codex whether the gateway is signed in. `codex mcp
 * list` prints one row per server, the plugin's too, that starts with the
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
 * The gateway. With the plugin and no helper, the gateway comes from the
 * plugin alone: an entry of its name goes out of `[mcp_servers]`, so one
 * gateway never shows twice. With the helper, or with no plugin (a setup
 * with no marketplace), the gateway is its own table, as in Codex's plan:
 * a table of the plugin's server name stands in for the plugin's.
 */
function gatewaySteps(
  mcp: SetupScriptMcpSection,
  plugin: ConnectionPlugin | null,
  helper: string | null,
): ConnectStep[] {
  const legacy = legacyServerNames(mcp).map((name, index): ConnectStep => ({
    id: `chatgpt.mcp.legacy.${index}`,
    part: "tools",
    type: "tomlRemove",
    file: CONFIG,
    at: ["mcp_servers", name],
    owned: true,
  }));
  if (plugin && !helper) {
    return [
      ...legacy,
      {
        id: "chatgpt.mcp.standalone",
        part: "tools",
        type: "tomlRemove",
        file: CONFIG,
        at: ["mcp_servers", mcp.serverName],
        owned: true,
      },
    ];
  }
  return [
    ...legacy,
    {
      id: "chatgpt.mcp",
      part: "tools",
      say: `Adding the gateway's tools as "${mcp.serverName}"`,
      type: "tomlSet",
      file: CONFIG,
      at: ["mcp_servers", mcp.serverName],
      appKeys: [["tools"]],
      value: {
        url: mcp.url,
        required: true,
        ...(helper ? { http_headers_helper: helper } : {}),
        tools: helperApprovals(mcp),
      },
    },
    // A sign-in that Codex keeps for the gateway goes before the helper's
    // token: the helper is the only one.
    ...(helper ? ownSignInSteps(mcp, "chatgpt") : []),
    {
      id: "chatgpt.mcp.notice",
      part: "tools",
      type: "note",
      level: "ok",
      text: CODEX_HELPER_APPROVALS_NOTICE,
    },
  ];
}

/**
 * The guardrail helpers run without a question each time, as Codex's
 * "Always allow" would write it; other tools still ask.
 */
function helperApprovals(
  mcp: SetupScriptMcpSection,
): Record<string, { approval_mode: "approve" }> {
  return Object.fromEntries(
    [...REQUIRED_OPENAPPA_TOOL_SHORT_NAMES, TOOL_ASK_USER_SHORT_NAME].map(
      (name) => [`${mcp.toolPrefix}${name}`, { approval_mode: "approve" }],
    ),
  );
}

/**
 * The model provider, as in Codex's plan, and the direct tool calls. The
 * app's own web search and its code mode would hide the tool calls from the
 * proxy, and each model's catalog entry can ask for the code mode by itself,
 * so the catalog says "direct" for every model. A value the person had comes
 * back at a disconnect.
 */
function proxySteps(proxy: SetupScriptProxySection): ConnectStep[] {
  const steps: ConnectStep[] = [
    {
      id: "chatgpt.proxy.provider",
      part: "proxy",
      say: `Routing ChatGPT's local conversations through the ${proxy.providerLabel} proxy`,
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
          // Codex on this computer reads the same provider. The proxy tells
          // the desktop app from Codex by what the app itself sends.
          [EXTERNAL_AGENT_ID_HEADER]: CODEX_CLIENT_ID,
          ...(proxy.passthroughVirtualKey
            ? { [VIRTUAL_KEY_HEADER]: proxy.passthroughVirtualKey }
            : {}),
        },
      },
    },
    {
      id: "chatgpt.proxy.select",
      part: "proxy",
      type: "tomlSet",
      file: CONFIG,
      at: ["model_provider"],
      value: proxy.proxyName,
    },
    // The file comes before its key: Codex does not start with a catalog
    // that is missing. A disconnect takes them off in the other order.
    {
      id: "chatgpt.proxy.catalog",
      part: "proxy",
      say: "Making ChatGPT call each tool itself, so the proxy sees every call",
      type: "codexModelCatalog",
      path: CATALOG,
    },
    {
      id: "chatgpt.proxy.catalog.select",
      part: "proxy",
      type: "tomlSet",
      file: CONFIG,
      at: ["model_catalog_json"],
      value: CHATGPT_MODEL_CATALOG_FILE,
    },
    {
      id: "chatgpt.proxy.web-search",
      part: "proxy",
      type: "tomlSet",
      file: CONFIG,
      at: ["web_search"],
      value: "disabled",
    },
    {
      id: "chatgpt.proxy.code-mode",
      part: "proxy",
      type: "tomlSet",
      file: CONFIG,
      at: ["features", "code_mode_host"],
      value: false,
    },
  ];
  if (!proxy.virtualKey) {
    steps.push({
      id: "chatgpt.proxy.note",
      part: "proxy",
      type: "note",
      level: "info",
      text: "ChatGPT keeps using your ChatGPT or OpenAI API-key sign-in.",
    });
  }
  return steps;
}

/**
 * The marketplace and its connection plugin. With the gateway, the plugin is
 * the Tools part: it carries the gateway, and the shared skills come with it.
 * With no gateway it is the Skills part, or the Plugins part when it carries
 * no shared skills either.
 */
function pluginSteps(
  ctx: SetupScriptContext,
  skills: SetupScriptSkillsSection,
  plugin: ConnectionPlugin,
  helper: string | null,
): ConnectStep[] {
  // Always a part: an earlier setup that no receipt keeps is taken over
  // part by part, and a step of no part would leave its plugin behind.
  const part = ctx.mcp ? "tools" : skills.hasSkills ? "skills" : "plugins";
  const steps: ConnectStep[] = [
    {
      id: "chatgpt.marketplace",
      part,
      say:
        ctx.mcp && !helper
          ? `Adding ${ctx.appName} tools as "${ctx.mcp.serverName}"`
          : `Registering the "${skills.marketplaceName}" marketplace`,
      type: "codexMarketplace",
      name: skills.marketplaceName,
      cloneUrl: skills.cloneUrl,
    },
    {
      // No warning in place of a failure: without the plugin, the setup has
      // no gateway and no skills. On a connect again the command runs
      // again: Codex installs the marketplace's copy over the one before
      // and exits with 0, so no removal goes first and the plugin is never
      // off in between.
      id: "chatgpt.plugin",
      part,
      type: "command",
      argv: ["codex", "plugin", "add", plugin.ref],
      present: { file: CONFIG, at: ["plugins", plugin.ref] },
      undo: {
        argv: ["codex", "plugin", "remove", plugin.ref],
        cleanup: [
          { type: "jsonRemove", file: CONFIG, at: ["plugins", plugin.ref] },
        ],
      },
    },
  ];
  // With the helper, the gateway's own table holds the approvals.
  if (ctx.mcp && !helper) {
    steps.push(
      {
        // Codex keeps the approvals of a plugin's gateway under the plugin,
        // the person's own "Always allow" too: it stays on a connect again
        // and goes with the plugin on a disconnect.
        id: "chatgpt.plugin.approvals",
        part,
        type: "tomlSet",
        file: CONFIG,
        at: ["plugins", plugin.ref, "mcp_servers", ctx.mcp.serverName],
        appKeys: [["tools"]],
        value: { tools: helperApprovals(ctx.mcp) },
      },
      {
        id: "chatgpt.plugin.notice",
        part,
        type: "note",
        level: "ok",
        text: CODEX_HELPER_APPROVALS_NOTICE,
      },
    );
  }
  if (ctx.mcp && skills.hasSkills) {
    steps.push({
      // The shared skills are in the plugin, which is the Tools part: they
      // come and go with it, so they are no part of their own to turn off.
      id: "chatgpt.skills",
      part,
      type: "note",
      level: "ok",
      text: `Your shared skills come with the "${plugin.name}" plugin.`,
    });
  }
  return steps;
}
