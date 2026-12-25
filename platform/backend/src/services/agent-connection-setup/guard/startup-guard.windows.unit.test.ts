import { execFile, spawnSync } from "node:child_process";
import {
  chmod,
  mkdir,
  mkdtemp,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { createServer as createHttpServer } from "node:http";
import { createServer, type Server } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import {
  CLAUDE_CODE_PROXY_ENV_KEYS,
  STARTUP_GUARD_FORMAT_VERSION,
  STARTUP_GUARD_INSTALL,
} from "@archestra/shared/consts";
import { afterEach, describe, expect, test } from "vitest";
import { renderTerminalScreen } from "@/test/terminal-screen";
import {
  CLAUDE_CODE_GUARD_CLIENT,
  CODEX_GUARD_CLIENT,
  COPILOT_GUARD_CLIENT,
  OPENCODE_GUARD_CLIENT,
} from "./clients";
import type { StartupGuardClient, StartupGuardContext } from "./startup-guard";
import {
  buildWindowsStartupGuardInstallSection,
  buildWindowsStartupGuardUnshadowSection,
  renderStartupGuardPowerShell,
} from "./startup-guard.windows";

const {
  psScriptRelpath: CLAUDE_CODE_GUARD_PS_SCRIPT_RELPATH,
  skipRelpath: CLAUDE_CODE_GUARD_SKIP_RELPATH,
  markerStart: CLAUDE_CODE_GUARD_MARKER_START,
  markerEnd: CLAUDE_CODE_GUARD_MARKER_END,
} = STARTUP_GUARD_INSTALL["claude-code"];

/**
 * Structure pins for the PowerShell guard. No PowerShell runtime exists in CI,
 * so unlike the bash suite there is no syntax/behavioral pass — the contract
 * is pinned on the rendered text, mirroring the bash assertions.
 */

const CTX: StartupGuardContext = {
  appName: "Archestra",
  healthUrl:
    "https://archestra.example.com/v1/health?mcp=prod-gateway&llm=profile-123",
  proxy: {
    provider: "anthropic",
    providerLabel: "Anthropic",
    url: "https://archestra.example.com/v1/anthropic/profile-123",
    ref: "profile-123",
    proxyName: "default_proxy",
  },
  mcp: {
    serverName: "prod_gateway",
    toolPrefix: "archestra__",
    url: "https://archestra.example.com/v1/mcp/prod-gateway",
    ref: "prod-gateway",
  },
  skills: {
    marketplaceName: "acme-skills",
    cloneUrl:
      "https://archestra.example.com/skill-marketplace/archestra_skl_token123/repo.git",
  },
};

test.each([
  [CLAUDE_CODE_GUARD_CLIENT, "stop"],
  [CODEX_GUARD_CLIENT, "upgrade"],
])(
  "%s passes utility commands through without running the guard or handoff",
  (client, command) => {
    const section = buildWindowsStartupGuardInstallSection(
      { ...CTX, runtimeHandoffInstructions: "runtime instructions" },
      client,
    );
    expect(section).toContain(`'${command}'`);
    expect(section).toContain(
      "if (-not $archUtilityCommand -and (Test-Path $archGuard))",
    );
    expect(section).toContain(
      "if ($archUtilityCommand) { & $archReal.Source @args; return }",
    );
    const guard = renderStartupGuardPowerShell(CTX, client);
    expect(guard).toContain(`'${command}'`);
    expect(guard).toContain("if ($args.Count -gt 0 -and $args[0] -in @(");
  },
);

test("OpenCode provider-key disconnect restores the catalog and removes routing enforcement", () => {
  if (!CTX.proxy) throw new Error("test proxy missing");
  const section = buildWindowsStartupGuardInstallSection(
    {
      ...CTX,
      proxy: {
        ...CTX.proxy,
        authMode: "provider-key",
        provider: "openai",
        url: "https://proxy.example.com/v1/openai",
        passthroughVirtualKey: "arch_passthroughcafe",
      },
    },
    OPENCODE_GUARD_CLIENT,
  );

  expect(section).toContain("plugins/archestra-llm-proxy.js");
  expect(section).toContain("opencode-connection-state.json");
  expect(section).toContain("opencode-routing-plugin-state.json");
  expect(section).toContain("contentBase64");
  expect(section).toContain("opencode.json') + '.archestra-backup'");
  expect(section).toContain("enabledProvidersPresent");
  expect(section).toContain("disabledProvidersPresent");
  expect(section).toContain("moonshotai");
  expect(section).not.toContain("StartsWith($Name + '/')");
});

describe("renderStartupGuardPowerShell (Claude Code)", () => {
  test("shows the remotes in pre-loader order with the demo visuals", () => {
    const script = renderStartupGuardPowerShell(CTX, CLAUDE_CODE_GUARD_CLIENT);
    const proxyAt = script.indexOf("LLM proxy (Anthropic)");
    const mcpAt = script.indexOf("MCP gateway (prod_gateway)");
    const skillsAt = script.indexOf("Skills marketplace (acme-skills)");
    expect(proxyAt).toBeGreaterThan(-1);
    expect(mcpAt).toBeGreaterThan(proxyAt);
    expect(skillsAt).toBeGreaterThan(mcpAt);
  });

  test("makes ONE health request for the launch; skills has no per-resource marker", () => {
    const script = renderStartupGuardPowerShell(CTX, CLAUDE_CODE_GUARD_CLIENT);
    expect(script).toContain(`$HealthUrl = '${CTX.healthUrl}'`);
    expect(script).toContain(`DownMarker = '"mcp":"down"'`);
    expect(script).toContain(`DownMarker = '"llm":"down"'`);
    expect(script).toContain("DownMarker = ''");
    expect(script).toContain("Wait-ArchHealth");
    expect(script).toContain("-TimeoutSec 3");
    // whitespace is normalized with the regex metaclass \s, not the literal
    // letter 's' — so down markers still match a pretty-printed JSON body
    expect(script).toContain("-replace '\\s', ''");
    expect(script).not.toContain("-replace 's', ''");
    // Invoke-WebRequest's progress banner paints over the header rows —
    // silencing it is what keeps the logo from flickering on every fetch
    expect(script).toContain("$ProgressPreference = 'SilentlyContinue'");
    // reachable-but-erroring servers still count as answered on both editions
    expect(script).toContain(
      "$_.Exception.PSObject.Properties['Response'] -and $_.Exception.Response",
    );
  });

  test("stamps the monotonic guard format version and offers the update only when the instance reports a strictly newer one", () => {
    const script = renderStartupGuardPowerShell(CTX, CLAUDE_CODE_GUARD_CLIENT);
    expect(script).toContain(
      `$GuardFormatVersion = ${STARTUP_GUARD_FORMAT_VERSION}`,
    );
    // reads the live integer off the same health body and only flags -gt
    expect(script).toContain(`'"guardVersion":([0-9]+)'`);
    expect(script).toContain(
      "$Script:ArchUpdateVersion -gt $GuardFormatVersion",
    );
    expect(script).toContain("Invoke-ArchVersionRefresh");
    expect(script).not.toContain("/connection page and pick");
    expect(script).not.toContain("UtcNow.AddMilliseconds(6000)");
    expect(script).toContain("if ($Script:GuardUninstalled) { return }");
    expect(script).toContain("$env:ARCHESTRA_GUARD_REFRESHED -eq '1'");
    expect(script).toContain(
      "-NoLogo -NoProfile -File $GuardPath @ArchLaunchArgs",
    );
    expect(script).toContain("--rollback");
    expect(script).toContain(
      "$env:ARCHESTRA_GUARD_REFRESHED = $previousMarker",
    );
  });

  test("every down remote gets the failure copy; ONE prompt then covers them all", () => {
    const script = renderStartupGuardPowerShell(CTX, CLAUDE_CODE_GUARD_CLIENT);
    expect(script).toContain("'✗ Failed to connect to ' + $r.FailName");
    expect(script).toContain("FailName = 'LLM proxy (profile-123)'");
    expect(script).toContain("FailName = 'MCP gateway (prod-gateway)'");
    expect(script).toContain("FailName = 'Skills marketplace (acme-skills)'");
    // a single down remote gets the classic Y/n removal prompt naming it…
    expect(script).toContain(
      "'Disconnect ' + $downRemotes[0].FailName + ' from Claude now? (Y/n) '",
    );
    // …several down remotes get the remove-all-at-once variant
    expect(script).toContain(
      "'Disconnect all ' + $downRemotes.Count + ' unreachable resources from Claude now? (Y/n) '",
    );
    // A transport failure never reaches this Y/n prompt, where Enter removes:
    // it gets the outage panel, whose Enter line names the disconnect.
    expect(script).toContain(
      "if ($Script:HealthState -eq 'down' -or -not $HealthUrl) { Show-ArchOutagePrompt $DownRemotes }",
    );
    expect(script).toContain(
      "else { Show-ArchDownSummaryPrompt $DownRemotes }",
    );
    expect(script).not.toContain("$Script:DiscAll");
    expect(script).toContain("{ $Script:SkipAll = $true; break }");
    // An explicit health down marker retains the established Enter default.
    expect(script).toContain("$k.Key -eq 'Enter'");
  });

  test("always offers a key column under the rows, and no per-resource chooser", () => {
    const script = renderStartupGuardPowerShell(CTX, CLAUDE_CODE_GUARD_CLIENT);
    // the persistent key column, shown on every launch, with a ~1.5s window
    // for [D] on the healthy pass
    expect(script).toContain("function Show-ArchLaunchKeysTail");
    expect(script).toContain("function Show-ArchLaunchKeys");
    expect(script).toContain(
      "@('  [Space]', 'Magenta'), @('  Skip this check', '')",
    );
    expect(script).toContain(
      "@('  [D]', 'Magenta'), @(('      Disconnect Claude Code from ' + $AppName), '')",
    );
    expect(script).toContain("AddMilliseconds(1500)");
    // on VT the column is drawn before the probe loop, so it shows the whole run
    expect(script).toContain(
      "Show-ArchLaunchKeys\n  Write-Host -NoNewline (\"$Esc[\" + $ActiveRemotes.Count + 'A')",
    );
    // [D] asks before it removes anything
    expect(script).toContain("function Confirm-ArchDisconnect");
    // [D] disconnects the whole client: no screen offers to pick resources
    expect(script).not.toContain("[C]");
    // every disconnect path shares the same actions
    expect(script).toContain("function Invoke-ArchDisconnectActions");
  });

  test("remembers disconnected remotes in the skip file and uninstalls itself once nothing is left", () => {
    const script = renderStartupGuardPowerShell(CTX, CLAUDE_CODE_GUARD_CLIENT);
    expect(script).toContain(`'${CLAUDE_CODE_GUARD_SKIP_RELPATH}'`);
    // disconnected remotes are recorded and filtered out of later launches
    expect(script).toContain("Add-ArchDisconnected $r.Kind");
    expect(script).toContain(
      "$Remotes | Where-Object { $DisconnectedKinds -notcontains $_.Kind }",
    );
    // full self-uninstall: script, skip file, and the profile wrapper blocks
    expect(script).toContain("function Remove-ArchGuard");
    expect(script).toContain(
      "Remove-Item -Force -ErrorAction SilentlyContinue $GuardPath, $SkipFile",
    );
    expect(script).toContain(`'${CLAUDE_CODE_GUARD_MARKER_START}'`);
    expect(script).toContain(
      "if ($ActiveRemotes.Count -eq 0) { Remove-ArchGuard; return }",
    );
    // the self-removal is silent — no trailing explainer after the
    // Disconnected rows
    expect(script).not.toContain("Nothing connected is left to check");
  });

  test("keeps a skip entry live the whole run: Space in the hint, the retry wait, and between animation frames", () => {
    const script = renderStartupGuardPowerShell(CTX, CLAUDE_CODE_GUARD_CLIENT);
    // the persistent key column names the key
    expect(script).toContain("@('  Skip this check', '')");
    // both the retry ladder and the probe frames answer it directly
    // (Read-ArchKey polls [Console]::KeyAvailable, naturally non-blocking)
    expect(script).toContain(
      "if ($key -eq ' ') { $Script:SkipNow = $true; break }",
    );
    // skipping bypasses every prompt and launches at once, touching nothing
    expect(script).toContain("if ($Script:SkipNow) { Exit-ArchGuard; return }");
    expect(script).toContain("if ($Script:SkipNow) { break }");
  });

  test("encodes the retry contract on the single request: 15s budget, countdown and outage panel from 3s", () => {
    const script = renderStartupGuardPowerShell(CTX, CLAUDE_CODE_GUARD_CLIENT);
    expect(script).toContain("$RetryTotalSeconds = 15");
    expect(script).toContain("$NoticeAfterSeconds = 3");
    expect(script).toContain("[Math]::Min($delay * 2, 4)");
    expect(script).toContain("Get-Random -Minimum 0 -Maximum 2");
  });

  test("paces every check with ~0.75s of appended dots, on the alternate screen", () => {
    const script = renderStartupGuardPowerShell(CTX, CLAUDE_CODE_GUARD_CLIENT);
    // ~0.75s per row, one appended dot per ~250ms tick — append-only output
    // cannot flicker (glyph spinners strobed on Windows Terminal)
    expect(script).toContain("$MinCheckFrames = 3");
    expect(script).toContain("$FrameSleepMs = 250");
    expect(script).toContain("function Show-ArchSpinTick");
    // every row is visible from the start — pending rows dim below the
    // probing one, two leading spaces reserving the glyph column so text
    // aligns across pending, probing, and probed rows
    expect(script).toContain(
      "foreach ($r in $ActiveRemotes) { Write-Arch ('  ' + $r.Label) DarkGray }",
    );
    expect(script).toContain(
      "Write-Host -NoNewline (ConvertTo-ArchConsole ('  ' + $text))",
    );
    // colors go out as raw VT codes — console-API colors die on the
    // alternate screen buffer under conpty; checks are the brand purple
    expect(script).toContain("Magenta = '95'");
    // alternate screen in/out — the terminal stays clean after claude exits
    expect(script).toContain("[?1049h");
    expect(script).toContain("[?1049l");
    expect(script).toContain("function Exit-ArchGuard");
  });

  test("renders the Archestra mark for the default brand and its own variants, plain title when genuinely white-labeled", () => {
    const branded = renderStartupGuardPowerShell(CTX, CLAUDE_CODE_GUARD_CLIENT);
    expect(branded).toContain("⣾⣿⣿⣿⣿⣷");
    expect(branded).toContain("Secure access to your AI tools");

    // an org named "Archestra Staging" is still Archestra's own brand — the
    // mark must not disappear just because the name isn't an exact match
    const variant = renderStartupGuardPowerShell(
      {
        ...CTX,
        appName: "Archestra Staging",
      },
      CLAUDE_CODE_GUARD_CLIENT,
    );
    expect(variant).toContain("⣾⣿⣿⣿⣿⣷");
    expect(variant).toContain("'Archestra Staging'");

    const whiteLabel = renderStartupGuardPowerShell(
      {
        ...CTX,
        appName: "Acme AI",
      },
      CLAUDE_CODE_GUARD_CLIENT,
    );
    expect(whiteLabel).not.toContain("⣾⣿⣿⣿⣿⣷");
    expect(whiteLabel).toContain("'Acme AI'");
  });

  test("gates Unicode output on a UTF-8 capability switch; the legacy console gets the ASCII mark and transliterated glyphs", () => {
    const script = renderStartupGuardPowerShell(CTX, CLAUDE_CODE_GUARD_CLIENT);
    // the same capability convention as the connect banner: Windows Terminal
    // or PowerShell 7+ switches the session to UTF-8, anything else (Windows
    // PowerShell 5.1 in conhost) would mojibake braille on its OEM codepage
    expect(script).toContain("$ArchUtf8 = $false");
    expect(script).toContain(
      "if ($env:WT_SESSION -or $PSVersionTable.PSVersion.Major -ge 6) {",
    );
    expect(script).toContain(
      "[Console]::OutputEncoding = [System.Text.UTF8Encoding]::new()",
    );
    // the braille mark only renders behind the capability gate; the legacy
    // path shows the same ASCII rendition as the connect banner
    expect(script).toContain(
      "if ($ArchUtf8) {\nWrite-Arch '⠀⠀⠀⢀⣤⣶⣶⣦⡀⠀⠀⠀⠀⠀' White",
    );
    expect(script).toContain("} else {\nWrite-Host ''\nWrite-Host");
    expect(script).toContain(".------------------.");
    // one choke point transliterates every status glyph and dash a BOM-decoded
    // guard can print, so source strings stay identical to the bash guard's
    expect(script).toContain("function ConvertTo-ArchConsole");
    expect(script).toContain("if ($ArchUtf8) { return $Text }");
    for (const code of [
      "0x25CB", // ○
      "0x2713", // ✓
      "0x2714", // ✔
      "0x2716", // ✖
      "0x2717", // ✗
      "0x2014", // —
      "0x00B7", // ·
      "0x2026", // …
    ]) {
      expect(script).toContain(`[char]${code}`);
    }
    expect(script).toContain("$Text = ConvertTo-ArchConsole $Text");
    // the non-interactive stderr advisories pass through it too
    expect(script).toContain(
      "[Console]::Error.WriteLine((ConvertTo-ArchConsole",
    );
  });

  test("never blocks: opt-out env var and non-interactive paths return to the wrapper", () => {
    const script = renderStartupGuardPowerShell(CTX, CLAUDE_CODE_GUARD_CLIENT);
    expect(script).toContain("ARCHESTRA_CLAUDE_GUARD");
    expect(script).toContain("[Console]::IsInputRedirected");
    expect(script).toContain("[Console]::Error.WriteLine");
    expect(script).toContain("'-p' -or $a -eq '--print'");
    expect(script).toContain(
      "'archestra: failed to connect to ' + $r.FailName",
    );
    // every interactive path funnels through Exit-ArchGuard (dwell + restore),
    // and a finally gives the terminal back when Ctrl-C stops the run
    expect(script.trimEnd()).toMatch(
      /\nExit-ArchGuard\n\} finally \{\n.*Exit-ArchGuard \}\n\}\nreturn$/,
    );
    expect(script).not.toContain("exit 0");
  });

  test("disconnect actions mirror connect and dodge the wrapper function", () => {
    const script = renderStartupGuardPowerShell(CTX, CLAUDE_CODE_GUARD_CLIENT);
    expect(script).toContain(
      "Get-Command -Name claude -CommandType Application",
    );
    expect(script).toContain("mcp remove --scope user $McpServerName");
    expect(script).toContain("mcp remove --scope local $McpServerName");
    expect(script).toContain(
      "plugin marketplace remove $SkillsMarketplaceName",
    );
    for (const key of CLAUDE_CODE_PROXY_ENV_KEYS.anthropic) {
      expect(script).toContain(`'${key}'`);
    }
    expect(script).toContain("'x-archestra-agent-id'");
    expect(script).toContain("'x-archestra-virtual-key'");
    expect(script).toContain(".archestra-guard-backup");
  });

  test("bedrock variant strips the bedrock env keys and flags the env token", () => {
    const script = renderStartupGuardPowerShell(
      {
        ...CTX,
        proxy: {
          provider: "bedrock",
          providerLabel: "AWS Bedrock",
          url: "https://archestra.example.com/v1/bedrock/profile-123",
          ref: "profile-123",
          proxyName: "default_proxy",
        },
      },
      CLAUDE_CODE_GUARD_CLIENT,
    );
    for (const key of CLAUDE_CODE_PROXY_ENV_KEYS.bedrock) {
      expect(script).toContain(`'${key}'`);
    }
    expect(script).toContain("AWS_BEARER_TOKEN_BEDROCK");
  });

  test("omitted sections render no row or disconnect machinery for them", () => {
    const script = renderStartupGuardPowerShell(
      {
        ...CTX,
        healthUrl: "https://archestra.example.com/v1/health?mcp=prod-gateway",
        skills: null,
        proxy: null,
      },
      CLAUDE_CODE_GUARD_CLIENT,
    );
    expect(script).not.toContain("Skills marketplace");
    expect(script).not.toContain("LLM proxy");
    expect(script).not.toContain("marketplace remove");
    expect(script).not.toContain("Disconnect-ArchProxy");
    expect(script).toContain("MCP gateway (prod_gateway)");
  });

  test("no line opens or closes a single-quoted here-string (the installer embeds the body in one)", () => {
    const script = renderStartupGuardPowerShell(CTX, CLAUDE_CODE_GUARD_CLIENT);
    for (const line of script.split("\n")) {
      expect(line.startsWith("'@")).toBe(false);
      expect(line.trimEnd().endsWith("@'")).toBe(false);
    }
  });
});

