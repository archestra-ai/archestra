// oxlint-disable no-template-curly-in-string -- these files build bash/PowerShell source as JS strings, so `${VAR}` is shell
// parameter expansion for the emitted script, not a JS template placeholder

import {
  ARCHESTRA_TOKEN_PREFIX,
  STARTUP_GUARD_INSTALL,
} from "@archestra/shared";
import { CODEX_WSL_SETUP_HINT } from "../../payloads/codex-handoff";
import { psq, sh } from "../../steps/quoting";
import type { StartupGuardClient, StartupGuardContext } from "../startup-guard";

export const CODEX_GUARD_CLIENT: StartupGuardClient = {
  clientId: "codex",
  binary: "codex",
  label: "Codex",
  promptName: "Codex",
  disableEnvVar: "ARCHESTRA_CODEX_GUARD",
  ...STARTUP_GUARD_INSTALL.codex,
  // `codex exec …` is Codex's non-interactive one-shot subcommand.
  nonInteractiveArgPatterns: ["exec"],
  utilitySubcommands: [
    "mcp",
    "plugin",
    "plugins",
    "install",
    "uninstall",
    "update",
    "upgrade",
    "doctor",
    "completion",
    "completions",
    "config",
    "login",
    "logout",
    "features",
    "help",
  ],
  mcpDisconnectCommands: `      command codex mcp remove "$MCP_SERVER_NAME" </dev/null >/dev/null 2>&1 || true`,
  skillsDisconnectCommands: `      printf '%s\n' "$PLUGIN_NAMES" | while IFS= read -r arch_plugin; do
        [ -n "$arch_plugin" ] || continue
        command codex plugin remove "$arch_plugin@$SKILLS_MARKETPLACE_NAME" </dev/null >/dev/null 2>&1 || true
      done
      command codex plugin marketplace remove "$SKILLS_MARKETPLACE_NAME" </dev/null >/dev/null 2>&1 || true`,
  skillsRefreshCommands: `  command codex plugin marketplace upgrade "$arch_refresh_marketplace" </dev/null >/dev/null 2>&1 || return 1
  printf '%s\n' "$arch_refresh_plugin_names" | while IFS= read -r arch_plugin; do
    [ -n "$arch_plugin" ] || continue
    command codex plugin remove "$arch_plugin@$arch_refresh_marketplace" </dev/null >/dev/null 2>&1 || true
    command codex plugin add "$arch_plugin@$arch_refresh_marketplace" </dev/null >/dev/null 2>&1 || exit 1
  done || return 1`,
  mcpDisconnectVerify: codexVerifyTableGone(
    "mcp_servers",
    "$MCP_SERVER_NAME",
    "codex mcp remove",
  ),
  skillsDisconnectVerify: codexVerifyTableGone(
    "marketplaces",
    "$SKILLS_MARKETPLACE_NAME",
    "codex plugin marketplace remove",
  ),
  renderProxyDisconnect: codexProxyDisconnect,
  windows: {
    mcpDisconnect: `      if ($archRealExe) { try { & $archRealExe.Source mcp remove $McpServerName 2>$null | Out-Null } catch { } }`,
    skillsDisconnect: `      if ($archRealExe) {
        foreach ($archPlugin in $PluginNames) {
          try { & $archRealExe.Source plugin remove ($archPlugin + '@' + $SkillsMarketplaceName) 2>$null | Out-Null } catch { }
        }
        try { & $archRealExe.Source plugin marketplace remove $SkillsMarketplaceName 2>$null | Out-Null } catch { }
      }`,
    skillsRefreshCommands: `  & $archRefreshReal.Source plugin marketplace upgrade $ArchRefreshMarketplace 2>$null | Out-Null
  if ($LASTEXITCODE -ne 0) { return $false }
  foreach ($archPlugin in $ArchRefreshPluginNames) {
    & $archRefreshReal.Source plugin remove ($archPlugin + '@' + $ArchRefreshMarketplace) 2>$null | Out-Null
    & $archRefreshReal.Source plugin add ($archPlugin + '@' + $ArchRefreshMarketplace) 2>$null | Out-Null
    if ($LASTEXITCODE -ne 0) { return $false }
  }`,
    mcpDisconnectVerify: codexWindowsVerifyTableGone(
      "mcp_servers",
      "$McpServerName",
      "codex mcp remove",
    ),
    skillsDisconnectVerify: codexWindowsVerifyTableGone(
      "marketplaces",
      "$SkillsMarketplaceName",
      "codex plugin marketplace remove",
    ),
    renderProxyDisconnect: codexWindowsProxyDisconnect,
    proxyDisconnectNote: (ctx) =>
      `Removed the ${ctx.appName} provider from the Codex config.toml. If Codex was signed in with an ${ctx.appName} virtual key it has been signed out — run codex login to sign back in with your own account.`,
  },
};

