import {
  ARCHESTRA_TOKEN_PREFIX,
  type OpenCodeFamilyDescriptor,
  openCodeFamilyRecord,
} from "@archestra/shared";
import {
  CLAUDE_DESKTOP_PROFILE_ID,
  cursorDisconnectCommand,
  INSTALLER_CLIENT_IDS,
  INSTALLER_CLIENT_LABELS,
  type InstallerClientId,
  isInstallerClientId,
  startupGuardDisconnectCommand,
  startupGuardStem,
} from "@archestra/shared/connection-setup";
import { type DeploymentTarget, deploymentTarget } from "./deployment-target";

/**
 * Agent instructions that undo what the connect setup installed in one client:
 * the MCP gateway entry, skills and plugins, the LLM proxy settings, and the
 * shell-profile startup check. The reverse steps mirror the setup scripts in
 * backend/src/services/agent-connection-setup/agents/ and the startup guard's
 * own disconnect actions (agent-connection-setup/guard/clients/); for clients
 * with a guard, the guard runs them itself via ARCHESTRA_GUARD_ACTION=disconnect.
 *
 * The cleanup removes the gateway, and the tools Guardrails offer for a
 * blocked step live there. So this page tells the agent what to do when a
 * step is blocked: stop, and leave the rest to the user.
 *
 * `programApps`: the apps the deployment sets up with the `archestra` program.
 * For these, the program takes out a setup that it lists. A computer set up
 * before the program, or one without the program, keeps the steps for that
 * setup.
 */
export function disconnectDocument(
  origin: string,
  params: URLSearchParams,
  programApps: ReadonlySet<InstallerClientId>,
): string {
  const client = params.get("client");
  const target = deploymentTarget(origin, params.get("base"));
  return (
    (client === "generic" ? genericInstructions(target) : null) ??
    (client === "claude-desktop"
      ? claudeDesktopInstructions(target, programApps)
      : null) ??
    (client ? focusedInstructions(target, client, programApps) : null) ??
    pickClientInstructions(origin)
  );
}

function pickClientInstructions(origin: string): string {
  return `# Disconnect This Client

Remove what the ${origin} connect setup added to the coding client running this
conversation. Work out which client that is; ask only if it is unknown.
Supported clients: ${INSTALLER_CLIENT_IDS.join(", ")}.

Then read ${origin}/disconnect.md?client=CLIENT_ID with CLIENT_ID replaced, and follow it.
In Claude Desktop's Cowork or Code tab, the client ID is claude-desktop, not claude-code.
For any other app, read ${origin}/disconnect.md?client=generic.
`;
}

/**
 * The find → remove → verify flow every client shares. It has no step that
 * waits for the user: sending the prompt is their decision.
 */
function instructions(params: {
  target: DeploymentTarget;
  label: string;
  inventory: string;
  remove: string;
  finish: string;
  /** What the agent tells the user at the end, in place of the general report. */
  report?: string;
}): string {
  const { label } = params;
  const { origin, host } = params.target;
  return `# Disconnect ${label}

Remove what the ${origin} connect setup added to ${label} on this computer.
Only touch entries that point at ${host}; leave everything else in ${label} as it is.

The user decided this by sending you the prompt. Do not show a plan first and do not
ask them to confirm: go through the steps and report at the end. Leave a part in place
only if their message says to keep it.

## 1. Find what is installed

${params.inventory}

## 2. Disconnect

Before you edit a config file by hand, copy it to <file>.before-disconnect (keep an
existing one). A cleanup command these steps name edits the files itself: make no copies
for it. Remove only what step 1 found; do not restore older .archestra-backup files
wholesale, since they would undo the user's later changes.

If Guardrails block a step, do not accept a plan for it, and never put a removed entry
back to get an approval. Stop, and tell the user which steps are left, so they can run
them in a terminal themselves.
Remove the gateway's MCP entry last.

${params.remove}

## 3. Verify and report

Repeat step 1 and check that nothing that points at ${host} is left.
${params.finish}
${
  params.report ??
  `Report what was removed, the files you changed with their backups, and anything left
for the user to do by hand.
End by telling the user this only cleaned up this computer: the client's sign-in to
${origin} ends when it expires.`
}

Never ask the user to paste passwords, session cookies, tokens or provider keys into
this conversation, and never print a secret.
`;
}

interface GuardClient {
  binary: string;
  inventory: string;
  manual: string;
  finish: string;
}

