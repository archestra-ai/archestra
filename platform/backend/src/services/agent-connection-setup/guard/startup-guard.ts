import { createHash } from "node:crypto";
import {
  COPILOT_ENV_HANDLED_MARKER,
  isDefaultBrandedAppName,
  STARTUP_GUARD_FORMAT_VERSION,
  type StartupGuardClientId,
  type SupportedProvider,
} from "@archestra/shared";
import {
  CONNECTION_HEALTH_PATH,
  CONNECTION_STARTUP_GUARD_PATH,
} from "@/routes/route-paths";
import {
  ARCHESTRA_MARK,
  ARCHESTRA_MARK_GAP,
  ARCHESTRA_MARK_NAME_ROW,
  ARCHESTRA_MARK_TAGLINE,
  ARCHESTRA_MARK_TAGLINE_ROW,
} from "@/services/archestra-mark";
import { CODEX_HANDOFF_HELPER } from "../payloads/codex-handoff";
import {
  COPILOT_LEGACY_ENV_UNSET_ARGS,
  COPILOT_LEGACY_EXPORT_LINE_PATTERN,
  COPILOT_LEGACY_EXPORT_OURS_PATTERN,
  copilotLegacyEnvSetShell,
  copilotStripProfileLinesBash,
} from "../payloads/copilot-provider-config";
import { MANAGED_INSTRUCTIONS_REFRESH } from "../payloads/managed-instructions-refresh";
import { OPENCODE_HANDOFF_PLUGIN } from "../payloads/opencode-handoff";
import { STARTUP_GUARD_REFRESH } from "../payloads/startup-guard-refresh";
import { describeMarketplaceContents } from "../steps/marketplace-copy";
import { sh } from "../steps/quoting";
import type { SetupScriptContext, SetupScriptProxySection } from "../types";
import { codexExecRequiredBash } from "./clients/codex";

/**
 * Client-agnostic renderer for the CLI startup guard ("pre-loader"): a
 * standalone bash script the connect setup script installs at
 * ~/`<client.scriptRelpath>` plus a `<binary>()` wrapper function in the user's
 * shell profile. Everything here is the shared engine; per-client specifics
 * (the wrapped binary, install paths, and the reverse-of-connect disconnect
 * commands) arrive through a {@link StartupGuardClient} descriptor — see
 * `clients/` for the Claude Code / Codex / Copilot CLI
 * descriptors. Before every launch the guard checks the Archestra remotes
 * wired into that client — LLM proxy, MCP gateway, skills marketplace, in that
 * order — and:
 *
 * - makes ONE health request for the whole launch:
 *   GET /v1/health?mcp=<id-or-slug>&llm=<id-or-slug>, which reports ok/down
 *   per remote. Reachability alone cannot see a remote that was deleted on
 *   the platform (the data plane answers 401/404 uniformly without auth), so
 *   the platform answers for its own resources; the skills marketplace rides
 *   on the same origin, so endpoint reachability covers it;
 * - retries that single request with capped exponential backoff + jitter for
 *   up to 15s when the platform is unreachable. After 3s the probing row
 *   counts down the retries and the outage panel appears below the rows:
 *   what is unreachable, what that means for the client, and the keys. Enter
 *   disconnects the client and starts it, and Space starts the client still
 *   connected. Keys typed before the panel is
 *   on screen are dropped, so they never disconnect. If the budget runs out,
 *   one failed line stands for every remote and the same panel stays;
 * - shows a key column under the rows the whole run, also when every check
 *   passes: [Space] skips the check, and [D] asks to confirm (Enter) before it
 *   disconnects the whole client and starts it. The outage panel takes the
 *   column's place while it is up;
 * - then plays the pre-loader animation resource by resource (~0.75s of
 *   appended trailing dots — append-only output cannot flicker). Every row
 *   is on screen from the start: the probing row bright, pending rows dim
 *   below it, text aligned into the glyph column. A row lands on a check
 *   for ok, "Failed to connect to <type> (<id-or-slug>)" for a down one — and
 *   after the whole turn, ONE "Disconnect … from Claude? (Y/n)" prompt covers
 *   explicitly down resources; transport failures show the outage panel
 *   instead. Everything draws on the alternate screen with line wrapping off,
 *   so a row wider than the terminal is cut at the edge and still redraws in
 *   place, and the terminal is clean again after claude exits;
 * - keeps a skip entry live the whole run: Space — polled between animation
 *   frames and during the retry wait — ends the pre-loader
 *   immediately and lets the client start, disconnecting and remembering
 *   nothing. Reads that must hear it carry an IFS= prefix (default IFS
 *   strips a read space into '', colliding with Enter — and Enter at the
 *   down prompt means disconnect). Bash 3.2 rejects fractional read timeouts,
 *   so a background blocking read captures its frame-level keys instead;
 * - disconnecting runs the exact reverse of the connect steps and records the
 *   remote in a skip file so later launches don't re-check it. Once nothing
 *   connected is left to check, the guard uninstalls itself entirely (script,
 *   skip file, profile wrapper blocks) — a leftover no-op hook is a
 *   dependency that can only ever break a future claude launch;
 * - the guard always ends by letting `claude` start.
 *
 * Everything here is deterministic string building — no DB, no I/O — matching
 * the setup script renderers, which embed these renders into the Claude Code
 * setup script. The emitted bash stays 3.2-compatible (macOS system bash):
 * integer `read -t` fallback, no associative arrays.
 */

interface StartupGuardMcpSection {
  /** Logical server name registered in the client (slug). */
  serverName: string;
  /**
   * Prefix advertised by this deployment's built-in MCP tools. Known at
   * setup, which renders the shell-profile wrapper; the guard refresh
   * artifact re-renders only the guard script and carries none.
   */
  toolPrefix?: string;
  /** Gateway URL, e.g. https://host/v1/mcp/<gateway-slug>. */
  url: string;
  /** Id-or-slug as embedded in the URL; null when it could not be derived. */
  ref: string | null;
}

interface StartupGuardProxySection {
  /** OpenCode managed catalog requires restoring its configuration snapshot. */
  usesModelCatalog?: boolean;
  authMode?: SetupScriptProxySection["authMode"];
  /** The proxied provider — drives the health URL's `/v1/<provider>/` path. */
  provider: SupportedProvider;
  providerLabel: string;
  /** Proxy URL, e.g. https://host/v1/anthropic/<profile-id>. */
  url: string;
  /** Id-or-slug as embedded in the URL; null when it could not be derived. */
  ref: string | null;
  /**
   * Slug of the LLM proxy (provider id in client configs). Codex's disconnect
   * strips the `[model_providers.<proxyName>]` block it wrote to config.toml.
   */
  proxyName: string;
  passthroughVirtualKey?: string | null;
}

interface StartupGuardSkillsSection {
  marketplaceName: string;
  cloneUrl: string;
  hasSkills?: boolean;
  /** Its gateway and marketplace are installed and removed as one plugin. */
  connectionPlugin?: boolean;
  pluginNames?: string[];
}

/** @public — named by the unit tests that build guard fixtures. */
export interface StartupGuardContext {
  /** White-label product name (pre-sanitized by the setup-script renderer). */
  appName: string;
  /**
   * The single /v1/health URL covering every checkable remote; null when no
   * remote ref could be derived, which degrades the guard to per-resource
   * reachability probes.
   */
  healthUrl: string | null;
  mcp: StartupGuardMcpSection | null;
  proxy: StartupGuardProxySection | null;
  skills: StartupGuardSkillsSection | null;
  runtimeHandoffInstructions?: string | null;
  managedInstructionsSource?: { url: string; token: string } | null;
  managedRuntimeSource?: SetupScriptContext["managedRuntimeSource"];
}

/**
 * Everything the shared guard engine needs that differs per CLI client: the
 * wrapped binary, the conversational product name shown in prompts, the
 * install locations, and the reverse-of-connect disconnect commands. One
 * descriptor per scriptable client lives in `clients/`.
 *
 * @public — descriptors are defined in a sibling module and consumed by the
 * setup-script renderers, both of which knip --production can see; the tests
 * (which it ignores) also build against this.
 */
export interface StartupGuardClient {
  clientId: StartupGuardClientId;
  /** A native client can check authenticated/local state through its bounded helper. */
  healthProbe?: { bash: string; powershell: string };
  /** Native clients can restore all resources with their own ownership-aware helper. */
  atomicDisconnect?: boolean;
  proxyDisconnectVerify?: string;
  /** The binary the guard wraps and re-execs, e.g. "claude" / "codex". */
  binary: string;
  /** Full display label, e.g. "Claude Code" / "Copilot CLI". */
  label: string;
  /**
   * Conversational product name used in the on-screen prompts ("Disconnect X
   * from <promptName> now?"), e.g. "Claude" / "Codex" / "Copilot".
   */
  promptName: string;
  /** Env var that fully disables the guard, e.g. "ARCHESTRA_CLAUDE_GUARD". */
  disableEnvVar: string;
  /** ~/-relative guard script path (`STARTUP_GUARD_INSTALL[id].scriptRelpath`). */
  scriptRelpath: string;
  /** ~/-relative PowerShell guard script path (Windows engine). */
  psScriptRelpath: string;
  /** ~/-relative skip file (remembers already-disconnected remotes). */
  skipRelpath: string;
  /** Shell-profile wrapper marker block bounds. */
  markerStart: string;
  markerEnd: string;
  /**
   * bash `case "$arg"` patterns (matched per launch arg) that mean a
   * non-interactive / one-shot run, so the guard warns on stderr and gets out
   * of the way instead of drawing the pre-loader (Claude: `-p|--print`).
   */
  nonInteractiveArgPatterns: string[];
  /** First-argument CLI commands that do not start an inference session. */
  utilitySubcommands: string[];
  /**
   * More first-argument commands that start no conversation, so the runtime
   * handoff instructions are not added to them.
   */
  handoffSkipSubcommands?: string[];
  /**
   * OpenCode and its forks load the runtime handoff plugin from inline config
   * at launch: the env var that carries it, e.g. "OPENCODE_CONFIG_CONTENT".
   */
  inlineConfigEnv?: string;
  /**
   * Arguments the wrapper puts before the user's on every conversation
   * launch while the gateway is connected (not disconnected by the guard),
   * such as a client's per-launch tool approvals for the guardrail
   * helpers. Each entry is one argument; the engines quote it.
   */
  gatewayLaunchArgs?: (mcp: {
    serverName: string;
    toolPrefix: string;
  }) => string[];
  /**
   * Reverse-of-connect commands for the `mcp)` disconnect case — may reference
   * `$MCP_SERVER_NAME` and must run silenced (`command <binary> ...`). Only
   * emitted when the guard covers an MCP gateway.
   */
  mcpDisconnectCommands: string;
  /**
   * Reverse-of-connect commands for the `skills)` disconnect case — may
   * reference `$SKILLS_MARKETPLACE_NAME`. Only emitted when skills are covered.
   */
  skillsDisconnectCommands: string;
  /**
   * Non-interactive shell commands that refresh the configured marketplace
   * after an interactive client session exits. May reference
   * `$arch_refresh_marketplace` and newline-delimited
   * `$arch_refresh_plugin_names`; return non-zero to retry next launch.
   */
  skillsRefreshCommands?: string;
  /**
   * Shell commands run once per launch, after the health check, when the guard
   * covers an MCP gateway. `$arch_tool_server` holds the gateway's server name
   * and `$arch_tool_prefix` the tool prefix the instance reports now, not yet
   * validated. They update client config keyed by full tool names, which a
   * later prefix change (white-labeling on or off) leaves stale.
   */
  toolPrefixSync?: string;
  /**
   * Optional proof that the `mcp)` removal actually took effect, run in the
   * foreground after the silenced commands above.
   *
   * The removals delegate to the vendor CLI, whose exit status cannot answer
   * "is it gone?": `codex mcp remove <missing>` exits 0 while
   * `codex plugin marketplace remove <missing>` exits 1, so a zero exit proves
   * nothing and a non-zero one may just mean "already absent". These snippets
   * therefore check the client's config on disk instead. They must print their
   * own reason and `return 1` when the entry survived; a client that omits
   * them keeps the previous assume-success behaviour.
   */
  mcpDisconnectVerify?: string;
  /** As `mcpDisconnectVerify`, for the `skills)` case. */
  skillsDisconnectVerify?: string;
  /**
   * The `disconnect_proxy()` and `proxy_disconnect_notes()` shell function
   * definitions, fully client-specific (settings.json strip / TOML block strip
   * / shell-profile export strip). Only emitted when a proxy is covered.
   */
  renderProxyDisconnect(ctx: StartupGuardContext): string;
  /**
   * The PowerShell equivalents of the disconnect actions, for the Windows guard
   * engine (`startup-guard.windows.ts`). PowerShell is a separate language, so
   * the bash fields above cannot be reused — but everything else on this
   * descriptor (binary, label, promptName, install paths,
   * nonInteractiveArgPatterns) is platform-agnostic and shared by both engines.
   */
  windows: StartupGuardWindowsClient;
}