/** The desktop plugin owns its transport, so removing that transport removes the plugin too. */
export function codexGuardClient(connectionPlugin = false): StartupGuardClient {
  if (!connectionPlugin) return CODEX_GUARD_CLIENT;
  // `node -e` starts arguments at 1; `node -` keeps "-" at 1.
  const verify = (argumentStart: 1 | 2) => `${CODEX_WSL_SETUP_HINT}
const fs = require('node:fs');
const path = require('node:path');
const home = process.env.CODEX_HOME || path.join(process.env.USERPROFILE || process.env.HOME, '.codex');
const file = path.join(home, 'config.toml');
const [marketplace, server, ...plugins] = process.argv.slice(${argumentStart});
const refs = plugins.map(name => 'plugins\\0' + name + '@' + marketplace);
const tables = tomlTables(fs.existsSync(file) ? fs.readFileSync(file, 'utf8').split(/\\r?\\n/) : []).tables;
if (tables.some(table => refs.some(ref => table.name === ref || table.name.startsWith(ref + '\\0')) || table.name === 'marketplaces\\0' + marketplace || (server && (table.name === 'mcp_servers\\0' + server || table.name.startsWith('mcp_servers\\0' + server + '\\0'))))) process.exit(1);
`;
  // Logout runs while the plugin still supplies the URL, including both stores
  // the Windows desktop app may have used before switching to WSL.
  const logout = `      command codex mcp logout "$MCP_SERVER_NAME" </dev/null >/dev/null 2>&1 || true
      command codex -c mcp_oauth_credentials_store=file mcp logout "$MCP_SERVER_NAME" </dev/null >/dev/null 2>&1 || true`;
  const psLogout = `      if ($archRealExe) {
        try { & $archRealExe.Source mcp logout $McpServerName 2>$null | Out-Null } catch { }
        try { & $archRealExe.Source -c 'mcp_oauth_credentials_store=file' mcp logout $McpServerName 2>$null | Out-Null } catch { }
      }`;
  const verifyBash = `      if ! command -v node >/dev/null 2>&1 || ! node -e ${sh(verify(1))} "$SKILLS_MARKETPLACE_NAME" "\${MCP_SERVER_NAME:-}" $PLUGIN_NAMES; then
        printf '%s\\n' 'The connection plugin or marketplace is still configured. Retry disconnect with Node and Codex available.'
        return 1
      fi`;
  const verifyPs = `    if (-not (Get-Command node -ErrorAction SilentlyContinue)) { return $false }
    [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${Buffer.from(verify(2)).toString("base64")}')) | & node - $SkillsMarketplaceName $McpServerName @PluginNames
    if ($LASTEXITCODE -ne 0) {
      $Script:ArchDisconnectReason = 'The connection plugin or marketplace is still configured. Retry disconnect.'
      return $false
    }`;
  return {
    ...CODEX_GUARD_CLIENT,
    mcpDisconnectCommands: `${logout}\n${CODEX_GUARD_CLIENT.mcpDisconnectCommands}\n${CODEX_GUARD_CLIENT.skillsDisconnectCommands}`,
    mcpDisconnectVerify: verifyBash,
    skillsDisconnectVerify: verifyBash,
    windows: {
      ...CODEX_GUARD_CLIENT.windows,
      mcpDisconnect: `${psLogout}\n${CODEX_GUARD_CLIENT.windows.mcpDisconnect}\n${CODEX_GUARD_CLIENT.windows.skillsDisconnect}`,
      mcpDisconnectVerify: verifyPs,
      skillsDisconnectVerify: verifyPs,
    },
  };
}

