import {
  CODEX_CLIENT_ID,
  EXTERNAL_AGENT_ID_HEADER,
  REQUIRED_OPENAPPA_TOOL_SHORT_NAMES,
  TOOL_ASK_USER_SHORT_NAME,
  VIRTUAL_KEY_HEADER,
} from "@archestra/shared";
import { STARTUP_GUARD_INSTALL } from "@archestra/shared/consts";
import { codexGuardClient } from "../guard/clients/codex";
import { CODEX_WSL_SETUP_HINT } from "../payloads/codex-handoff";
import { starterPrompt } from "../steps/ending";
import { describeMarketplaceContents } from "../steps/marketplace-copy";
import { legacyServerNames } from "../steps/mcp";
import { psq, sh } from "../steps/quoting";
import {
  withStartupGuardBash,
  withStartupGuardPowerShell,
} from "../steps/startup-guard";
import type {
  AgentEnding,
  SetupScriptContext,
  SetupScriptMcpSection,
  SetupScriptProxySection,
  ShellAgentSetup,
} from "../types";

// Codex setup. Shared helpers first, then the bash and PowerShell section lists
// side by side, then the ending and the agent module the dispatcher in
// ../index.ts uses.

/**
 * TOML basic-string quoting for a header name/value in ~/.codex/config.toml.
 * The inputs here (attribution header names and `arch_`-prefixed key values)
 * never contain control characters or newlines, so escaping the two basic-string
 * specials — backslash and double-quote — is sufficient and correct.
 */