const GUARD_CLIENTS: Partial<Record<InstallerClientId, GuardClient>> = {
  "grok-build": {
    binary: "grok",
    inventory:
      "- The managed model, MCP and native skills in ~/.archestra/grok/native/.\n- Private ownership metadata in ~/.archestra/grok/connection.json. Never print its contents because it includes credentials. Other profiles and login caches are preserved.",
    manual:
      "- Run node ~/.archestra/grok/disconnect.cjs after the user approves. It removes only the exact managed block.\n- If managed settings were edited, stop and reconcile those edits; do not delete unrelated models, MCP servers, credentials or sessions.",
    finish:
      "Start a new Grok Build session and select another model. This setup does not change Grok Bot desktop configuration.",
  },
  pi: {
    binary: "arcpi",
    inventory: `- Inspect the presence of ~/.archestra/pi/install-state.json without printing its contents: it can contain private recovery data.
- The Pi connection owns one MCP registration and OAuth record, its extension, arcpi launcher, and the PATH blocks it added.
- Models and unrelated user settings, skills, sessions, and shared marketplace checkouts must remain.`,
    manual: `- Run arcpi --disconnect. Pi's proxy, gateway and shared-skills association are restored together.
- If arcpi is not on PATH, run node ~/.archestra/pi/lifecycle.cjs disconnect (use the home-directory equivalent on Windows).
- If the helper reports edited files, preserve those edits and resolve the reported conflict before retrying.
- If the original snapshot is missing or predates this installer, stop. Do not infer original settings or delete configuration. Review existing .archestra-backup files with the user.
- Do not revoke shared keys or remove shared marketplace files.`,
    finish:
      "Open a new terminal and run pi. The disconnected arcpi launcher is removed; other clients remain configured.",
  },
  "claude-code": {
    binary: "claude",
    inventory: `- MCP: claude mcp list. The gateway is the server whose URL starts with {{BASE}}/mcp/.
- Skills and plugins: the marketplace cloned from {{HOST}}/skills/ (claude plugin marketplace list,
  or plugins/known_marketplaces.json in the Claude config folder), and the plugins enabled
  from it (the PLUGIN@MARKETPLACE keys of enabledPlugins in settings.json).
- LLM proxy: the env block of ~/.claude/settings.json (or $CLAUDE_CONFIG_DIR/settings.json).
  Look for ANTHROPIC_BASE_URL or ANTHROPIC_BEDROCK_BASE_URL pointing at {{HOST}}, and the
  x-archestra-* lines in ANTHROPIC_CUSTOM_HEADERS.`,
    manual: `- claude mcp remove --scope user SERVER_NAME, then the same with --scope local.
- In settings.json permissions.allow, remove the rules that start with mcp__SERVER_NAME__.
- For each plugin from the marketplace: claude plugin uninstall PLUGIN@MARKETPLACE.
  Then claude plugin marketplace remove MARKETPLACE.
- In the settings.json env block, remove ANTHROPIC_BASE_URL and ANTHROPIC_AUTH_TOKEN
  (Bedrock: CLAUDE_CODE_USE_BEDROCK, AWS_REGION, ANTHROPIC_BEDROCK_BASE_URL and
  AWS_BEARER_TOKEN_BEDROCK) when they point at {{HOST}} or hold a ${ARCHESTRA_TOKEN_PREFIX} key, and remove
  CLAUDE_CODE_GATEWAY_HINT_HEADERS. Remove only the x-archestra-* lines from ANTHROPIC_CUSTOM_HEADERS,
  and drop the key if it ends up empty.`,
    finish:
      "Tell the user to open a new terminal and start a new Claude Code session; the current one keeps the old configuration.",
  },
  codex: {
    binary: "codex",
    inventory: `- MCP: codex mcp list. The gateway is the server whose URL starts with {{BASE}}/mcp/.
- Skills and plugins: the [marketplaces.MARKETPLACE] table in \${CODEX_HOME:-~/.codex}/config.toml
  whose source is {{HOST}}/skills/, and the plugins installed from it (named PLUGIN@MARKETPLACE).
- LLM proxy: in the same config.toml, the block between "# >>> archestra:PROVIDER >>>"
  and "# <<< archestra:PROVIDER <<<", and a top-level model_provider = "PROVIDER" line.`,
    manual: `- If ~/.archestra/codex-startup-guard.sh.handoff.cjs exists, run
  node ~/.archestra/codex-startup-guard.sh.handoff.cjs --remove-direct first.
- codex mcp remove SERVER_NAME.
- For each plugin from the marketplace: codex plugin remove PLUGIN@MARKETPLACE.
  Then codex plugin marketplace remove MARKETPLACE.
- Delete the "# >>> archestra:PROVIDER >>>" block from config.toml. Replace the top-level
  model_provider = "PROVIDER" line with the model_provider line from
  config.toml.archestra-backup, or delete it when the backup has none.
- Only if \${CODEX_HOME:-~/.codex}/auth.json holds an OPENAI_API_KEY that starts with
  ${ARCHESTRA_TOKEN_PREFIX}, run codex logout. Leave a ChatGPT sign-in or the user's own key alone.`,
    finish:
      "Tell the user to start a new Codex session, and to run codex login if Codex was signed out.",
  },
  "copilot-cli": {
    binary: "copilot",
    inventory: `- MCP: the mcpServers entry in ~/.copilot/mcp-config.json whose URL starts with {{BASE}}/mcp/.
- Skills and plugins: the extraKnownMarketplaces entry in ~/.copilot/settings.json cloned
  from {{HOST}}/skills/, and the plugins installed from it (named PLUGIN@MARKETPLACE; see
  copilot plugin --help for the list command).
- LLM proxy: the archestra provider and its models in ~/.copilot/providers.json
  (respect COPILOT_HOME and COPILOT_PROVIDERS_CONFIG overrides); the selected model in
  ~/.copilot/settings.json. Setup ownership and the previous model are recorded in
  a sidecar at the registry path with .archestra-state.json appended.
- Optional environment settings: export COPILOT_PROVIDER_TYPE, COPILOT_PROVIDER_BASE_URL,
  COPILOT_PROVIDER_API_KEY and COPILOT_PROVIDER_HEADERS lines in ~/.zshrc, ~/.bashrc
  and ~/.profile; fish set -gx lines in config.fish or conf.d/*.fish
  (on Windows, user environment variables of the same names).`,
    manual: `- copilot mcp remove SERVER_NAME.
- For each plugin from the marketplace: copilot plugin uninstall PLUGIN@MARKETPLACE.
  Then copilot plugin marketplace remove MARKETPLACE.
- Remove only the archestra provider whose baseUrl points to {{BASE}}, and its models.
  If settings.json still selects the model in the setup state file, restore previousModel
  (or remove the model setting if previousModel is null). Remove the setup state file.
- Remove the COPILOT_PROVIDER_* assignments found above. Remove COPILOT_MODEL only when it selects an archestra/ model; preserve other choices.`,
    finish:
      "Tell the user to open a new terminal so the removed environment variables are gone.",
  },
  "kimi-code": {
    binary: "kimi",
    inventory: `- The connection records what it changed in ~/.archestra/kimi-code/state.json.
- In \${KIMI_CODE_HOME:-~/.kimi-code}/config.toml: the block between
  "# >>> archestra kimi-code connection >>>" and "# <<< archestra kimi-code connection <<<"
  (the archestra provider and model whose base_url points at {{HOST}}, and the
  permission rules for the gateway's tools), default_model = "archestra" and
  default_permission_mode = "yolo".
- In mcp.json in the same folder: the mcpServers entry whose URL starts with {{BASE}}/mcp/.
- In AGENTS.md in the same folder: the block between the archestra kimi-code connection markers.
- Skills: the checkout under ~/.archestra/kimi-code/skills/, listed in extra_skill_dirs.`,
    manual: `- Run node ~/.archestra/kimi-code/lifecycle.cjs disconnect. It removes the provider,
  model, permission rules, gateway entry, instructions block and skills checkout together,
  and restores the default_model and default_permission_mode the user had before.
- If that helper is missing, remove the items above by hand. Replace default_model = "archestra"
  and default_permission_mode = "yolo" with the lines from config.toml.archestra-backup, or
  delete them when the backup has none. Then delete ~/.archestra/kimi-code.`,
    finish:
      "Tell the user to open a new terminal and start a new Kimi Code session, and to remove the gateway's sign-in with /mcp-config if they no longer need it.",
  },
  ...openCodeFamilyRecord(openCodeFamilyGuardClient),
};

