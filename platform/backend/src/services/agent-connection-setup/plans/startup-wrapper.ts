import { CLAUDE_CODE_GUARD_CLIENT } from "../guard/clients/claude-code";
import { CODEX_GUARD_CLIENT } from "../guard/clients/codex";

/**
 * The shell function that starts an app (Claude Code, Codex) with the
 * `archestra` startup check. A `profileBlock` step of the plan writes it
 * between the markers `# >>> archestra <block> >>>` and `# <<< … <<<`, as
 * `# >>> archestra claude-code-startup-check >>>`.
 *
 * The function asks `archestra startup-check run` which arguments to add,
 * then starts the app itself. Whatever the program does (missing, older,
 * crashed, garbage on stdout), the app starts with the user's arguments and
 * the exit status is the app's.
 */

/** The name of the profile block (its markers). */
export const CLAUDE_CODE_STARTUP_BLOCK = "claude-code-startup-check";

/** The name of Codex's profile block (its markers). */
export const CODEX_STARTUP_BLOCK = "codex-startup-check";

export type StartupWrapperShell = "bash" | "zsh" | "powershell";

/** What the function text says and runs for one app. */
interface StartupWrapperApp {
  /** The app's id, as `archestra startup-check run <id>` takes it. */
  appId: "claude-code" | "codex";
  /** The app's command, and the name of the function. */
  binary: string;
  /** The app's name in the comment at the top. */
  label: string;
  /** First arguments that start the app with no check. */
  utility: readonly string[];
}

/** First arguments that start a utility of Claude Code: no check. */
export const CLAUDE_CODE_UTILITY_SUBCOMMANDS: readonly string[] =
  CLAUDE_CODE_GUARD_CLIENT.utilitySubcommands;

/** First arguments for which the managed instructions are not passed. */
export const STARTUP_PROMPT_SKIP_SUBCOMMANDS: readonly string[] = [
  "auth",
  "mcp",
  "plugin",
  "plugins",
  "install",
  "uninstall",
  "update",
  "upgrade",
  "doctor",
  "setup-token",
  "completion",
  "completions",
  "config",
  "agents",
  "login",
  "logout",
  "mcp-server",
  "app-server",
  "remote-control",
  "app",
  "sandbox",
  "debug",
  "apply",
  "a",
  "archive",
  "delete",
  "unarchive",
  "cloud",
  "exec-server",
  "features",
  "help",
];

/** Options (as `flag` or `flag=value`) that already set a system prompt. */
export const STARTUP_PROMPT_SKIP_FLAGS: readonly string[] = [
  "--system-prompt",
  "--system-prompt-file",
  "--append-system-prompt",
  "--append-system-prompt-file",
  "--help",
  "-h",
  "--version",
  "-v",
];

/** First arguments that start a utility of Codex: no check. */
export const CODEX_UTILITY_SUBCOMMANDS: readonly string[] =
  CODEX_GUARD_CLIENT.utilitySubcommands;

/** Codex's options that print its help or version (clap: `-V`). */
export const CODEX_HELP_AND_VERSION: readonly string[] = [
  "--help",
  "-h",
  "--version",
  "-V",
];

const HELP_AND_VERSION = ["--help", "-h", "--version", "-v"];

/** The text between the markers, for one shell. */
export function claudeCodeStartupWrapper(shell: StartupWrapperShell): string {
  return startupWrapper(
    {
      appId: "claude-code",
      binary: CLAUDE_CODE_GUARD_CLIENT.binary,
      label: CLAUDE_CODE_GUARD_CLIENT.label,
      utility: [...CLAUDE_CODE_UTILITY_SUBCOMMANDS, ...HELP_AND_VERSION],
    },
    shell,
  );
}

/** Codex's text between the markers, for one shell. */
export function codexStartupWrapper(shell: StartupWrapperShell): string {
  return startupWrapper(
    {
      appId: "codex",
      binary: CODEX_GUARD_CLIENT.binary,
      label: CODEX_GUARD_CLIENT.label,
      utility: [...CODEX_UTILITY_SUBCOMMANDS, ...CODEX_HELP_AND_VERSION],
    },
    shell,
  );
}