describe("buildWindowsStartupGuardInstallSection (Claude Code)", () => {
  test("writes the guard as BOM'd UTF-8 and hooks every PowerShell edition's profile idempotently", () => {
    const section = buildWindowsStartupGuardInstallSection(
      CTX,
      CLAUDE_CODE_GUARD_CLIENT,
    );
    expect(section).toContain(`'${CLAUDE_CODE_GUARD_PS_SCRIPT_RELPATH}'`);
    expect(section).toContain("New-Object System.Text.UTF8Encoding $true");
    expect(section).toContain(CLAUDE_CODE_GUARD_MARKER_START);
    expect(section).toContain(CLAUDE_CODE_GUARD_MARKER_END);
    expect(section).toContain("'WindowsPowerShell', 'PowerShell'");
    // PowerShell on non-Windows hosts reports no MyDocuments directory. The
    // generated installer must reach its $PROFILE fallback without passing an
    // empty path to Join-Path first.
    expect(section).toContain(
      "if (-not [string]::IsNullOrWhiteSpace($archDocs)) {",
    );
    expect(section).toContain("function claude {");
    expect(section).toContain("& $archReal.Source @args");
    // a fresh connect re-arms checks a previous guard disconnected
    expect(section).toContain(
      `Remove-Item -Force -ErrorAction SilentlyContinue (Join-Path $env:USERPROFILE '${CLAUDE_CODE_GUARD_SKIP_RELPATH}')`,
    );
  });

  test("the Copilot wrapper launches without Copilot's provider variables while the proxy is connected; Claude Code's does not", () => {
    const copilot = buildWindowsStartupGuardInstallSection(
      CTX,
      COPILOT_GUARD_CLIENT,
    );
    // every documented COPILOT_PROVIDER_* variable plus COPILOT_MODEL
    expect(copilot).toContain(
      "foreach ($archName in @('COPILOT_MODEL', 'COPILOT_PROVIDER_BASE_URL', 'COPILOT_PROVIDER_TYPE', 'COPILOT_PROVIDER_API_KEY', 'COPILOT_PROVIDER_API_KEY_COMMAND', 'COPILOT_PROVIDER_BEARER_TOKEN', 'COPILOT_PROVIDER_WIRE_API', 'COPILOT_PROVIDER_TRANSPORT', 'COPILOT_PROVIDER_AZURE_API_VERSION', 'COPILOT_PROVIDER_HEADERS', 'COPILOT_PROVIDER_MODEL_ID', 'COPILOT_PROVIDER_WIRE_MODEL', 'COPILOT_PROVIDER_MAX_PROMPT_TOKENS', 'COPILOT_PROVIDER_MAX_OUTPUT_TOKENS'))",
    );
    // dropped only while the proxy remote is still connected, restored after
    expect(copilot).toContain(
      "$archCopilotSkippedProxy = 'proxy' -in @(Get-Content -Path (Join-Path $env:USERPROFILE '.archestra/copilot-startup-guard.skip')",
    );
    expect(copilot).toContain(
      "Remove-Item -Path ('Env:' + $archName) -ErrorAction SilentlyContinue",
    );
    expect(copilot).toContain(
      "[Environment]::SetEnvironmentVariable($archName, $archCopilotSaved[$archName], 'Process')",
    );
    // the guard is told, so it does not report the same variables again
    expect(copilot).toContain("$env:ARCHESTRA_COPILOT_ENV_HANDLED = '1'");
    // the notice agrees with the number of variables it names
    expect(copilot).toContain(
      "$archThose = if ($archCopilotSaved.Count -eq 1) { @('that variable', 'it') } else { @('those variables', 'them') }",
    );
    expect(copilot).toContain(
      "' for this launch: the LLM proxy connection is active, and Copilot CLI would use ' + $archThose[0] + ' instead of providers.json. Remove ' + $archThose[1] + ' to silence this notice.'",
    );
    expect(
      buildWindowsStartupGuardInstallSection(CTX, CLAUDE_CODE_GUARD_CLIENT),
    ).not.toContain("archCopilotSaved");
    // without a proxy there is nothing to strip
    expect(
      buildWindowsStartupGuardInstallSection(
        { ...CTX, proxy: null },
        COPILOT_GUARD_CLIENT,
      ),
    ).not.toContain("archCopilotSaved");
  });

  test("the refreshed Copilot guard repairs provider variables itself, for wrappers installed before the strip", () => {
    const guard = renderStartupGuardPowerShell(CTX, COPILOT_GUARD_CLIENT);
    expect(guard).toContain("function Repair-ArchCopilotEnv");
    // values an earlier setup persisted are recognised by what it wrote
    expect(guard).toContain("-like '*/v1/connection-setup/*'");
    expect(guard).toContain("-like '*X-Archestra-*'");
    expect(guard).toContain("-like 'arch_*'");
    expect(guard).toContain("-like 'archestra/*'");
    // a new wrapper already drops them for the launch
    expect(guard).toContain(
      "if ($env:ARCHESTRA_COPILOT_ENV_HANDLED -eq '1') { return }",
    );
    expect(guard).toContain("try { Repair-ArchCopilotEnv } catch { }");
    expect(
      renderStartupGuardPowerShell(CTX, CLAUDE_CODE_GUARD_CLIENT),
    ).not.toContain("Repair-ArchCopilotEnv");
  });

  test("detects a pre-feature guard (no version stamp) and upgrades it without prompting", () => {
    const section = buildWindowsStartupGuardInstallSection(
      CTX,
      CLAUDE_CODE_GUARD_CLIENT,
    );
    // a guard installed before the version check has no $GuardFormatVersion
    // line; the install inspects the existing file before overwriting it
    expect(section).toContain(
      "Select-String -Path $archGuardPath -Pattern 'GuardFormatVersion'",
    );
    expect(section).toContain("$archGuardPreFeature = $true");
    // and announces the automatic, prompt-free upgrade
    expect(section).toContain(
      "Upgraded your existing Claude Code startup guard",
    );
  });

  test("defines the wrapper in the CURRENT session too, so the screen works without a new window", () => {
    const section = buildWindowsStartupGuardInstallSection(
      CTX,
      CLAUDE_CODE_GUARD_CLIENT,
    );
    // irm|iex runs in the caller's scope, so evaluating the block here defines
    // `function claude` in the live session — not only in profile.ps1.
    expect(section).toContain("Invoke-Expression $archGuardBlock");
    expect(section).toContain("Launch check added.");
  });
});