function focusedInstructions(
  target: DeploymentTarget,
  client: string,
  programApps: ReadonlySet<InstallerClientId>,
): string | null {
  if (!isInstallerClientId(client)) return null;
  const details = GUARD_CLIENTS[client === "chatgpt" ? "codex" : client];
  if (client === "pi" && details)
    return instructions({
      target,
      label: INSTALLER_CLIENT_LABELS.pi,
      inventory: details.inventory,
      remove: details.manual,
      finish: details.finish,
    });
  const guard = startupGuardStem(client);
  if (!details || !guard) {
    if (client === "cursor") return cursorInstructions(target);
    return client === "antigravity"
      ? antigravityInstructions(target, programApps)
      : null;
  }
  const label = INSTALLER_CLIENT_LABELS[client];
  const withOrigin = (text: string) =>
    text
      .replaceAll("{{BASE}}", target.base)
      .replaceAll("{{HOST}}", target.host);
  const guardSh = `~/.archestra/${guard}-startup-guard.sh`;
  const guardPs = `$HOME\\.archestra\\${guard}-startup-guard.ps1`;
  const program = programApps.has(client)
    ? programSteps({ target, client })
    : null;
  return instructions({
    target,
    label,
    inventory: `${program ? `${program.inventory}\n` : ""}${withOrigin(details.inventory)}
- Startup check: ${guardSh} (Windows: ${guardPs}) and the
  "# >>> archestra ${guard} guard >>>" block in your shell profiles
  (~/.zshrc, ~/.bashrc, ~/.bash_profile, ~/.bash_login, ~/.profile; on Windows,
  profile.ps1 under Documents\\WindowsPowerShell and Documents\\PowerShell).
  It wraps \`${details.binary}\` and checks the connection before every launch.

Read each name you need (server, marketplace, plugins, provider) from these configs.
The variables at the top of the startup check file name exactly what it covers
(MCP server, marketplace, plugins and URLs); trust them over a guess.`,
    remove: `${program ? `${program.remove}\n\n` : ""}### If the startup check is installed

If the guard file contains ARCHESTRA_GUARD_ACTION, it can undo every step itself:
the same reverse steps it offers when the deployment is down. Run it directly.
macOS/Linux:
${startupGuardDisconnectCommand(client, "bash")}
Windows PowerShell:
${startupGuardDisconnectCommand(client, "windows")}

It prints one line per removed part. On success it also deletes itself and its
profile blocks. Running the command again succeeds without errors when the script
is already gone. If it reports "Could not disconnect", do that part by hand below,
then run it again. If it would remove a part the user asked to keep, use the manual steps instead.

### Otherwise, by hand

${withOrigin(details.manual)}
- Delete the "# >>> archestra ${guard} guard >>>" through
  "# <<< archestra ${guard} guard <<<" block from each shell profile, then delete
  ~/.archestra/${guard}-startup-guard.* (the script, .skip, .prompt.md and
  .instructions files). Remove ~/.archestra only if it is then empty.`,
    finish: details.finish,
  });
}