/** The Windows/PowerShell half of a client's disconnect actions. */
export interface StartupGuardWindowsClient {
  proxyDisconnectVerify?: string;
  /**
   * PowerShell statements for the `'mcp'` case of `Invoke-ArchDisconnectActions`.
   * May reference `$archRealExe` (the resolved real binary) and `$McpServerName`.
   */
  mcpDisconnect: string;
  /**
   * PowerShell statements for the `'skills'` case. May reference `$archRealExe`
   * and `$SkillsMarketplaceName`.
   */
  skillsDisconnect: string;
  /**
   * PowerShell refresh body run after an interactive client exits. May use
   * `$archRefreshReal`, `$ArchRefreshMarketplace`, and
   * `$ArchRefreshPluginNames`; return `$false` on failure.
   */
  skillsRefreshCommands?: string;
  /**
   * PowerShell twin of {@link StartupGuardClient.toolPrefixSync}. May use
   * `$McpServerName` and `$archToolPrefix`, the reported tool prefix, not yet
   * validated.
   */
  toolPrefixSync?: string;
  /**
   * PowerShell body proving the `'mcp'` removal landed, for
   * `Test-ArchDisconnected`. Must `return $false` (after setting
   * `$Script:ArchDisconnectReason`) when the entry survived. See
   * {@link StartupGuardClient.mcpDisconnectVerify} for why the vendor CLI's
   * exit status cannot be used instead.
   */
  mcpDisconnectVerify?: string;
  /** As `mcpDisconnectVerify`, for the `'skills'` case. */
  skillsDisconnectVerify?: string;
  /**
   * Defines `function Disconnect-ArchProxy { … }` — the client-specific proxy
   * reversal (settings.json strip / config.toml block strip / env removal).
   */
  renderProxyDisconnect(ctx: StartupGuardContext): string;
  /**
   * A single DarkGray note line printed after a proxy remote is disconnected
   * (bedrock token reminder / codex-logout hint / copilot env note). Returns the
   * empty string for no note. The engine emits it as a quoted PowerShell string
   * literal, so it may contain arbitrary text (quotes included).
   */
  proxyDisconnectNote(ctx: StartupGuardContext): string;
}

/** The per-launch arguments a client's wrapper adds while its gateway is connected. */
export function gatewayLaunchArgsFor(
  ctx: StartupGuardContext,
  client: StartupGuardClient,
): string[] {
  const toolPrefix = ctx.mcp?.toolPrefix;
  return ctx.mcp && toolPrefix !== undefined && client.gatewayLaunchArgs
    ? client.gatewayLaunchArgs({ serverName: ctx.mcp.serverName, toolPrefix })
    : [];
}

/**
 * Derive the guard's context from the setup-script context: pass the remotes
 * through, extract each ref from the same URLs connect wires into the client,
 * and build the single health URL. Shared by the bash and PowerShell setup
 * renderers so the two guards can never disagree on what they probe.
 */
export function buildStartupGuardContext(
  ctx: SetupScriptContext,
): StartupGuardContext {
  const mcpParsed = ctx.mcp ? splitResourceUrl(ctx.mcp.url, "/v1/mcp/") : null;
  const proxyParsed = ctx.proxy
    ? splitResourceUrl(ctx.proxy.url, `/v1/${ctx.proxy.provider}/`)
    : null;

  const origin = mcpParsed?.origin ?? proxyParsed?.origin ?? null;
  const params: string[] = [];
  if (mcpParsed) params.push(`mcp=${encodeURIComponent(mcpParsed.ref)}`);
  if (proxyParsed) params.push(`llm=${encodeURIComponent(proxyParsed.ref)}`);
  const healthUrl =
    origin && params.length > 0
      ? `${origin}${CONNECTION_HEALTH_PATH}?${params.join("&")}`
      : null;

  return {
    appName: ctx.appName,
    healthUrl,
    mcp: ctx.mcp
      ? {
          serverName: ctx.mcp.serverName,
          toolPrefix: ctx.mcp.toolPrefix,
          url: ctx.mcp.url,
          ref: mcpParsed?.ref ?? null,
        }
      : null,
    proxy: ctx.proxy
      ? {
          authMode: ctx.proxy.authMode,
          usesModelCatalog: Boolean(ctx.proxy.primaryProviders),
          provider: ctx.proxy.provider,
          providerLabel: ctx.proxy.providerLabel,
          url: ctx.proxy.url,
          ref: proxyParsed?.ref ?? null,
          proxyName: ctx.proxy.proxyName,
          passthroughVirtualKey: ctx.proxy.passthroughVirtualKey,
        }
      : null,
    skills: ctx.skills,
    runtimeHandoffInstructions: ctx.mcp ? ctx.runtimeHandoffInstructions : null,
    managedInstructionsSource: ctx.mcp ? ctx.managedInstructionsSource : null,
    managedRuntimeSource: ctx.managedRuntimeSource,
  };
}

/**
 * Shared, credential-free outage context for the local launch checks. One
 * sentence per line: a single long line breaks mid-word at the terminal edge.
 */
export function startupGuardUnreachableWarning(
  ctx: StartupGuardContext,
  client: StartupGuardClient,
): string {
  return [
    `${startupGuardUnreachableTitle(ctx)}.`,
    `${client.label} is still connected to ${ctx.appName}, so it can report a connection error.`,
    `Check that ${ctx.appName} is running and that your network or VPN reaches it, then start ${client.binary} again.`,
    `To disconnect instead, start ${client.binary} in a terminal and press Enter when asked.`,
  ].join("\n");
}

/**
 * What the outage panel and both stderr notes open with. Only the origin is
 * safe to display: resource paths may contain tokens.
 */
export function startupGuardUnreachableTitle(ctx: StartupGuardContext): string {
  const address = ctx.healthUrl ? ` at ${new URL(ctx.healthUrl).origin}` : "";
  return `${ctx.appName} is unreachable${address}`;
}

/**
 * Left on the normal screen after the launch check disconnected the client,
 * so the way back stays readable once the client has started. After an
 * outage the script prints {@link startupGuardUnreachableTitle} above it.
 */
export function startupGuardDisconnectNotice(
  ctx: StartupGuardContext,
  client: StartupGuardClient,
): string {
  return [
    `Disconnected ${client.label} from ${ctx.appName}.`,
    `To connect again, use the Connect page in ${ctx.appName}.`,
  ].join("\n");
}

/**
 * The standalone guard script body (the file at ~/.archestra/…).
 *
 * @public — consumed by the install section below and exercised directly by
 * the unit tests (bash -n + behavioral runs), which knip --production ignores.
 */
export function renderStartupGuardScript(
  ctx: StartupGuardContext,
  client: StartupGuardClient,
): string {
  const resources = guardResources(ctx);
  if (client.healthProbe)
    for (const resource of resources) {
      resource.downMarker = `"${resource.kind === "proxy" ? "llm" : resource.kind}":"down"`;
    }

  return `#!/usr/bin/env bash
# ${ctx.appName} pre-loader for ${client.label} — generated by the ${ctx.appName} /connection page.
# Checks the ${ctx.appName} remotes wired into ${client.label} before it starts —
# one platform health request for all of them — and offers to disconnect
# everything that is down in one keypress (the reverse of connect). It never
# blocks the launch: the shell wrapper runs \`command ${client.binary}\` no matter how
# this script exits. Disable with ${client.disableEnvVar}=0.

# Utility commands never need remote health checks or a terminal screen.
case "\${1:-}" in
  ${client.utilitySubcommands.join("|")}|--help|-h|--version|-v) exit 0 ;;
esac
set -u

# ARCHESTRA_GUARD_ACTION=disconnect is set only by the /disconnect.md steps,
# which run this file directly: reverse every connected remote without the
# pre-loader, then remove the guard. An env var rather than a flag, because the
# shell wrapper forwards every ${client.binary} argument to this script.
ARCH_DISCONNECT_ALL=0
[ "\${ARCHESTRA_GUARD_ACTION:-}" = "disconnect" ] && ARCH_DISCONNECT_ALL=1

if [ "$ARCH_DISCONNECT_ALL" = "0" ]; then
  [ "\${${client.disableEnvVar}:-1}" = "0" ] && exit 0
  command -v curl >/dev/null 2>&1 || exit 0
fi

APP_NAME=${sh(ctx.appName)}
GUARD_PATH="$HOME/${client.scriptRelpath}"
# Remotes this guard's own disconnect action already removed from ${client.label},
# one kind per line. They are skipped below; connect clears the file.
SKIP_FILE="$HOME/${client.skipRelpath}"
# One request answers for every checkable remote ('' = no health endpoint
# derivable; the guard then falls back to per-resource reachability probes).
# The platform reports ok/down per remote; a response without a down marker
# (an older backend 404ing the route, a 429) reads as ok — version skew and
# rate limiting can never look like an outage.
HEALTH_URL=${sh(ctx.healthUrl ?? "")}
# The monotonic format version this guard was stamped with. The health response
# above reports the running instance's current value; the guard refreshes
# only when the instance reports a STRICTLY GREATER number, so an
# older instance or a rollback stays silent.
GUARD_FORMAT_VERSION=${STARTUP_GUARD_FORMAT_VERSION}
GUARD_LABELS=(${resources.map((r) => sh(r.label)).join(" ")})
GUARD_URLS=(${resources.map((r) => sh(r.url)).join(" ")})
GUARD_KINDS=(${resources.map((r) => r.kind).join(" ")})
# What a failure line names: resource type followed by its id or slug.
GUARD_FAIL_NAMES=(${resources.map((r) => sh(r.failName)).join(" ")})
# The health-response marker that means this resource is down ('' = resource
# has no per-resource status; it follows overall endpoint reachability).
GUARD_DOWN_MARKERS=(${resources.map((r) => sh(r.downMarker ?? "")).join(" ")})

# Retry budget for the single health request when the platform is
# unreachable: capped exponential backoff (1,2,4,4…s) + 0-1s jitter, 15s
# total. After 3s the probing row counts the retries down and the outage
# panel offers the keys. When the budget runs out every remote is treated
# as down.
RETRY_TOTAL_SECONDS=15
NOTICE_AFTER_SECONDS=3

# Each resource's turn shows ~0.75s of animation — enough to read as a
# deliberate step, short enough to never feel like waiting. A tick appends
# one unhurried trailing dot every ~250ms.
MIN_CHECK_FRAMES=3
FRAME_SLEEP=0.25

# Only drive the terminal (and prompt) when a human is watching: a real tty on
# both ends and no -p/--print run. Otherwise check once, warn on stderr, and
# get out of the way — automation must never wait on us.
INTERACTIVE=1
[ -t 0 ] && [ -t 1 ] && { : </dev/tty; } 2>/dev/null || INTERACTIVE=0
for arg in "$@"; do
  case "$arg" in
    ${client.nonInteractiveArgPatterns.join("|")}) INTERACTIVE=0 ;;
  esac
done

${
  ctx.mcp
    ? `

MCP_SERVER_NAME=${sh(ctx.mcp.serverName)}
MCP_SERVER_URL=${sh(ctx.mcp.url)}`
    : ""
}${
    ctx.skills
      ? `
SKILLS_MARKETPLACE_NAME=${sh(ctx.skills.marketplaceName)}
PLUGIN_NAMES=${sh((ctx.skills.pluginNames ?? []).join("\n"))}`
      : ""
  }

# Proof that a removal landed. The vendor CLIs are delegated to with their
# output silenced and their exit status is not a reliable signal, so the check
# reads the client's config instead. Runs in the FOREGROUND (unlike
# disconnect_actions) so a failing check can print why. Default: assume success,
# which is every client that ships no verifier.
disconnect_verify() { # $1 kind
  case "$1" in${
    ctx.proxy && client.proxyDisconnectVerify
      ? `
    proxy)
${client.proxyDisconnectVerify}
      ;;`
      : ""
  }${
    ctx.mcp && client.mcpDisconnectVerify
      ? `
    mcp)
${client.mcpDisconnectVerify}
      ;;`
      : ""
  }${
    ctx.skills && client.skillsDisconnectVerify
      ? `
    skills)