describe("buildWindowsStartupGuardUnshadowSection (Claude Code)", () => {
  test("unhooks the wrapper from the current session but is non-destructive", () => {
    const unshadow = buildWindowsStartupGuardUnshadowSection(
      CLAUDE_CODE_GUARD_CLIENT,
    );
    // irm|iex runs in the current session — dropping the loaded function is what
    // stops a previously-installed guard from splashing during this connect
    expect(unshadow).toContain(
      "Remove-Item Function:claude -ErrorAction SilentlyContinue",
    );
    // …and it does NOTHING else. A connect step failing under 'Stop' runs between
    // this step and the install section, so this step must never delete the
    // persisted guard or edit a profile — otherwise a mid-connect abort would
    // strand the user with no startup screen (the regression this pins against).
    expect(unshadow).not.toContain("Remove-Item -Force");
    expect(unshadow).not.toContain(CLAUDE_CODE_GUARD_PS_SCRIPT_RELPATH);
    expect(unshadow).not.toContain(CLAUDE_CODE_GUARD_SKIP_RELPATH);
    expect(unshadow).not.toContain(CLAUDE_CODE_GUARD_MARKER_START);
    expect(unshadow).not.toContain("Set-Content");
  });
});

// The shared engine already has full Claude behavioral coverage above; these
// pin only what each descriptor makes different on Windows — the wrapped binary,
// its disable env var / non-interactive args, and the reverse-of-connect
// disconnect actions — so Codex and Copilot get a real, correct guard too.
describe.each([
  {
    name: "Codex",
    client: CODEX_GUARD_CLIENT,
    binary: "codex",
    disableEnvVar: "ARCHESTRA_CODEX_GUARD",
    nonInteractive: "$a -eq 'exec'",
    // Codex keeps its config wherever CODEX_HOME points, and the vendor CLI
    // honours that — a hardcoded ~/.codex would edit a different file than the
    // `codex mcp remove` beside it.
    proxyConfig:
      "$(if ($env:CODEX_HOME) { $env:CODEX_HOME } else { Join-Path $env:USERPROFILE '.codex' })",
    proxyNote: "Removed the Archestra provider from the Codex config.toml",
  },
  {
    name: "Copilot CLI",
    client: COPILOT_GUARD_CLIENT,
    binary: "copilot",
    disableEnvVar: "ARCHESTRA_COPILOT_GUARD",
    nonInteractive: "$a -eq '-p' -or $a -eq '--prompt'",
    proxyConfig: "COPILOT_PROVIDER_TYPE",
    proxyNote: "Removed the managed provider and model from providers.json",
  },
])(
  "renderStartupGuardPowerShell ($name)",
  ({
    client,
    binary,
    disableEnvVar,
    nonInteractive,
    proxyConfig,
    proxyNote,
  }) => {
    const render = (c: StartupGuardClient = client) =>
      renderStartupGuardPowerShell(CTX, c);

    test("wraps the client's own binary, disable flag, and non-interactive args", () => {
      const script = render();
      expect(script).toContain(`if ($env:${disableEnvVar} -eq '0') { return }`);
      expect(script).toContain(`the real ${binary} no matter how`);
      // resolve the real exe by the client's own name, not claude's
      expect(script).toContain(
        `Get-Command -Name ${binary} -CommandType Application`,
      );
      expect(script).toContain(
        `if (${nonInteractive}) { $Interactive = $false }`,
      );
    });

    test("reuses the shared engine: same health request, retry ladder, alt-screen, [D] confirmation", () => {
      const script = render();
      expect(script).toContain(`$HealthUrl = '${CTX.healthUrl}'`);
      expect(script).toContain("$RetryTotalSeconds = 15");
      expect(script).toContain("[?1049h");
      expect(script).toContain("function Confirm-ArchDisconnect");
      expect(script).toContain("function Wait-ArchHealth");
      // prompts name this client, not Claude
      expect(script).toContain(`from ${client.promptName} now? (Y/n) `);
      expect(script).not.toContain("from Claude now? (Y/n) ");
    });

    test("disconnect actions are the client's reverse-of-connect, via the resolved real exe", () => {
      const script = render();
      expect(script).toContain("$archRealExe = Get-ArchRealExe");
      expect(script).toContain("& $archRealExe.Source mcp remove");
      expect(script).toContain(
        "& $archRealExe.Source plugin marketplace remove $SkillsMarketplaceName",
      );
      // the client-specific proxy reversal + its note
      expect(script).toContain("function Disconnect-ArchProxy");
      expect(script).toContain(proxyConfig);
      expect(script).toContain(proxyNote);
    });

    test("install writes the client's own wrapper + guard path, and unshadow drops only its function", () => {
      const install = buildWindowsStartupGuardInstallSection(CTX, client);
      expect(install).toContain(`function ${binary} {`);
      expect(install).toContain(`'${client.psScriptRelpath}'`);
      expect(install).toContain(client.markerStart);
      // current-session arming works the same for every client
      expect(install).toContain("Invoke-Expression $archGuardBlock");

      const unshadow = buildWindowsStartupGuardUnshadowSection(client);
      expect(unshadow).toContain(
        `Remove-Item Function:${binary} -ErrorAction SilentlyContinue`,
      );
      // non-destructive, same invariant as Claude
      expect(unshadow).not.toContain("Remove-Item -Force");
      expect(unshadow).not.toContain("Set-Content");
    });
  },
);