/**
 * For an app the `archestra` program sets up: how to tell whether the
 * program can remove the setup on this computer (its list changes nothing),
 * and the command that removes it. The program takes out only what it lists
 * and revokes only that setup; a setup it does not list keeps the steps
 * after these.
 */
function programSteps(params: {
  target: DeploymentTarget;
  client: InstallerClientId;
}): { inventory: string; remove: string } {
  const { client } = params;
  // The receipt names the address the program connected to: this origin.
  const { origin } = params.target;
  const setup = GUARD_CLIENTS[client]
    ? "the setup and its\nstartup check"
    : "the setup";
  return {
    inventory: `- The archestra program: run archestra disconnect --list --json. It changes nothing.
  When it lists ${client} with its deployment at ${origin}, the program removes that
  setup: go to step 2. That holds for a setup of an earlier version too (its status is
  "earlier_version"). When archestra is not on PATH, run ~/.archestra/bin/archestra
  (Windows: $HOME\\.archestra\\bin\\archestra.exe) instead. When neither runs, or the list
  has no ${client} at ${origin}, check the items below.`,
    remove: `### If the archestra program lists it

Run archestra disconnect ${client} (with the full path from step 1 when archestra is not on
PATH). It asks nothing, opens no browser and needs no sign-in. It removes ${setup} from this computer, and revokes this computer's setup on ${origin}. The
user's other computers stay connected. A setup of an earlier version left nothing to revoke
it with: the program removes it from this computer and says that ${origin} still lists it.
Pass that on in your report. It keeps a value that the user changed after the
setup, and names it. If it reports a failure, stop and tell the user what it printed: do
not remove the setup by hand. Then go to step 3. The rest of this step is for a setup that
the program does not list.`,
  };
}

