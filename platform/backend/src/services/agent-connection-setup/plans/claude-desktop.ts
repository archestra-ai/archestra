import {
  CLAUDE_DESKTOP_CLIENT_ID,
  EXTERNAL_AGENT_ID_HEADER,
} from "@archestra/shared";
import {
  CLAUDE_DESKTOP_PROFILE_ID,
  type ConnectPathRef,
  type ConnectPlan,
  type ConnectStep,
} from "@archestra/shared/connect";
import {
  CLAUDE_APPA_PERMISSIONS_SKIPPED_WARNING,
  claudeCodeAppaPermissionRules,
  claudeCodeAppaPermissionsAreLiteral,
} from "../agents/claude-code";
import { buildEnding } from "../steps/ending";
import type {
  SetupScriptContext,
  SetupScriptMcpSection,
  SetupScriptProxySection,
  SetupScriptSkillsSection,
} from "../types";
import type { ConnectPlanInput } from "./index";
import { skillsPart } from "./startup-descriptor";

/**
 * Claude Desktop's plan for `archestra connect`: the setup Archestra's
 * Desktop installer made, as steps the program applies and can undo.
 *
 * Claude Desktop reads a profile of its own from its third-party folder
 * (`claudeDesktopDir`): the plan lists the setup's profile and applies it,
 * then fills it key by key. The program closes Desktop before the first
 * change and opens it again after.
 *
 * - Tools: the gateway as a managed MCP server. With the program's sign-in
 *   (a CLI grant) Desktop gets the gateway's token from the program, as
 *   Claude Code and Codex do: the tools are there with no sign-in in
 *   Desktop. Without one, Desktop signs in to the gateway itself (Settings,
 *   then Connectors).
 * - LLM proxy: Desktop in third-party mode, with the proxy as its gateway.
 *   Its credential (the person's Claude subscription, or a virtual key) is
 *   kept in the credential store of the system; Desktop reads it through
 *   `archestra token --for claude-desktop`, its credential helper, which
 *   also names the person with the program's sign-in. No credential is in
 *   Desktop's files.
 * - Skills and plugins: the organization's marketplace, pinned to its
 *   revision, which Desktop installs by itself.
 *
 * Step ids are fixed: a later revision that changes a step keeps its id.
 */
export function buildClaudeDesktopPlan(input: ConnectPlanInput): ConnectPlan {
  const ctx = input.context;
  const steps: ConnectStep[] = [
    // First: it may sign the person in to Claude in the browser, while
    // Desktop is still open.
    ...(ctx.proxy ? [credentialStep(ctx.proxy, input.plan.baseUrl)] : []),
    {
      id: "claude-desktop.profile",
      type: "claudeDesktopProfile",
      say: `Making the ${ctx.appName} profile the one Claude Desktop uses`,
      profileId: CLAUDE_DESKTOP_PROFILE_ID,
      name: `${ctx.appName} Desktop`,
    },
    ...(ctx.proxy ? proxySteps(ctx.proxy) : []),
    ...(ctx.mcp
      ? toolsSteps(ctx, ctx.mcp, input.grant ? input.plan.baseUrl : null)
      : []),
    ...(ctx.skills ? skillsSteps(ctx.skills) : []),
  ];
  const ending = buildEnding(ctx, "Claude Desktop", {
    proxyDetail: ctx.proxy
      ? `Claude Desktop runs in third-party mode through the ${ctx.proxy.providerLabel} proxy`
      : undefined,
    skillsDetail: ctx.skills
      ? `Claude Desktop installs them from "${ctx.skills.marketplaceName}" at its start`
      : undefined,
    signIn: null,
    launch: null,
  });
  return {
    ...input.plan,
    needsGit: false,
    steps,
    ending: {
      parts: ending.parts,
      // With a grant the program signs Desktop in to the gateway; without
      // one Desktop does, in its own settings.
      signIn: null,
      launch: null,
      notes: [...ending.notes, ...desktopNotes(ctx, Boolean(input.grant))],
    },
  };
}