${client.skillsDisconnectVerify}
      ;;`
      : ""
  }
  esac
  return 0
}

GUARD_SKIP=" $(tr '\\n' ' ' 2>/dev/null < "$SKIP_FILE") "
${client.atomicDisconnect ? 'GUARD_SKIP=""' : ""}
already_disconnected() {
  case "$GUARD_SKIP" in *" $1 "*) ;; *) return 1 ;; esac${
    ctx.mcp && ctx.skills?.connectionPlugin
      ? `
  # Older launchers could restore a plugin after recording its removal.
  # A saved skip is valid only while every owned entry remains absent.
  if [ "$1" = mcp ]; then
    disconnect_verify mcp >/dev/null 2>&1
    return "$?"
  fi`
      : ""
  }
  return 0
}
remember_disconnected() { ${client.atomicDisconnect ? "return 0;" : ""} printf '%s\\n' "$1" >> "$SKIP_FILE" 2>/dev/null || true; }

# Once nothing connected is left to check, the guard removes itself entirely
# — script, skip file, and the profile wrapper blocks. A leftover no-op hook
# is a dependency that can only ever break a future claude launch (deleted
# files, reconfigured shells); connect re-installs everything.
# Set once the guard has removed itself, so later steps (e.g. the version-update
# notice) don't advertise re-connecting to refresh a startup check that no
# longer exists.
GUARD_UNINSTALLED=0
uninstall_guard() {
  ${client.atomicDisconnect ? "GUARD_UNINSTALLED=1; return 0" : ""}
  ${
    client.clientId === "codex"
      ? `if [ -f "$GUARD_PATH.handoff.cjs" ]; then
    if ! command -v node >/dev/null 2>&1 || ! node "$GUARD_PATH.handoff.cjs" --remove-direct; then
      printf '%s\n' 'Could not restore Codex settings; keeping the startup guard for a later retry.' >&2
      return 0
    fi
  fi
  rm -f "$GUARD_PATH.instructions-source.json" "$GUARD_PATH.instructions-refresh.py"
  rm -f "$GUARD_PATH.handoff.cjs" 2>/dev/null || true`
      : ""
  }
  GUARD_UNINSTALLED=1
  rm -f "$GUARD_PATH.instructions-source.json" "$GUARD_PATH.instructions-refresh.py"
  rm -f "$GUARD_PATH.update.cjs" "$GUARD_PATH.update.json" "$GUARD_PATH.previous"
  rm -f "$GUARD_PATH" "$SKIP_FILE" "$GUARD_PATH.prompt.md"${client.inlineConfigEnv ? ' "$GUARD_PATH.handoff.mjs"' : ""} 2>/dev/null || true
  rm -rf "$GUARD_PATH.instructions" 2>/dev/null || true
  for profile in "$HOME/.zshrc" "$HOME/.bashrc" "$HOME/.bash_profile" "$HOME/.bash_login" "$HOME/.profile"; do
    [ -f "$profile" ] || continue
    awk -v start=${sh(client.markerStart)} -v end=${sh(client.markerEnd)} '
      $0 == start {skip=1; next}
      $0 == end {skip=0; next}
      !skip {print}
    ' "$profile" > "$profile.archestra-tmp" 2>/dev/null && mv "$profile.archestra-tmp" "$profile"
  done
}

GUARD_ACTIVE=()
ACTIVE_IDXS=''
ACTIVE_TOTAL=0
FIRST_ACTIVE=0
PROXY_ACTIVE=0
i=0
while [ "$i" -lt "\${#GUARD_URLS[@]}" ]; do
  if already_disconnected "\${GUARD_KINDS[$i]}"; then
    GUARD_ACTIVE[$i]=0
  else
    GUARD_ACTIVE[$i]=1
    [ "\${GUARD_KINDS[$i]}" = "proxy" ] && PROXY_ACTIVE=1
    [ "$ACTIVE_TOTAL" -eq 0 ] && FIRST_ACTIVE=$i
    ACTIVE_IDXS="$ACTIVE_IDXS $i"
    ACTIVE_TOTAL=$((ACTIVE_TOTAL + 1))
  fi
  i=$((i+1))
done
if [ "$ACTIVE_TOTAL" -eq 0 ]; then
  uninstall_guard
  [ "$ARCH_DISCONNECT_ALL" = "1" ] && printf 'Nothing left to disconnect. Removed the ${client.label} startup check.\\n'
  exit 0
fi
${
  client.clientId === "copilot-cli" && ctx.proxy
    ? `
# Copilot CLI uses its provider environment variables instead of providers.json
# (with only COPILOT_MODEL set it refuses to start the saved model). The
# exports an earlier setup wrote are removed here as well as at setup, so a
# refreshed guard repairs older installs; the live shell is reported unless the
# wrapper already drops the variables for this launch.
copilot_legacy_env_repair() {
  already_disconnected proxy && return 0
  archestra_copilot_legacy_lines=${sh(COPILOT_LEGACY_EXPORT_LINE_PATTERN)}
  archestra_copilot_ours_lines=${sh(COPILOT_LEGACY_EXPORT_OURS_PATTERN)}
  archestra_profile_lines_removed=0
  ${copilotStripProfileLinesBash("archestra_copilot_legacy_lines", "archestra_copilot_ours_lines")}
  if [ "$archestra_profile_lines_removed" = 1 ]; then
    printf '%s\\n' "$APP_NAME: removed the COPILOT_PROVIDER_* and COPILOT_MODEL exports an earlier setup added to your shell profile; Copilot CLI would use them instead of providers.json. Open a new terminal to drop them from this shell." >&2
  fi
  [ "\${${COPILOT_ENV_HANDLED_MARKER}:-0}" = 1 ] && return 0
  ${copilotLegacyEnvSetShell("archestra_copilot_env_set")}
  if [ -n "$archestra_copilot_env_set" ]; then
    case "$archestra_copilot_env_set" in
      *" "*" "*) archestra_copilot_env_it=them ;;
      *) archestra_copilot_env_it=it ;;
    esac
    printf '%s\\n' "$APP_NAME:$archestra_copilot_env_set set in this shell: Copilot CLI uses $archestra_copilot_env_it instead of providers.json (with only COPILOT_MODEL it refuses to start the saved model). Run: unset$archestra_copilot_env_set   then start ${client.binary} again, or reconnect from the $APP_NAME /connection page to refresh the launcher." >&2
  fi
  return 0
}
copilot_legacy_env_repair || true
`
    : ""
}

HEALTH_BODY=''
fetch_health() { # one attempt; fills HEALTH_BODY. 0 = platform answered.
  ${client.healthProbe ? `HEALTH_BODY=$(${client.healthProbe.bash}) || return 1` : 'HEALTH_BODY=$(curl -sS --connect-timeout 2 --max-time 3 "$HEALTH_URL" 2>/dev/null) || return 1'}
  # normalize whitespace so the down markers match regardless of how the
  # JSON is formatted (a pretty-printing proxy must not fail-open silently)
  HEALTH_BODY=$(printf '%s' "$HEALTH_BODY" | tr -d '[:space:]')
  return 0
}

# Reachability-only probe, used when no health URL could be derived.
probe_reachable() {
  curl -sS -o /dev/null --connect-timeout 2 --max-time 3 "$1" 2>/dev/null || return 1
  return 0
}

# HEALTH_STATE: ok = platform answered, down = never reached it, '' = no
# health URL (per-resource fallback).
HEALTH_STATE=''

# Set once the launch check disconnected the whole client, every removal
# proven: by Enter in the outage panel, or by [D] and its confirmation.
CLIENT_DISCONNECTED=0
warn_unreachable() {
  if [ "$CLIENT_DISCONNECTED" = "1" ]; then
    [ "$HEALTH_STATE" = "down" ] && printf '%s\\n' ${sh(`${startupGuardUnreachableTitle(ctx)}.`)} >&2
    printf '%s\\n' ${sh(startupGuardDisconnectNotice(ctx, client))} >&2
    return 0
  fi
  [ "$HEALTH_STATE" = "down" ] || return 0
  [ "$GUARD_UNINSTALLED" != "1" ] || return 0
  printf '%s\\n' ${sh(startupGuardUnreachableWarning(ctx, client))} >&2
}

resource_down() { # $1 index; 0 = down
  if [ -z "$HEALTH_URL" ]; then
    probe_reachable "\${GUARD_URLS[$1]}" && return 1
    return 0
  fi
  [ "$HEALTH_STATE" = "down" ] && return 0
  marker="\${GUARD_DOWN_MARKERS[$1]}"
  [ -n "$marker" ] || return 1
  case "$HEALTH_BODY" in
    *"$marker"*) return 0 ;;
  esac
  return 1
}

# 0 = the instance reports a strictly greater guard format version than this
# guard was stamped with (a newer setup is available). Reads the number out of
# the same health body — no JSON parser: the body is already whitespace-stripped
# and the value is a bare integer, so plain parameter expansion is safe. A body
# with no guardVersion (an older backend), a non-numeric value, or an
# equal-or-lower number reads as "not stale", so rollbacks and older instances
# stay silent — matching how a missing down marker reads as ok.
version_is_stale() {
  case "$HEALTH_BODY" in
    *'"guardVersion":'*) : ;;
    *) return 1 ;;
  esac
  arch_ver_rest=\${HEALTH_BODY#*'"guardVersion":'}
  arch_ver_num=\${arch_ver_rest%%[!0-9]*}
  case "$arch_ver_num" in
    ''|*[!0-9]*) return 1 ;;
  esac
  [ "$arch_ver_num" -gt "$GUARD_FORMAT_VERSION" ]
}

refresh_version_update() {
  # The marker exists only in the child guard's environment. A rolling deploy
  # can report another version immediately; one launch must never loop.
  [ "\${ARCHESTRA_GUARD_REFRESHED:-}" = "1" ] && return 1
  if command -v node >/dev/null 2>&1 && [ -f "$GUARD_PATH.update.cjs" ]; then
    ARCH_UPDATE_NOTICE=$(node "$GUARD_PATH.update.cjs" "$GUARD_PATH" "$arch_ver_num" --handoff 2>&1)
    if [ "$?" -eq 10 ]; then
      ARCH_REFRESH_RECEIPT=$ARCH_UPDATE_NOTICE
      ARCH_UPDATE_NOTICE=''
      return 0
    fi
  else
    ARCH_UPDATE_NOTICE="Could not update $APP_NAME launch check automatically; kept the installed config. Node.js and the installed updater are required."
  fi
  return 1
}

${
  ctx.mcp && client.toolPrefixSync
    ? `# Client config keyed by full tool names follows the tool prefix the instance