function tomlBasicString(value: string): string {
  return `"${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;
}

/**
 * Header Codex 0.162.1 writes for `codex mcp add`. A name of letters, digits,
 * `_`, and `-` stays a bare key (`[mcp_servers.my-gateway]`). Anything else it
 * accepts (`.`, `:`, `@`, `/`) is a basic string (`[mcp_servers."gw.with.dots"]`).
 * `mcp add` inserts that table among existing `mcp_servers` entries, not at
 * the end of the file.
 */
function codexMcpServerHeader(serverName: string): string {
  const bare = /^[A-Za-z0-9_-]+$/.test(serverName);
  return `[mcp_servers.${bare ? serverName : tomlBasicString(serverName)}]`;
}

/**
 * Attribution headers Codex sends on every proxied request, emitted as a
 * `[model_providers.<name>.http_headers]` TOML table (Codex's equivalent of
 * Claude Code's ANTHROPIC_CUSTOM_HEADERS), one `"Name" = "Value"` per line:
 *  - X-Archestra-Agent-Id attributes the request to the Codex CLI client.
 *  - X-Archestra-Virtual-Key (passthrough) attributes it to the user; in
 *    virtual-key mode the injected key already carries that attribution.
 */
function codexAttributionHeaderLines(proxy: SetupScriptProxySection): string {
  const lines = [
    `${tomlBasicString(EXTERNAL_AGENT_ID_HEADER)} = ${tomlBasicString(CODEX_CLIENT_ID)}`,
  ];
  if (proxy.passthroughVirtualKey) {
    lines.push(
      `${tomlBasicString(VIRTUAL_KEY_HEADER)} = ${tomlBasicString(proxy.passthroughVirtualKey)}`,
    );
  }
  return lines.join("\n");
}

/** Printed once the guardrail helpers are approved; the plan prints it too. */
export const CODEX_HELPER_APPROVALS_NOTICE =
  "Codex can call the guardrail helpers without asking each time. Required human reviews still apply.";

/**
 * Codex asks before each call of an MCP tool that config.toml does not
 * approve, and one call that needs a person's approval runs the guardrail
 * helpers several times. Connect approves these helpers, as it does for Claude
 * Code; other gateway tools keep Codex's question. The tables sit under the
 * gateway's own entry, the way Codex's "Always allow" writes them, so
 * `codex mcp remove` drops them with it and a rerun writes them once.
 *
 * `required = true` is inserted into that same server table, immediately
 * after the header `codex mcp add` wrote. Appending it would land in whatever
 * table is still open at the end of the file. Codex 0.99 and newer then wait
 * before `codex exec`'s first request, and that command stops if the gateway
 * cannot connect. Older Codex ignores the key.
 *
 * @public — asserted by the setup script unit tests, which knip --production ignores.
 */
export function codexHelperApprovalTables(
  mcp: SetupScriptMcpSection,
  pluginRef?: string,
): string {
  const scope = pluginRef ? `plugins.${tomlBasicString(pluginRef)}.` : "";
  return [...REQUIRED_OPENAPPA_TOOL_SHORT_NAMES, TOOL_ASK_USER_SHORT_NAME]
    .map(
      (name) =>
        `[${scope}mcp_servers.${tomlBasicString(mcp.serverName)}.tools.${tomlBasicString(`${mcp.toolPrefix}${name}`)}]\napproval_mode = "approve"`,
    )
    .join("\n\n");
}

/** Remove only the skills package recorded by the earlier ChatGPT installer. */
function legacyConnectionPluginCleanup(ctx: SetupScriptContext): string {
  return `${CODEX_WSL_SETUP_HINT}
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const { execFileSync } = require('node:child_process');
const guard = path.join(os.homedir(), '.archestra', ${JSON.stringify(ctx.platform === "windows" ? "codex-startup-guard.ps1.update.json" : "codex-startup-guard.sh.update.json")});
if (fs.existsSync(guard)) {
  const state = JSON.parse(fs.readFileSync(guard, 'utf8'));
  const old = state.context?.skills;
  if (state.clientId === 'codex' && state.context?.appName === ${JSON.stringify(ctx.appName)} && state.context?.mcp?.url === ${JSON.stringify(ctx.mcp?.url)} && old && !old.connectionPlugin && old.marketplaceName !== ${JSON.stringify(ctx.skills?.marketplaceName)} && old.pluginNames?.length === 1 && old.pluginNames[0] === old.marketplaceName) {
    const executable = process.argv[process.argv[1] === '-' ? 2 : 1];
    const shim = /\\.cmd$/i.test(executable);
    const args = shim ? [path.join(path.dirname(executable), 'node_modules', '@openai', 'codex', 'bin', 'codex.js')] : [];
    const command = shim ? process.execPath : executable;
    const home = process.env.CODEX_HOME || path.join(os.homedir(), '.codex');
    const tables = tomlTables(fs.readFileSync(path.join(home, 'config.toml'), 'utf8').split(/\\r?\\n/)).tables;
    const has = (section, key) => tables.some(table => table.name === section + '\\0' + key || table.name.startsWith(section + '\\0' + key + '\\0'));
    if (has('plugins', old.marketplaceName + '@' + old.marketplaceName)) execFileSync(command, [...args, 'plugin', 'remove', old.marketplaceName + '@' + old.marketplaceName], { stdio: 'ignore' });
    if (has('marketplaces', old.marketplaceName)) execFileSync(command, [...args, 'plugin', 'marketplace', 'remove', old.marketplaceName], { stdio: 'ignore' });
  }
}`;
}

function codexBashSections(ctx: SetupScriptContext): string[] {
  const sections: string[] = [];
  if (ctx.clientId === "chatgpt" && ctx.skills) {
    sections.push(`if ! cli codex plugin add --help >/dev/null 2>&1; then
  err "Update the Codex CLI before installing ChatGPT plugins. No client configuration was changed."
  exit 112
fi`);
  }

  if (ctx.mcp || ctx.proxy || ctx.skills) {
    // Codex owns config.toml wherever CODEX_HOME points (default ~/.codex),
    // and every action below edits that file — the mcp/skills registrations
    // through the codex CLI just as much as the provider block this script
    // appends itself. The one-time backup must therefore be taken before the
    // FIRST of them, or "pristine pre-Archestra config" would already contain
    // the gateway the CLI registered a moment earlier.
    sections.push(`CONFIG="\${CODEX_HOME:-$HOME/.codex}/config.toml"
if [ -f "$CONFIG" ] && [ ! -f "$CONFIG.archestra-backup" ]; then
  cp "$CONFIG" "$CONFIG.archestra-backup"
fi`);
  }

  if (ctx.mcp && ctx.skills?.connectionPlugin) {
    sections.push(`cli codex mcp remove ${sh(ctx.mcp.serverName)} >/dev/null 2>&1 || true
${legacyServerNames(ctx.mcp)
  .map((name) => `cli codex mcp remove ${sh(name)} >/dev/null 2>&1 || true`)
  .join("\n")}`);
  } else if (ctx.mcp) {
    const stale = legacyServerNames(ctx.mcp)
      .map((name) => `cli codex mcp remove ${sh(name)} >/dev/null 2>&1 || true`)
      .join("\n");
    // `mcp add` starts OAuth immediately in current Codex builds. ChatGPT
    // registers the documented TOML entry instead, leaving one sign-in to the
    // installer ending, whose Windows helper selects the WSL-readable store.
    const register =
      ctx.clientId === "chatgpt"
        ? `umask 077
cat >> "$CONFIG" <<'ARCHESTRA_MCP'

${codexMcpServerHeader(ctx.mcp.serverName)}
url = ${JSON.stringify(ctx.mcp.url)}
ARCHESTRA_MCP
if ! cli codex mcp list --json >/dev/null; then
  err "Could not validate the gateway configuration. Restore this setup attempt before retrying."
  exit 1
fi`
        : `cli codex mcp add ${sh(ctx.mcp.serverName)} --url ${sh(ctx.mcp.url)}`;
    sections.push(`say ${sh(`Adding ${ctx.appName} tools as "${ctx.mcp.serverName}"`)}
cli codex mcp remove ${sh(ctx.mcp.serverName)} >/dev/null 2>&1 || true${stale ? `\n${stale}` : ""}
${register}
umask 077
arch_header=${sh(codexMcpServerHeader(ctx.mcp.serverName))}
awk -v header="$arch_header" '
  $0 == header { found++; print; if (found == 1) pending=1; next }
  pending && $0 == "required = true" { pending=0 }
  pending { print "required = true"; pending=0 }
  { print }
  END { if (pending) print "required = true"; if (found != 1) exit 1 }
' "$CONFIG" > "$CONFIG.archestra-required" || {
  rm -f "$CONFIG.archestra-required"
  err "Could not mark the gateway required. Codex did not write the expected gateway entry."
  exit 1
}
mv -f "$CONFIG.archestra-required" "$CONFIG"
cat >> "$CONFIG" <<'ARCHESTRA_TOML'