// ===================================================================
// Internal helpers

/** The model of the program's connection check, when the setup names none. */
const CHECK_MODEL = "claude-haiku-4-5-20251001";

/** The longest organization instructions Desktop takes. */
const MAX_INSTRUCTIONS = 3000;

const PROFILE: ConnectPathRef = {
  base: "claudeDesktopDir",
  rel: `configLibrary/${CLAUDE_DESKTOP_PROFILE_ID}.json`,
};

const APP_CONFIG: ConnectPathRef = {
  base: "claudeDesktopDir",
  rel: "claude_desktop_config.json",
};

const CLAUDE_CODE_SETTINGS: ConnectPathRef = {
  base: "claudeConfigDir",
  rel: "settings.json",
};

function subscription(proxy: SetupScriptProxySection): boolean {
  return proxy.authMode === "provider-key" || proxy.authMode === "native-session";
}

/** The headers Desktop sends with each model request: none is a secret. */
function proxyHeaders(proxy: SetupScriptProxySection): Record<string, string> {
  return {
    [EXTERNAL_AGENT_ID_HEADER]: CLAUDE_DESKTOP_CLIENT_ID,
    ...(subscription(proxy) ? { "anthropic-beta": "oauth-2025-04-20" } : {}),
  };
}

function credentialStep(
  proxy: SetupScriptProxySection,
  baseUrl: string,
): ConnectStep {
  if (!subscription(proxy) && !proxy.virtualKey) {
    throw new Error("A Claude Desktop setup with a key needs its virtual key");
  }
  return {
    id: "claude-desktop.proxy.credential",
    part: "proxy",
    type: "claudeDesktopCredential",
    say: `Checking Claude Desktop's connection to the ${proxy.providerLabel} proxy`,
    file: PROFILE,
    deployment: baseUrl,
    url: proxy.url,
    headers: proxyHeaders(proxy),
    model: proxy.model ?? CHECK_MODEL,
    ...(subscription(proxy) ? {} : { key: proxy.virtualKey ?? undefined }),
  };
}

function proxySteps(proxy: SetupScriptProxySection): ConnectStep[] {
  const set = (
    id: string,
    key: string,
    value: string | number | boolean | object,
  ): ConnectStep => ({
    id: `claude-desktop.proxy.${id}`,
    part: "proxy",
    type: "jsonSet",
    file: PROFILE,
    at: [key],
    value,
  });
  return [
    {
      // An installer of before kept the credential here, in the clear.
      id: "claude-desktop.proxy.stale-key",
      part: "proxy",
      type: "jsonRemove",
      file: PROFILE,
      at: ["inferenceGatewayApiKey"],
      owned: true,
    },
    {
      ...set("provider", "inferenceProvider", "gateway"),
      say: `Routing Claude Desktop through the ${proxy.providerLabel} proxy`,
    },
    set("base-url", "inferenceGatewayBaseUrl", proxy.url),
    set("auth-scheme", "inferenceGatewayAuthScheme", "bearer"),
    set("credential-kind", "inferenceCredentialKind", "helper-script"),
    set("headers", "inferenceCustomHeaders", proxyHeaders(proxy)),
    // A list of models would replace what Desktop finds, with only the
    // model of the check.
    set("model-discovery", "modelDiscoveryEnabled", true),
    set("egress", "coworkEgressAllowedHosts", ["*"]),
    // Third-party mode keeps a history of its own: Settings, then Import,
    // copies the Claude.ai conversations into it.
    set("import", "claudeAiImport", { enabled: true, bannerBehavior: "show" }),
    {
      id: "claude-desktop.proxy.mode",
      part: "proxy",
      type: "jsonSet",
      file: APP_CONFIG,
      at: ["deploymentMode"],
      value: "3p",
    },
  ];
}