/**
 * `codex exec` sends its first request without waiting for MCP servers, so a
 * run can start before the gateway's tools exist. The launch wrapper makes
 * the gateway `required` for that command alone, and only while the gateway
 * answers: an unreachable gateway must never stop a launch.
 *
 * `configLine` has to be a line of config.toml, because the override on a
 * server Codex does not have is a config error ("invalid transport"). Null
 * when the connection plugin owns the server, and for a name Codex writes as
 * a quoted key: Windows PowerShell 5.1 splits that override on its way to
 * `codex.cmd`.
 */
export function codexExecRequiredGateway(ctx: StartupGuardContext) {
  const mcp = ctx.mcp;
  if (
    !mcp ||
    ctx.skills?.connectionPlugin ||
    !/^[A-Za-z0-9_-]+$/.test(mcp.serverName)
  ) {
    return null;
  }
  return {
    configLine: `[mcp_servers.${mcp.serverName}]`,
    url: mcp.url,
    arguments: ["-c", `mcp_servers.${mcp.serverName}.required=true`],
  };
}

/**
 * The bash wrapper's two parts of {@link codexExecRequiredGateway}: `detect`
 * reads the person's arguments before the wrapper adds its own, and `apply`
 * goes right before the launch, after every helper that reads `"$@"`.
 */
export function codexExecRequiredBash(ctx: StartupGuardContext): {
  detect: string;
  apply: string;
} {
  const gateway = codexExecRequiredGateway(ctx);
  if (!gateway) return { detect: "", apply: "" };
  return {
    detect: `
  local archestra_exec_required='' archestra_exec_arg
  if [ -f "$HOME/${CODEX_GUARD_CLIENT.scriptRelpath}" ] && ! grep -qx mcp "$HOME/${CODEX_GUARD_CLIENT.skipRelpath}" 2>/dev/null; then
    for archestra_exec_arg in "$@"; do
      case "$archestra_exec_arg" in
        --) break ;;
        ${CODEX_GUARD_CLIENT.nonInteractiveArgPatterns.join("|")}) archestra_exec_required=1; break ;;
      esac
    done
  fi
  if [ -n "$archestra_exec_required" ] && { ! grep -qxF ${sh(gateway.configLine)} ${codexConfigShellPath()} 2>/dev/null || ! curl -sS -o /dev/null --connect-timeout 2 --max-time 3 ${sh(gateway.url)} 2>/dev/null; }; then
    archestra_exec_required=''
  fi`,
    apply: `
  if [ -n "$archestra_exec_required" ]; then set -- ${gateway.arguments.map(sh).join(" ")} "$@"; fi`,
  };
}

/**
 * PowerShell twin of {@link codexExecRequiredBash}: fills `$archExecRequired`,
 * which the wrapper splats before the person's arguments. Any answer from the
 * gateway counts as reachable, a `401` included.
 */