// ===================================================================
// Internal helpers

function startupWrapper(
  app: StartupWrapperApp,
  shell: StartupWrapperShell,
): string {
  // The command is the name of a function in sh and PowerShell, and part
  // of the names of zsh functions, unquoted.
  if (!/^[a-z][a-z0-9_]*$/.test(app.binary)) {
    throw new Error(`Unsafe command: ${app.binary}`);
  }
  for (const word of app.utility) {
    // Each word is a case pattern in sh and a single-quoted string in
    // PowerShell, so it must need no quoting in either.
    if (!/^-{0,2}[A-Za-z][A-Za-z-]*$/.test(word)) {
      throw new Error(`Unsafe utility sub-command: ${word}`);
    }
  }
  return shell === "powershell"
    ? powershellWrapper(app)
    : shWrapper(app, shell);
}

function shWrapper(app: StartupWrapperApp, shell: "bash" | "zsh"): string {
  const { appId, binary, label, utility } = app;
  const records = (indent: string) =>
    [
      `case "$archestra_rec" in`,
      `  P*) archestra_pre+=("\${archestra_rec#P}") ;;`,
      `  S*) archestra_post+=("\${archestra_rec#S}") ;;`,
      `  W*) printf "%s\\n" "\${archestra_rec#W}" >&2 ;;`,
      "  R) archestra_run=1 ;;",
      "esac",
    ]
      .map((line) => indent + line)
      .join("\n");
  const ask = `"$archestra_bin" startup-check run ${appId} --shell sh --protocol 1 \${archestra_tty:+"$archestra_tty"} -- "$@" 2>/dev/null`;
  // zsh starts a process substitution in a background process group, where
  // the program is stopped as soon as it sets the terminal to raw mode. zsh
  // runs the last command of a pipeline in the current shell, so it reads
  // the answer from a pipe. bash runs that last command in a subshell (the
  // variables would be lost), and keeps a process substitution in the
  // foreground process group.
  const readAnswer =
    shell === "zsh"
      ? `    ${ask} |
      while IFS= read -r -d "" archestra_rec; do
${records("        ")}
      done`
      : `    while IFS= read -r -d "" archestra_rec; do
${records("      ")}
    done < <(${ask})`;
  const zshRestore =
    shell === "zsh"
      ? `
# Terminal integrations may replace CLI functions at the first prompt, after .zshrc has
# loaded. Put the function back before the first command; it still finds ${binary} on PATH.
functions[archestra_connect_${binary}]="$functions[${binary}]"
archestra_connect_restore_${binary}() {
  functions[${binary}]="$functions[archestra_connect_${binary}]"
  add-zsh-hook -d preexec archestra_connect_restore_${binary}
}
autoload -Uz add-zsh-hook
add-zsh-hook preexec archestra_connect_restore_${binary}`
      : "";
  const body = `${binary}() {
  case "\${1:-}" in
    ${utility.join("|")}) command ${binary} "$@"; return ;;
  esac
  local archestra_bin="$HOME/.archestra/bin/archestra" archestra_rec archestra_run=0 archestra_status archestra_tty=
  local -a archestra_pre archestra_post
  archestra_pre=()
  archestra_post=()
  if [ -x "$archestra_bin" ]; then
    if [ -t 0 ] && [ -t 1 ]; then archestra_tty=--tty; fi
${readAnswer}
  fi
  if [ "$archestra_run" = 1 ]; then
    command ${binary} \${archestra_pre[@]+"\${archestra_pre[@]}"} "$@" \${archestra_post[@]+"\${archestra_post[@]}"}
  else
    command ${binary} "$@"
  fi
  archestra_status=$?
  if [ -x "$archestra_bin" ]; then
    "$archestra_bin" startup-check after-exit ${appId} --shell sh --protocol 1 -- "$@" </dev/null >/dev/null 2>&1
  fi
  return "$archestra_status"
}${zshRestore}`;
  if (body.includes("'"))
    throw new Error("The function text must have no single quote");
  // The text is bash or zsh only (arrays, process substitution). A login
  // profile can also be read by sh, which must not stop at a syntax error
  // in it: other shells see only this if and a quoted string.
  const version = shell === "zsh" ? "ZSH_VERSION" : "BASH_VERSION";
  return `# Starts ${label} with the archestra startup check. archestra connect wrote this block,
# and archestra disconnect ${appId} removes it. Only ${shell} runs it.
if [ -n "\${${version}:-}" ]; then
eval '
${body}
'
fi
`;
}