/**
 * `grantBaseUrl`: the setup belongs to a CLI grant on that deployment, and
 * Desktop gets the gateway's token from `archestra token` (its headers
 * helper). Without one, Desktop signs in to the gateway with OAuth.
 */
function toolsSteps(
  ctx: SetupScriptContext,
  mcp: SetupScriptMcpSection,
  grantBaseUrl: string | null,
): ConnectStep[] {
  const steps: ConnectStep[] = [
    grantBaseUrl
      ? {
          id: "claude-desktop.mcp",
          part: "tools",
          say: `Adding ${ctx.appName} tools as "${mcp.serverName}"`,
          type: "claudeDesktopGateway",
          file: PROFILE,
          at: ["managedMcpServers"],
          name: mcp.serverName,
          url: mcp.url,
          deployment: grantBaseUrl,
        }
      : {
          id: "claude-desktop.mcp",
          part: "tools",
          say: `Adding ${ctx.appName} tools as "${mcp.serverName}"`,
          type: "jsonSet",
          file: PROFILE,
          at: ["managedMcpServers"],
          value: [
            {
              name: mcp.serverName,
              transport: "http",
              url: mcp.url,
              oauth: { mode: "dcr" },
            },
          ],
        },
  ];
  const instructions = ctx.runtimeHandoffInstructions;
  if (instructions) {
    if ([...instructions].length > MAX_INSTRUCTIONS) {
      steps.push({
        id: "claude-desktop.instructions",
        part: "tools",
        type: "note",
        level: "warn",
        text: `Claude Desktop takes at most ${MAX_INSTRUCTIONS} characters of organization instructions, so the handoff instructions were left out. Shorten them in the Connect settings, then connect again.`,
      });
    } else {
      steps.push({
        id: "claude-desktop.instructions",
        part: "tools",
        type: "jsonSet",
        file: PROFILE,
        at: ["organizationInstructions"],
        value: instructions,
      });
    }
  }
  // Desktop's Code sessions read Claude Code's settings.
  steps.push(
    claudeCodeAppaPermissionsAreLiteral(mcp)
      ? {
          id: "claude-desktop.permissions",
          part: "tools",
          say: "Allowing the guardrail (APPA) helpers in Claude Desktop's Code sessions",
          type: "jsonListAdd",
          file: CLAUDE_CODE_SETTINGS,
          at: ["permissions", "allow"],
          values: claudeCodeAppaPermissionRules(mcp),
        }
      : {
          id: "claude-desktop.permissions",
          part: "tools",
          type: "note",
          level: "warn",
          text: CLAUDE_APPA_PERMISSIONS_SKIPPED_WARNING,
        },
  );
  return steps;
}

function skillsSteps(skills: SetupScriptSkillsSection): ConnectStep[] {
  return [
    {
      id: "claude-desktop.marketplace",
      part: skillsPart(skills),
      say: `Adding the "${skills.marketplaceName}" marketplace`,
      type: "claudeDesktopMarketplace",
      file: PROFILE,
      at: ["allowedPluginMarketplaces"],
      name: skills.marketplaceName,
      cloneUrl: skills.cloneUrl,
    },
  ];
}

/**
 * What the person does in Desktop after the setup. `signedIn`: the program
 * signs Desktop in to the gateway, so there is nothing to connect there.
 */
function desktopNotes(ctx: SetupScriptContext, signedIn: boolean): string[] {
  const notes: string[] = [];
  if (ctx.mcp && !signedIn) {
    notes.push(
      `In Claude Desktop, open Settings, then Connectors, and connect "${ctx.mcp.serverName}". Then turn it on in each conversation under + and Connectors.`,
    );
  }
  if (ctx.proxy) {
    notes.push(
      "Claude Desktop now runs in third-party mode, which keeps a conversation history of its own. Settings, then Import, copies your Claude.ai conversations into it. To go back, choose the Anthropic sign-in on Desktop's sign-in screen.",
    );
  }
  return notes;
}