# reports now: white-labeling can change it after connect. Never blocks a launch.
sync_tool_prefix() {
  [ "$HEALTH_STATE" = "down" ] && return 0
  already_disconnected mcp && return 0
  # A gateway the instance reports down is gone: its rules are left for the disconnect prompt.
  case "$HEALTH_BODY" in
    *'"mcp":"down"'*) return 0 ;;
    *'"mcpToolPrefix":"'*) : ;;
    *) return 0 ;;
  esac
  arch_tool_prefix=\${HEALTH_BODY#*'"mcpToolPrefix":"'}
  arch_tool_prefix=\${arch_tool_prefix%%'"'*}
  arch_tool_server=${sh(ctx.mcp.serverName)}
${client.toolPrefixSync}
  return 0
}`
    : "sync_tool_prefix() { return 0; }"
}

launch_refreshed_guard() {
  version_is_stale || return 0
  refresh_version_update || return 0
  if [ "$INTERACTIVE" = "1" ]; then
    stop_frame_key_reader
    stty echo </dev/tty 2>/dev/null || true
    printf '\\033[?7h\\033[?1049l'
    trap - EXIT
  fi
  if ARCHESTRA_GUARD_REFRESHED=1 bash "$GUARD_PATH" "$@"; then exit 0; fi
  # A failed child returns to this already loaded guard. Restore only its exact
  # generated predecessor; the updater refuses to overwrite concurrent edits.
  node "$GUARD_PATH.update.cjs" "$GUARD_PATH" "$arch_ver_num" --rollback "$ARCH_REFRESH_RECEIPT" >/dev/null 2>&1
  ARCH_UPDATE_NOTICE='Updated launch check could not run; using the cached check this launch.'
  if [ "$INTERACTIVE" = "1" ]; then
    draw_guard_screen
  fi
}

if [ "$INTERACTIVE" = "0" ] && [ "$ARCH_DISCONNECT_ALL" = "0" ]; then
  if [ -n "$HEALTH_URL" ]; then
    fetch_health || HEALTH_STATE='down'
  fi
  launch_refreshed_guard "$@"
  sync_tool_prefix
  warn_unreachable
  i=0
  while [ "$i" -lt "\${#GUARD_URLS[@]}" ]; do
    if [ "\${GUARD_ACTIVE[$i]}" = "1" ] && resource_down "$i"; then
      printf '%s\\n' "archestra: failed to connect to \${GUARD_FAIL_NAMES[$i]} — ${client.binary} is configured to use it and may fail. Disconnect it from the $APP_NAME /connection page, or run ${client.binary} interactively to be offered a disconnect." >&2
    fi
    i=$((i+1))
  done
  notify_refreshed=\${ARCHESTRA_GUARD_REFRESHED:-}
  [ "$notify_refreshed" != "1" ] || printf '%s\\n' "A startup check update was available and has been applied." >&2
  [ -z "\${ARCH_UPDATE_NOTICE:-}" ] || printf '%s\\n' "$ARCH_UPDATE_NOTICE" >&2
  exit 0
fi

if [ -z "\${NO_COLOR:-}" ] && [ "$ARCH_DISCONNECT_ALL" = "0" ]; then
  C_TITLE=$'\\033[1;36m'; C_ACCENT=$'\\033[95m'; C_ERR=$'\\033[1;31m'
  C_WARN=$'\\033[33m'; C_DIM=$'\\033[2m'; C_RESET=$'\\033[0m'; C_LOGO=$'\\033[1m'
else
  C_TITLE=''; C_ACCENT=''; C_ERR=''; C_WARN=''; C_DIM=''; C_RESET=''; C_LOGO=''
fi

# Sub-second key polling during retries needs bash 4's fractional read -t;
# macOS system bash 3.2 falls back to 1s ticks.
TICK=1
if [ "\${BASH_VERSINFO[0]:-3}" -ge 4 ]; then TICK=0.25; fi
# Animation frames double as key polls (for Space/[D]). Bash 4+ reads with a
# fractional timeout; 3.2 uses one background blocking read that frame_tick
# polls without slowing the animation (see start_frame_key_reader).
FRAME_KEYS=0
if [ "\${BASH_VERSINFO[0]:-3}" -ge 4 ]; then FRAME_KEYS=1; fi
# The [D] window on the all-healthy pass. Fractional read -t needs bash 4;
# 3.2 rounds it up to a whole second.
KEYS_WAIT=2
if [ "\${BASH_VERSINFO[0]:-3}" -ge 4 ]; then KEYS_WAIT=1.5; fi
ARCH_ESC=$(printf '\\033')

line_reset() { printf '\\r\\033[2K'; }

# Progress is the row's text growing dim trailing dots — each tick only
# APPENDS one character, never rewrites the line, so nothing can flicker
# by construction. (Glyph spinners redraw in place every frame; every
# terminal renders that as some degree of strobing — caught live on
# Windows Terminal.) The line wraps back after a few dots so a slow
# disconnect can't grow it forever. The probing row prints bright — dim is
# reserved for the pending rows waiting below it — and its two leading
# spaces reserve the glyph column, so the first text character lines up
# across pending, probing, and probed rows.
SPIN_TEXT=''
SPIN_DOTS=0
spin_start() { # $1 line text
  SPIN_TEXT="$1"
  SPIN_DOTS=0
  line_reset
  printf '  %s' "$1"
}
spin_tick() {
  SPIN_DOTS=$((SPIN_DOTS + 1))
  if [ "$SPIN_DOTS" -gt 8 ]; then
    spin_start "$SPIN_TEXT"
    return 0
  fi
  printf '%s.%s' "$C_DIM" "$C_RESET"
}

# Frame pacing that can hear the skip key: on bash ≥ 4 each animation frame
# is a fractional read on the tty. System bash 3.2 rejects fractional read
# timeouts, so one background blocking read captures the next key while the
# animation keeps its normal sleep cadence. The IFS= prefix is load-bearing:
# default IFS strips a read space into '', indistinguishable from Enter.
#
# Any OTHER key pressed mid-probe belongs to a prompt that has not appeared
# yet (a typed-ahead y for the down prompt); consuming it
# here would make that prompt hang. So the first such key ends the polling —
# it is kept in PENDING_KEY for the next prompt to read first, and every key
# after it stays buffered in the tty, exactly as before frames read keys.
SKIP_NOW=0
PENDING_KEY=''
PENDING_KEY_SET=0
FRAME_KEY_PID=''
FRAME_KEY_FILE=''
handle_frame_key() {
  case "$key" in
    ' ') SKIP_NOW=1 ;;
    d|D) DISCONNECT_ASKED=1; FRAME_KEYS=0 ;;
    *) PENDING_KEY="$key"; PENDING_KEY_SET=1; FRAME_KEYS=0 ;;
  esac
}
start_frame_key_reader() {
  [ "$FRAME_KEYS" = "0" ] || return 0
  FRAME_KEY_FILE=$(mktemp "\${TMPDIR:-/tmp}/archestra-guard-key.XXXXXX") || return 0
  (
    frame_key=''
    IFS= read -rs -n 1 frame_key </dev/tty 2>/dev/null || exit 0
    printf '%s' "$frame_key" >"$FRAME_KEY_FILE"
  ) &
  FRAME_KEY_PID=$!
}
poll_frame_key_reader() {
  [ -n "$FRAME_KEY_PID" ] || return 1
  kill -0 "$FRAME_KEY_PID" 2>/dev/null && return 1
  wait "$FRAME_KEY_PID" 2>/dev/null || true
  key=$(cat "$FRAME_KEY_FILE" 2>/dev/null || true)
  rm -f "$FRAME_KEY_FILE"
  FRAME_KEY_PID=''; FRAME_KEY_FILE=''
  handle_frame_key
  return 0
}
stop_frame_key_reader() {
  [ -n "$FRAME_KEY_PID" ] || return 0
  poll_frame_key_reader && return 0
  kill "$FRAME_KEY_PID" 2>/dev/null || true
  wait "$FRAME_KEY_PID" 2>/dev/null || true
  rm -f "$FRAME_KEY_FILE"
  FRAME_KEY_PID=''; FRAME_KEY_FILE=''
}
frame_tick() { # one animation frame; harvests Space/[D] pressed mid-probe
  if [ "$FRAME_KEYS" = "1" ]; then
    key=''
    IFS= read -rs -n 1 -t "$FRAME_SLEEP" key </dev/tty 2>/dev/null || return 0
    handle_frame_key
  else
    if ! poll_frame_key_reader; then
      sleep "$FRAME_SLEEP"
      poll_frame_key_reader || true
    fi
  fi
  return 0
}

# Status glyphs stay in the narrow ranges (○ ✓ ✗) so every row's icon and
# text start in the same column — the heavy ✖/✔ render double-width in
# common Windows fonts and break the alignment.
mark_ok()   { line_reset; printf '%s✓%s %s\\n' "$C_ACCENT" "$C_RESET" "$1"; }
mark_down() { line_reset; printf '%s✗ Failed to connect to %s%s\\n' "$C_ERR" "\${GUARD_FAIL_NAMES[$1]}" "$C_RESET"; }

disconnect_actions() { # $1 kind — the reverse-of-connect commands, silenced
  case "$1" in${
    ctx.mcp
      ? `
    mcp)
${client.mcpDisconnectCommands}
      ;;`
      : ""
  }${
    ctx.skills
      ? `
    skills)
${client.skillsDisconnectCommands}
      ;;`
      : ""
  }${
    ctx.proxy
      ? `
    proxy)
      disconnect_proxy
      ;;`
      : ""
  }
  esac
}

# Reversing a connect step animates the same way the probes do: the commands
# run in the background while the dots grow, then the row lands on a check.
#
# The explicit ( ) around the call is load-bearing, not style. Backgrounding a
# bare function call lets bash 3.2 — still /bin/bash on every macOS — replace
# the subshell with an exec of the arm's FIRST command, silently discarding the
# rest. disconnect_actions issues two removals for Claude Code (user scope then
# local scope), so without the subshell the local-scope entry was never removed
# on macOS. Wrapping in ( ) forces a real fork and runs the whole arm.
disconnect_resource() { # $1 kind, $2 label
  spin_start "Disconnecting $2"
  ( disconnect_actions "$1" ) >/dev/null 2>&1 &
  arch_dp=$!
  pad=0
  while kill -0 "$arch_dp" 2>/dev/null || [ "$pad" -lt "$MIN_CHECK_FRAMES" ]; do
    sleep "$FRAME_SLEEP"
    spin_tick
    pad=$((pad + 1))
  done
  wait "$arch_dp" 2>/dev/null || true
  line_reset
  if ! disconnect_verify "$1"; then
    printf '%s✗ Could not disconnect %s%s\\n' "$C_ERR" "$2" "$C_RESET"
    return 1
  fi
  printf '%s✓%s Disconnected %s\\n' "$C_ACCENT" "$C_RESET" "$2"${
    ctx.proxy
      ? `
  [ "$1" = "proxy" ] && proxy_disconnect_notes`
      : ""
  }
  return 0
}${
    ctx.proxy
      ? `