export function codexExecRequiredPowerShell(ctx: StartupGuardContext): string {
  const gateway = codexExecRequiredGateway(ctx);
  if (!gateway) return "$archExecRequired = @()";
  return `$archExecRequired = @()
    $archExecSkip = Join-Path $env:USERPROFILE ${psq(CODEX_GUARD_CLIENT.skipRelpath)}
    if ((Test-Path $archGuard) -and -not ((Test-Path $archExecSkip) -and (Select-String -Path $archExecSkip -Pattern '^mcp$' -Quiet))) {
      $archExec = $false
      foreach ($archArg in $args) {
        if ($archArg -ceq '--') { break }
        if ($archArg -cin @(${CODEX_GUARD_CLIENT.nonInteractiveArgPatterns.map(psq).join(", ")})) { $archExec = $true; break }
      }
      $archCodexConfig = Join-Path ${codexHomePs()} 'config.toml'
      if ($archExec -and (Test-Path $archCodexConfig) -and (@(Get-Content -Path $archCodexConfig) -ccontains ${psq(gateway.configLine)})) {
        $archGatewayUp = $false
        $ProgressPreference = 'SilentlyContinue'
        try { $null = Invoke-WebRequest -Uri ${psq(gateway.url)} -TimeoutSec 3 -UseBasicParsing -ErrorAction Stop; $archGatewayUp = $true }
        catch { if ($_.Exception.Response) { $archGatewayUp = $true } }
        if ($archGatewayUp) { $archExecRequired = @(${gateway.arguments.map(psq).join(", ")}) }
      }
    }`;
}

/**
 * Codex keeps its config where `CODEX_HOME` points, defaulting to `~/.codex`.
 * The vendor CLI honours that variable, so a guard that hardcoded `~/.codex`
 * would verify a different file than the one `codex mcp remove` just edited and
 * report a phantom failure.
 */
function codexConfigShellPath(): string {
  return '"${CODEX_HOME:-$HOME/.codex}/config.toml"';
}

/**
 * Prove a `[<section>.<name>]` table is gone from Codex's config, and say what
 * to run by hand when it is not.
 *
 * The removal itself is delegated to the Codex CLI, which is the right owner —
 * it deletes the parent table together with any nested `[<section>.<name>.*]`
 * sub-tables (per-tool `approval_mode` entries), which a line-based stripper
 * here would strand. What the guard must not do is *assume* the delegation
 * happened: the binary may not resolve, so reading the file back is the only
 * honest check.
 */
function codexVerifyTableGone(
  section: string,
  nameVar: string,
  manualCommand: string,
): string {
  return `      arch_cfg=${codexConfigShellPath()}
      [ -f "$arch_cfg" ] || return 0
      grep -q "^\\[${section}\\.${nameVar}\\]" "$arch_cfg" 2>/dev/null || return 0
      line_reset
      printf '%s  [${section}.%s] is still in %s — run \`${manualCommand} %s\` yourself.%s\\n' "$C_WARN" "${nameVar}" "$arch_cfg" "${nameVar}" "$C_RESET"
      return 1`;
}

/**
 * Codex proxy disconnect: remove the `# >>> archestra:<proxyName> >>>` ...
 * `# <<< archestra:<proxyName> <<<` block from `config.toml`, restore the
 * previous default provider, and sign Codex out of any Archestra virtual key.
 *
 * Both steps are necessary. Connect sets the proxy as the default provider and
 * writes the virtual key to the Codex credential store (`codex login --with-api-key`).
 * The credential applies globally. If the script only removes the provider block,
 * normal `codex` runs send the Archestra virtual key directly to api.openai.com.
 * OpenAI returns `401 Incorrect API key provided: arch_...`. This breaks Codex
 * and leaks the virtual key.
 *
 * `codex logout` deletes the entire credential file. It is safe only when the
 * file contains an Archestra credential. The guard checks for the `arch_` prefix
 * without reading secret values. It leaves ChatGPT sessions (`auth_mode`) intact.
 */