test("Codex Windows launcher applies direct tool mode only while the LLM proxy is connected", () => {
  for (const context of [
    { ...CTX, proxy: null, runtimeHandoffInstructions: null },
    { ...CTX, mcp: null, runtimeHandoffInstructions: null },
  ]) {
    const install = buildWindowsStartupGuardInstallSection(
      context,
      CODEX_GUARD_CLIENT,
    );
    if (context.proxy) {
      expect(install).toContain("--direct $archReal.Source --output-base64");
      expect(install).toContain("--install-direct $archCodexExe.Source");
      expect(install).toContain("'features.code_mode_host=false'");
      expect(install).toContain("'web_search=\"disabled\"'");
    } else {
      expect(install).not.toContain(
        "--direct $archReal.Source --output-base64",
      );
      expect(install).toContain("--remove-direct");
    }
    expect(renderStartupGuardPowerShell(context, CODEX_GUARD_CLIENT)).toContain(
      "--remove-direct",
    );
    expect(install).toContain("($archDirectReady -or $false)");
    expect(install).toContain("--launch $archReal.Source");
    expect(install).toContain("& $archReal.Source @args");
  }
});

const execFileAsync = promisify(execFile);
const powershellAvailable =
  spawnSync("pwsh", ["-NoProfile", "-Command", "exit 0"]).status === 0;