/**
 * Cursor has no startup check. Its setup leaves a cleanup helper beside the
 * Guardrails hook instead (payloads/cursor-disconnect.ts), which removes
 * every part by itself and needs neither the gateway nor Cursor to be closed
 * for anything but Cursor's own settings.
 */
function cursorInstructions(target: DeploymentTarget): string {
  const { base, host } = target;
  return instructions({
    target,
    label: INSTALLER_CLIENT_LABELS.cursor,
    inventory: `Paths start at the user's home folder.
- Cleanup helper: ~/.cursor/archestra/disconnect.cjs. Setup wrote it, and it finds and
  removes every item below by itself. When it is there, check nothing else: go to
  step 2 and run it. An older setup did not write one, and the rest of this list is for
  that case.
- MCP servers in ~/.cursor/mcp.json: the gateway, whose URL starts with ${base}/mcp/,
  and the web search and fetch tools, the entry that runs .cursor/archestra/web-tools.mjs
  (named like the gateway, with -web).
- Guardrails hooks: the entries in ~/.cursor/hooks.json whose command runs
  .cursor/archestra/guardrails-hook.mjs.
- MCP allowlist: the mcpAllowlist entries in ~/.cursor/permissions.json that start with
  either server's name and a colon.
- Helper folder: ~/.cursor/archestra/, with the hook helper, the web tools and a
  credential in guardrails.json. Never print that file.
- Skills: a folder in ~/.cursor/skills/ that is a git clone of ${host}/skills/
  (check with git -C FOLDER remote get-url origin; the URL can hold a credential, so
  do not print it).
- Cursor settings: setup switched off Web Search Tool and Web Fetch Tool. If a setup
  ever routed Cursor's models, Settings > Models > API Keys has Override OpenAI Base URL
  pointing at ${host}, and a copy of the settings database from before is kept as
  state.vscdb.archestra-backup beside it. The helper puts both back.
- Cursor's command-line agent (cursor-agent): it holds a sign-in to the gateway per
  folder, under the gateway's name in ~/.cursor/projects/FOLDER/mcp-auth.json, and an
  approval in mcp-approvals.json beside it. Never print mcp-auth.json. Only these go.
  The agent itself stays installed and signed in to Cursor, also when setup installed
  it: never uninstall it and never run its logout.

Not part of this connection: Cursor also lists skills, plugins and MCP servers that
other apps installed, such as Claude Code's under ~/.claude/plugins/. Leave them as
they are. If one was cloned from ${host}, name it in the report as part of that app's
connection, which that app's own disconnect removes.`,
    remove: `### If the cleanup helper is there

Run it now, before you change anything by hand. macOS/Linux:
${cursorDisconnectCommand("bash", { wait: false })}
Windows PowerShell:
${cursorDisconnectCommand("windows", { wait: false })}

Add --keep-skills when the user asked to keep the shared skills. It prints one line per
part it removed, and it does not need the gateway. Do not copy config files first for
this path: the helper takes out only its own entries and leaves no copies behind.
Cursor keeps a settings change only when it is made while Cursor is closed. When the
helper says Cursor is running, it has removed everything else and left a copy of itself
waiting: that copy puts the settings back when Cursor next closes, and then deletes the
helper. Tell the user the two switches come back the next time they quit Cursor, and
that they have nothing to run. Do not quit Cursor yourself, and do not wait for it.
Only if the helper prints a command to run after quitting, pass that command on.
If it prints "Could not disconnect", do that part by hand below, then run it again.

### Otherwise, by hand

- Remove the Guardrails hook entries from ~/.cursor/hooks.json and keep the user's own.
- Remove the allowlist entries from ~/.cursor/permissions.json.
- Delete the skills folder found above, and ~/.cursor/archestra.
- In each ~/.cursor/projects/FOLDER/mcp-auth.json, delete the gateway's entry and keep
  the others.
- Last, remove the gateway and the web tools entries from ~/.cursor/mcp.json and keep
  the other servers.
- Ask the user to switch Web Search Tool and Web Fetch Tool back on in Cursor Settings
  if they want them, and to open Settings > Models > API Keys, turn off Override OpenAI
  Base URL if it points at ${host}, and remove the key in the API Key field. Do not
  restore the database backup: it would undo every Cursor setting changed since setup.`,
    finish:
      "While the helper's copy waits for Cursor to close, ~/.cursor/archestra/ still holds disconnect.cjs and a file named finishing: that is expected, so leave both.",
    report: `Keep the report short. First say what was removed, one line per part.
Then say what is left for the user. It is this one step, in these words, and nothing else:
1. Quit and reopen Cursor.
Do not ask the user to check a settings page, their rules or their plugins, and do not
explain the step. Add a second step only for something these instructions could not do:
a line the helper printed with "Could not disconnect", a command it printed to run, or a
setting the by-hand steps ask the user to change.`,
  });
}