function codexProxyDisconnect(ctx: StartupGuardContext): string {
  const marker = `archestra:${ctx.proxy?.proxyName ?? ""}`;
  const selectedProvider = `model_provider = "${ctx.proxy?.proxyName ?? ""}"`;
  return `disconnect_proxy() {
  CONFIG=${codexConfigShellPath()}
  DIRECT_HELPER="$HOME/${CODEX_GUARD_CLIENT.scriptRelpath}.handoff.cjs"
  if [ -f "$DIRECT_HELPER" ]; then
    command -v node >/dev/null 2>&1 && node "$DIRECT_HELPER" --remove-direct || return 1
  elif [ -f "$CONFIG" ] && grep -q 'archestra:codex-direct:root' "$CONFIG"; then
    return 1
  fi
  if [ -f "$CONFIG" ]; then
    PREVIOUS_PROVIDER=''
    if [ -f "$CONFIG.archestra-backup" ]; then
      PREVIOUS_PROVIDER=$(awk '
        /^\\[/ {exit}
        /^[[:space:]]*model_provider[[:space:]]*=/ {print; exit}
      ' "$CONFIG.archestra-backup")
    fi
    # Keep a table that Codex itself added inside the block.
    awk -v start=${sh(`# >>> ${marker} >>>`)} -v end=${sh(`# <<< ${marker} <<<`)} -v own=${sh(`[model_providers.${ctx.proxy?.proxyName ?? ""}]`)} -v own_headers=${sh(`[model_providers.${ctx.proxy?.proxyName ?? ""}.http_headers]`)} -v selected=${sh(selectedProvider)} -v previous="$PREVIOUS_PROVIDER" '
      $0 == start {skip=1; next}
      $0 == end {skip=0; next}
      skip && /^\\[/ && $0 != own && $0 != own_headers {skip=0}
      !skip {
        if ($0 ~ /^\\[/) in_table=1
        if (!in_table && $0 == selected) {
          if (previous != "" && previous != selected) print previous
          next
        }
        print
      }
    ' "$CONFIG" > "$CONFIG.archestra-tmp" 2>/dev/null && mv "$CONFIG.archestra-tmp" "$CONFIG"
  fi
  codex_logout_if_ours
}

# Sign out ONLY when Codex is holding an ${ctx.appName} key. A user-owned
# key (sk-…) or a ChatGPT session is left untouched: logout would delete it.
codex_logout_if_ours() {
  AUTH=${'"${CODEX_HOME:-$HOME/.codex}/auth.json"'}
  [ -f "$AUTH" ] || return 0
  grep -q '"auth_mode"[[:space:]]*:[[:space:]]*"chatgpt"' "$AUTH" 2>/dev/null && return 0
  grep -q '"OPENAI_API_KEY"[[:space:]]*:[[:space:]]*"${ARCHESTRA_TOKEN_PREFIX}' "$AUTH" 2>/dev/null || return 0
  command codex logout </dev/null >/dev/null 2>&1 || true
  ARCH_LOGGED_OUT=1
}

proxy_disconnect_notes() {
  line_reset
  printf '%s  Removed the ${ctx.appName} provider from $CONFIG.%s\\n' "$C_DIM" "$C_RESET"
  if [ "\${ARCH_LOGGED_OUT:-0}" = "1" ]; then
    printf '%s  Signed Codex out of the ${ctx.appName} virtual key — run \`codex login\` to sign back in with your own account.%s\\n' "$C_DIM" "$C_RESET"
  fi
  return 0
}`;
}

/**
 * Codex's proxy disconnect on Windows: strip the `# >>> archestra:<proxyName> >>>`
 * … `# <<< archestra:<proxyName> <<<` block connect appended to
 * ~/.codex/config.toml — the exact reverse of the block the Windows connect
 * script writes. Pure PowerShell, mirroring the connect script's own strip loop.
 */
/** PowerShell twin of {@link codexConfigShellPath}. */
function codexHomePs(): string {
  return "$(if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' })";
}

/** PowerShell twin of {@link codexVerifyTableGone}. */
function codexWindowsVerifyTableGone(
  section: string,
  nameVar: string,
  manualCommand: string,
): string {
  return `    $archCfg = Join-Path ${codexHomePs()} 'config.toml'
    if (Test-Path $archCfg) {
      $archHeader = '[${section}.' + ${nameVar} + ']'
      if (@(Get-Content -Path $archCfg) -contains $archHeader) {
        $Script:ArchDisconnectReason = $archHeader + ' is still in ' + $archCfg + ' — run \`${manualCommand} ' + ${nameVar} + '\` yourself.'
        return $false
      }
    }`;
}

function codexWindowsProxyDisconnect(ctx: StartupGuardContext): string {
  const marker = `archestra:${ctx.proxy?.proxyName ?? ""}`;
  const selectedProvider = `model_provider = "${ctx.proxy?.proxyName ?? ""}"`;
  return `function Disconnect-ArchProxy {
  $path = Join-Path ${codexHomePs()} 'config.toml'
  $directHelper = $GuardPath + '.handoff.cjs'
  if (Test-Path $directHelper) {
    if (-not (Get-Command node -ErrorAction SilentlyContinue)) { throw 'Could not restore Codex direct tool settings.' }
    & node $directHelper --remove-direct
    if ($LASTEXITCODE -ne 0) { throw 'Could not restore Codex direct tool settings.' }
  } elseif ((Test-Path $path) -and (Select-String -Path $path -Pattern 'archestra:codex-direct:root' -Quiet)) {
    throw 'Codex direct tool settings remain without their restore helper.'
  }
  if (Test-Path $path) {
    $start = ${psq(`# >>> ${marker} >>>`)}
    $end = ${psq(`# <<< ${marker} <<<`)}
    $selected = ${psq(selectedProvider)}
    $previous = ''
    $backup = $path + '.archestra-backup'
    if (Test-Path $backup) {
      foreach ($original in (Get-Content -Path $backup)) {
        if ($original -match '^\\[') { break }
        if ($original -match '^\\s*model_provider\\s*=') { $previous = $original; break }
      }
    }
    $own = @(${psq(`[model_providers.${ctx.proxy?.proxyName ?? ""}]`)}, ${psq(`[model_providers.${ctx.proxy?.proxyName ?? ""}.http_headers]`)})
    $kept = New-Object System.Collections.Generic.List[string]
    $skip = $false
    $inTable = $false
    foreach ($ln in (Get-Content -Path $path)) {
      if ($ln -eq $start) { $skip = $true; continue }
      if ($ln -eq $end) { $skip = $false; continue }
      # Keep a table that Codex itself added inside the block.
      if ($skip -and $ln -match '^\\[' -and $own -notcontains $ln) { $skip = $false }
      if ($skip) { continue }
      if ($ln -match '^\\[') { $inTable = $true }
      if (-not $inTable -and $ln -eq $selected) {
        if ($previous -and $previous -ne $selected) { $kept.Add($previous) }
        continue
      }
      $kept.Add($ln)
    }
    Set-Content -Path $path -Value $kept -Encoding utf8
  }
  Invoke-ArchCodexLogoutIfOurs
}

# Sign out ONLY when Codex is holding an ${ctx.appName} key. A user-owned key
# (sk-…) or a ChatGPT session is left untouched: \`codex logout\` deletes the
# whole credential file, so running it unconditionally would destroy an account
# login the user established themselves.
function Invoke-ArchCodexLogoutIfOurs {
  $Script:ArchLoggedOut = $false
  $authPath = Join-Path ${codexHomePs()} 'auth.json'
  if (-not (Test-Path $authPath)) { return }
  $raw = ''
  try { $raw = Get-Content -Path $authPath -Raw } catch { return }
  if ($raw -match '"auth_mode"\\s*:\\s*"chatgpt"') { return }
  if ($raw -notmatch '"OPENAI_API_KEY"\\s*:\\s*"${ARCHESTRA_TOKEN_PREFIX}') { return }
  $exe = Get-ArchRealExe
  if (-not $exe) { return }
  try { & $exe.Source logout 2>$null | Out-Null } catch { return }
  $Script:ArchLoggedOut = $true
}`;
}
