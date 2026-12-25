/**
 * The command that installs the `archestra` program on a device. It runs a
 * script of the deployment (`/api/archestra-cli/install.sh` or
 * `install.ps1`), which downloads the program for this system to a new
 * folder of its own and runs `archestra install`. That copies the program
 * to the home folder, puts it on the PATH, and runs it in the background,
 * where it keeps itself up to date. It needs no sign-in: the MCP bridge
 * stays off. Nothing in the current folder can be in the way.
 *
 * `baseUrl` is the connection base URL, the one the MCP gateway and the LLM
 * proxy use. The program takes the deployment address: that URL without its
 * `/v1`.
 *
 * - macOS and Linux share one command: `sh -s --` passes the rest of the
 *   line to the script.
 * - Windows gets a PowerShell command that works in Windows PowerShell 5.1.
 *   `iex` takes no arguments, so the address goes in an environment
 *   variable.
 * - Each line is short, so the command reads well where it wraps in a dialog.
 */
export function installCommand(baseUrl: string, windows: boolean): string {
  const origin = deploymentAddress(baseUrl);
  const scripts = `${origin}/api/archestra-cli`;
  if (windows) {
    return (
      `$env:ARCHESTRA_URL = '${origin}'; \`\n` +
      `  irm ${scripts}/install.ps1 | iex`
    );
  }
  return (
    `curl -fsSL ${scripts}/install.sh \\\n` + `  | sh -s -- --url ${origin}`
  );
}

/**
 * The command that installs the `archestra` CLI and signs it in to this
 * deployment: {@link installCommand}, then `archestra login`, by the full
 * path of the installed program (the terminal does not have the new PATH
 * yet). The login then connects the agents on the computer. A computer that
 * has the CLI runs the same command: the install brings the program up to
 * date, and the login connects it.
 *
 * - `--url` names this deployment for the login, whatever context is current.
 * - `setupCode`, from the page that shows the command: copying the command is
 *   the approval, so the login signs in with no browser, which also works on
 *   a computer that has none. Without it the login opens the approval in the
 *   browser. See {@link withSetupCode}.
 * - Windows PowerShell 5.1 has no `&&`: the parts go one after the other.
 */
export function loginCommand(
  baseUrl: string,
  windows: boolean,
  setupCode?: string,
): string {
  const origin = deploymentAddress(baseUrl);
  return withSetupCode({
    install: installCommand(baseUrl, windows),
    run: `login --url ${origin}`,
    windows,
    setupCode,
  });
}

/**
 * The command that sets up the MCP bridge on a device: {@link installCommand},
 * then `archestra bridge start`, by the full path of the installed program
 * (the terminal does not have the new PATH yet). That signs in and turns the
 * MCP bridge on.
 *
 * - `setupCode`, from the setup dialog that shows the command: copying the
 *   command is the approval, so the program signs in with it and no approval
 *   page opens. See {@link withSetupCode}.
 * - Windows PowerShell 5.1 has no `&&`: the parts go one after the other.
 */
export function bridgeCommand(
  baseUrl: string,
  windows: boolean,
  setupCode?: string,
): string {
  const origin = deploymentAddress(baseUrl);
  return withSetupCode({
    install: installCommand(baseUrl, windows),
    run: `bridge start --url ${origin}`,
    windows,
    setupCode,
  });
}

/**
 * The install, then the installed program with `run`. A setup code goes in
 * the program's environment (`ARCHESTRA_SETUP_CODE`), never on its command
 * line, where another user of the computer could read it (`ps`). On macOS and
 * Linux it is set for that one program only; on Windows it is set for the
 * session, then removed. It goes on a line of its own, so it is never broken
 * in the middle.
 */
function withSetupCode(params: {
  install: string;
  run: string;
  windows: boolean;
  setupCode?: string;
}): string {
  const { install, run, windows, setupCode } = params;
  if (windows) {
    const program = `& "$env:USERPROFILE\\.archestra\\bin\\archestra.exe" \`\n    ${run}`;
    if (!setupCode) return `${install}; \`\n  ${program}`;
    return (
      `${install}; \`\n` +
      `  $env:${SETUP_CODE_VARIABLE} = '${setupCode}'; \`\n` +
      `  ${program}; \`\n` +
      `  Remove-Item Env:${SETUP_CODE_VARIABLE}`
    );
  }
  const program = `~/.archestra/bin/archestra ${run}`;
  if (!setupCode) return `${install} && \\\n  ${program}`;
  return (
    `${install} && \\\n` +
    `  ${SETUP_CODE_VARIABLE}=${setupCode} \\\n` +
    `    ${program}`
  );
}

/** The environment variable the program reads a setup code from. */
const SETUP_CODE_VARIABLE = "ARCHESTRA_SETUP_CODE";

/** The deployment address: the connection base URL without its `/v1`. */
function deploymentAddress(baseUrl: string): string {
  return baseUrl.replace(/\/+$/, "").replace(/\/v1$/, "");
}

/**
 * Removes the `archestra` program from the device: it stops the program in
 * the background with the MCP bridge, takes it out of the start at login,
 * asks Archestra to remove the device, and deletes its files. The install
 * puts the program on the PATH on every system, so the bare name works in
 * any new terminal or PowerShell window.
 */
export const UNINSTALL_COMMAND = "archestra uninstall";

/**
 * Says whether the MCP bridge runs on the device, which Archestra it is
 * linked to and where its log is. Then the command that starts it.
 */
export const BRIDGE_STATUS_COMMAND = "archestra bridge status";
export const BRIDGE_START_COMMAND = "archestra bridge start";

/**
 * Gets the `archestra` program that the deployment serves now, and starts
 * it in the background again.
 */
const UPDATE_COMMAND = "archestra update";

/**
 * How the user gets the program that the deployment serves onto a device,
 * in three parts, so a page can show the command as code.
 *
 * `programAutoUpdate` says whether the MCP bridge of the device updates by
 * itself: the deployment left auto-update on, and the program the device
 * runs can do it. Everywhere else the user runs the command.
 */
export function programUpdateInstruction(device: {
  programAutoUpdate: boolean;
}): { before: string; command: string; after: string } {
  return {
    before: device.programAutoUpdate
      ? "The device updates by itself when no tool call is running. To update now, run "
      : "Run ",
    command: UPDATE_COMMAND,
    after: " in a terminal on that device.",
  };
}