${client.renderProxyDisconnect(ctx)}`
      : ""
  }

# Set when any resource failed to disconnect, so the caller keeps the guard
# installed instead of deleting the only thing that could retry.
DISCONNECT_FAILED=0

disconnect_and_forget() { # $@ = resource indices: reverse connect, then skip on later launches
  for i in "$@"; do
    # Only a removal we could prove is recorded as done — remembering an
    # unverified one would skip the resource on every later launch and strand
    # the leftover permanently.
    if disconnect_resource "\${GUARD_KINDS[$i]}" "\${GUARD_LABELS[$i]}"; then
      remember_disconnected "\${GUARD_KINDS[$i]}"
    else
      DISCONNECT_FAILED=1
    fi
  done
}

# The /disconnect.md mode (see ARCH_DISCONNECT_ALL): plain output for an agent
# reading it, every connected remote reversed and verified, then the guard
# removes itself — or stays, exit 1, so a failed removal can be retried.
if [ "$ARCH_DISCONNECT_ALL" = "1" ]; then
  line_reset() { :; }
  for i in $ACTIVE_IDXS; do
    ( disconnect_actions "\${GUARD_KINDS[$i]}" ) >/dev/null 2>&1
    if disconnect_verify "\${GUARD_KINDS[$i]}"; then
      printf 'Disconnected %s\\n' "\${GUARD_LABELS[$i]}"${
        ctx.proxy
          ? `
      [ "\${GUARD_KINDS[$i]}" = "proxy" ] && proxy_disconnect_notes`
          : ""
      }
      remember_disconnected "\${GUARD_KINDS[$i]}"
    else
      printf 'Could not disconnect %s\\n' "\${GUARD_LABELS[$i]}"
      DISCONNECT_FAILED=1
    fi
  done
  [ "$DISCONNECT_FAILED" = "0" ] && uninstall_guard
  if [ "$GUARD_UNINSTALLED" = "1" ]; then
    printf 'Removed the ${client.label} startup check and its shell profile blocks.\\n'
    exit 0
  fi
  printf 'Kept the ${client.label} startup check so the failed steps can be retried.\\n'
  exit 1
fi

# The key column under the rows, in the style of the outage panel: one key
# per line. It is drawn once BEFORE the first probe and stays on screen the
# whole run — through every check and the healthy pass's closing beat — so
# both keys are always offered, never just at the end. Its two lines sit one
# and two lines under the line below the block; $1 is the rows from the
# cursor down to that line. Drawn by save/restore, so the rows above keep
# animating without touching it. The lines must already exist (a cursor-down
# move stops at the last terminal line): draw_guard_screen makes the room.
draw_launch_keys() {
  printf '\\033[s\\033[%dB\\r\\033[2K  %s[Space]%s  Skip this check\\033[1B\\r\\033[2K  %s[D]%s      Disconnect ${client.label} from %s\\033[u' "$((\${1:-0} + 1))" "$C_ACCENT" "$C_RESET" "$C_ACCENT" "$C_RESET" "$APP_NAME"
}
clear_launch_keys() { printf '\\033[s\\033[%dB\\r\\033[2K\\033[1B\\r\\033[2K\\033[u' "$((\${1:-0} + 1))"; }

# The healthy pass's closing beat: the keys are already on screen, so just wait
# KEYS_WAIT for [D] before letting claude start. A [D] pressed earlier
# while the probes ran was harvested between frames (see DISCONNECT_ASKED).
# Esc at the confirmation comes back here: the keys are drawn again and the
# beat runs once more.
offer_launch_keys_tail() {
  while :; do
    key=''
    if [ "$DISCONNECT_ASKED" = "1" ]; then
      DISCONNECT_ASKED=0
      key='d'
    elif [ "$PENDING_KEY_SET" != "1" ]; then
      # A key typed ahead during the probes stays for the client: unrelated
      # input must not select an action here.
      IFS= read -rs -n 1 -t "$KEYS_WAIT" key </dev/tty 2>/dev/null || key=''
      case "$key" in
        d|D|'') ;;
        *) PENDING_KEY="$key"; PENDING_KEY_SET=1; key='' ;;
      esac
    fi
    clear_launch_keys
    case "$key" in
      d|D) ;;
      *) return 0 ;;
    esac
    confirm_disconnect 0
    [ "$CONFIRM_RESULT" = "back" ] || return 0
    draw_launch_keys
  done
}

# Announce from the updated guard, after its checks actually ran.
notify_version_update() {
  [ "$GUARD_UNINSTALLED" = "1" ] && return 0
  if [ -n "\${ARCH_UPDATE_NOTICE:-}" ]; then
    printf '%s\\n' "$ARCH_UPDATE_NOTICE" >&2
    GUARD_DWELL=1
  fi
  [ "\${ARCHESTRA_GUARD_REFRESHED:-}" = "1" ] || return 0
  printf '%s\\n' "A startup check update was available and has been applied." >&2
  GUARD_DWELL=1
}

# When something is down: the quick (Y/n) reverses everything that failed in
# one keypress. Anything else keeps them. When every remote is down and the
# user disconnects them all, nothing is left to check, so the guard silently
# removes itself too — the Disconnected rows say everything.
prompt_down_all() {
  if [ "$DOWN_COUNT" -eq 1 ]; then
    set -- $DOWN_IDXS
    down_prompt="Disconnect \${GUARD_FAIL_NAMES[$1]} from ${client.promptName} now? (Y/n)"
  else
    down_prompt="Disconnect all $DOWN_COUNT unreachable resources from ${client.promptName} now? (Y/n)"
  fi
  printf '\\033[s\\n\\r\\033[2K%s\\033[u' "$down_prompt"
  if [ "$PENDING_KEY_SET" = "1" ]; then
    # a key typed ahead during the probes answers this prompt
    key="$PENDING_KEY"; PENDING_KEY_SET=0
  else
    key=''
    # IFS= keeps a pressed Space as ' ': without it Space reads as '' —
    # Enter — and the advertised skip key would accept the disconnect
    IFS= read -rs -n 1 key </dev/tty 2>/dev/null || key='n'
  fi
  printf '\\033[s\\n\\r\\033[2K\\033[u'
  case "$key" in
    y|Y|'')
      GUARD_DWELL=1
      disconnect_and_forget $DOWN_IDXS
      [ "$DOWN_COUNT" -ge "$ACTIVE_TOTAL" ] && [ "$DISCONNECT_FAILED" = "0" ] && uninstall_guard
      ;;
    *)
      line_reset
      if [ "$DOWN_COUNT" -eq 1 ]; then
        printf '%s○%s %sSkipped — still configured; ${client.promptName} may fail to reach it this session%s\\n' "$C_WARN" "$C_RESET" "$C_DIM" "$C_RESET"
      else
        printf '%s○%s %sSkipped — still configured; ${client.promptName} may fail to reach them this session%s\\n' "$C_WARN" "$C_RESET" "$C_DIM" "$C_RESET"
      fi
      ;;
  esac
  return 0
}

# ---- Outage panel -----------------------------------------------------
# Shown under the rows when the platform does not answer: what is
# unreachable, what that means for this client, and the keys. Enter reverses
# the connect steps and starts the client, and its label says so: no response
# is not evidence of a deleted or revoked resource, so the disconnect is only
# ever the answer to that line. Each line is drawn by cursor save/restore, $1
# rows below the cursor, so the same panel serves the retry wait (cursor on the
# probing row) and the closing prompt (cursor under the block). Its first lines
# take the place of the key column (see draw_launch_keys), whose keys do not
# count while it is up.
#
# A cursor-down move stops at the last terminal line, so in a short terminal
# (an editor's terminal panel) every panel line would land on that one line
# and only the last would show. The panel therefore scrolls the screen first
# until its rows exist; the logo leaves through the top, the keys stay. Call
# it with the cursor in column 0.
OUTAGE_PANEL_MAX_LINES=6
OUTAGE_TITLE=${sh(startupGuardUnreachableTitle(ctx))}
# Without model routing the client cannot answer at all. With routing up
# and the rest down it still answers, minus its tools.
OUTAGE_PROXY=$PROXY_ACTIVE
OUTAGE_PANEL_SHOWN=0
# Rows of the block above the closing prompt: one per remote, or the single
# line that stands for all of them when nothing answered.
OUTAGE_ROWS=$ACTIVE_TOTAL
OUTAGE_PANEL_SEEN=0
OUTAGE_PANEL_DIST=0
OUTAGE_PANEL_LINES=0
# Whatever was typed before the panel first appeared answered nothing the
# person had read: the start of a prompt meant for the client, most likely. A
# health request blocks for seconds on a dead route, so such keys can still
# sit in the terminal's input queue. Empty the queue with one read that
# returns at once, so an Enter in there never counts as the panel's Enter.
drop_typed_ahead() {
  PENDING_KEY_SET=0
  drop_tty=$(stty -g </dev/tty 2>/dev/null) || return 0
  if stty -icanon min 0 time 0 </dev/tty 2>/dev/null; then
    dd bs=4096 count=1 </dev/tty >/dev/null 2>&1 || true
  fi
  restore_tty "$drop_tty"
  return 0
}
# Put the terminal back as stty -g saved it. Some stty builds (uutils, the
# default on newer Ubuntu) print a -g string they cannot read back: line mode
# then comes back by name, as the launch check runs in it. Without that, the
# client and the shell after it would start with line editing off.
restore_tty() {
  stty "$1" </dev/tty 2>/dev/null || stty icanon min 1 time 0 </dev/tty 2>/dev/null || true
}
# An arrow or function key sends Esc and more bytes in one go (Esc [ D for
# Left); a lone Esc is just Esc. Call it after reading an Esc: it takes the
# rest of that one key, up to its final letter or ~, without waiting, and
# leaves any key typed after it. 0 = a key sequence (now consumed), 1 = a lone
# Esc. Without it, the D of a Left arrow would read as [D].
escape_sequence_read() {
  esc_tty=$(stty -g </dev/tty 2>/dev/null) || return 1
  stty -icanon min 0 time 0 </dev/tty 2>/dev/null || return 1
  esc_seq=1
  esc_byte=$(dd bs=1 count=1 </dev/tty 2>/dev/null)
  case "$esc_byte" in
    '') esc_seq=0 ;;
    '['|O)
      esc_i=0
      while [ "$esc_i" -lt 8 ]; do
        esc_byte=$(dd bs=1 count=1 </dev/tty 2>/dev/null)
        case "$esc_byte" in
          ''|[[:alpha:]]|'~') break ;;
        esac
        esc_i=$((esc_i + 1))
      done
      ;;
  esac
  restore_tty "$esc_tty"
  [ "$esc_seq" = "1" ]
}
outage_panel_line() { # $1 text, already colored
  OUTAGE_PANEL_LINES=$((OUTAGE_PANEL_LINES + 1))
  printf '\\033[s\\033[%dB\\r\\033[2K%s\\033[u' "$((OUTAGE_PANEL_DIST + OUTAGE_PANEL_LINES))" "$1"
}
# The panel's lines must fit under the rows. In a terminal shorter than the
# rows plus the whole panel, the move back up stops at the top row and the
# lines land on each other. A short terminal therefore gets fewer lines: the
# least needed go first, and the Enter line always shows.
OUTAGE_PANEL_ROOM=$OUTAGE_PANEL_MAX_LINES
panel_fits() { [ "$OUTAGE_PANEL_ROOM" -ge "$1" ]; } # $1 lines the panel needs
open_panel() { # $1 rows between the cursor and the line under the block
  OUTAGE_PANEL_DIST=$1
  OUTAGE_PANEL_LINES=0
  OUTAGE_PANEL_ROOM=$OUTAGE_PANEL_MAX_LINES
  outage_size=$(stty size </dev/tty 2>/dev/null) || outage_size=''
  outage_height=\${outage_size%% *}
  case "$outage_height" in ''|*[!0-9]*) outage_height=0 ;; esac
  if [ "$outage_height" -gt 0 ] && [ $((outage_height - 1 - $1)) -lt "$OUTAGE_PANEL_ROOM" ]; then
    OUTAGE_PANEL_ROOM=$((outage_height - 1 - $1))
    [ "$OUTAGE_PANEL_ROOM" -lt 1 ] && OUTAGE_PANEL_ROOM=1
  fi
  outage_room=$(($1 + OUTAGE_PANEL_ROOM))
  outage_i=0
  while [ "$outage_i" -lt "$outage_room" ]; do printf '\\n'; outage_i=$((outage_i + 1)); done
  printf '\\033[%dA\\r' "$outage_room"
  # the panel takes the key column's place; a short one would leave part of it
  clear_launch_keys "$1"
}
# The key that disconnects: shared by the outage panel and the [D]
# confirmation, and the same for every client. $1 is the room the panel
# needs to show the hint under it as well.
panel_disconnect_keys() {
  outage_panel_line "  \${C_ACCENT}[Enter]$C_RESET  Disconnect and start ${client.label}"
  if panel_fits "$1"; then
    outage_panel_line "           \${C_DIM}To connect again later, use the Connect page.$C_RESET"
  fi
  return 0
}
draw_outage_panel() { # $1 rows between the cursor and the line under the block
  if [ "$OUTAGE_PANEL_SEEN" = "0" ]; then
    OUTAGE_PANEL_SEEN=1
    drop_typed_ahead
  fi
  open_panel "$1"
  OUTAGE_PANEL_SHOWN=1
  if panel_fits 2; then outage_panel_line "  $C_LOGO$OUTAGE_TITLE$C_RESET"; fi
  if ! panel_fits 4; then
    :
  elif [ "$OUTAGE_PROXY" = "1" ]; then
    outage_panel_line "  ${client.label} cannot answer until $APP_NAME is reachable again."
  else
    outage_panel_line "  ${client.label} cannot use its $APP_NAME tools for now."
  fi
  if panel_fits 5; then outage_panel_line ''; fi
  panel_disconnect_keys 3
  return 0
}
clear_outage_panel() {
  OUTAGE_PANEL_SHOWN=0
  while [ "$OUTAGE_PANEL_LINES" -gt 0 ]; do
    printf '\\033[s\\033[%dB\\r\\033[2K\\033[u' "$((OUTAGE_PANEL_DIST + OUTAGE_PANEL_LINES))"
    OUTAGE_PANEL_LINES=$((OUTAGE_PANEL_LINES - 1))
  done
  return 0
}

# Enter: reverse every connect step of this client, each removal verified, as
# its label says. The person asked for one thing, so the screen answers with
# one line in place of the rows: the dots grow while every removal runs, then
# the line lands on a check. Only a removal that failed gets a line of its
# own. The guard then removes itself, and the exit note says how to connect
# again. A failed removal keeps the guard, so the next launch offers the
# disconnect again.
OUTAGE_IDXS=${
    client.atomicDisconnect
      ? `"$FIRST_ACTIVE" # one removal restores this client's whole connection`
      : `"$ACTIVE_IDXS"`
  }
disconnect_client() { # $1 rows from the cursor up to the first row of the block
  GUARD_DWELL=1
  [ "$1" -gt 0 ] && printf '\\033[%dA' "$1"
  printf '\\r\\033[J'
  spin_start "Disconnecting ${client.label} from $APP_NAME"
  # The explicit ( ) forces a real fork on bash 3.2 (see disconnect_resource).
  ( for outage_i in $OUTAGE_IDXS; do disconnect_actions "\${GUARD_KINDS[$outage_i]}"; done ) >/dev/null 2>&1 &
  arch_dp=$!
  pad=0
  while kill -0 "$arch_dp" 2>/dev/null || [ "$pad" -lt "$MIN_CHECK_FRAMES" ]; do
    sleep "$FRAME_SLEEP"
    spin_tick
    pad=$((pad + 1))
  done
  wait "$arch_dp" 2>/dev/null || true
  line_reset
  outage_proxy_gone=0
  for outage_i in $OUTAGE_IDXS; do
    # Only a removal we could prove is recorded as done (see disconnect_and_forget).
    if disconnect_verify "\${GUARD_KINDS[$outage_i]}"; then
      remember_disconnected "\${GUARD_KINDS[$outage_i]}"
      [ "\${GUARD_KINDS[$outage_i]}" = "proxy" ] && outage_proxy_gone=1
    else
      DISCONNECT_FAILED=1
      printf '%s✗ Could not disconnect %s%s\\n' "$C_ERR" "\${GUARD_LABELS[$outage_i]}" "$C_RESET"
    fi
  done
  if [ "$DISCONNECT_FAILED" = "0" ]; then
    printf '%s✓%s ${client.label} is fully disconnected from %s\\n' "$C_ACCENT" "$C_RESET" "$APP_NAME"
    CLIENT_DISCONNECTED=1
    uninstall_guard
  fi${
    ctx.proxy
      ? `
  [ "$outage_proxy_gone" = "1" ] && proxy_disconnect_notes`
      : ""
  }
  return 0
}

# [D]: the instance may be healthy and the launch can go on without it, so one
# more key stands between the press and the removal. The confirmation takes
# the place of the key column, in the outage panel's style and with its keys:
# Enter disconnects the whole client and starts it, and Esc goes back to the
# key column (CONFIRM_RESULT=back: the caller draws the column again and
# carries on with the launch). Any other key is ignored. Whatever was typed
# before the confirmation appeared is dropped, so only an Enter pressed at it
# counts. $1 is the rows from the cursor down to the line under the block.
DISCONNECT_ASKED=0
CONFIRM_RESULT=done
confirm_disconnect() {
  CONFIRM_RESULT=done
  drop_typed_ahead
  open_panel "$1"
  if panel_fits 3; then outage_panel_line "  \${C_LOGO}Disconnect ${client.label} from $APP_NAME?$C_RESET"; fi
  if panel_fits 5; then outage_panel_line ''; fi
  panel_disconnect_keys 4
  if panel_fits 2; then outage_panel_line "  \${C_ACCENT}[Esc]$C_RESET    Back"; fi
  while :; do
    # Enter reads as an empty key. A read that fails (the terminal went
    # away) must not look like one: it leaves, with nothing removed.
    key='?'
    IFS= read -rs -n 1 key </dev/tty 2>/dev/null || { clear_outage_panel; return 0; }
    case "$key" in
      '') break ;;
      # an arrow key is ignored here, as any other key; only a lone Esc goes back
      "$ARCH_ESC") escape_sequence_read || break ;;
    esac
  done
  clear_outage_panel
  if [ -z "$key" ]; then
    disconnect_client "$((ACTIVE_TOTAL - $1))"
    return 0
  fi
  # nothing typed here is for the screen Esc goes back to
  drop_typed_ahead
  CONFIRM_RESULT=back
  return 0
}