/**
 * Antigravity is set up only by the `archestra` program, so the program
 * removes it. The steps by hand are for a computer that no longer has the
 * program, or has lost its record of the setup.
 */
function antigravityInstructions(
  target: DeploymentTarget,
  programApps: ReadonlySet<InstallerClientId>,
): string {
  const { origin, host } = target;
  const program = programApps.has("antigravity")
    ? programSteps({ target, client: "antigravity" })
    : null;
  return instructions({
    target,
    label: INSTALLER_CLIENT_LABELS.antigravity,
    inventory: `${program ? `${program.inventory}\n` : ""}Paths start at the user's home folder. The Antigravity app, its IDE and its CLI (agy) share them.
- MCP server in ~/.gemini/config/mcp_config.json: the entry in mcpServers whose args have
  mcp-gateway and ${origin}. Its key is the gateway's name, SERVER_NAME below.
- Allow rules in ~/.gemini/antigravity-cli/settings.json: the entries of permissions.allow
  that start with mcp(SERVER_NAME/.
- Skills and plugins: folders in ~/.gemini/config/plugins/ that the program made. The files
  ~/.archestra/connect/antigravity/*.json name each such folder and the files in it.

Not part of this connection: ~/.gemini also holds the settings of Gemini CLI, and the
user's own MCP servers, plugins and skills. Leave them as they are.`,
    remove: `${program ? `${program.remove}\n\n` : ""}### Otherwise, by hand

- Remove the allow rules and the MCP server found above, and keep the user's own entries.
- In each such folder, delete only the files that the program's file names. Delete the
  folder if it is then empty, and that file of the program last. If no file of the program
  names a folder, do not delete it: tell the user its path and that it may hold skills
  from ${host}.
- Delete the address that the program fetched them from, which holds a credential: the
  *.link files beside those *.json files, or, with none there, the "ai.archestra.cli"
  entries of the system's credential store whose account starts with "antigravity-skills".
  Do not print them.`,
    finish:
      "Tell the user to quit Antigravity and open it again, and to remove any allow rule for the gateway that they added in the app under Settings, then Permissions.",
  });
}