describe.skipIf(!powershellAvailable)(
  "Copilot PowerShell wrapper and guard repair (requires pwsh)",
  () => {
    const copilotCtx: StartupGuardContext = { ...CTX, mcp: null, skills: null };
    const roots: string[] = [];
    afterEach(async () => {
      await Promise.all(
        roots
          .splice(0)
          .map((root) => rm(root, { recursive: true, force: true })),
      );
    });
    async function sandbox() {
      const root = await mkdtemp(path.join(tmpdir(), "archestra-copilot-ps-"));
      roots.push(root);
      const home = path.join(root, "home");
      const bin = path.join(root, "bin");
      await mkdir(path.join(home, ".archestra"), { recursive: true });
      await mkdir(bin);
      const fake = path.join(bin, "copilot");
      await writeFile(
        fake,
        `#!/bin/sh\nprintf 'model=%s base=%s args=%s\\n' "\${COPILOT_MODEL-unset}" "\${COPILOT_PROVIDER_BASE_URL-unset}" "$*"\n`,
      );
      await chmod(fake, 0o755);
      const run = async (script: string, env: Record<string, string>) => {
        const file = path.join(root, "run.ps1");
        await writeFile(file, script);
        const { stdout, stderr } = await execFileAsync(
          "pwsh",
          ["-NoProfile", "-NonInteractive", "-File", file],
          {
            env: {
              ...process.env,
              USERPROFILE: home,
              HOME: home,
              PATH: `${bin}:${process.env.PATH}`,
              ...env,
            },
          },
        );
        return `${stdout}\n${stderr}`;
      };
      return { home, run };
    }

    test("the wrapper launches without Copilot's provider variables, restores them, and tells the guard", async () => {
      const { home, run } = await sandbox();
      const section = buildWindowsStartupGuardInstallSection(
        copilotCtx,
        COPILOT_GUARD_CLIENT,
      );
      // the end marker also appears earlier, in the installer's strip pattern
      const functionStart = section.indexOf("function copilot {");
      const block = section.slice(
        functionStart,
        section.indexOf(COPILOT_GUARD_CLIENT.markerEnd, functionStart),
      );
      expect(block).toContain("$archCopilotSaved = @{}");
      await writeFile(
        path.join(home, ".archestra", "copilot-startup-guard.ps1"),
        "Add-Content -Path (Join-Path $env:USERPROFILE 'guard-saw.txt') -Value ('handled=' + $env:ARCHESTRA_COPILOT_ENV_HANDLED)\n",
      );
      const script = `${block}\ncopilot -p hi\nWrite-Output ('after=' + $env:COPILOT_MODEL)\n`;
      const legacy = {
        COPILOT_MODEL: "gpt-4o",
        COPILOT_PROVIDER_BASE_URL: "http://localhost:11434/v1",
      };
      const stripped = await run(script, legacy);
      expect(stripped).toContain("model=unset base=unset args=-p hi");
      expect(stripped).toContain("after=gpt-4o");
      expect(stripped).toContain(
        "Ignoring COPILOT_MODEL, COPILOT_PROVIDER_BASE_URL for this launch",
      );
      expect(await readFile(path.join(home, "guard-saw.txt"), "utf8")).toBe(
        "handled=1\n",
      );
      // a disconnected proxy leaves Copilot's variables to Copilot
      await writeFile(
        path.join(home, COPILOT_GUARD_CLIENT.skipRelpath),
        "proxy\n",
      );
      const kept = await run(script, legacy);
      expect(kept).toContain(
        "model=gpt-4o base=http://localhost:11434/v1 args=-p hi",
      );
      expect(kept).not.toContain("Ignoring");
    });

    test("the guard repair drops the session's variables for an older wrapper and leaves them to a new one", async () => {
      const { run } = await sandbox();
      const guard = renderStartupGuardPowerShell(
        copilotCtx,
        COPILOT_GUARD_CLIENT,
      );
      const fn = guard.slice(
        guard.indexOf("function Repair-ArchCopilotEnv {"),
        guard.indexOf("try { Repair-ArchCopilotEnv } catch { }"),
      );
      const script = `$ArchDisconnectAll = $false
$DisconnectedKinds = @()
$AppName = 'Archestra'
${fn}
$env:COPILOT_MODEL = 'gpt-4o'
Repair-ArchCopilotEnv
Write-Output ('old-wrapper=' + $env:COPILOT_MODEL)
$env:COPILOT_MODEL = 'gpt-4o'
$env:ARCHESTRA_COPILOT_ENV_HANDLED = '1'
Repair-ArchCopilotEnv
Write-Output ('new-wrapper=' + $env:COPILOT_MODEL)
$DisconnectedKinds = @('proxy')
Remove-Item Env:ARCHESTRA_COPILOT_ENV_HANDLED
Repair-ArchCopilotEnv
Write-Output ('disconnected=' + $env:COPILOT_MODEL)
`;
      const out = await run(script, {});
      expect(out).toContain("old-wrapper=\n");
      expect(out).toContain(
        "Archestra: ignoring COPILOT_MODEL for this session.",
      );
      expect(out).toContain("new-wrapper=gpt-4o");
      expect(out).toContain("disconnected=gpt-4o");
    });
  },
);