# One line stands for every remote when nothing answered. Call it with the
# cursor on the first row of the block.
land_outage_row() {
  line_reset
  printf '\\033[J%s✗ Failed to connect to %s%s\\n' "$C_ERR" "$APP_NAME" "$C_RESET"
  OUTAGE_ROWS=1
}

# The closing prompt of an outage: the panel stays until a key is pressed.
# Any key other than Enter starts the client still connected. (An Enter
# pressed at the panel during the retry wait never gets here: the disconnect
# runs right after the wait.)
OUTAGE_DISCONNECT_ASKED=0
prompt_outage() {
  # With per-resource probes (no health URL) only part of the remotes can be down.
  [ -n "$HEALTH_URL" ] || OUTAGE_PROXY=$PROXY_DOWN
  draw_outage_panel 0
  # Enter reads as an empty key. A read that fails (the terminal went away)
  # must not look like one.
  key='?'
  IFS= read -rs -n 1 key </dev/tty 2>/dev/null || key='?'
  # the rest of an arrow key is not for the client
  [ "$key" = "$ARCH_ESC" ] && escape_sequence_read
  clear_outage_panel
  # the cursor sits under the rows; the one line takes their place
  [ -z "$key" ] && disconnect_client "$OUTAGE_ROWS"
  return 0
}

# Retry health with backoff. Space and N change this launch only; they never
# remove routing, credentials, the guard, or its shell wrappers. Enter counts
# only once the outage panel is on screen; the disconnect then runs right
# after this wait (see drop_typed_ahead for the keys typed before the panel).
SKIP_ALL=0
LAST_WAIT_NOTE=''
# Seconds of the retry budget already used: a wait that the [D] confirmation
# interrupted carries on from there when Esc comes back to it.
WAIT_SPENT=0
# 1 = the wait carries on after the confirmation: it goes straight to the
# retries, so a key is read within a tick instead of after a health request
# that can block for seconds.
WAIT_RESUMED=0
health_answered() {
  HEALTH_STATE='ok'
  if [ "$OUTAGE_PANEL_SHOWN" = "1" ]; then
    clear_outage_panel
    # the panel took the key column's place; put the keys back
    draw_launch_keys "$ACTIVE_TOTAL"
  fi
  return 0
}
# Back from the [D] confirmation to the retry wait: the first row probes
# again, with the key column under the rows.
resume_health_wait() {
  HEALTH_STATE=''
  LAST_WAIT_NOTE=''
  WAIT_RESUMED=1
  spin_start "\${GUARD_LABELS[$FIRST_ACTIVE]}"
  draw_launch_keys "$ACTIVE_TOTAL"
  return 0
}
wait_for_health() {
  if [ "$WAIT_RESUMED" = "0" ]; then
    fetch_health && { health_answered; return 0; }
  fi
  WAIT_RESUMED=0
  start=$(( $(date +%s) - WAIT_SPENT ))
  next_delay=1
  next_attempt=$(( $(date +%s) + 1 ))
  last_elapsed=$WAIT_SPENT
  while :; do
    key=''
    got_key=0
    IFS= read -rs -n 1 -t "$TICK" key </dev/tty 2>/dev/null && got_key=1
    if [ "$got_key" = "1" ]; then
      case "$key" in
        n|N) SKIP_ALL=1; break ;;
        ' ') SKIP_NOW=1; break ;;
        # each key counts only while the line that offers it is on screen
        d|D) [ "$OUTAGE_PANEL_SHOWN" = "0" ] && { DISCONNECT_ASKED=1; break; } ;;
        '') [ "$OUTAGE_PANEL_SHOWN" = "1" ] && { OUTAGE_DISCONNECT_ASKED=1; break; } ;;
        # an arrow key counts as nothing: its last byte must not read as a key
        "$ARCH_ESC") escape_sequence_read || true ;;
      esac
    fi
    now=$(date +%s)
    if [ "$now" -ge "$next_attempt" ]; then
      if fetch_health; then
        health_answered
        return 0
      fi
      next_delay=$((next_delay * 2))
      [ "$next_delay" -gt 4 ] && next_delay=4
      next_attempt=$((now + next_delay + RANDOM % 2))
    fi
    elapsed=$(( $(date +%s) - start ))
    # the wall clock can step backwards mid-wait (NTP); the counter on
    # screen must never run back (caught live on WSL2)
    [ "$elapsed" -lt "$last_elapsed" ] && elapsed=$last_elapsed
    last_elapsed=$elapsed
    if [ "$elapsed" -ge "$RETRY_TOTAL_SECONDS" ]; then
      break
    fi
    # The row counts the remaining retries down, so the wait has a visible end.
    wait_note=''
    if [ "$elapsed" -ge "$NOTICE_AFTER_SECONDS" ]; then
      wait_left=$((RETRY_TOTAL_SECONDS - elapsed))
      wait_unit=seconds
      [ "$wait_left" -eq 1 ] && wait_unit=second
      wait_note=" · no answer, trying for $wait_left more $wait_unit"
    fi
    # redraw the full line only when its text changed; otherwise just the
    # spinner glyph moves (see spin_tick)
    if [ "$wait_note" = "$LAST_WAIT_NOTE" ]; then
      spin_tick
    else
      LAST_WAIT_NOTE="$wait_note"
      if [ -n "$wait_note" ] && [ "$OUTAGE_PANEL_SHOWN" = "0" ]; then
        line_reset
        draw_outage_panel "$ACTIVE_TOTAL"
      fi
      spin_start "\${GUARD_LABELS[$FIRST_ACTIVE]}$wait_note"
    fi
  done
  WAIT_SPENT=$last_elapsed
  clear_outage_panel
  HEALTH_STATE='down'
  return 1
}

# The whole pre-loader draws on the terminal's alternate screen — the same
# way claude itself does. Keep an unreachable-instance warning on the normal
# screen so the client's later connection error still has useful context.
#
# Line wrapping is off while the screen is up (and back on at every exit).
# Rows are redrawn in place with a carriage return, which only reaches the
# last terminal line of a wrapped row: one character too many and every
# redraw left the old text behind and scrolled the block. Unwrapped, a long
# row is cut at the right edge instead.
draw_guard_screen() {
printf '\\033[?1049h\\033[?7l\\033[H\\033[2J'
# Echo off for the whole interactive run: keys pressed while the probes animate
# (before any read) would otherwise smudge the screen. Restored on exit.
stty -echo </dev/tty 2>/dev/null || true
trap 'stop_frame_key_reader; stty echo </dev/tty 2>/dev/null; printf "\\033[?7h\\033[?1049l"; warn_unreachable' EXIT
${guardHeader(ctx)}
# Every row is on screen from the start: probed rows keep their glyph, the
# probing row is bright, and everything still waiting sits dim below it. The
# key column is drawn right here, before the first probe, so it is on screen
# the entire run — not just at the end. Two newlines make its lines exist.
for i in $ACTIVE_IDXS; do
  printf '  %s%s%s\\n' "$C_DIM" "\${GUARD_LABELS[$i]}" "$C_RESET"
done
printf '\\n\\n\\033[2A'
draw_launch_keys
printf '\\033[%dA' "$ACTIVE_TOTAL"
}
GUARD_DWELL=0
finish_guard() {
  [ "$GUARD_DWELL" = "1" ] && sleep 1.2
  exit 0
}
draw_guard_screen
if [ -n "$HEALTH_URL" ]; then
  spin_start "\${GUARD_LABELS[$FIRST_ACTIVE]}"
  # The [D] confirmation opened during the wait is a level below it: Esc there
  # comes back to the wait, which carries on. Enter there ends the launch check.
  while :; do
    wait_for_health || true
    [ "$DISCONNECT_ASKED" = "1" ] || break
    # [D] while the health request was still out: ask at once, under the
    # rows. The cursor is on the first of them.
    DISCONNECT_ASKED=0
    confirm_disconnect "$ACTIVE_TOTAL"
    [ "$CONFIRM_RESULT" = "back" ] || finish_guard
    resume_health_wait
  done
fi
# Space means "get out of the way": end the pre-loader at once, disconnect and
# remember nothing — the alternate screen closes over the half-drawn rows.
if [ "$SKIP_NOW" = "1" ]; then
  finish_guard
fi
if [ "$SKIP_ALL" = "1" ]; then
  line_reset
  printf '%s○%s %sSkipped — remotes stay configured; ${client.promptName} may fail to reach them this session%s\\n' "$C_WARN" "$C_RESET" "$C_DIM" "$C_RESET"
  printf '\\033[J'
  finish_guard
fi
# Enter at the outage panel while the retries ran: disconnect at once. The
# rows never land as failed first; the cursor is on the first of them.
if [ "$OUTAGE_DISCONNECT_ASKED" = "1" ]; then
  disconnect_client 0
  finish_guard
fi
# Hand off before presenting connection decisions. Skip/disconnect choices
# made during the health probe above take precedence and are never replayed.
if [ "$ARCH_DISCONNECT_ALL" = "0" ]; then
  launch_refreshed_guard "$@"
  sync_tool_prefix