function claudeDesktopInstructions(
  target: DeploymentTarget,
  programApps: ReadonlySet<InstallerClientId>,
): string {
  // The agent that reads this runs in Claude Desktop, and the program closes
  // Desktop before it changes anything: a command that the agent starts
  // can end with the app, with nothing removed. So the agent only looks
  // (the list changes nothing), and the command is the user's to run.
  const program = programApps.has("claude-desktop")
    ? {
        inventory: programSteps({ target, client: "claude-desktop" }).inventory,
        remove: `### If the archestra program lists it

Do not run the command yourself. It closes Claude Desktop, the app you run in, before it
changes anything, and a command that you start can end with the app. Ask the user to
finish active tasks, and then to run this in a terminal outside Claude Desktop (Terminal
on macOS):

archestra disconnect claude-desktop

(~/.archestra/bin/archestra when archestra is not on PATH). Tell them what it does. It asks
nothing, opens no browser and needs no sign-in. It removes the setup from this computer,
revokes this computer's setup on ${target.origin}, and opens Claude Desktop again. Their
other computers stay connected. It keeps their sign-in to their Claude subscription on
this computer for a later connect; with --forget at its end, it removes that too.

The command removes what the program set up. An installer of before may have left more,
which the program does not know. Look for it now, while the setup still names the
gateway, and change nothing. SERVER_NAME is the name of the gateway at ${target.host}: in
the profile's managedMcpServers, or the key of its mcpServers entry (step 1 names both
files). Leave out what names another host: it is another setup, and stays.
- Allow rules: the rules under SERVER_NAME in claude-appa-permissions.json. Skip them when
  Claude Code on this computer uses that gateway too (claude mcp list names it): they
  are also its rules.
- The Cowork plugin archestra-appa-permissions.
- An installer's profile: a setup's profile, as step 1 tells them, whose
  inferenceCredentialKind is not helper-script. With helper-script it is the program's
  own, which the command removes. Never print a key from that file. Note whether
  appliedId in _meta.json is its id.
- An installer's copy of a setup's profile, as step 1 tells them. It needs only the step
  that deletes it.

If you found any, the user removes it after the command: Claude Desktop must be closed
for that, and you run in it. Give them the steps for what you found and nothing else,
taken from the steps by hand below, with the full paths, SERVER_NAME and the rules of
this computer: quit Claude Desktop, do them, and open it again. The steps for the profile
and its entry in _meta.json hold only if that profile file is still there after the
command. Tell the user so. Give the step for deploymentMode only when appliedId was the
id of an installer's profile, and under the same condition: otherwise that mode is their
own.

That is all you do now: end your report with the command, and those steps if any, and do
not go on to step 3. The rest of this step is for a setup that the program does not list.`,
      }
    : null;
  return instructions({
    target,
    label: INSTALLER_CLIENT_LABELS["claude-desktop"],
    inventory: `This runs on the user's host computer. Cowork's code-execution terminal is a VM or
cloud sandbox, so do not change anything there. If you have no permitted host-terminal
access, give the user these steps instead.
${program ? `\n${program.inventory}\n` : ""}
Desktop folder: ~/Library/Application Support/Claude-3p on macOS,
%LOCALAPPDATA%\\Claude-3p on Windows, \${XDG_CONFIG_HOME:-~/.config}/Claude-3p on Linux.
- configLibrary/<id>.json: the profile the setup installed, with the gateway, the shared
  marketplace and the proxy settings. A file is a setup's profile when both hold:
  - Its id is ${CLAUDE_DESKTOP_PROFILE_ID}, or one that the first
    installers made: the third group of the id starts with 5. A profile with any other
    id is the user's own, whatever it names, and stays.
  - It has an address at ${target.host} in inferenceGatewayBaseUrl, managedMcpServers or
    allowedPluginMarketplaces. Setups of other deployments use the same id. If it names
    only other hosts, the deployment can have its LLM proxy or gateway there: tell the user
    the hosts, and count the file only if they say it is this deployment.
- configLibrary/<id>.json.before-archestra: an installer's copy of a profile. It can hold a
  key. Judge each copy by what is in it, by the same two rules.
- configLibrary/_meta.json: the entry of a setup's profile, and appliedId when it is active.
- claude_desktop_config.json: deploymentMode, which the setup set. Files ending in
  .before-archestra hold the state from before the first setup.
- claude_desktop_config.json of Desktop's own folder (the same place with Claude in
  place of Claude-3p; %APPDATA%\\Claude on Windows): under mcpServers, the entry whose
  command ends in archestra and whose args start with mcp-gateway. A setup made with
  the LLM proxy off added it, with the archestra program.
- ~/.claude/settings.json (or $CLAUDE_CONFIG_DIR/settings.json) and
  ~/.archestra/claude-appa-permissions.json (or
  $CLAUDE_CONFIG_DIR/.archestra/claude-appa-permissions.json): permissions.allow rules
  recorded under the gateway's SERVER_NAME from managedMcpServers.
- local-agent-mode-sessions/*/*/cowork_plugins/marketplaces/local-desktop-app-uploads/archestra-appa-permissions:
  local Cowork plugin auto-allowing internal guardrails tools, registered in
  cowork_plugins/installed_plugins.json and cowork_settings.json.`,
    remove: `${program ? `${program.remove}\n\n### Otherwise, by hand\n\n` : ""}- Ask the user to finish active tasks and quit Claude Desktop. Do not force it to close.
- Delete the setup's profiles in configLibrary, and the copies, that step 1 found. Leave
  every other file there.
- In configLibrary/_meta.json, remove the entry of each profile you deleted, and remove
  appliedId if it is the id of one. A copy alone changes nothing here. If there is no file
  configLibrary/${CLAUDE_DESKTOP_PROFILE_ID}.json, a run before this one can have
  stopped halfway: remove the entry and appliedId with that id too.
- Only if you removed appliedId: remove deploymentMode from claude_desktop_config.json when
  it is 3p. That mode needs a profile. When appliedId in
  configLibrary/_meta.json.before-archestra is a profile of the user's own that still has
  its file and its entry in _meta.json, do not put it back yourself. End your report with
  its name and with steps that the user can do without you: to use that third-party profile,
  quit Claude Desktop, set appliedId to that id in _meta.json and deploymentMode to 3p in
  claude_desktop_config.json (give both full paths), and open it again.
- In claude_desktop_config.json of Desktop's own folder, remove that mcpServers entry,
  if it is there. Leave every other entry.
- Read the SERVER_NAME entry from ~/.archestra/claude-appa-permissions.json (or
  $CLAUDE_CONFIG_DIR/.archestra/claude-appa-permissions.json), remove only those recorded
  rules from permissions.allow in ~/.claude/settings.json (or $CLAUDE_CONFIG_DIR/settings.json),
  and then remove SERVER_NAME from claude-appa-permissions.json.
- Under local-agent-mode-sessions/*/*, delete
  cowork_plugins/marketplaces/local-desktop-app-uploads/archestra-appa-permissions and
  remove archestra-appa-permissions@local-desktop-app-uploads from
  cowork_plugins/installed_plugins.json and cowork_settings.json.
- Then the user reopens Claude Desktop.`,
    finish:
      "Ask the user to check Settings > Connectors and Settings > Plugins, and to remove the gateway or the shared marketplace there if either is still listed.",
  });
}

function genericInstructions(target: DeploymentTarget): string {
  const { base, host } = target;
  return instructions({
    target,
    label: "This App",
    inventory: `Work out which app and version you are running in, then check its config for:
- MCP servers whose URL starts with ${base}/mcp/.
- Skills or a skills marketplace cloned from ${host}/skills/.
- A model provider base URL that points at ${base}, and any x-archestra-* headers.
- Environment variables or tokens the setup added for these (look for ${ARCHESTRA_TOKEN_PREFIX} keys).`,
    remove: `- Remove each MCP server entry and skills folder or marketplace found above.
- For the model provider, set the base URL back to the provider's default (remove the
  override) and keep the provider, model and the user's own API key.
- Remove ${ARCHESTRA_TOKEN_PREFIX} keys and x-archestra-* headers the setup added.
- If the app keeps these settings in its UI, tell the user exactly where to change them.`,
    finish: "Reload or restart the app if it needs to.",
  });
}

/** OpenCode and Kilo Code: one layout, from the family descriptor. */
function openCodeFamilyGuardClient(client: OpenCodeFamilyDescriptor) {
  const configDir = `\${XDG_CONFIG_HOME:-~/.config}/${client.dir}`;
  const state = `~/.archestra/${client.stateName}`;
  const mcpAddFile = client.mcpAddConfigFile;
  return {
    binary: client.binary,
    inventory: `- Config: ${configDir}/${client.configFile}${mcpAddFile ? ", the file setup writes" : ""}. The gateway is the mcp
  entry whose URL starts with {{BASE}}/mcp/. The proxy is a provider entry whose
  options.baseURL (V1) or settings.baseURL (V2 providers) points at {{HOST}}, or x-archestra-* headers added to a provider.
${mcpAddFile ? `  Check ${mcpAddFile} in the same folder too: ${client.binary} mcp add writes there, and it can have comments.\n` : ""}- Skills: the folder ${configDir}/skills/MARKETPLACE cloned from {{HOST}}/skills/.
- Routing plugin: ${configDir}/plugins/archestra-llm-proxy.js.`,
    manual: `- ${client.binary} mcp logout SERVER_NAME, then remove mcp.SERVER_NAME from ${client.configFile}${mcpAddFile ? ` (or ${mcpAddFile},\n  editing it as text so its comments stay)` : ""}.
- Delete the skills folder named above.
- If ${state}-primary-state.json exists, restore its sections and fields
  into ${client.configFile}: null means delete the field or provider entry. Then delete
  that state file and ${state}-primary.key.
- Otherwise, remove the provider entry that points at {{HOST}}, or only the baseURL and
  x-archestra-* headers that were added to the user's own provider.
- Routing plugin: if ${state}-routing-plugin-state.json says the plugin
  file existed before, restore its saved content; otherwise delete archestra-llm-proxy.js.
  Then delete the state file and any ${state}-*.key file.`,
    finish: `Do not restart ${client.label} from inside this conversation. Tell the user to close ${client.label} and launch ${client.binary} in a new terminal.`,
  };
}