${codexHelperApprovalTables(ctx.mcp)}
ARCHESTRA_TOML
ok ${sh(CODEX_HELPER_APPROVALS_NOTICE)}`);
  }

  if (ctx.proxy) {
    const marker = `archestra:${ctx.proxy.proxyName}`;
    const block = `# >>> ${marker} >>>
[model_providers.${ctx.proxy.proxyName}]
name = "${ctx.proxy.proxyName}"
base_url = "${ctx.proxy.url}"
wire_api = "responses"
requires_openai_auth = true

[model_providers.${ctx.proxy.proxyName}.http_headers]
${codexAttributionHeaderLines(ctx.proxy)}
# <<< ${marker} <<<`;

    sections.push(`say ${sh(`Adding the "${ctx.proxy.proxyName}" provider to Codex's config.toml`)}
CONFIG="\${CODEX_HOME:-$HOME/.codex}/config.toml"
mkdir -p "$(dirname "$CONFIG")"
umask 077
if [ -f "$CONFIG" ]; then
  # Drop the previous managed block and any top-level provider selection.
  # Keep a table that Codex itself added inside the block.
  awk -v start=${sh(`# >>> ${marker} >>>`)} -v end=${sh(`# <<< ${marker} <<<`)} -v own=${sh(`[model_providers.${ctx.proxy.proxyName}]`)} -v own_headers=${sh(`[model_providers.${ctx.proxy.proxyName}.http_headers]`)} '
    $0 == start {skip=1; next}
    $0 == end {skip=0; next}
    skip && /^\\[/ && $0 != own && $0 != own_headers {skip=0}
    !skip {
      if ($0 ~ /^\\[/) in_table=1
      if (!in_table && $0 ~ /^[[:space:]]*model_provider[[:space:]]*=/) next
      print
    }
  ' "$CONFIG" > "$CONFIG.archestra-tmp"
else
  : > "$CONFIG.archestra-tmp"
fi
printf 'model_provider = "%s"\n' ${sh(ctx.proxy.proxyName)} > "$CONFIG.archestra-next"
cat "$CONFIG.archestra-tmp" >> "$CONFIG.archestra-next"
cat >> "$CONFIG.archestra-next" <<'ARCHESTRA_TOML'
${block}
ARCHESTRA_TOML
mv -f "$CONFIG.archestra-next" "$CONFIG"
rm "$CONFIG.archestra-tmp"
echo "Updated $CONFIG"${
      ctx.proxy.virtualKey
        ? `

say ${sh("Signing Codex in with your virtual key")}
ARCHESTRA_VIRTUAL_KEY=${sh(ctx.proxy.virtualKey)}
printf '%s' "$ARCHESTRA_VIRTUAL_KEY" | codex login --with-api-key`
        : `
echo "Codex uses your existing ChatGPT or OpenAI API-key login."`
    }`);
  }

  if (ctx.skills) {
    const installs = (ctx.skills.pluginNames ?? []).map((pluginName) => {
      const ref = `${pluginName}@${ctx.skills?.marketplaceName}`;
      return `${ctx.skills?.connectionPlugin ? `cli codex plugin remove ${sh(ref)} >/dev/null 2>&1 || true\n` : ""}if ! cli codex plugin add ${sh(ref)}; then
  ${
    ctx.clientId === "chatgpt"
      ? `err ${sh(`Plugin installation failed. Retry setup after resolving the CLI error.`)}
  exit 1`
      : `warn ${sh(`Could not deliver plugin — run 'codex plugin add ${ref}'.`)}`
  }
fi`;
    });
    // Each setup gets a new clone URL, and Codex refuses to add a marketplace
    // name again from a different source. Remove the earlier registration
    // first; plugins installed from it stay installed.
    sections.push(`say ${sh(`Registering the "${ctx.skills.marketplaceName}" marketplace`)}
cli codex plugin marketplace remove ${sh(ctx.skills.marketplaceName)} >/dev/null 2>&1 || true
if ! cli_redacted codex plugin marketplace add ${sh(ctx.skills.cloneUrl)}; then
  err "Marketplace registration failed. Review the Git error above. Registration has not been verified. Run /plugins to inspect existing registrations, then retry setup after resolving the error."
  exit 1
fi
${installs.join("\n")}`);
  }

  if (ctx.mcp && ctx.skills?.connectionPlugin) {
    sections.push(`cat >> "$CONFIG" <<'ARCHESTRA_PLUGIN_APPROVALS'

${codexHelperApprovalTables(ctx.mcp, `${ctx.skills.marketplaceName}@${ctx.skills.marketplaceName}`)}
ARCHESTRA_PLUGIN_APPROVALS
if ! cli codex mcp get ${sh(ctx.mcp.serverName)} --json >/dev/null; then
  err "The installed plugin did not expose the gateway. Update Codex and retry setup."
  exit 1
fi
node -e ${sh(legacyConnectionPluginCleanup(ctx))} "$(command -v codex)"`);
  }
  return withStartupGuardBash(
    ctx,
    codexGuardClient(ctx.skills?.connectionPlugin),
    sections,
  );
}

function codexPowerShellSections(ctx: SetupScriptContext): string[] {
  const sections: string[] = [];
  if (ctx.clientId === "chatgpt" && ctx.skills) {
    sections.push(`codex plugin add --help *> $null
if ($LASTEXITCODE -ne 0) { throw 'Update the Codex CLI before installing ChatGPT plugins. No client configuration was changed.' }`);
  }

  if (ctx.mcp || ctx.proxy || ctx.skills) {
    // Codex owns config.toml wherever CODEX_HOME points (default ~/.codex),
    // and every action below edits that file — the mcp/skills registrations
    // through the codex CLI just as much as the provider block this script
    // appends itself. The one-time backup must therefore be taken before the
    // FIRST of them, or "pristine pre-Archestra config" would already contain
    // the gateway the CLI registered a moment earlier.
    sections.push(`$arch_config = Join-Path $(if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }) 'config.toml'
if ((Test-Path $arch_config) -and -not (Test-Path ($arch_config + '.archestra-backup'))) {
  Copy-Item -Path $arch_config -Destination ($arch_config + '.archestra-backup')
}`);
  }

  if (ctx.mcp && ctx.skills?.connectionPlugin) {
    sections.push(`try { codex mcp remove ${psq(ctx.mcp.serverName)} 2>$null | Out-Null } catch { }
${legacyServerNames(ctx.mcp)
  .map(
    (name) =>
      `try { codex mcp remove ${psq(name)} 2>$null | Out-Null } catch { }`,
  )
  .join("\n")}`);
  } else if (ctx.mcp) {
    const stale = legacyServerNames(ctx.mcp)
      .map(
        (name) =>
          `try { codex mcp remove ${psq(name)} 2>$null | Out-Null } catch { }`,
      )
      .join("\n");
    const register =
      ctx.clientId === "chatgpt"
        ? `Add-Content -Path $arch_config -Encoding utf8 -Value @'

${codexMcpServerHeader(ctx.mcp.serverName)}
url = ${JSON.stringify(ctx.mcp.url)}
'@
codex mcp list --json > $null
if ($LASTEXITCODE -ne 0) { throw 'Could not validate the gateway configuration. Restore this setup attempt before retrying.' }`
        : `codex mcp add ${psq(ctx.mcp.serverName)} --url ${psq(ctx.mcp.url)}
if ($LASTEXITCODE -ne 0) { throw 'Could not register the MCP gateway. Fix the error above and re-run setup.' }`;
    sections.push(`Say ${psq(`Adding ${ctx.appName} tools as "${ctx.mcp.serverName}"`)}
try { codex mcp remove ${psq(ctx.mcp.serverName)} 2>$null | Out-Null } catch { }${stale ? `\n${stale}` : ""}
${register}
$arch_header = ${psq(codexMcpServerHeader(ctx.mcp.serverName))}
$arch_lines = @(Get-Content -Path $arch_config)
$arch_found = 0
$arch_next = New-Object System.Collections.Generic.List[string]
$arch_insert = $false
foreach ($arch_line in $arch_lines) {
  if ($arch_insert) {
    if ($arch_line -ne 'required = true') { $arch_next.Add('required = true') }
    $arch_insert = $false
  }
  $arch_next.Add($arch_line)
  if ($arch_line -ceq $arch_header) {
    $arch_found++
    if ($arch_found -eq 1) { $arch_insert = $true }
  }
}
if ($arch_insert) { $arch_next.Add('required = true') }
if ($arch_found -ne 1) { throw 'Could not mark the gateway required. Codex did not write the expected gateway entry.' }
Set-Content -Path $arch_config -Encoding utf8 -Value $arch_next
Add-Content -Path $arch_config -Encoding utf8 -Value @'

${codexHelperApprovalTables(ctx.mcp)}
'@
Ok ${psq(CODEX_HELPER_APPROVALS_NOTICE)}`);
  }

  if (ctx.proxy) {
    const marker = `archestra:${ctx.proxy.proxyName}`;
    const block = `# >>> ${marker} >>>
[model_providers.${ctx.proxy.proxyName}]
name = "${ctx.proxy.proxyName}"
base_url = "${ctx.proxy.url}"
wire_api = "responses"
requires_openai_auth = true

[model_providers.${ctx.proxy.proxyName}.http_headers]
${codexAttributionHeaderLines(ctx.proxy)}
# <<< ${marker} <<<`;

    sections.push(`Say ${psq(`Adding the "${ctx.proxy.proxyName}" provider to Codex's config.toml`)}
$arch_config = Join-Path $(if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' }) 'config.toml'
New-Item -ItemType Directory -Force -Path (Split-Path -Parent $arch_config) | Out-Null
$arch_keep = New-Object System.Collections.Generic.List[string]
if (Test-Path $arch_config) {
  # Drop any previous archestra-managed block for this provider (idempotent).
  $arch_start = ${psq(`# >>> ${marker} >>>`)}
  $arch_end = ${psq(`# <<< ${marker} <<<`)}
  $arch_own = @(${psq(`[model_providers.${ctx.proxy.proxyName}]`)}, ${psq(`[model_providers.${ctx.proxy.proxyName}.http_headers]`)})
  $arch_skip = $false
  $arch_in_table = $false
  foreach ($arch_line in (Get-Content -Path $arch_config)) {
    if ($arch_line -eq $arch_start) { $arch_skip = $true; continue }
    if ($arch_line -eq $arch_end) { $arch_skip = $false; continue }
    # Keep a table that Codex itself added inside the block.
    if ($arch_skip -and $arch_line -match '^\\[' -and $arch_own -notcontains $arch_line) { $arch_skip = $false }
    if ($arch_skip) { continue }
    if ($arch_line -match '^\\[') { $arch_in_table = $true }
    if (-not $arch_in_table -and $arch_line -match '^\\s*model_provider\\s*=') { continue }
    $arch_keep.Add($arch_line)
  }
}
$arch_next = $arch_config + '.archestra-next'
Set-Content -Path $arch_next -Encoding utf8 -Value ${psq(`model_provider = "${ctx.proxy.proxyName}"`)}
if ($arch_keep.Count -gt 0) { Add-Content -Path $arch_next -Encoding utf8 -Value $arch_keep }
Add-Content -Path $arch_next -Encoding utf8 -Value @'
${block}
'@
Move-Item -Force -Path $arch_next -Destination $arch_config
Write-Host ('Updated ' + $arch_config)${
      ctx.proxy.virtualKey
        ? `

Say ${psq("Signing Codex in with your virtual key")}
$ArchVirtualKey = ${psq(ctx.proxy.virtualKey)}
$ArchVirtualKey | codex login --with-api-key`
        : `
Write-Host 'Codex uses your existing ChatGPT or OpenAI API-key login.'`
    }`);
  }

  if (ctx.skills) {
    const pluginInstalls = (ctx.skills.pluginNames ?? [])
      .map((pluginName) => {
        const ref = `${pluginName}@${ctx.skills?.marketplaceName}`;
        return `${ctx.skills?.connectionPlugin ? `try { codex plugin remove ${psq(ref)} 2>$null | Out-Null } catch { }\n` : ""}codex plugin add ${psq(ref)}
if ($LASTEXITCODE -ne 0) { ${ctx.clientId === "chatgpt" ? `throw 'Plugin installation failed. Retry setup after resolving the CLI error.'` : `Warn ${psq(`Could not deliver plugin — run 'codex plugin add ${ref}'.`)}`} }`;
      })
      .join("\n");
    // Remove the earlier registration first, as in the bash script.
    sections.push(`Say ${psq(`Registering the "${ctx.skills.marketplaceName}" marketplace`)}
try { codex plugin marketplace remove ${psq(ctx.skills.marketplaceName)} 2>$null | Out-Null } catch { }
Invoke-ArchRedacted { codex plugin marketplace add ${psq(ctx.skills.cloneUrl)} }
if ($LASTEXITCODE -ne 0) { throw 'Marketplace registration failed. Review the Git error above. Registration has not been verified. Run /plugins to inspect existing registrations, then retry setup after resolving the error.' }
${pluginInstalls}`);
  }

  if (ctx.mcp && ctx.skills?.connectionPlugin) {
    sections.push(`Add-Content -Path $arch_config -Encoding utf8 -Value @'

${codexHelperApprovalTables(ctx.mcp, `${ctx.skills.marketplaceName}@${ctx.skills.marketplaceName}`)}
'@
codex mcp get ${psq(ctx.mcp.serverName)} --json > $null
if ($LASTEXITCODE -ne 0) { throw 'The installed plugin did not expose the gateway. Update Codex and retry setup.' }
$arch_legacy_cleanup = @'
${legacyConnectionPluginCleanup(ctx)}
'@
$arch_legacy_cleanup | & node - (Get-Command codex -CommandType Application -ErrorAction Stop).Source
if ($LASTEXITCODE -ne 0) { throw 'Could not replace the previous installer-owned skills plugin. Review the connection and retry setup.' }`);
  }
  return withStartupGuardPowerShell(
    ctx,
    codexGuardClient(ctx.skills?.connectionPlugin),
    sections,
  );
}

function codexEnding(ctx: SetupScriptContext): AgentEnding {
  const notes: string[] = [];
  if (ctx.skills && describeMarketplaceContents(ctx.skills).hasSkills) {
    notes.push(
      'In Codex, run /plugins and choose "Install Plugin" to add the shared skills.',
    );
  }
  if (ctx.skills?.pluginNames?.length) {
    notes.push(
      "In Codex, run /hooks and approve each new hook before it runs.",
    );
  }
  return {
    parts:
      ctx.mcp || ctx.proxy || ctx.skills
        ? [{ name: "Launch check", detail: "Runs each time you start codex" }]
        : [],
    signIn: ctx.mcp
      ? {
          // On Windows the setup's helper runs codex mcp login. While the
          // ChatGPT desktop app runs Codex in WSL, it saves the sign-in where
          // Codex in WSL can read it.
          command:
            ctx.platform === "windows"
              ? [
                  "node",
                  `~/${STARTUP_GUARD_INSTALL.codex.psScriptRelpath}.handoff.cjs`,
                  "--sign-in",
                  ctx.mcp.serverName,
                ]
              : ["codex", "mcp", "login", ctx.mcp.serverName],
          howTo:
            ctx.platform === "windows"
              ? `Run node "$HOME\\${STARTUP_GUARD_INSTALL.codex.psScriptRelpath.replaceAll("/", "\\")}.handoff.cjs" --sign-in ${ctx.mcp.serverName} and finish the sign-in in your browser.`
              : `Run codex mcp login ${ctx.mcp.serverName} and finish the sign-in in your browser.`,
        }
      : null,
    launch: ["codex", starterPrompt(ctx)],
    notes,
  };
}

export const codexSetup: ShellAgentSetup = {
  label: "Codex",
  binary: "codex",
  bash: { sections: codexBashSections },
  powerShell: {
    sections: codexPowerShellSections,
  },
  ending: codexEnding,
};