fi
DOWN_IDXS=''
DOWN_COUNT=0
PROXY_DOWN=0
i=0
if [ "$HEALTH_STATE" = "down" ]; then
  # Nothing answered, so no remote can be told apart from another: one line
  # stands for all of them, in place of the rows.
  land_outage_row
  DOWN_IDXS=" $ACTIVE_IDXS"
  DOWN_COUNT=$ACTIVE_TOTAL
  PROXY_DOWN=$PROXY_ACTIVE
  i=\${#GUARD_URLS[@]}
else
  start_frame_key_reader
fi
while [ "$i" -lt "\${#GUARD_URLS[@]}" ]; do
  if [ "\${GUARD_ACTIVE[$i]}" != "1" ]; then
    i=$((i+1))
    continue
  fi
  spin_start "\${GUARD_LABELS[$i]}"
  pad=0
  while [ "$pad" -lt "$MIN_CHECK_FRAMES" ]; do
    frame_tick
    [ "$SKIP_NOW" = "1" ] && break 2
    spin_tick
    pad=$((pad + 1))
  done
  if resource_down "$i"; then
    mark_down "$i"
    [ "\${GUARD_KINDS[$i]}" = "proxy" ] && PROXY_DOWN=1
    DOWN_IDXS="$DOWN_IDXS $i"
    DOWN_COUNT=$((DOWN_COUNT + 1))
  else
    mark_ok "\${GUARD_LABELS[$i]}"
  fi
  i=$((i+1))
done
stop_frame_key_reader
if [ "$SKIP_NOW" = "1" ]; then
  finish_guard
fi
if [ "$DOWN_COUNT" -gt 0 ]; then
  clear_launch_keys
  # A [D] pressed while the rows ran asks first, as on a healthy launch. Esc
  # there comes back to the prompt for what is down.
  CONFIRM_RESULT=back
  if [ "$DISCONNECT_ASKED" = "1" ]; then
    DISCONNECT_ASKED=0
    confirm_disconnect 0
  fi
  if [ "$CONFIRM_RESULT" != "back" ]; then
    :
  elif [ "$HEALTH_STATE" = "down" ] || [ -z "$HEALTH_URL" ]; then
    prompt_outage
  else
    prompt_down_all
  fi
else
  # also answers a [D] harvested by frame_tick mid-probe
  offer_launch_keys_tail
fi
notify_version_update
finish_guard
`;
}

/**
 * The Copilot CLI launch lines of the profile wrapper. With the LLM proxy
 * connected, `$archestra_copilot_strip` (set above when any of Copilot's
 * provider variables is in the environment) launches through `env -u …`, so
 * Copilot sees neither COPILOT_MODEL nor COPILOT_PROVIDER_* and uses
 * providers.json; the shell keeps the variables.
 */
function copilotBashLaunch(handoffEnabled: boolean, strip: boolean): string {
  const plain = handoffEnabled
    ? `if [ -n "$archestra_instructions_dir" ]; then
    COPILOT_CUSTOM_INSTRUCTIONS_DIRS="\${COPILOT_CUSTOM_INSTRUCTIONS_DIRS:+$COPILOT_CUSTOM_INSTRUCTIONS_DIRS,}$archestra_instructions_dir" command copilot "$@"
  else
    command copilot "$@"
  fi`
    : `command copilot "$@"`;
  if (!strip) return plain;
  const stripped = handoffEnabled
    ? `if [ -n "$archestra_instructions_dir" ]; then
      env ${COPILOT_LEGACY_ENV_UNSET_ARGS} COPILOT_CUSTOM_INSTRUCTIONS_DIRS="\${COPILOT_CUSTOM_INSTRUCTIONS_DIRS:+$COPILOT_CUSTOM_INSTRUCTIONS_DIRS,}$archestra_instructions_dir" copilot "$@"
    else
      env ${COPILOT_LEGACY_ENV_UNSET_ARGS} copilot "$@"
    fi`
    : `env ${COPILOT_LEGACY_ENV_UNSET_ARGS} copilot "$@"`;
  return `if [ "$archestra_copilot_strip" = 1 ]; then
    ${stripped}
  else
    ${plain}
  fi`;
}

/**
 * The setup-script section that installs the guard: writes the script file,
 * marks it executable, and hooks the `<binary>()` wrapper into the user's shell
 * profiles inside an idempotent marker block. Relies on the setup script's
 * shared helpers (say/ok) being defined.
 */
export function buildStartupGuardInstallSection(
  ctx: StartupGuardContext,
  client: StartupGuardClient,
): string {
  const guardPath = `$HOME/${client.scriptRelpath}`;
  const refreshFunctionName = `archestra_refresh_${client.binary}_marketplace`;
  const refreshBlock = renderMarketplaceRefreshProfileBlock({
    ctx,
    client,
    functionName: refreshFunctionName,
  });
  const promptPath = `${guardPath}.prompt.md`;
  const handoffEnabled =
    !!ctx.mcp &&
    (!!ctx.runtimeHandoffInstructions || !!ctx.managedInstructionsSource);
  const promptInstall =
    !!ctx.mcp && !!ctx.runtimeHandoffInstructions
      ? `printf '%s' ${sh(ctx.runtimeHandoffInstructions ?? "")} > "${promptPath}"\nchmod 600 "${promptPath}"`
      : `rm -f "${promptPath}"`;
  const extraInstall =
    client.clientId === "codex"
      ? `printf '%s' ${sh(CODEX_HANDOFF_HELPER)} > "${guardPath}.handoff.cjs"`
      : client.clientId === "copilot-cli"
        ? handoffEnabled
          ? `mkdir -p "${guardPath}.instructions"\nif [ -s "${promptPath}" ]; then cp "${promptPath}" "${guardPath}.instructions/AGENTS.md"; else rm -f "${guardPath}.instructions/AGENTS.md"; fi`
          : `rm -f "${guardPath}.instructions/AGENTS.md"`
        : client.inlineConfigEnv
          ? handoffEnabled
            ? `printf '%s' ${sh(OPENCODE_HANDOFF_PLUGIN)} > "${guardPath}.handoff.mjs"\nchmod 600 "${guardPath}.handoff.mjs"`
            : `rm -f "${guardPath}.handoff.mjs"`
          : "";
  const gatewayLaunchArgs = gatewayLaunchArgsFor(ctx, client);
  const execRequired =
    client.clientId === "codex"
      ? codexExecRequiredBash(ctx)
      : { detect: "", apply: "" };
  const launchArgs =
    client.clientId === "codex"
      ? `local archestra_prompt_config
    archestra_prompt_config=$(node "${guardPath}.handoff.cjs" "${promptPath}" "$@") || archestra_prompt_config=''
    if [ -n "$archestra_prompt_config" ]; then set -- -c "$archestra_prompt_config" "$@"; fi`
      : client.clientId === "copilot-cli"
        ? `archestra_instructions_dir="${guardPath}.instructions"`
        : client.inlineConfigEnv
          ? `if [ -r "${guardPath}.handoff.mjs" ]; then archestra_opencode_handoff="${guardPath}.handoff.mjs"; fi`
          : `set -- --append-system-prompt-file "${promptPath}" "$@"`;
  const promptArgs = handoffEnabled
    ? `
  local archestra_add_prompt=1 archestra_arg
  ${client.clientId === "copilot-cli" ? "local archestra_instructions_dir=''" : client.inlineConfigEnv ? "local archestra_opencode_handoff=''" : ""}
  case "\${1:-}" in
    auth|mcp|plugin|plugins|install|uninstall|update|upgrade|doctor|setup-token|completion|completions|config|agents|login|logout|mcp-server|app-server|remote-control|app|sandbox|debug|apply|a|archive|delete|unarchive|cloud|exec-server|features|help${(client.handoffSkipSubcommands ?? []).map((command) => `|${command}`).join("")}) archestra_add_prompt=0 ;;
  esac
  for archestra_arg in "$@"; do
    case "$archestra_arg" in
      --) break ;;
      --system-prompt|--system-prompt=*|--system-prompt-file|--system-prompt-file=*|--append-system-prompt|--append-system-prompt=*|--append-system-prompt-file|--append-system-prompt-file=*|--help|-h|--version|-v) archestra_add_prompt=0 ;;
    esac
  done
  if [ "$archestra_add_prompt" = 1 ] && [ -f "${guardPath}" ] && [ -s "${promptPath}" ] && ! grep -qx mcp "$HOME/${client.skipRelpath}" 2>/dev/null; then
    ${launchArgs}
  fi`
    : "";

  return `say ${sh(`Adding the ${ctx.appName} launch check to ${client.label}`)}
mkdir -p "$(dirname "${guardPath}")"
${promptInstall}
${extraInstall}
${
  ctx.managedInstructionsSource
    ? `printf '%s' ${sh(JSON.stringify(ctx.managedInstructionsSource))} > "${guardPath}.instructions-source.json"
chmod 600 "${guardPath}.instructions-source.json"
printf '%s' ${sh(MANAGED_INSTRUCTIONS_REFRESH)} > "${guardPath}.instructions-refresh.py"
chmod 600 "${guardPath}.instructions-refresh.py"`
    : `rm -f "${guardPath}.instructions-source.json" "${guardPath}.instructions-refresh.py"`
}
${client.clientId === "codex" ? `node "${guardPath}.handoff.cjs" ${ctx.proxy ? '--install-direct "$(command -v codex)"' : "--remove-direct"}` : ""}
# A guard installed BEFORE the version-check feature has no GUARD_FORMAT_VERSION
# stamp and no startup update check, so at launch it can never nudge the user to
# re-connect on its own — the startup update notice only exists in version-aware
# guards. Running connect is therefore the one moment we can lift such a user
# onto the current guard, so we upgrade it in place, automatically, with no
# prompt. (A guard that already carries the stamp is just refreshed silently; if
# it was merely a version behind, its own startup update notice is what sent the user
# here.)
archestra_guard_pre_feature=0
if [ -f "${guardPath}" ] && ! grep -q 'GUARD_FORMAT_VERSION=' "${guardPath}" 2>/dev/null; then
  archestra_guard_pre_feature=1
fi
cat > "${guardPath}" <<'${GUARD_FILE_EOF}'
${renderStartupGuardScript(ctx, client)}${GUARD_FILE_EOF}
chmod +x "${guardPath}"
${startupGuardRefreshInstall({ ctx, client, platform: "bash" })}
if [ "$archestra_guard_pre_feature" = "1" ]; then
  ok ${sh(`Upgraded your existing ${client.label} startup guard to the version-aware format automatically — no re-connect prompt was needed.`)}
fi
# A fresh connect re-arms every check: forget remotes a previous guard
# disconnected.
rm -f "$HOME/${client.skipRelpath}"

# Wrap \`${client.binary}\` in each shell profile so the guard runs before every launch.
# The block is stripped and re-added, so re-running connect never duplicates it.
archestra_install_guard_block() {
  touch "$1"
  awk -v start=${sh(client.markerStart)} -v end=${sh(client.markerEnd)} '
    $0 == start {skip=1; next}
    $0 == end {skip=0; next}
    !skip {print}
  ' "$1" > "$1.archestra-tmp" && mv "$1.archestra-tmp" "$1"
  cat >> "$1" <<'${GUARD_PROFILE_EOF}'
${client.markerStart}
# Pre-flight connectivity check for ${ctx.appName}-connected ${client.label}.
# Remove this block and ~/${client.scriptRelpath} to uninstall.
${refreshBlock}
${client.binary}() {
  case "\${1:-}" in
    ${client.utilitySubcommands.join("|")}|--help|-h|--version|-v) command ${client.binary} "$@"; return $? ;;
  esac
  ${
    client.clientId === "copilot-cli" && ctx.proxy
      ? `# Copilot CLI uses its provider environment variables instead of providers.json
  # (and with only COPILOT_MODEL set refuses to start the saved model). While
  # the LLM proxy is connected, launch without them; the guard is told so it
  # does not report them again.
  archestra_copilot_strip=0
  if [ -f "$HOME/${client.scriptRelpath}" ] && ! grep -qx proxy "$HOME/${client.skipRelpath}" 2>/dev/null; then
    ${copilotLegacyEnvSetShell("archestra_copilot_env_set")}
    if [ -n "$archestra_copilot_env_set" ]; then
      archestra_copilot_strip=1
      case "$archestra_copilot_env_set" in
        *" "*" "*) archestra_copilot_env_them='those variables'; archestra_copilot_env_it=them ;;
        *) archestra_copilot_env_them='that variable'; archestra_copilot_env_it=it ;;
      esac
      printf '%s\\n' "archestra: ignoring$archestra_copilot_env_set for this launch. The LLM proxy connection is active, and Copilot CLI would use $archestra_copilot_env_them instead of providers.json; unset $archestra_copilot_env_it to silence this notice." >&2
    fi
  fi`
      : ""
  }
  ${
    ctx.managedRuntimeSource
      ? `if [ -f "${guardPath}" ]; then
    command -v node >/dev/null 2>&1 || { printf '%s\\n' 'Node.js is required for the managed launcher.' >&2; return 1; }
    node "$HOME/.archestra/${client.clientId}-runtime/bootstrap.cjs" || return 1
  fi`
      : ""
  }
  ${
    ctx.managedInstructionsSource
      ? `if [ -f "${guardPath}" ] && ! grep -qx mcp "$HOME/${client.skipRelpath}" 2>/dev/null && command -v python3 >/dev/null 2>&1; then
    python3 "${guardPath}.instructions-refresh.py" "${guardPath}.instructions-source.json" "${promptPath}" ${client.clientId === "copilot-cli" ? `"${guardPath}.instructions/AGENTS.md"` : ""} 2>/dev/null || true
  fi`
      : ""
  }
  if [ -x "$HOME/${client.scriptRelpath}" ]; then
    ${client.clientId === "copilot-cli" && ctx.proxy ? `${COPILOT_ENV_HANDLED_MARKER}="$archestra_copilot_strip" ` : ""}"$HOME/${client.scriptRelpath}" "$@" || true
  fi${execRequired.detect}${promptArgs}
  ${
    gatewayLaunchArgs.length > 0
      ? `if [ -f "$HOME/${client.scriptRelpath}" ] && ! grep -qx mcp "$HOME/${client.skipRelpath}" 2>/dev/null; then
    set -- ${gatewayLaunchArgs.map(sh).join(" ")} "$@"
  fi`
      : ""
  }
  ${
    client.clientId === "codex" && ctx.proxy
      ? `local archestra_direct_config
  if [ -f "$HOME/${client.scriptRelpath}" ] && ! grep -qx proxy "$HOME/${client.skipRelpath}" 2>/dev/null; then
    if ! command -v node >/dev/null 2>&1 || [ ! -r "${guardPath}.handoff.cjs" ]; then
      printf '%s\n' 'Could not prepare Codex direct tool mode; refusing a proxy-connected launch.' >&2
      return 1
    fi
    archestra_direct_config=$(node "${guardPath}.handoff.cjs" --direct "$(command -v codex)" "$@") || return 1
    set -- -c 'features.code_mode_host=false' -c 'web_search="disabled"' -c "$archestra_direct_config" "$@"
  fi
  `
      : ""
  }${execRequired.apply}
  ${
    client.clientId === "copilot-cli"
      ? copilotBashLaunch(handoffEnabled, Boolean(ctx.proxy))
      : `${
          handoffEnabled && client.inlineConfigEnv
            ? `if [ -n "$archestra_opencode_handoff" ] && [ -z "\${${client.inlineConfigEnv}:-}" ]; then
    ${client.inlineConfigEnv}="{\\"plugin\\":[\\"file://$archestra_opencode_handoff\\"]}" command ${client.binary} "$@"
  else`
            : ""
        }
  command ${client.binary} "$@"
  ${handoffEnabled && client.inlineConfigEnv ? "fi" : ""}`
  }
  archestra_client_status=$?
  ${refreshBlock ? `${refreshFunctionName} "$@" || true` : ":"}
  return "$archestra_client_status"
}
# Terminal integrations may replace CLI functions at the first prompt, after
# .zshrc has loaded. Restore the guard before the first command. The wrapper
# still resolves the CLI through PATH, including terminal-provided shims.
if [ -n "\${ZSH_VERSION:-}" ]; then
  functions[archestra_launch_${client.binary}]="$functions[${client.binary}]"
  archestra_restore_${client.binary}_guard() {
    if [ -x "$HOME/${client.scriptRelpath}" ]; then
      functions[${client.binary}]="$functions[archestra_launch_${client.binary}]"
    fi
    add-zsh-hook -d preexec archestra_restore_${client.binary}_guard
  }
  autoload -Uz add-zsh-hook
  add-zsh-hook preexec archestra_restore_${client.binary}_guard
fi
${client.markerEnd}
${GUARD_PROFILE_EOF}
  echo "Updated $1"
}

