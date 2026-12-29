import {
  CONNECT_SETUP_PARTS,
  INSTALLER_CLIENT_IDS,
} from "@archestra/shared/connection-setup";
import { SETUP_STOPPED_EXIT_CODE } from "../types";

/**
 * Public bootstrap: secrets stay in process memory; only the approved script
 * reaches disk.
 *
 * No route serves it any more, and it speaks the old protocol: it starts a
 * request with no loopback redirect and polls `/api/client-connections/poll`,
 * which answers 410 now. A port to the `archestra` app must move it to the
 * loopback sign-in (`routes/client-connection/README.md`).
 */
export const CLIENT_CONNECTION_INSTALLER = String.raw`#!/usr/bin/env node
const { spawn, spawnSync } = require('node:child_process');
const { createHash } = require('node:crypto');
const { closeSync, openSync, readSync } = require('node:fs');
const { mkdtemp, open, writeFile, readFile, rm, access } = require('node:fs/promises');
const { hostname, tmpdir, homedir } = require('node:os');
const { join } = require('node:path');

async function main() {
  const args = process.argv.slice(2);
  const value = (flag) => { const i = args.indexOf(flag); return i < 0 ? undefined : args[i + 1]; };
  if (args.includes('--help')) {
    console.log('Usage: node connect.cjs --url https://deployment.example --client ${INSTALLER_CLIENT_IDS.join("|")} [--exclude ${CONNECT_SETUP_PARTS.join(",")}] [--gateway <slug>] [--plugins <slug,...>] [--no-open]');
    return;
  }
  const origin = new URL(value('--url'));
  if (origin.username || origin.password || origin.search || origin.hash || origin.pathname !== '/') throw new Error('Use the deployment origin without credentials, a path, query, or fragment.');
  if (origin.protocol !== 'https:' && !(origin.protocol === 'http:' && (['localhost', '127.0.0.1', '[::1]'].includes(origin.hostname) || origin.hostname.endsWith('.localhost')))) throw new Error('Use HTTPS (HTTP is allowed only on loopback for local development).');
  const networkOrigin = new URL(origin);
  if (networkOrigin.hostname.endsWith('.localhost')) networkOrigin.hostname = '127.0.0.1';
  const clientId = value('--client');
  const setupToken = value('--setup-token');
  if (setupToken && (clientId !== 'claude-desktop' || !/^archestra_con_[A-Za-z0-9_-]{32,43}$/.test(setupToken))) throw new Error('Invalid Desktop setup ticket.');
  if (!${JSON.stringify(INSTALLER_CLIENT_IDS)}.includes(clientId)) throw new Error('Choose --client ${INSTALLER_CLIENT_IDS.slice(0, -1).join(", ")}, or ${INSTALLER_CLIENT_IDS.at(-1)}.');
  const exclude = (value('--exclude') ?? '').split(',').filter(Boolean);
  if (exclude.some(part => !${JSON.stringify(CONNECT_SETUP_PARTS)}.includes(part))) throw new Error('--exclude takes a comma-separated list of ${CONNECT_SETUP_PARTS.join(", ")}.');
  // Picks from the Connect page; the browser approval starts from them.
  const gateway = value('--gateway');
  if (gateway !== undefined && !/^[A-Za-z0-9_-]{1,128}$/.test(gateway)) throw new Error('--gateway takes a gateway slug.');
  const plugins = value('--plugins')?.split(',').filter(Boolean);
  if (plugins?.some(slug => !/^[A-Za-z0-9._-]{1,128}$/.test(slug))) throw new Error('--plugins takes a comma-separated list of plugin slugs.');
  const platform = { darwin: 'macos', linux: 'linux', win32: 'windows' }[process.platform];
  if (!platform) throw new Error('Supported operating systems: macOS, Linux, Windows.');
  if (typeof fetch !== 'function') throw new Error('Node.js 18 or newer is required.');
  if (clientId === 'claude-desktop' && !args.includes('--desktop-terminal')) {
    if (platform === 'linux' && spawnSync('which', ['claude-desktop'], { stdio: 'ignore' }).status !== 0) {
      throw new Error('Run Desktop setup in a terminal on the computer where Claude Desktop is installed. Cowork code execution runs in an isolated environment. Use the setup command in your own host terminal.');
    }
    await openDesktopTerminal({ origin: origin.origin, platform, noOpen: args.includes('--no-open'), setupToken });
    return;
  }
  if (setupToken) {
    finishSetup(await applySetup({ scriptPath: '/api/connection-setups/script/' + setupToken, origin: networkOrigin, platform }), platform);
    return;
  }
  const releaseLock = await acquireConnectionLock({ origin: origin.origin, clientId, platform });
  let ending;
  try {
    ending = await runConnection({ args, clientId, exclude, gateway, plugins, networkOrigin, origin, platform });
  } finally {
    await releaseLock();
  }
  // After the lock: the sign-in and the agent it starts can run for a long time.
  finishSetup(ending, platform);
}
async function sleepAtLeast(ms) {
  const end = process.hrtime.bigint() + BigInt(ms) * 1000000n;
  for (;;) {
    const left = Number(end - process.hrtime.bigint()) / 1e6;
    if (left <= 0) return;
    await new Promise(resolve => setTimeout(resolve, left < 1 ? 1 : left));
  }
}
async function runConnection({ args, clientId, exclude, gateway, plugins, networkOrigin, origin, platform }) {
  const request = async (path, body) => {
    const response = await fetch(new URL(path, networkOrigin), { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body), redirect: 'error', signal: AbortSignal.timeout(15000) });
    if (!response.ok) { const error = new Error('Connection request failed (HTTP ' + response.status + '). Restart the installer or check the deployment URL.'); error.retryable = response.status === 429 || response.status >= 500; throw error; }
    return response.json();
  };
  const deviceName = hostname().trim().slice(0, 64);
  const started = await request('/api/client-connections', { clientId, platform, ...(exclude.length ? { exclude } : {}), ...(gateway ? { gateway } : {}), ...(plugins ? { plugins } : {}), ...(deviceName ? { deviceName } : {}) });
  if (exclude.length) console.log('Leaving out: ' + exclude.join(', ') + '.');
  if (!Number.isSafeInteger(started.interval) || started.interval < 1 || started.interval > 600) throw new Error('Invalid polling interval.');
  const pollIntervalMs = started.interval * 1000;
  const verificationUrl = new URL(started.verificationPath, origin);
  if (verificationUrl.origin !== origin.origin || !/^[A-Za-z0-9_-]{43}$/.test(started.deviceCode)) throw new Error('Invalid connection response.');
  console.log('Open ' + verificationUrl.href);
  console.log('Check that the browser shows code ' + started.userCode + ', then review and approve the setup.');
  console.log('Waiting for browser approval. Press Ctrl+C to cancel.');
  if (!args.includes('--no-open')) await openApprovalBrowser(verificationUrl.href);
  const deadline = Math.min(Date.parse(started.expiresAt), Date.now() + 600000);
  if (!Number.isFinite(deadline)) throw new Error('Invalid connection expiry.');
  while (Date.now() < deadline) {
    await sleepAtLeast(pollIntervalMs);
    let state;
    try { state = await request('/api/client-connections/poll', { deviceCode: started.deviceCode }); }
    catch (error) {
      if (certificateError(error)) throw error;
      if (!error.retryable && !(error instanceof TypeError) && error.name !== 'TimeoutError') throw error;
      console.log('Deployment temporarily unavailable. Retrying while approval is pending...');
      await new Promise(resolve => setTimeout(resolve, 7000));
      continue;
    }
    if (state.status === 'pending') continue;
    if (state.status !== 'approved') throw new Error('Connection ' + state.status + '. Start the installer again when ready.');
    console.log('Browser approval confirmed.');
    const scriptPath = '/api/connection-setups/script/archestra_con_' + started.deviceCode;
    return applySetup({ scriptPath, origin: networkOrigin, platform });
  }
  throw new Error('Connection expired. Start the installer again.');
}
function commandOnPath(name) {
  const found = spawnSync('which', [name], { encoding: 'utf8' });
  if (!found || found.status !== 0 || !found.stdout) return '';
  const line = String(found.stdout).trim().split('\n')[0];
  return line.indexOf(name) === -1 ? '' : line;
}
async function pathExists(filePath) {
  try { await access(filePath); return true; } catch { return false; }
}
async function selectBrowserLaunch(url) {
  if (process.platform === 'darwin') return { command: 'open', args: [url] };
  if (process.platform === 'win32') return { command: 'rundll32.exe', args: ['url.dll,FileProtocolHandler', url] };
  const wsl = process.platform === 'linux' && (process.env.WSL_DISTRO_NAME || process.env.WSL_INTEROP);
  if (wsl) {
    const view = commandOnPath('wslview');
    if (view) return { command: view, args: [url] };
    if (process.env.WSL_INTEROP) {
      const windowsRundll = '/mnt/c/Windows/System32/rundll32.exe';
      const rundll = commandOnPath('rundll32.exe') || (await pathExists(windowsRundll) ? windowsRundll : '');
      if (rundll) return { command: rundll, args: ['url.dll,FileProtocolHandler', url], interop: true };
    }
  }
  return { command: 'xdg-open', args: [url] };
}
function classifySpawnError(error) {
  const code = error && error.code;
  if (code === 'EACCES') return 'eacces';
  if (code === 'ENOEXEC') return 'enoexec';
  return 'error';
}
function spawnBrowser(command, args) {
  return new Promise((resolve) => {
    let child;
    try {
      child = spawn(command, args, { stdio: 'ignore' });
    } catch (error) {
      resolve(classifySpawnError(error));
      return;
    }
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(value);
    };
    const timer = setTimeout(() => {
      child.unref();
      finish('timeout');
    }, 5000);
    child.once('error', (error) => finish(classifySpawnError(error)));
    child.once('exit', (code) => finish(code === 0 ? 'ok' : 'exit'));
  });
}
async function openApprovalBrowser(url) {
  const launch = await selectBrowserLaunch(url);
  const failed = () => console.log('Browser did not open. Use the approval URL above.');
  if (!launch) { failed(); return; }
  const result = await spawnBrowser(launch.command, launch.args);
  if (result === 'ok') return;
  if (result === 'eacces') { failed(); return; }
  if (result === 'enoexec' && launch.interop && process.env.WSL_INTEROP && await pathExists('/init')) {
    const bridged = await spawnBrowser('/init', [launch.command].concat(launch.args));
    if (bridged === 'ok') return;
  }
  failed();
}
async function acquireConnectionLock({ origin, clientId, platform }) {
  const configClient = clientId === 'chatgpt' ? 'codex' : clientId;
  const digest = createHash('sha256').update(origin + '\n' + configClient + '\n' + platform).digest('hex').slice(0, 24);
  const lockPath = join(tmpdir(), 'archestra-connect-' + digest + '.lock');
  const staleAfterMs = 15 * 60 * 1000;
  let handle;
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      handle = await open(lockPath, 'wx', 0o600);
      break;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
      let owner;
      try { owner = JSON.parse(await readFile(lockPath, 'utf8')); } catch {}
      const createdAt = Number(owner?.createdAt);
      const stale = !Number.isFinite(createdAt) || Date.now() - createdAt > staleAfterMs;
      if (!stale && Number.isSafeInteger(owner?.pid) && processIsRunning(owner.pid)) {
        throw new Error('Another connection installer is already running for this deployment and client. Keep its approval URL open. Do not start a second installer.');
      }
      if (attempt === 1) break;
      await rm(lockPath, { force: true });
    }
  }
  if (!handle) throw new Error('Could not acquire the connection installer lock. Retry after the existing installer exits.');
  await handle.writeFile(JSON.stringify({ pid: process.pid, createdAt: Date.now() }) + '\n');
  await handle.close();
  let released = false;
  return async () => {
    if (released) return;
    released = true;
    try {
      const owner = JSON.parse(await readFile(lockPath, 'utf8'));
      if (owner.pid === process.pid) await rm(lockPath, { force: true });
    } catch {}
  };
}
function processIsRunning(pid) {
  try { process.kill(pid, 0); return true; }
  catch (error) { return error.code === 'EPERM'; }
}
async function applySetup({ scriptPath, origin, platform }) {
  const response = await fetch(new URL(scriptPath, origin), { redirect: 'error', signal: AbortSignal.timeout(120000) });
  if (!response.ok) throw new Error('Approved setup could not be downloaded (HTTP ' + response.status + '). Start the installer again.');
  const directory = await mkdtemp(join(tmpdir(), 'client-connect-'));
  try {
    const filename = join(directory, platform === 'windows' ? 'setup.ps1' : 'setup.sh');
    const script = await response.text();
    // Windows PowerShell 5.1 reads a BOM-less .ps1 in the system ANSI codepage,
    // garbling the banner's Unicode mark and the startup-guard body the script
    // installs. A UTF-8 BOM makes powershell.exe -File decode it correctly.
    await writeFile(filename, platform === 'windows' ? '\uFEFF' + script : script, { mode: 0o600 });
    const lineCount = script.trimEnd().split(/\r?\n/).length;
    const marker = /^# archestra-ending: (\S+)$/m.exec(script);
    console.log('Downloaded approved setup (' + lineCount + ' lines). Applying now.');
    const child = platform === 'windows'
      ? spawnSync('powershell.exe', ['-NoProfile', '-ExecutionPolicy', 'Bypass', '-File', filename], { stdio: 'inherit', env: windowsPowerShellEnv(installerEnv) })
      : spawnSync('bash', [filename], { stdio: 'inherit', env: installerEnv });
    if (child.status === ${SETUP_STOPPED_EXIT_CODE}) throw new Error('Setup stopped.');
    if (child.error || child.status !== 0) throw new Error('Setup failed. Review the output above and start the installer again after fixing the problem.');
    if (marker) return JSON.parse(Buffer.from(marker[1], 'base64').toString('utf8'));
    console.log('Setup applied. Restart or reload your client if needed. Complete its MCP sign-in if prompted.');
    return null;
  } finally { await rm(directory, { recursive: true, force: true }); }
}
// Tells the script to leave its ending to finishSetup.
const installerEnv = { ...process.env, ARCHESTRA_CONNECT_INSTALLER: '1' };
// Started from a PowerShell 7 window, Node.js inherits pwsh's PSModulePath,
// which lists PowerShell 7's own module folders first. Windows PowerShell 5.1
// would autoload pwsh's Microsoft.PowerShell.Security (Get-Acl, Set-Acl) from
// it and fail to load it, stopping the setup at its first Set-Acl. Drop those
// folders, as pwsh does when it starts powershell.exe itself.
function windowsPowerShellEnv(env) {
  const key = Object.keys(env).find(name => name.toUpperCase() === 'PSMODULEPATH');
  if (!key) return env;
  const { [key]: modulePath, ...rest } = env;
  const paths = modulePath.split(';').filter(path => path && !/(^|[\\/])PowerShell([\\/]|$)/i.test(path));
  return paths.length ? { ...rest, [key]: paths.join(';') } : rest;
}
// The end of a run: what was set up, then what is left. With a terminal it
// offers to run the sign-in and then to start the agent; without one (an agent
// or CI ran the installer) it prints the commands instead.
function finishSetup(ending, platform) {
  if (!ending) return;
  const paint = (code, text) => process.stdout.isTTY && !process.env.NO_COLOR ? '\x1b[' + code + 'm' + text + '\x1b[0m' : text;
  const summary = ending.signIn && ending.label === 'Grok'
    ? 'Grok connection settings are saved. Browser authorization can be completed or renewed below.'
    : ending.signIn
    ? ending.label + ' connection settings are saved. MCP sign-in is still required.'
    : ending.label === 'Grok'
    ? 'Grok connection settings are saved. A successful model request has not been verified.'
    : ending.label + ' is connected to ' + ending.appName + '.';
  console.log('\n' + paint('1;32', summary));
  if (ending.parts.length) {
    const width = Math.max(...ending.parts.map(part => part.name.length));
    console.log('\n' + ending.parts.map(part => '  ' + paint('1', part.name.padEnd(width)) + '   ' + part.detail).join('\n'));
  }
  if (ending.notes.length) console.log('\nGood to know:\n' + ending.notes.map(note => '  - ' + note).join('\n'));
  if (ending.optionalInstructions) {
    const child = spawnSync(process.execPath, ['-e', ending.optionalInstructions], { stdio: 'inherit' });
    if (child.error || child.status !== 0) console.log('Could not print optional environment variables. Your saved provider configuration is unchanged.');
  }
  const terminal = openTerminal();
  try {
    if (ending.signIn) {
      console.log('\n' + paint('1', 'Authorize ' + ending.label + ' for the "' + ending.signIn.gatewayName + '" MCP gateway'));
      const piReconnect = ending.signIn.command?.length === 2 && ending.signIn.command[0] === 'arcpi' && ending.signIn.command[1] === '--reconnect';
      // A Node.js helper the setup installed in the home directory runs with
      // this Node.js on every platform, without a shell to expand its path.
      const nodeHelper = !piReconnect && ending.signIn.command?.[0] === 'node' && /^~\/[\w./-]+$/.test(ending.signIn.command[1] ?? '');
      const grokSignIn = !piReconnect && !nodeHelper && ending.signIn.command?.[0] === 'node' && ending.label === 'Grok';
      const windowsLine = !piReconnect && !nodeHelper && !grokSignIn && ending.signIn.command && platform === 'windows' ? windowsCommandLine(ending.signIn.command) : null;
      const runnable = ending.signIn.command && (piReconnect || nodeHelper || grokSignIn || platform !== 'windows' || windowsLine !== null);
      const signInQuestion = piReconnect
        ? '  Authorize now? Keep your existing Pi login or choose to sign in again. [Y/n] '
        : '  Authorize now? This opens ' + ending.appName + ' in your browser. [Y/n] ';
      if (runnable && terminal !== null && ask(terminal, signInQuestion)) {
        const child = piReconnect
          ? spawnSync(process.execPath, [join(homedir(), '.archestra', 'pi', 'launch.cjs'), '--reconnect'], { stdio: [terminal, 'inherit', 'inherit'], shell: false })
          : nodeHelper
          ? spawnSync(process.execPath, [join(homedir(), ...ending.signIn.command[1].slice(2).split('/')), ...ending.signIn.command.slice(2)], { stdio: [terminal, 'inherit', 'inherit'], shell: false })
          : grokSignIn
          ? spawnSync(process.execPath, ending.signIn.command.slice(1), { stdio: [terminal, 'inherit', 'inherit'], shell: false })
          : windowsLine !== null
          ? spawnSync(windowsLine, { stdio: [terminal, 'inherit', 'inherit'], shell: true })
          : spawnSync(ending.signIn.command[0], ending.signIn.command.slice(1), { stdio: [terminal, 'inherit', 'inherit'] });
        console.log(!child.error && child.status === 0 ? paint('1;32', '  Signed in.') : '  Sign-in did not finish. ' + ending.signIn.howTo);
        if (ending.label === 'Grok' && (child.error || child.status !== 0)) {
          process.exitCode = child.status || 1;
          console.log('Grok setup is incomplete: MCP authorization failed. Settings were preserved. Finish gateway authorization before signing in to the provider or starting Grok.');
          return;
        }
      } else console.log('  ' + (grokSignIn ? 'Fresh authorization skipped. Any existing native login was kept unchanged, but was not rechecked. Authorize later with: ' : '') + ending.signIn.text);
    }
    let providerSignInFailed = false;
    if (ending.providerSignIn) {
      const login = ending.providerSignIn;
      console.log('\n' + paint('1', 'Sign in to ' + login.label));
      console.log('This is separate from MCP gateway authorization. Existing profile credentials are not copied.');
      const nodeHelper = login.command?.length === 2 && login.command[0] === 'node' && /^~\/[\w./-]+$/.test(login.command[1]);
      if (ending.label === 'Grok') console.log('Your existing native login is reused and refreshed by Grok. Renew it here only if needed.');
      if (nodeHelper && terminal !== null && ask(terminal, ending.label === 'Grok' ? '  Renew native login now? [y/N] ' : '  Sign in now? [Y/n] ', ending.label !== 'Grok')) {
        const child = spawnSync(process.execPath, [join(homedir(), ...login.command[1].slice(2).split('/'))], { stdio: [terminal, 'inherit', 'inherit'], shell: false });
        providerSignInFailed = !!child.error || child.status !== 0;
        if (providerSignInFailed) process.exitCode = child.status || 1;
        console.log(providerSignInFailed ? '  Subscription sign-in did not finish. ' + login.howTo : paint('1;32', '  Native sign-in finished. Proxy guardrails admission is still pending the first model response.'));
      } else console.log('  Native sign-in skipped. Existing native login was kept; Grok will check and refresh it when needed. ' + login.text + '\n  ' + login.howTo);
    }
    const nativeLaunch = ending.launch?.command?.[0] === 'node';
    if (nativeLaunch && ending.label === 'Grok' && terminal !== null) console.log(ending.providerSignIn ? 'Managed start reuses your native subscription login and model selection. Guardrails admission awaits the first proxy response.' : 'Managed start requires the selected provider LLM credential. MCP login alone is not sufficient; missing API credentials stop before Grok opens.');
    const shell = !nativeLaunch && ending.launch && terminal !== null ? launchShell(platform) : null;
    if (!providerSignInFailed && (nativeLaunch || shell) && terminal !== null && ask(terminal, '\n' + paint('1', 'Start ' + ending.label + ' now?') + ' [Y/n] ')) {
      console.log('');
      // Ctrl+C belongs to the agent now. Without a listener it would also end
      // this process, and the shell would take the keyboard back from the agent.
      const keepRunning = () => {};
      process.on('SIGINT', keepRunning);
      try {
        // An interactive shell loads the profile wrapper the setup installed,
        // so the agent starts exactly as it will from a new terminal.
        const child = nativeLaunch
          ? spawnSync(process.execPath, ending.launch.command.slice(1), { stdio: [terminal, 'inherit', 'inherit'], shell: false })
          : spawnSync(shell, ['-ic', ending.launch.text], { stdio: [terminal, 'inherit', 'inherit'] });
        if (nativeLaunch && (child.error || child.status !== 0)) {
          process.exitCode = child.status || 1;
          console.log('Grok did not finish successfully. Connection settings remain saved; this is not a readiness confirmation.');
        }
        if (!child.error) return;
      } finally { process.removeListener('SIGINT', keepRunning); }
    }
  } finally { if (terminal !== null) closeSync(terminal); }
  // The command is the last thing printed, so it is the first thing seen. The
  // rules set it apart from the setup output above it.
  const rule = paint('2', (platform === 'windows' ? '-' : '\u2500').repeat(60));
  const next = ending.launch
    ? paint('1;33', 'Next: open a new terminal and run:') + '\n\n  ' + paint('1;36', ending.launch.text)
    : paint('1;33', 'Next: open ' + ending.label + ' to start using ' + ending.appName + '.');
  console.log('\n' + rule + '\n' + next + '\n' + rule);
}
// The guard wraps the agent in the bash and zsh profiles. On Windows the agent
// is left to a new terminal.
function launchShell(platform) {
  if (platform === 'windows') return null;
  const shell = process.env.SHELL ?? '';
  if (/\/(bash|zsh)$/.test(shell)) return shell;
  return spawnSync('bash', ['-c', 'exit 0'], { stdio: 'ignore' }).status === 0 ? 'bash' : null;
}
// Windows starts npm .cmd shims only through cmd.exe. With shell: true, Node
// joins an argument list unescaped (deprecated as DEP0190), so cmd.exe gets one
// line instead, and only when no part needs quoting. A gateway name such as
// r&d_(prod) is printed for the person to run.
function windowsCommandLine(parts) {
  return parts.every(part => /^[\w.:@=+\/-]+$/.test(part)) ? parts.join(' ') : null;
}
// stdin is the download pipe, so questions go to the terminal itself.
function openTerminal() {
  if (!process.stdout.isTTY) return null;
  try { return openSync(process.platform === 'win32' ? '\\\\.\\CONIN$' : terminalDevice(), 'r+'); } catch { return null; }
}
// macOS kqueue rejects /dev/tty (EINVAL), which crashes Bun-built sign-in
// commands such as claude mcp login, so hand them the real device instead.
function terminalDevice() {
  if (process.platform !== 'darwin') return '/dev/tty';
  const name = spawnSync('ps', ['-o', 'tty=', '-p', String(process.pid)], { encoding: 'utf8' }).stdout?.trim();
  return name && name !== '??' ? '/dev/' + name : '/dev/tty';
}
// Enter or anything but "n" means yes.
function ask(terminal, question, defaultYes = true) {
  process.stdout.write(question);
  const byte = Buffer.alloc(1);
  let answer = '';
  for (;;) {
    let read;
    try { read = readSync(terminal, byte, 0, 1, null); } catch { return false; }
    if (read === 0 || byte[0] === 10) break;
    answer += byte.toString('utf8');
  }
  return defaultYes ? !/^\s*n/i.test(answer) : /^\s*y/i.test(answer);
}
async function openDesktopTerminal({ origin, platform, noOpen, setupToken }) {
  // Desktop owns the agent process. A separate OS terminal survives its restart.
  // A reviewed download can also carry a short-lived, one-time setup ticket.
  const directory = await mkdtemp(join(tmpdir(), 'desktop-connect-'));
  const bootstrap = join(directory, 'connect.cjs');
  await writeFile(bootstrap, await readFile(__filename), { mode: 0o600 });
  const cliArgs = [bootstrap, '--url', origin, '--client', 'claude-desktop', '--desktop-terminal'];
  if (noOpen) cliArgs.push('--no-open');
  if (setupToken) cliArgs.push('--setup-token', setupToken);
  const psQuote = value => "'" + value.replace(/'/g, "''") + "'";
  const shQuote = value => "'" + value.replace(/'/g, "'\\''") + "'";
  let command, launchArgs;
  if (platform === 'windows') {
    const launcher = join(directory, 'connect.ps1');
    await writeFile(launcher, '& ' + [process.execPath, ...cliArgs].map(psQuote).join(' ') + '\n', { mode: 0o600 });
    command = 'powershell.exe';
    launchArgs = ['-NoProfile', '-Command', "Start-Process powershell.exe -ArgumentList @('-NoProfile','-NoExit','-ExecutionPolicy','Bypass','-File'," + psQuote('"' + launcher + '"') + ")"];
  } else {
    const launcher = join(directory, platform === 'macos' ? 'Connect.command' : 'connect.sh');
    await writeFile(launcher, '#!/usr/bin/env bash\n' + [process.execPath, ...cliArgs].map(shQuote).join(' ') + '\n', { mode: 0o700 });
    if (platform === 'macos') { command = 'open'; launchArgs = ['-a', 'Terminal', launcher]; }
    else {
      command = ['x-terminal-emulator', 'gnome-terminal', 'konsole', 'xterm'].find(name => spawnSync('which', [name], { stdio: 'ignore' }).status === 0);
      if (!command) { await rm(directory, { recursive: true, force: true }); throw new Error('Open a host terminal and run the same command with --desktop-terminal.'); }
      launchArgs = command === 'gnome-terminal' ? ['--', 'bash', launcher] : ['-e', 'bash', launcher];
    }
  }
  const child = spawn(command, launchArgs, { detached: true, stdio: ['ignore', 'ignore', 'pipe'] });
  let diagnostic = '';
  child.stderr.on('data', chunk => { diagnostic = (diagnostic + chunk.toString()).slice(-2000); });
  await new Promise((resolve, reject) => {
    // open/Start-Process exit after handoff; Linux terminal emulators may stay alive.
    const timeout = platform === 'linux' ? setTimeout(resolve, 2000) : undefined;
    child.once('error', error => { clearTimeout(timeout); reject(error); });
    child.once('exit', code => {
      clearTimeout(timeout);
      if (code !== 0) reject(new Error('Could not open the setup terminal. Run setup in your host terminal. ' + diagnostic.trim()));
      else resolve();
    });
  });
  child.stderr.destroy();
  child.unref();
  console.log('Desktop setup opened in a separate terminal. Review its browser approval. The terminal will verify inference and restart Desktop; this conversation may close.');
}
/**
 * Node's fetch reports every transport failure as a TypeError reading only
 * 'fetch failed'. The reason sits on error.cause. A certificate the runtime
 * does not trust is the one reason a caller can fix, and it is easy to miss
 * because curl reads the system CA store while Node does not, so the same URL
 * works in the shell and fails here.
 */
function errorCode(error) {
  const code = error && error.cause && error.cause.code;
  return typeof code === 'string' ? code : undefined;
}
function certificateError(error) {
  const code = errorCode(error);
  return code !== undefined && (code.indexOf('CERT') !== -1 || code === 'UNABLE_TO_VERIFY_LEAF_SIGNATURE' || code === 'UNABLE_TO_GET_ISSUER_CERT');
}
function describeError(error) {
  const code = errorCode(error);
  // A name mismatch is a certificate problem too, but a CA bundle never fixes
  // it, so it must not be answered with the CA advice below.
  if (code === 'ERR_TLS_CERT_ALTNAME_INVALID') {
    return 'The deployment\'s TLS certificate is not valid for this hostname (' + code + '). Use the hostname the certificate was issued for in --url.';
  }
  if (certificateError(error)) {
    return 'Node.js does not trust this deployment\'s TLS certificate (' + code + '). curl can still succeed here, because it reads the system CA store and Node.js does not. Re-run with the CA bundle: NODE_EXTRA_CA_CERTS=/etc/ssl/certs/ca-certificates.crt node <installer> --url ... (use your own bundle path; on macOS export it from Keychain Access).';
  }
  return code ? error.message + ' (' + code + ')' : error.message;
}
main().catch(error => { console.error(describeError(error)); process.exitCode = 1; });
`;
