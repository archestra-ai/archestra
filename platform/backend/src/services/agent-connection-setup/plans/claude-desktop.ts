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
import { describeMarketplaceContents } from "../steps/marketplace-copy";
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
 * Desktop reads that profile's connectors and marketplaces only in its
 * third-party mode, which the LLM proxy turns on. So two setups are in the
 * plan, and the computer has the one that fits:
 *
 * With the LLM proxy:
 * - LLM proxy: Desktop in third-party mode, with the proxy as its gateway.
 *   Its credential (the person's Claude subscription, or a virtual key) is
 *   kept in the credential store of the system; Desktop reads it through
 *   `archestra token --for claude-desktop`, its credential helper, which
 *   also names the person with the program's sign-in. No credential is in
 *   Desktop's files.
 * - Tools: the gateway as a managed MCP server. With the program's sign-in
 *   (a CLI grant) Desktop gets the gateway's token from the program, as
 *   Claude Code and Codex do: the tools are there with no sign-in in
 *   Desktop. Without one, Desktop signs in to the gateway itself (Settings,
 *   then Connectors).
 * - Skills and plugins: the organization's marketplace, pinned to its
 *   revision, which Desktop installs by itself.
 *
 * Without it (the deployment offers none for this setup, or the person
 * turned it off on the computer), Desktop stays signed in to Claude.ai:
 * - Tools: the gateway as a local MCP server in Desktop's own file
 *   (`claudeDesktopStandardDir`): Desktop runs `archestra mcp-gateway`,
 *   which passes its messages to the gateway with the program's sign-in.
 *   There is no other way in: Desktop takes no connector of a profile
 *   there. So it needs the program's sign-in.
 * - Skills and plugins: Desktop has no place for them there. Their part
 *   says that it needs the LLM proxy, and nothing is written.
 *
 * The steps of the first setup that are not of the LLM proxy's own part
 * name it (`ifOn`), and those of the second do too (`ifOff`): the program
 * leaves out the ones that do not fit what is on.
 *
 * Step ids are fixed: a later revision that changes a step keeps its id.
 */
export function buildClaudeDesktopPlan(input: ConnectPlanInput): ConnectPlan {
  const grantBaseUrl = input.grant ? input.plan.baseUrl : null;
  // The proxy takes a Claude subscription only with a credential of
  // Archestra beside it, which names the person. The program sends its
  // sign-in for that: a computer with none cannot use the LLM proxy with a
  // subscription, and the part says so in place of a setup that fails.
  const needsSignIn = Boolean(
    input.context.proxy && subscription(input.context.proxy) && !input.grant,
  );
  const ctx: SetupScriptContext = needsSignIn
    ? { ...input.context, proxy: null }
    : input.context;
  const steps: ConnectStep[] = ctx.proxy
    ? [
        // First: it may sign the person in to Claude in the browser, while
        // Desktop is still open.
        credentialStep(ctx.proxy, input.plan.baseUrl),
        {
          // Of the LLM proxy: Desktop reads the profile only with it.
          id: "claude-desktop.profile",
          part: "proxy",
          type: "claudeDesktopProfile",
          say: `Making the ${ctx.appName} profile the one Claude Desktop uses`,
          profileId: CLAUDE_DESKTOP_PROFILE_ID,
          name: `${ctx.appName} Desktop`,
        },
        ...proxySteps(ctx.proxy),
        // Each setup of the other parts, for the LLM proxy on and off.
        ...withProxy(thirdPartySteps(ctx, grantBaseUrl)),
        ...withoutProxy(standardSteps(ctx, grantBaseUrl)),
        ...sharedSteps(ctx),
      ]
    : [
        ...(needsSignIn
          ? [
              {
                id: "claude-desktop.proxy.needs-sign-in",
                part: "proxy" as const,
                type: "note" as const,
                level: "warn" as const,
                byHand: true,
                text: PROXY_NEEDS_SIGN_IN,
              },
            ]
          : []),
        ...standardSteps(ctx, grantBaseUrl),
        // Only with tools to allow: without the program's sign-in there
        // are none here.
        ...(grantBaseUrl ? sharedSteps(ctx) : []),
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
      notes: ending.notes,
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

/** The file Desktop reads while it is signed in to Claude.ai. */
const STANDARD_APP_CONFIG: ConnectPathRef = {
  base: "claudeDesktopStandardDir",
  rel: "claude_desktop_config.json",
};

/** The steps, for a computer where the LLM proxy is on. */
function withProxy(steps: ConnectStep[]): ConnectStep[] {
  return steps.map((step) => ({
    ...step,
    ifOn: [...(step.ifOn ?? []), "proxy" as const],
  }));
}

/** The steps, for a computer where the person turned the LLM proxy off. */
function withoutProxy(steps: ConnectStep[]): ConnectStep[] {
  return steps.map((step) => ({
    ...step,
    ifOff: [...(step.ifOff ?? []), "proxy" as const],
  }));
}

/**
 * What both setups have. One step, not one in each: two steps cannot change
 * one place. Desktop's Code sessions read Claude Code's settings.
 */
function sharedSteps(ctx: SetupScriptContext): ConnectStep[] {
  const mcp = ctx.mcp;
  if (!mcp) return [];
  return [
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
  ];
}

/** The other parts in Desktop's third-party mode: in the setup's profile. */
function thirdPartySteps(
  ctx: SetupScriptContext,
  grantBaseUrl: string | null,
): ConnectStep[] {
  return [
    ...(ctx.mcp
      ? toolsSteps(ctx, ctx.mcp, grantBaseUrl)
      : [
          staleKey("mcp", "managedMcpServers", "proxy"),
          staleKey("instructions", "organizationInstructions", "proxy"),
        ]),
    ...(ctx.skills
      ? skillsSteps(ctx.skills)
      : [staleKey("marketplace", "allowedPluginMarketplaces", "proxy")]),
  ];
}

/**
 * Takes out a key of the profile that this setup does not write. An
 * installer of before filled the same profile, and Desktop would go on
 * using what it left (a gateway, a marketplace, instructions).
 */
function staleKey(
  name: string,
  key: string,
  part: "proxy" | "tools",
): ConnectStep {
  return {
    id: `claude-desktop.${name}.stale`,
    part,
    type: "jsonRemove",
    file: PROFILE,
    at: [key],
    owned: true,
  };
}

/**
 * The other parts in a Desktop that is signed in to Claude.ai, which reads
 * none of the profile's connectors and marketplaces.
 */
function standardSteps(
  ctx: SetupScriptContext,
  grantBaseUrl: string | null,
): ConnectStep[] {
  const steps: ConnectStep[] = [];
  if (ctx.mcp) {
    steps.push(
      grantBaseUrl
        ? {
            id: "claude-desktop.mcp.local",
            part: "tools",
            say: `Adding ${ctx.appName} tools as "${ctx.mcp.serverName}"`,
            type: "claudeDesktopLocalGateway",
            file: STANDARD_APP_CONFIG,
            at: ["mcpServers", ctx.mcp.serverName],
            url: ctx.mcp.url,
            deployment: grantBaseUrl,
          }
        : {
            id: "claude-desktop.mcp.local",
            part: "tools",
            type: "note",
            level: "warn",
            byHand: true,
            text: TOOLS_NEED_SIGN_IN,
          },
    );
  }
  if (ctx.skills) {
    steps.push({
      id: "claude-desktop.marketplace.needs-proxy",
      part: skillsPart(ctx.skills),
      type: "note",
      level: "warn",
      byHand: true,
      text: SKILLS_NEED_PROXY,
    });
    // Plugins has its own line where the marketplace has both, as in the
    // other setup: it needs the LLM proxy as well.
    const { hasSkills, hasPlugins } = describeMarketplaceContents(ctx.skills);
    if (hasSkills && hasPlugins) {
      steps.push({
        id: "claude-desktop.marketplace.plugins.needs-proxy",
        part: "plugins",
        type: "note",
        level: "warn",
        byHand: true,
        text: SKILLS_NEED_PROXY,
      });
    }
  }
  return steps;
}

/** Said in place of the tools, where nothing can sign Desktop in to them. */
const TOOLS_NEED_SIGN_IN =
  "Without the LLM proxy, Claude Desktop takes these tools only through archestra's sign-in on this computer. Run `archestra login`, or turn the LLM proxy on.";

/** Said in place of the LLM proxy, where nothing names the person to it. */
const PROXY_NEEDS_SIGN_IN =
  "With a Claude subscription, Claude Desktop uses the LLM proxy only through archestra's sign-in on this computer. Run `archestra login`, then connect Claude Desktop again.";

/** Said in place of the skills and plugins, with the LLM proxy off. */
const SKILLS_NEED_PROXY =
  "Claude Desktop takes an organization's skills and plugins only together with the LLM proxy. Turn the LLM proxy on to get them in Claude Desktop.";

const CLAUDE_CODE_SETTINGS: ConnectPathRef = {
  base: "claudeConfigDir",
  rel: "settings.json",
};

function subscription(proxy: SetupScriptProxySection): boolean {
  return (
    proxy.authMode === "provider-key" || proxy.authMode === "native-session"
  );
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
    {
      // A step, not a note of the ending: it is said only while the LLM
      // proxy is on on the computer.
      id: "claude-desktop.proxy.note",
      part: "proxy",
      type: "note",
      level: "info",
      text: THIRD_PARTY_MODE_NOTE,
    },
  ];
}

/** Said with the LLM proxy: what changes in Desktop, and the way back. */
const THIRD_PARTY_MODE_NOTE =
  "Claude Desktop now runs in third-party mode, which keeps a conversation history of its own. Settings, then Import, copies your Claude.ai conversations into it. To go back, choose the Anthropic sign-in on Desktop's sign-in screen.";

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
  if (!grantBaseUrl) {
    steps.push({
      id: "claude-desktop.mcp.connect",
      part: "tools",
      type: "note",
      level: "info",
      text: `In Claude Desktop, open Settings, then Connectors, and connect "${mcp.serverName}". Then turn it on in each conversation under + and Connectors.`,
    });
  }
  const instructions = ctx.runtimeHandoffInstructions;
  if (!instructions) {
    steps.push(staleKey("instructions", "organizationInstructions", "tools"));
  }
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
  return steps;
}

function skillsSteps(skills: SetupScriptSkillsSection): ConnectStep[] {
  const steps: ConnectStep[] = [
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
  // Desktop installs a marketplace as a whole. With skills and plugins in
  // it, the one step is of Skills, and Plugins has a line of its own, so
  // that the program keeps the marketplace while either part is on. With
  // Plugins off and Skills on, the plugins come too: a line says so.
  const { hasSkills, hasPlugins } = describeMarketplaceContents(skills);
  if (hasSkills && hasPlugins) {
    steps.push(
      {
        id: "claude-desktop.marketplace.plugins",
        part: "plugins",
        type: "note",
        level: "info",
        text: `Claude Desktop installs the plugins of "${skills.marketplaceName}" with its skills.`,
      },
      {
        id: "claude-desktop.marketplace.whole",
        part: "skills",
        ifOff: ["plugins"],
        type: "note",
        level: "info",
        text: "Claude Desktop installs a marketplace as a whole: its plugins come with its skills, also with Plugins off.",
      },
    );
  }
  return steps;
}