// A pty driver for the PowerShell guard: `keys` are typed before it starts.
// Each step's keys are typed once its marker is on screen, after the marker of
// the step before it; a step whose screen never appeared fails the run.
// The driver answers the cursor-position query (ESC [ 6 n) as a terminal does:
// left unanswered, .NET on Linux puts some 256 stray bytes into the key queue,
// and the launch check reads them as key presses.
const OUTAGE_PTY_DRIVER = `import fcntl, json, os, select, struct, sys, termios, time
guard, keys = sys.argv[1], sys.argv[2]
steps = [(marker.encode(), typed) for marker, typed in json.loads(sys.argv[3])]
seen = 0
answered = 0
pid, master = os.forkpty()
if pid == 0:
    os.execvp("pwsh", ["pwsh", "-NoLogo", "-NoProfile", "-File", guard])
fcntl.ioctl(master, termios.TIOCSWINSZ, struct.pack("HHHH", int(sys.argv[4]), 82, 0, 0))
if keys:
    os.write(master, keys.encode())
out = b""
end = time.time() + 40
while time.time() < end:
    ready, _, _ = select.select([master], [], [], 1)
    if not ready: continue
    try: chunk = os.read(master, 65536)
    except OSError: break
    if not chunk: break
    out += chunk
    while out.count(b"\\x1b[6n") > answered:
        answered += 1
        os.write(master, b"\\x1b[12;1R")
    while steps:
        at = out.find(steps[0][0], seen)
        if at < 0: break
        seen = at + len(steps[0][0])
        os.write(master, steps.pop(0)[1].encode())
else:
    os.kill(pid, 9)
_, status = os.waitpid(pid, 0)
sys.stdout.buffer.write(out)
if steps:
    sys.stderr.write("never on screen: %r, after: %r" % (steps[0][0], out[-900:]))
    sys.exit(3)
sys.exit(os.waitstatus_to_exitcode(status))
`;