function powershellWrapper(app: StartupWrapperApp): string {
  const { appId, binary, label, utility } = app;
  const list = utility.map((word) => `'${word}'`).join(", ");
  return `# Starts ${label} with the archestra startup check. archestra connect wrote this block,
# and archestra disconnect ${appId} removes it.
function ${binary} {
  $archUtility = $args.Count -gt 0 -and $args[0] -in @(${list})
  $archReal = Get-Command -Name ${binary} -CommandType Application -ErrorAction SilentlyContinue | Select-Object -First 1
  if (-not $archReal) {
    $archReal = Get-Command -Name ${binary} -ErrorAction SilentlyContinue |
      Where-Object { $_.CommandType -in @('Application', 'ExternalScript') } |
      Select-Object -First 1
  }
  if (-not $archReal) { Write-Error '${binary} executable not found on PATH'; return }
  if ($archUtility) { & $archReal.Source @args; return }
  $archBin = Join-Path $env:USERPROFILE '.archestra\\bin\\archestra.exe'
  $archRun = $false; $archPre = @(); $archPost = @()
  if (Test-Path -LiteralPath $archBin -PathType Leaf) {
    try {
      $archTty = @()
      if (-not [Console]::IsInputRedirected -and -not [Console]::IsOutputRedirected) { $archTty = @('--tty') }
      $archAnswer = & $archBin startup-check run ${appId} --shell powershell --protocol 1 @archTty '--' @args 2>$null | Select-Object -Last 1
      if ($archAnswer) {
        $archPlan = $archAnswer | ConvertFrom-Json
        foreach ($archLine in @($archPlan.messages)) { if ($archLine) { [Console]::Error.WriteLine($archLine) } }
        if ($archPlan.run -eq $true) {
          $archRun = $true
          $archPre = @($archPlan.prepend | Where-Object { $null -ne $_ })
          $archPost = @($archPlan.append | Where-Object { $null -ne $_ })
        }
      }
    } catch { $archRun = $false }
  }
  # Windows PowerShell (and the Legacy mode, and a batch file in the Windows
  # mode) puts an argument with spaces in quotes but leaves the quotes in it
  # as they are, so the app would not get \`-c key="a \\"b\\""\` as one
  # TOML value. The program's own arguments get their quotes escaped here;
  # PowerShell adds the outer quotes (and doubles a trailing backslash).
  $archLegacy = $PSVersionTable.PSVersion -lt [version]'7.3' -or $PSNativeCommandArgumentPassing -eq 'Legacy' -or ($PSNativeCommandArgumentPassing -eq 'Windows' -and $archReal.Source -match '\\.(cmd|bat)$')
  if ($archRun -and $archLegacy) {
    $archEscape = { param($a) $a -replace '(\\\\*)"', '$1$1\\"' }
    $archPre = @($archPre | ForEach-Object { & $archEscape $_ })
    $archPost = @($archPost | ForEach-Object { & $archEscape $_ })
  }
  if ($archRun) { & $archReal.Source @archPre @args @archPost } else { & $archReal.Source @args }
  $archStatus = $LASTEXITCODE
  if (Test-Path -LiteralPath $archBin -PathType Leaf) {
    try { & $archBin startup-check after-exit ${appId} --shell powershell --protocol 1 '--' @args *> $null } catch { }
  }
  $global:LASTEXITCODE = $archStatus
}
`;
}