# Install both interactive-shell rc files plus the Bash login profile that the
# user already chose (or .bash_profile when none exists). New terminals pick the
# wrapper up; this script runs in a child shell and cannot arm its parent.
archestra_install_guard_block "$HOME/.bashrc"
archestra_install_guard_block "$HOME/.zshrc"
if [ -f "$HOME/.bash_profile" ]; then
  archestra_bash_login_profile="$HOME/.bash_profile"
elif [ -f "$HOME/.bash_login" ]; then
  archestra_bash_login_profile="$HOME/.bash_login"
elif [ -f "$HOME/.profile" ]; then
  archestra_bash_login_profile="$HOME/.profile"
else
  archestra_bash_login_profile="$HOME/.bash_profile"
fi
archestra_install_guard_block "$archestra_bash_login_profile"
ok "Launch check added. It runs each time you start ${client.binary} in a new terminal."`;
}

function renderMarketplaceRefreshProfileBlock(params: {
  ctx: StartupGuardContext;
  client: StartupGuardClient;
  functionName: string;
}): string {
  const { ctx, client, functionName } = params;
  if (!ctx.skills || !client.skillsRefreshCommands) return "";
  const pluginNames = [
    ...(ctx.skills.hasSkills !== false && client.clientId === "claude-code"
      ? [ctx.skills.marketplaceName]
      : []),
    ...(ctx.skills.pluginNames ?? []),
  ];
  const nonInteractivePatterns = client.nonInteractiveArgPatterns.join("|");
  return `${functionName}() {
  [ -f "$HOME/${client.scriptRelpath}" ] || return 0
  if grep -qx ${ctx.mcp && ctx.skills.connectionPlugin ? "mcp" : "skills"} "$HOME/${client.skipRelpath}" 2>/dev/null; then return 0; fi
  for archestra_arg in "$@"; do
    case "$archestra_arg" in ${nonInteractivePatterns}) return 0 ;; esac
  done
  arch_refresh_dir="\${XDG_STATE_HOME:-$HOME/.local/state}/archestra"
  arch_refresh_stamp="$arch_refresh_dir/${client.binary}-${ctx.skills.marketplaceName}.refresh"
  arch_refresh_now=$(date +%s)
  if [ -f "$arch_refresh_stamp" ]; then
    IFS= read -r arch_refresh_last < "$arch_refresh_stamp" || arch_refresh_last=0
    case "$arch_refresh_last" in *[!0-9]*|'') arch_refresh_last=0 ;; esac
    [ "$((arch_refresh_now - arch_refresh_last))" -lt 86400 ] && return 0
  fi
  arch_refresh_marketplace=${sh(ctx.skills.marketplaceName)}
  arch_refresh_plugin_names=${sh(pluginNames.join("\n"))}
${client.skillsRefreshCommands}
  mkdir -p "$arch_refresh_dir"
  printf '%s\n' "$arch_refresh_now" > "$arch_refresh_stamp.tmp"
  mv "$arch_refresh_stamp.tmp" "$arch_refresh_stamp"
}`;
}

/**
 * The setup-script step that unshadows the client binary for THIS shell — emitted
 * BEFORE the connect steps run the client CLI. A previous connect may have
 * installed the guard's `<binary>()` wrapper into a profile that this shell has
 * already sourced; left in place, it would splash/animate every time the connect
 * steps below invoke `<binary>`. Dropping the wrapper function makes those calls
 * reach the real `<binary>`.
 *
 * It is deliberately NON-destructive: it never deletes the installed guard files
 * and never edits a shell profile. That is the whole point — the connect steps
 * between here and the install section run under `set -euo pipefail`, so if any
 * of them fails the script aborts before the install section is reached. Were
 * this step to delete the persisted guard (as an earlier version did), that
 * abort would strand the user with no startup screen at all. Leaving the on-disk
 * guard untouched means a failed connect keeps the existing guard intact, while
 * a successful connect refreshes it: {@link buildStartupGuardInstallSection}
 * overwrites the guard file and rewrites the profile block idempotently, so it
 * both de-duplicates and delivers updates on its own. Silent no-op when nothing
 * is installed yet (first-ever connect).
 */
export function buildStartupGuardUnshadowSection(
  client: StartupGuardClient,
): string {
  return `# A previous connect may have installed the ${client.binary} startup guard, whose
# \`${client.binary}()\` wrapper this shell may already have sourced — it would splash
# over the steps below. Drop it from this shell so those steps reach the real
# \`${client.binary}\`. Deliberately non-destructive: it never deletes the installed
# guard or edits a profile, so a failing step below (this script runs under
# \`set -e\`) can never strand you without a startup screen. The install section at
# the end overwrites the guard with the current version. No-op when nothing is
# installed yet.
unset -f ${client.binary} 2>/dev/null || true`;
}

// ===================================================================
// Internal helpers
// ===================================================================

/** Heredoc delimiters; must never appear on a line of the embedded bodies. */
const GUARD_FILE_EOF = "ARCHESTRA_CLAUDE_GUARD_EOF";
const GUARD_PROFILE_EOF = "ARCHESTRA_CLAUDE_GUARD_PROFILE_EOF";

/** Split a connect-wired URL into origin + the id-or-slug after the marker. */
function splitResourceUrl(
  fullUrl: string,
  marker: string,
): { origin: string; ref: string } | null {
  const idx = fullUrl.indexOf(marker);
  if (idx < 0) return null;
  const origin = fullUrl.slice(0, idx);
  const ref = fullUrl.slice(idx + marker.length).replace(/[/?#].*$/, "");
  if (!ref) return null;
  return { origin, ref };
}

/**
 * The pre-loader header: the Archestra mark with the title beside it, the way
 * Claude Code draws its own logo — but only for the default brand or one of
 * its own variants (e.g. "Archestra Staging"). White-label deployments get
 * the plain title line.
 */
function guardHeader(ctx: StartupGuardContext): string {
  if (!isDefaultBrandedAppName(ctx.appName)) {
    return `printf '%s%s%s\\n\\n' "$C_TITLE" "$APP_NAME" "$C_RESET"`;
  }
  // The exact canonical mark, colored per line: the braille art in C_LOGO with
  // the product name (C_TITLE) and tagline (C_DIM) overlaid on their rows. The
  // art lines carry no `%`, so they are safe inside the printf format string;
  // the app name is always passed as an argument, never interpolated into it.
  const lines = ARCHESTRA_MARK.unicode;
  return lines
    .map((line, i) => {
      const tail = i === lines.length - 1 ? "\\n\\n" : "\\n";
      if (i === ARCHESTRA_MARK_NAME_ROW) {
        return `printf '%s${line}%s${ARCHESTRA_MARK_GAP}%s%s%s${tail}' "$C_LOGO" "$C_RESET" "$C_TITLE" "$APP_NAME" "$C_RESET"`;
      }
      if (i === ARCHESTRA_MARK_TAGLINE_ROW) {
        return `printf '%s${line}%s${ARCHESTRA_MARK_GAP}%s${ARCHESTRA_MARK_TAGLINE}%s${tail}' "$C_LOGO" "$C_RESET" "$C_DIM" "$C_RESET"`;
      }
      return `printf '%s${line}%s${tail}' "$C_LOGO" "$C_RESET"`;
    })
    .join("\n");
}

/**
 * The remotes shown in the pre-loader, in check order: LLM proxy, MCP
 * gateway, skills marketplace. The gateway and proxy carry per-resource down
 * markers from the health response; the skills marketplace has no
 * per-resource status — it rides on endpoint reachability (same origin), and
 * a revoked share link never blocks a claude launch.
 */
function guardResources(ctx: StartupGuardContext): Array<{
  label: string;
  url: string;
  kind: "proxy" | "mcp" | "skills";
  failName: string;
  downMarker: string | null;
}> {
  const resources: Array<{
    label: string;
    url: string;
    kind: "proxy" | "mcp" | "skills";
    failName: string;
    downMarker: string | null;
  }> = [];
  if (ctx.proxy) {
    resources.push({
      label: `LLM proxy (${ctx.proxy.providerLabel})`,
      url: ctx.proxy.url,
      kind: "proxy",
      failName: `LLM proxy (${ctx.proxy.ref ?? ctx.proxy.providerLabel})`,
      downMarker: ctx.proxy.ref ? `"llm":"down"` : null,
    });
  }
  if (ctx.mcp) {
    const label = ctx.skills?.connectionPlugin
      ? "Connection plugin"
      : "MCP gateway";
    resources.push({
      label: `${label} (${ctx.mcp.serverName})`,
      url: ctx.mcp.url,
      kind: "mcp",
      failName: `${label} (${ctx.mcp.ref ?? ctx.mcp.serverName})`,
      downMarker: ctx.mcp.ref ? `"mcp":"down"` : null,
    });
  }
  // The connection-plugin mcp action removes and verifies both resources.
  // A separate skills row would give one installation two completion states.
  if (ctx.skills && !(ctx.mcp && ctx.skills.connectionPlugin)) {
    const label = `${describeMarketplaceContents(ctx.skills).label} (${ctx.skills.marketplaceName})`;
    resources.push({
      label,
      url: ctx.skills.cloneUrl,
      kind: "skills",
      failName: label,
      downMarker: null,
    });
  }
  return resources;
}

/** No connection credentials are minted; only existing local render parameters are kept. */
export function startupGuardRefreshInstall({
  ctx,
  client,
  platform,
}: {
  ctx: StartupGuardContext;
  client: StartupGuardClient;
  platform: "bash" | "windows";
}): string {
  if (!ctx.healthUrl) return "";
  const url = new URL(CONNECTION_STARTUP_GUARD_PATH, ctx.healthUrl).href;
  const context = {
    appName: ctx.appName,
    healthUrl: ctx.healthUrl,
    mcp: ctx.mcp,
    proxy: ctx.proxy,
    skills: ctx.skills,
  };
  const source =
    platform === "windows" ? "" : renderStartupGuardScript(ctx, client);
  const state = {
    clientId: client.clientId,
    platform,
    url,
    context,
    updaterHash: createHash("sha256")
      .update(STARTUP_GUARD_REFRESH)
      .digest("hex"),
    hashes:
      platform === "windows"
        ? []
        : [createHash("sha256").update(source).digest("hex")],
  };
  if (platform === "windows") {
    // Hash the exact UTF-8 BOM bytes written by the PowerShell installer.
    return `$archUpdateState = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(JSON.stringify(state)).toString("base64")}')) | ConvertFrom-Json
$archUpdateHash = [Security.Cryptography.SHA256]::Create()
try { $archUpdateState.hashes = @(([BitConverter]::ToString($archUpdateHash.ComputeHash([IO.File]::ReadAllBytes($archGuardPath)))).Replace('-', '').ToLowerInvariant()) } finally { $archUpdateHash.Dispose() }
foreach ($archUpdateFile in @(($archGuardPath + '.update.cjs'), ($archGuardPath + '.update.json'))) {
  $archUpdateTemp = $archUpdateFile + '.' + [guid]::NewGuid().ToString('n') + '.tmp'
  try {
    New-Item -ItemType File -Path $archUpdateTemp -ErrorAction Stop | Out-Null
    # Protect an empty file before writing private context. PowerShell also
    # runs on Unix, where Windows ACL APIs are unavailable.
    if ([Environment]::OSVersion.Platform -eq [PlatformID]::Win32NT) {
      $archUpdateAcl = New-Object Security.AccessControl.FileSecurity
      $archUpdateAcl.SetOwner([Security.Principal.WindowsIdentity]::GetCurrent().User)
      $archUpdateAcl.SetAccessRuleProtection($true, $false)
      $archUpdateAcl.AddAccessRule((New-Object Security.AccessControl.FileSystemAccessRule([Security.Principal.WindowsIdentity]::GetCurrent().Name, 'FullControl', 'Allow')))
      Set-Acl -LiteralPath $archUpdateTemp -AclObject $archUpdateAcl -ErrorAction Stop
    } else {
      & chmod 600 $archUpdateTemp
      if ($LASTEXITCODE -ne 0) { throw 'Could not protect startup check refresh files.' }
    }
    if ($archUpdateFile.EndsWith('.update.cjs')) {
      [IO.File]::WriteAllBytes($archUpdateTemp, [Convert]::FromBase64String('${Buffer.from(STARTUP_GUARD_REFRESH).toString("base64")}'))
    } else {
      [IO.File]::WriteAllText($archUpdateTemp, ($archUpdateState | ConvertTo-Json -Depth 32 -Compress), (New-Object Text.UTF8Encoding $false))
    }
    Move-Item -LiteralPath $archUpdateTemp -Destination $archUpdateFile -Force -ErrorAction Stop
  } finally {
    Remove-Item -LiteralPath $archUpdateTemp -Force -ErrorAction SilentlyContinue
  }
}`;
  }
  return `printf '%s' ${sh(STARTUP_GUARD_REFRESH)} > "${"$HOME"}/${client.scriptRelpath}.update.cjs"
printf '%s' ${sh(JSON.stringify(state))} > "${"$HOME"}/${client.scriptRelpath}.update.json"
chmod 600 "${"$HOME"}/${client.scriptRelpath}.update.cjs" "${"$HOME"}/${client.scriptRelpath}.update.json"`;
}