describe.skipIf(!powershellAvailable)(
  "PowerShell outage panel (requires pwsh)",
  () => {
    const roots: string[] = [];
    const servers: Server[] = [];
    afterEach(async () => {
      await Promise.all(
        servers
          .splice(0)
          .map(
            (server) =>
              new Promise<void>((resolve) => server.close(() => resolve())),
          ),
      );
      await Promise.all(
        roots
          .splice(0)
          .map((root) => rm(root, { recursive: true, force: true })),
      );
    });

    /**
     * A throwaway profile whose connection points at a port that answers
     * nothing, so every health request fails at once. The retries are cut to
     * zero unless `retries` keeps them: the panel is then the closing prompt.
     */
    async function runOutage(params: {
      keys: string;
      /** Typed once the outage panel is on screen. */
      keysAtPanel?: string;
      /** Screens to answer in order: [text on that screen, keys typed at it]. */
      steps?: [string, string][];
      /** Keep the retry wait, with the panel from its first second. */
      retries?: boolean;
      /** The terminal's height (24 when unset). */
      rows?: number;
      /** Answer every health request with this body instead of refusing it. */
      healthBody?: string;
    }) {
      const root = await mkdtemp(path.join(tmpdir(), "archestra-outage-ps-"));
      roots.push(root);
      const home = path.join(root, "home");
      const bin = path.join(root, "bin");
      const guard = path.join(home, CLAUDE_CODE_GUARD_PS_SCRIPT_RELPATH);
      const settingsFile = path.join(home, ".claude", "settings.json");
      await mkdir(path.dirname(guard), { recursive: true });
      await mkdir(path.dirname(settingsFile), { recursive: true });
      await mkdir(bin);
      await writeFile(path.join(bin, "claude"), "#!/bin/sh\nexit 0\n");
      await chmod(path.join(bin, "claude"), 0o755);
      let origin = `http://127.0.0.1:${await deadPort(servers)}`;
      if (params.healthBody !== undefined) {
        const body = params.healthBody;
        const server = createHttpServer((_req, res) => {
          res.setHeader("Content-Type", "application/json");
          res.end(body);
        });
        await new Promise<void>((resolve) =>
          server.listen(0, "127.0.0.1", resolve),
        );
        servers.push(server);
        const address = server.address();
        if (!address || typeof address === "string")
          throw new Error("missing port");
        origin = `http://127.0.0.1:${address.port}`;
      }
      await writeFile(
        settingsFile,
        JSON.stringify({
          env: {
            ANTHROPIC_BASE_URL: `${origin}/v1/anthropic/profile-123`,
            ANTHROPIC_AUTH_TOKEN: "vk-secret",
            USER_OWNED_KEY: "keep-me",
          },
        }),
      );
      const script = renderStartupGuardPowerShell(
        { ...CTX, healthUrl: `${origin}/v1/health` },
        CLAUDE_CODE_GUARD_CLIENT,
      );
      await writeFile(
        guard,
        params.retries
          ? script.replace("$NoticeAfterSeconds = 3", "$NoticeAfterSeconds = 1")
          : script.replace("$RetryTotalSeconds = 15", "$RetryTotalSeconds = 0"),
      );
      const steps = params.steps ?? [
        ["Disconnect and start", params.keysAtPanel ?? ""],
      ];
      const { stdout } = await execFileAsync(
        "python3",
        [
          "-c",
          OUTAGE_PTY_DRIVER,
          guard,
          params.keys,
          JSON.stringify(steps),
          String(params.rows ?? 24),
        ],
        {
          env: {
            ...process.env,
            HOME: home,
            USERPROFILE: home,
            CLAUDE_CONFIG_DIR: "",
            PATH: `${bin}:${process.env.PATH}`,
          },
          timeout: 50_000,
        },
      );
      const settings = JSON.parse(await readFile(settingsFile, "utf8"));
      return { output: stdout, guard, settings, origin };
    }

    test("Enter disconnects the client in one key, removes the launch check and says how to connect again", async () => {
      const { output, guard, settings, origin } = await runOutage({
        keys: "",
        keysAtPanel: "\r",
      });
      expect(settings.env.ANTHROPIC_BASE_URL).toBeUndefined();
      expect(settings.env.ANTHROPIC_AUTH_TOKEN).toBeUndefined();
      expect(settings.env.USER_OWNED_KEY).toBe("keep-me");
      await expect(readFile(guard, "utf8")).rejects.toThrow();
      // one line for the whole client, not a row per resource
      const guardScreen = output.split("\x1b[?1049l")[0];
      expect(guardScreen).toContain(
        "Claude Code is fully disconnected from Archestra",
      );
      expect(guardScreen).not.toContain("Disconnected ");
      // the retries are over here: one failed line stands for every remote
      expect(guardScreen).toContain("Failed to connect to Archestra");
      expect(guardScreen).not.toContain("Failed to connect to LLM proxy");
      const normalScreen = output.split("\x1b[?1049l").at(-1);
      expect(normalScreen).toContain(`Archestra is unreachable at ${origin}`);
      expect(normalScreen).toContain("Disconnected Claude Code from Archestra");
      expect(normalScreen).toContain("Connect page");
    }, 60_000);

    // [D] is offered before the outage panel appears. It asks first, and
    // Enter at the confirmation disconnects the whole client.
    test("[D] asks to confirm; Enter then disconnects the client and removes the launch check", async () => {
      const { output, guard, settings } = await runOutage({
        keys: "d",
        keysAtPanel: "\r",
      });
      const guardScreen = output.split("\x1b[?1049l")[0];
      expect(guardScreen).toContain("Disconnect Claude Code from Archestra?");
      expect(guardScreen).toContain(
        "Claude Code is fully disconnected from Archestra",
      );
      expect(settings.env.ANTHROPIC_BASE_URL).toBeUndefined();
      expect(settings.env.USER_OWNED_KEY).toBe("keep-me");
      await expect(readFile(guard, "utf8")).rejects.toThrow();
    }, 60_000);

    // A prompt meant for Claude Code, sent with Enter, must never count as
    // the panel's Enter.
    test("Enter typed before the panel is on screen disconnects nothing; Space then keeps the connection", async () => {
      const { output, guard, settings } = await runOutage({
        keys: "fix\r\r",
        keysAtPanel: " ",
      });
      expect(output).not.toContain("Disconnected");
      expect(settings.env.ANTHROPIC_AUTH_TOKEN).toBe("vk-secret");
      expect(await readFile(guard, "utf8")).toContain("Show-ArchOutagePanel");
      expect(output.split("\x1b[?1049l").at(-1)).toContain(
        "Claude Code is still connected to Archestra",
      );
    }, 60_000);

    // Esc leaves the [D] confirmation for the screen that opened it; it never
    // ends the launch check.
    test("[D] then Esc: the launch goes on with nothing removed", async () => {
      const { output, guard, settings } = await runOutage({
        keys: "d",
        steps: [
          ["Disconnect Claude Code from Archestra?", "\x1b"],
          // the launch carried on to the closing outage panel
          ["cannot answer until", " "],
        ],
      });
      expect(output).not.toContain("Disconnected");
      expect(settings.env.ANTHROPIC_AUTH_TOKEN).toBe("vk-secret");
      expect(await readFile(guard, "utf8")).toContain("Show-ArchOutagePanel");
    }, 60_000);

    // In a terminal shorter than the rows plus the whole panel, the panel's
    // lines used to land on each other, and the hint covered the Enter line.
    test("in an 8-row terminal the outage panel shows its Enter line and no key column", async () => {
      const { output } = await runOutage({
        keys: "",
        retries: true,
        rows: 8,
        steps: [["use the Connect page.", " "]],
      });
      const hintAt = output.indexOf("use the Connect page.");
      const screen = renderTerminalScreen(
        output.slice(0, output.indexOf("\x1b8", hintAt) + 2),
        8,
      ).join("\n");
      expect(screen).toContain("[Enter]  Disconnect and start Claude Code");
      expect(screen).toContain("Skills marketplace (acme-skills)");
      expect(screen).toContain("Archestra is unreachable at");
      expect(screen).not.toContain("[D]");
    }, 60_000);

    // The gateway is down and model routing is up: the rows end in the prompt
    // for what is down. [D] pressed while they land still asks first.
    test("[D] while the rows land, with a resource down, asks first; Enter disconnects the whole client", async () => {
      const { output, guard, settings } = await runOutage({
        keys: "",
        healthBody: '{"mcp":"down","llm":"ok"}',
        steps: [
          ["✓", "d"],
          ["Disconnect Claude Code from Archestra?", "\r"],
        ],
      });
      expect(output).not.toContain("(Y/n)");
      expect(output).toContain(
        "Claude Code is fully disconnected from Archestra",
      );
      expect(settings.env.ANTHROPIC_BASE_URL).toBeUndefined();
      await expect(readFile(guard, "utf8")).rejects.toThrow();
    }, 60_000);
  },
);

/**
 * A local port where every request fails at once: its server drops each
 * connection without an answer. The server stays open until the test ends
 * (pushed to `servers`), so no other process can take the port and answer
 * the request, which a port that was opened and closed again allows.
 */
async function deadPort(servers: Server[]): Promise<number> {
  const server = createServer((socket) => socket.resetAndDestroy());
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  servers.push(server);
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("missing port");
  return address.port;
}
