# archestra

The program a user runs on their own computer to connect it to Archestra. It does two things:

- `archestra connect` sets up the apps on the computer (Claude Code and Codex) for Archestra, and `archestra disconnect` takes the setups out again. See [Connect and disconnect](#connect-and-disconnect).
- The MCP bridge, its one component, connects MCP servers on the computer to Archestra.

The MCP bridge is the tunnel client. It lets agents in Archestra use MCP servers that only work on that computer, such as the ones that control a desktop application.

The computer opens every connection: the client polls Archestra for MCP messages and posts the answers. Archestra never connects to the computer. The wire protocol is the one of the OpenAI `tunnel-client` (its `docs/protocol.md`), with no `shard_token`.

## Commands

```bash
archestra connect
archestra disconnect
archestra context
archestra bridge start
archestra bridge stop
archestra bridge status
archestra setup
archestra status
archestra tray
archestra update
archestra uninstall
```

The commands of a component are `archestra <component> <action>`. `connect`, `disconnect`, `context`, `setup`, `status`, `tray`, `update` and `uninstall` are commands of the program: there is no update or uninstall of the MCP bridge alone. `archestra --version` shows the version.

No command needs an address: each one uses the Archestra of the current context. See [Contexts](#contexts).

| Command | What it does | What it leaves alone |
| --- | --- | --- |
| `connect [<app>]` | Sets up the apps on the computer for Archestra, after one approval in the browser. | The MCP bridge. It starts no app. |
| `disconnect [<app>]` | Takes those setups off the computer. Archestra keeps each setup, so the app connects again with no approval; `--forget` revokes it. | A value that the user changed after the setup. The user's other computers. |
| `context [<action>]` | Lists the Archestras the computer knows; connects, disconnects or switches one with its apps; adds, renames or removes one. | The apps of a context that a switch leaves are taken off, and kept for its next connect. |
| `bridge start` | Starts the MCP bridge in the background, for the current context, until the user logs out. | Nothing starts at login. |
| `bridge stop` | Stops the MCP bridge that runs in the background, until `bridge start` or the next start of the tray icon. | The config file and the device key. |
| `bridge status` | Shows if the MCP bridge runs, which Archestra the device is linked to, the version, the log file and, while it runs, the update that waits and the state of each MCP server. | Everything: it only reads. |
| `install [--url <url>]` | Copies the program to `~/.archestra/bin`, puts it on the `PATH` and runs it in the background, where it keeps itself up to date. With `--url` it also adds that Archestra as a context, as `context add <url>` does: the current one only when there is none. A context that cannot be added is a warning, and the install still succeeds. The install commands of the Connect page and the MCP bridge setup run it. | The MCP bridge, the apps, and another current context. |
| `setup` | Does what a first `connect` does before the apps: takes the download's Archestra, installs the program, and makes `archestra://` links open it. On Windows a double-click on the downloaded program runs it. See [Setup and the double-click](#setup-and-the-double-click). | The apps: it connects none. |
| `status` | Prints what the menu of the tray icon shows: the current deployment, each app that the program connects with the state of each part of its setup and its sign-in, and the local MCP bridge, each with the sign and the words of its line in the menu (`tray::model::overview`). `--json` prints the same tree for scripts: `deployment`, `clients` and `bridge`, each a line with `label`, `state`, `sign` (`on`, `off`, `working`, `needs`, `failed`, `missing`) and its `lines`; a client line has its `id`, and a step that turns on and off has its `part`. Like the tray icon, it checks the deployment and asks each connected app whether it is signed in. | Everything: it only reads. A run that the tray icon has in work does not show. |
| `tray` | Windows, macOS, and Linux desktops with a tray: shows the Archestra icon in the notification area (the menu bar on macOS, the system tray on Linux), with a menu that runs these commands, and starts the MCP bridge of the connected deployment. See [The tray icon](#the-tray-icon). | What it does not run. Quit leaves the MCP bridge and the apps as they are. |
| `update` | Gets the program that Archestra serves now when it is an update (see [Update](#update)), and starts the MCP bridge again with it. | The config file and the device key. The setups of the apps. A newer program on the computer. |
| `uninstall` | Disconnects the apps, then removes the program with the MCP bridge from the computer. | MCP servers and other programs on the computer. |

- The first `bridge start` of a context links the computer to it: it asks for approval in the browser, then writes the context's config file, `~/.archestra/contexts/<id>/mcp-bridge.yaml`. A computer from before contexts keeps `~/.archestra/mcp-bridge/config.yaml`.
- `bridge start` then copies the program to `~/.archestra/bin/archestra` (`archestra.exe` on Windows) and continues there in the background. The command in the terminal ends. See [Systems](#systems).
- Each start puts the `archestra` command on the `PATH` of the user.
- Nothing starts at login: not the MCP bridge, not `archestra` in the background, not the tray icon. After a login the person opens the app (the tray icon starts the MCP bridge of the connected deployment) or runs `archestra bridge start`. Older versions put `archestra` in the background in the start at login; each start removes that entry (see [Systems](#systems)).
- `bridge start`, `stop` and `status` use the config file of the current context. One MCP bridge runs at a time: `archestra context use` moves it (see [Contexts](#contexts)).
- An MCP bridge started with `--foreground` runs in the terminal; stop it there with Ctrl-C.

Options of `bridge start`: `--context <name>` or `--host <host>` (that context: it becomes the current one), `--url <url>` (another Archestra for this start: it becomes a context and the current one), `--config <path>` (wins over the context), `--foreground` (stay in the terminal), `--no-open`, `--background` (the OS sets it). Options of `update`: `--context <name>`, `--host <host>` and `--url <url>`, for this run; `--check` (say whether Archestra serves an update of the installed program, and install nothing); `--events` (hidden, for the tray icon: one JSON object per line, the steps `check`, `download` and `install` with their states, what the check found, every line, and the exit code; `src/update.rs` has the field names). Option of `tray`: `--foreground` (the tray icon in this process, not in the background). The options of `connect` and `disconnect` are in [Connect and disconnect](#connect-and-disconnect), those of `context` in [Contexts](#contexts). The other commands have no options.

### The `archestra` command on the PATH

The first start puts `~/.archestra/bin` on the `PATH` of the user, so `archestra bridge stop` works in each new terminal. A terminal that is open already does not see the change.

| System | Where |
| --- | --- |
| macOS, Linux | Two lines at the end of the startup file of the shell of the user (`$SHELL`): `~/.zshrc` (in `$ZDOTDIR` when it is set), `~/.bashrc` (`~/.bash_profile` on macOS), or `~/.profile` for another shell. fish gets the file `~/.config/fish/conf.d/archestra.fish`. |
| Windows | The folder in the `Path` value of `HKEY_CURRENT_USER\Environment`, with the type that the value had. No administrator rights. |

- Nothing changes when the folder is on the `PATH` already.
- The first of the two lines is a comment that says who added them. `archestra uninstall` removes the two lines from each of these files, and the folder from the `Path` value.
- A startup file that the program made for the lines says so in that comment. `archestra uninstall` removes such a file when nothing else is in it then. A file that was there before stays, also when it is empty.

### Update

The program keeps itself up to date from the Archestra of the current context, by itself: no one runs a command or clicks a menu item for it. One rule decides what is an update, for every path that updates the program (`update::update_of`):

1. Archestra names the program it serves for this system and CPU: its version and the SHA-256 of its file (each sync answer of the MCP bridge: `program: { version, sha256, auto_update }`; `GET /api/archestra-cli/<target>/info`; the manifest's `programVersion` and `programSha256`). With each request the MCP bridge sends its system and CPU (`X-Tunnel-Client-Target`, for example `darwin-arm64`), its version, and the SHA-256 of its file (`X-Tunnel-Client-Sha256`).
2. A newer version is an update. The same version with another SHA-256 is an update too: another build of that version, as each build of a developer is (`0.3.0-dev` is of version `0.3.0`: what follows a `-` or a `+` does not count).
3. An older version is never an update, and neither is a program whose version Archestra does not name. A computer that went to a newer program keeps it at an Archestra that serves an older one: the newer program works with that Archestra, and with what the older program wrote on the computer (see [Compatibility](#compatibility)). An older program could do neither.
4. A version is read as `major.minor.patch`, without what follows a `-` or a `+`: `0.6.0-dev` and `0.6.0+build.1` are of version `0.6.0`, for the installed program as for the served one. A program on the computer that answers `--version` with no version, or with the usage error of a program from before it (exit code 2), is from before it: every program that names a version is newer. One that does not answer within 5 seconds, ends with another error (a panic, a missing library, a crash), or does not start for a reason that says nothing of its version (a policy that does not let it run, a busy file), may be of any version: it is no reason to update (the next check asks again, as the answer is not kept), and a setup keeps it in place (`connect::install::Probe`).

Three parts of the program look for an update, and the first to find one installs it:

- `archestra` in the background asks about every three minutes (with or without the MCP bridge), and installs an update when no tool call is in work.
- The tray icon asks about every minute (its check of the deployment), and installs an update with `update --events` once it is ready (below). Then it starts again from the new program.
- `archestra update` in a terminal, at once.

One update runs at a time on a computer: the one that downloads holds the lock `~/.archestra/update.lock` until the new program has installed itself, and another that finds it held leaves the update to it. `archestra update` then says "another update of the program is in work" and ends with exit code 3, which the tray icon takes as no failure. A download whose install could not start is deleted at once, by every updater. The program that installs itself for `archestra update` or a connect is given the lock: on Unix the open file of the lock itself (`ARCHESTRA_UPDATE_LOCK_FD`), so the lock stays held with no gap while the install runs, also when the process that started it ends first (only a program of version 0.5.0 or later gets it: an older one would leave it open in `archestra` in the background; it knows no lock, and the process that started it holds the lock until it ends); on Windows, where a lock belongs to its process, the install is in a job of that process, which ends it when the process ends, and gets the id of that process (`ARCHESTRA_UPDATE_LOCK_HELD`): when it ends first, the install takes the lock over, in one step for every part of the install that looks at the lock, or stops at once when another process took it. `archestra uninstall` takes the lock first, keeps it until the program and its files are gone, and deletes the lock file last, while it still holds it; a process that then locks the deleted file sees that its name is gone and opens it again.

The downloaded program installs itself as `archestra install` does: it puts itself in `~/.archestra/bin`, then starts `archestra` in the background from there. When that start fails, the new program is in place all the same: `archestra update` says "the new program is installed, but it did not start archestra in the background again", with `archestra install` to start it, and ends with exit code 1. It says that the program on this device did not change only when it did not.

When there is nothing to update, `archestra update` says why, and claims no more than it knows: Archestra names no program for this device (1.6.0-rc.1 has no route for it), the program is not in `~/.archestra/bin`, it is the one that Archestra serves, it is newer than that one, or Archestra serves another program and names no version for it.

The setup of a download (`connect::install`), `archestra install` and `archestra bridge start` from an older download keep a newer program in `~/.archestra/bin`: they never put an older one in its place.

With no MCP bridge linked to the current context, `archestra update` asks the Archestra of the current context: its manifest names the same program (`programVersion`, `programSha256`). `archestra update` then downloads the program, checks its SHA-256 and puts it into `~/.archestra/bin`; there is no MCP bridge to start again.

With an MCP bridge, `archestra update` does two steps:

1. It downloads the program to `~/.archestra/bin/archestra-update` and checks its SHA-256 against the one of the sync answer. Nothing is touched before that is right.
2. The downloaded program installs itself: it runs as `archestra bridge start`, which copies it over the installed program and starts the MCP bridge again.

The MCP bridge that the OS runs does the same two steps by itself, when Archestra allows it (`auto_update`, which every Archestra sends as `true`) and no command is in work. `archestra update` does them at once.

The downloaded program stops the MCP bridge that started it. So each system starts it in a way that it outlives that MCP bridge:

| System | How the MCP bridge starts the downloaded program |
| --- | --- |
| Windows | As a process of its own. |
| macOS | In a process group of its own: launchd ends the process group of a job that it stops. |
| Linux, systemd user unit | In a unit of its own, with `systemd-run --user` and the `PATH` of the MCP bridge: systemd ends all processes of a unit that it stops. |
| Linux, no systemd user session | In a process group of its own. |

- An MCP bridge that runs in a terminal (`--foreground`) never updates itself.
- On macOS and Linux the MCP bridge updates itself from version 0.1.9 on. The user updates an older program with `archestra update`.
- A release for macOS is signed with one identifier and one team, so each build is the same application to macOS.
- No update is ever left behind: a program that did not install is tried again on a schedule, after 1, 5 and 15 minutes, then every hour, for as long as Archestra serves it (`update::RETRY_WAITS`). No updater waits for a new start or the next login: `archestra` in the background, the update of the tray icon and the start of the tray icon again from the new program all follow it. One program is one file that Archestra serves, known by its SHA-256. For `archestra` in the background, the SHA-256 of the last try and the number of tries are in `~/.archestra/update-tried`, and the time of the file is the time of the try, so a new start keeps the wait. A download that failed or had another SHA-256 is not a try.
- `archestra update` waits at most 5 minutes for the downloaded program to install itself, then stops it and says so: a system tool that hangs never holds the lock of the update. When the install kept the installed program (one that may be newer), it says so and fails, as nothing changed. The install itself (`archestra install` of the downloaded program) holds the lock until it ends, and ends after 5 minutes at most; one that cannot take it within 30 seconds stops, so two installs never overlap: `archestra` in the background lets go of it once the install started, and `archestra update` and a connect that needs a newer program hold it for the install they start. `archestra install`, a setup and `bridge start` hold the lock from the look at the installed version to the copy, so an update never comes between. Each update downloads to a file of its own (`~/.archestra/bin/archestra-update-<pid>`); a start of `archestra` in the background removes those older than 5 minutes, and `archestra uninstall` removes them all. `archestra update` looks at the installed program again once it holds the lock, and installs nothing when a setup put a program in place meanwhile that is not older. A system tool of the background (`launchctl`, `systemctl`, `systemd-run`) that does not answer within 60 seconds is stopped, and its output is collected within the same time, with no thread, also when a process it started keeps it open; so is the answer of a program to `--version`, and an output that cannot be read is no answer. On Windows `bridge start` takes the lock of the update before it stops the MCP bridge that runs, so an update in work leaves that one running. A connect that needs a newer program also waits for an update in work, needs a version it can read for the program it is served, waits at most 5 minutes for the install it starts, and installs nothing when the program it finds then is new enough, or may be newer. The download says its own version first: one older than the version that the manifest names, or one that names none, replaces nothing. It goes on with the installed program only when that program names a version at least as new as the one it serves: one that did not say its version in time stays in place, and the connect fails with "try again".

### Compatibility

A computer knows several Archestras (the [contexts](#contexts)), each of its own version, and one program serves them all. So each version of the program keeps three promises, and every change to it keeps them too:

1. **It only moves forward.** No update, setup or install puts an older program in place of a newer one ([Update](#update)). So the program that reads a file on the computer is never older than the one that wrote it.
2. **It keeps what an older one wrote.** A newer program reads every file that an older one wrote (`contexts.json`, the receipts, the remembered setups, the config files of the MCP bridge, the files of the tray icon) and loses nothing in it: not the contexts of other deployments, of any version, and not their setups. A file of before has the same `format`; a change adds fields with a default and never renames, removes or changes the meaning of one. A program that must change a format still reads the old one. `contexts.json` also keeps the fields it does not know, for another build of the same version. A file with a newer `format` is refused and left as it is.
3. **It talks to every Archestra from 1.6.0 on**, release candidates included, and to those of before as far as they offer anything (an Archestra with no manifest counts as one from before `archestra connect`). It sends a new optional field only when the deployment lists it (`resultFields`, `startFields`), uses a new route only with a fallback when the deployment answers 404 or 400, and reads a missing field of an answer as "not offered". A switch refuses only a deployment of a newer release line than the program's own ([A switch stays within the release line of the program](#a-switch-stays-within-the-release-line-of-the-program)), and `archestra update --context` gets the program of that deployment.

`tests/integration/compatibility.rs` holds the promises to fixtures in `tests/fixtures/compatibility`: what an Archestra of 1.6 answers (the manifest, the program it serves) and what an older program wrote (`contexts.json` with two deployments of two versions). Those files are frozen. A change that fails these tests would break computers that have such files or talk to such an Archestra: give the program a fallback, and never edit a fixture to make a test pass. Add a fixture when a new release line, or a new file of the computer, ships.

### Uninstall

`archestra uninstall` does these steps in this order:

1. It disconnects every app that `archestra connect` set up, for good, as `archestra disconnect --forget --yes` does, and ends every setup that a context remembers (it revokes each one and deletes what was kept): with no program left, nothing could take the setups out. If an app stays connected, nothing more is removed. What the app's own command left behind (a plugin that it did not uninstall) does not stop the uninstall.
2. It closes the tray icon (Quit, then a terminate after 10 seconds) and takes it out of the start at login where an older version put it there. If this fails, nothing more is removed.
3. It stops the MCP bridge and removes all that the OS keeps for it. If this fails, nothing more is removed.
4. It asks each Archestra that the computer is linked to (each context with an MCP bridge config) to remove the device (`DELETE /v1/tunnels/<tunnel id>` with the device key), so its Device tab does not show the computer any more. If one does not answer, the uninstall goes on and the terminal shows where to remove the device by hand.
5. It deletes `~/.archestra/mcp-bridge` (the config file of before contexts, and the log files), `~/.archestra/tray`, `~/.archestra/contexts` (the config files with the device keys, and the stored icons of the deployments) and `~/.archestra/contexts.json`.
6. It deletes `~/.archestra/bin/archestra`. Windows cannot delete the file of a running program, so a hidden `cmd` deletes it a few seconds after the command ends.
7. It removes `~/.archestra/bin` and `~/.archestra` only when they are empty: other Archestra tools can keep files there.
8. It takes the `archestra` command off the `PATH` of the user.
9. It removes the entry that opens `archestra://` links, and says so when there was one.
10. It removes the desktop app from the apps of the system (the Start menu of Windows, the app menu of a Linux desktop), under whatever name of a deployment the entry has, and says so when it was there.

## Contexts

Each Archestra that the computer knows is a context: a name, its address, and the link of the computer to that Archestra (the config file of its MCP bridge). One context is the current one, and it is connected or disconnected: at most one Archestra is connected at a time (see [A deployment connects and disconnects as a whole](#a-deployment-connects-and-disconnects-as-a-whole)). Commands use the current one, so no command needs an address, and no text that the program shows names a command with an address.

```text
archestra context                            the list
archestra context list [--json]
archestra context use <name>
archestra context connect [<name>]
archestra context disconnect [<name>]
archestra context add <file> [--name <name>] [--use]
archestra context add <url> [--name <name>] [--use]
archestra context rename <name> <new name>
archestra context remove <name>
```

| Action | What it does |
| --- | --- |
| `list` | One line for each context: `*` for the current one, the name, the address, `connected` or `disconnected`, and what uses it (the apps connected to it, the apps that it remembers as "`<App>` (remembered)", and `MCP bridge` when the computer is linked there). `--json`: `{"current": "<name>" or null, "contexts": [{"name", "baseUrl", "appName", "current", "connected", "apps", "remembered", "bridge"}]}`. |
| `use` | Switches to the context: the apps of the context before come off the computer and are kept, the context is the current and connected one, the MCP bridge follows (below), and the apps that it remembers connect again with no approval. An app that fails takes the whole run back. |
| `connect` | Connects a context that is disconnected, the current one with no name: the same run as `use`. A context that is connected already says so. |
| `disconnect` | Disconnects the connected context, the current one with no name: every app that is connected to it comes off the computer and is kept, its MCP bridge stops (the context records that it ran), and it stays the current one, disconnected. Nothing is revoked and no app is signed out. An app that fails takes the whole run back. |
| `add` | Asks the address for its manifest, so a wrong address is refused, then adds it. A word that names a file is a context file (below), which is deleted once its address is a context. A context file is added also when its address does not answer: the file names the deployment, and a warning says that it is checked when it is connected. Such a context is not made the current one, also as the first one, so a switch to it checks its release line; a connect to it is refused, and nothing changes, when the deployment that answers there is another one than the file names. A deployment that answers as another one than the file names is refused, and so is an address that answers with no manifest it can use. The first context is the current one; `--use` switches to a later one, as `use` does. An address that is a context already says which. |
| `rename` | Changes the name only. |
| `remove` | Forgets the context for good, and changes no other context. It disconnects the apps that are connected to the context first, one after the other, with no question, as `archestra disconnect <app> --forget` does (sign-out, revoke), and prints each step; an app that stays connected stops the removal ("`<App>` is still connected, so the context `<name>` stays."). It revokes the setups that the context remembers and deletes what was kept for them. Then it stops the MCP bridge that runs for it, asks that Archestra to unlink the computer (a failure is a warning with the Device tab as the way out), deletes its config file and folder (with the stored icon of the deployment), and drops it. The removal of the current context leaves no current context: no other one is switched to. A command that needs the current one then says "No context is the one that commands use. Run `archestra context use` with the name of one.", with the names, and exits with code 2. |

- A name has 1 to 63 characters, no control character, no space at its start or its end, and does not begin with `-`. Letters of any case, spaces and other printable characters are fine; quote a name with a space. Names are unique without regard to case: `Staging` and `staging` are one name. The default name is the host of the address, with `-<port>` when it has a port (`127.0.0.1-3611`); the lists and the tray icon show it as `127.0.0.1:3611`. A name in use gets `-2`, `-3`.
- `<name>` in every action, and in `--context`, is the name of a context (as it is written, then without regard to case), else the one context whose default name (`127.0.0.1-3611`) or host (`127.0.0.1:3611`, `127.0.0.1`) it is.
- `--host <host>` (in `connect`, `update`, `bridge start` and `rooms connect`) names a deployment by the host of its address, with its port when it has one (`archestra.example.com`, `127.0.0.1:3611`): the one context whose address has that host, under any name the person gave it. A context's name is no host. It is the option of the command on the Connect page, which knows the host of the deployment and not the name of its context on this computer.
- `use`, `connect` and `disconnect` take `--events` (hidden, for the tray icon), as `connect` does.
- Exit codes: 0 done, 1 failed, 2 for an unknown name or a name that cannot be used.

### Which Archestra a run uses

`connect` (also `--list`) and `update` take the first of:

1. `--url <url>`, for this run. It stays for scripts and tests; only `--help` shows it. When the address answers, a connect that connected an app saves it as a context, the current one only when there was none. Otherwise the summary says that it is saved, and that `archestra context use <name>` makes it the current one. A manifest whose deployment id is that of a context at another address uses that context.
2. `--context <name>` or `--host <host>`, for this run: a context by its name, or by the host of its deployment (see [Contexts](#contexts)). An unknown value is a usage error: "The deployment `<value>` is not on this computer yet. Download its profile on its Connect page ("Download profile"), then run `archestra context add <the file>`.", then the names of the contexts.
3. A context file beside the program (below). `update` does not look for one.
4. The current context. `update` asks its MCP bridge when the computer is linked there.
5. None: the run asks for no address. It says to download the program from the Connect page of the Archestra, and ends with exit code 2. Where `connect` could make `archestra://` links open the program, it adds "Or press Connect on that page." (see [Links](#links)).

Two of `--url`, `--context` and `--host` together are a usage error. `disconnect` takes neither: each receipt names its Archestra. A connect for an Archestra that is not the connected one connects that Archestra first: the apps of the one before come off, and the apps that this one remembers connect again.

### A switch stays within the release line of the program

One program serves one release line of Archestra, and the lines before it: the program that a 1.5 deployment serves switches to deployments of 1.5.x (also 1.5.999-rc55), 1.4.0 and 1.3.0, and not to 1.6.0 or 1.6.0-rc1.

- **The line of a deployment.** The manifest says `platformVersion`, the release version of the deployment (`1.6.0`, `1.6.0-rc.1`), or `null` for a build that is no release. The line is its `major.minor`.
- **The line of the program.** The program has a version of its own (`0.2.0`), so a deployment tells it its line: each manifest whose `programVersion` is the version of this program is from a deployment that serves this program. The newest such line is kept in `contexts.json` (`servedBy`) and only goes up.
- **The check.** `context use`, a connect for another deployment (`--context`, `--url`, a link, a context file) and `bridge start --url/--context` ask the manifest of the target before anything changes. A target of a newer line is refused: "`<name>` runs version 1.6.0. This archestra is of version 1.5: it switches to deployments of version 1.5 and older. Run `archestra update --context <name>` to get the program of `<name>`, then try again. Nothing was changed." A target that serves this very program is of its line, and is not refused.
- **Not known, not refused.** A deployment from before the field, a build that is no release, and a program that no deployment has served yet refuse nothing.
- `context add` adds a deployment of any line: only the switch to it is refused. With no current context, a new context becomes the current one, which is a switch too: a deployment of a newer line is added and is not the current one. The tray icon shows the refusal as a switch that failed, with the same words.
- **The check comes first.** A connect is refused before it takes the run of the Connect page and before the program installs itself, so "Nothing was changed." is true.
- **`archestra update --context <name>`** for a context that is not the current one replaces the file of the program and nothing else. The MCP bridge of the current context keeps the program that it runs. Started again on the new file, it would put the program of its own deployment back at its next sync, before the person switches.

### The MCP bridge follows the current context

One MCP bridge runs at a time, for the connected context. `archestra context use <name>`:

1. Records on the context that it leaves if the MCP bridge ran.
2. Stops the MCP bridge, when it runs.
3. Makes the new context the current one.
4. When the new context is linked: starts its MCP bridge. The MCP bridge runs only with the connected deployment: a disconnect stops it, a connect starts it, and `archestra bridge start` connects its deployment. A start that fails is a warning, and the switch stands.
5. When it is not linked and step 2 stopped something, it says so: `archestra bridge start` links it.

`archestra context disconnect` does steps 1 and 2 and leaves the context current; `archestra context connect` does step 4 for it. `bridge start` links the current context when the computer is not linked there yet. With `--context <name>`, or `--url` for another Archestra than the current one (added as a context if needed), it switches first, then starts; this switch moves the MCP bridge only, and the connected apps stay as they are until the next `context use` or connect. Tests use a recorder in place of launchd, systemd and the registry.

### The context file

The Connect page saves a context file, served by `GET /api/archestra-cli/context`, under a name that carries the host of the deployment (`archestra-context-acme.example.com.json`; a port is joined with `-`, as in `archestra-context-127.0.0.1-3611.json`), beside a program downloaded for macOS or Linux. A click opens no downloaded program there, so after a download the page's download card shows one line for a terminal (`chmod +x ~/Downloads/archestra && ~/Downloads/archestra setup`), and saves the file when the person copies that line. On Windows the person opens the downloaded file, and the download's own record names the Archestra (see [Setup and the double-click](#setup-and-the-double-click)). The setup card's command is `archestra connect <app>` on every system. The file:

```json
{ "format": 1, "kind": "archestra-context", "baseUrl": "https://archestra.example.com", "appName": "Archestra", "deploymentId": "…" }
```

It holds no name and no secret: the program names the context, and the computer's link is made at the approval.

At the start of `connect` (not `--list`), `setup`, `bridge start` and `context` with no action, when the run names no `--url`, no `--context` and no `--host`, the program looks for `archestra-context*.json` in the folder of its own file: the files of any deployment, a file with the name of before (`archestra-context.json`), and a second copy that a browser saved (`archestra-context-acme.example.com (1).json`). The installed copy in `~/.archestra/bin` has none beside it, so this is the first run of a download. The newest file counts, and at most 64 KB of it is read.

| The file's address | What happens |
| --- | --- |
| No context yet | It becomes the first context and the current one, with one line that says so. |
| The current context | Nothing to say. |
| Another context, while a context is current | Commands use it from now on, with no question (the MCP bridge follows; the connected apps stay as they are until the next connect or `archestra context use`): the person downloaded the program from it a moment ago. |
| A new address, while a context is current | Added as a context, and commands use it from now on, with no question, as for another context. |

- The address must be `https://` (or `http://` on this computer), and the manifest must answer there, before anything is saved. A deployment id in the file that differs from the manifest's refuses the file.
- A file that cannot be used is one warning that names it, and the run goes on as if it were not there.
- Once its address is a context, the file is deleted, so a later download does not meet an old one. With the answer no, it stays.
- The file is never read from another folder: not the working folder, and not the Downloads folder of an installed program.

### Setup and the double-click

`archestra setup` puts the computer in the state that a first `connect` leaves, with no app connected:

1. It takes the context file beside the program (above).
2. It installs the program in `~/.archestra/bin` as `connect` does, unless the program there is the same version or newer, and puts that folder on the `PATH`. The downloaded app of macOS that a person opened replaces a newer program too (below).
3. It makes `archestra://` links open the installed program (see [Links](#links)).

It ends with "Archestra is set up on this computer. Go back to the Connect page in your browser and press Connect." Where links do not open the program (the entry could not be written), the last sentence is "Run `archestra connect` in a new terminal." A second run changes nothing and ends with the same line. `archestra uninstall` undoes it all.

On Windows the person needs no command and sees no terminal window. The Connect page says: download, open the downloaded file, press Connect. Opened from the folder or from the downloads list of the browser, `archestra.exe` with no arguments was started with no terminal (see [No terminal window](#no-terminal-window)): it runs `setup`, then starts the tray icon from the installed program. The icon then shows in the notification area. When the tray icon does not start, a dialog says the end of the setup. Typed in a terminal, the program shares the terminal's console, and with no arguments it prints the help as on the other systems.

On macOS the same holds for the app `Archestra.app` of the release, which comes on a disk image (`Archestra.dmg`, laid out by `scripts/make-macos-dmg.sh` to drag the app to Applications) and which the person opens from Applications or from the disk image: started by the Finder with no arguments and no terminal, and with no link, it runs `setup` (installed program, `PATH`, links), writes `~/Applications/Archestra.app`, and starts the tray icon from it with `open`. The tray icon shows no message: it is in the menu bar, and the log of the tray icon has the line. The setup needs no context file: the Connect link names the deployment. A downloaded app with no context file beside it (on the disk image, or run by macOS from a folder of its own, App Translocation) looks for one in the Downloads folder. The connect run of the download (see [The download record](#connect-runs)) is with the disk image file, not with the app on it or a copy dragged from it: an app with no record of its own reads the record of the attached disk image that holds it, else of each attached one with an `Archestra.app` (`hdiutil info`); once the disk image is ejected there is none, and the person presses Connect again. The setup installs the copy of the served program that the app carries in `Contents/Helpers/archestra`, not the app's own executable: the signature of the app rewrites that executable, and an installed copy of it would have another SHA-256 than the program the deployment serves, so the first update check would find an update (`src/connect/install.rs`). Opened with a link, the app hands the link to the tray icon, which it starts when none runs (see [Links](#links)). `~/Applications/Archestra.app` opened again starts the tray icon; a tray icon that runs already shows nothing and writes a line in its log.

The downloaded app is an installer, and `~/Applications/Archestra.app` is the one Archestra among the apps of the computer (the Finder, Launchpad, Spotlight). Each time a person opens a downloaded app, also a second download on a computer that is set up:

1. Its program takes the place of the installed one whatever the versions, a newer one too: only the same bytes stay as they are (`Replaces::Any` in `src/connect/install.rs`). `archestra setup` and `archestra connect` in a terminal, the double-click on Windows, `archestra install` and the updates keep their rules. A deployment that serves another program updates it again as after every install (see [Update](#update)).
2. `~/Applications/Archestra.app` copies that program, and a tray icon that runs from the program before ends and starts again from the new one (see [The tray icon](#the-tray-icon)): the SHA-256 of the program decides, not its version.
3. As the last step, and only when the tray icon started, a downloaded app that the person put among the apps goes to the Trash (`NSFileManager`, `trashItemAtURL`; nothing is deleted): an app directly in `/Applications`, or in `~/Applications` under another name. The app of this user never goes, nor an app on the disk image, in the folder of its download or in a folder that macOS runs it from (App Translocation), and none goes while `~/Applications/Archestra.app` has no program. An app that cannot be moved stays, with a line in the log: the computer is set up either way. The setup reads the record of the download before that: it finds the record by the place of the app.

**The download record.** When nothing took the run of a click (see [Connect runs](#connect-runs)), the Connect page downloads the program from `/api/archestra-cli/<target>?run=<run>`. After the setup, `setup` reads where the program file came from, so the first run of the download goes on with that connect and the page needs no second click:

| System | Record |
| --- | --- |
| Windows | The `HostUrl=` line of the file's `Zone.Identifier` stream. Not every download has one. |
| macOS | The `com.apple.metadata:kMDItemWhereFroms` attribute: the file's address, then the page's. For the app, the attribute of its disk image (`/api/archestra-cli/<target>/app?run=<run>`). |
| Linux | None. |

The installed program in `~/.archestra/bin` reads none: a copy keeps the record of the file it was copied from. Only an address of the shape `http(s)://<origin>/api/archestra-cli/<target>?run=<run>` counts, with an origin that a link would take; anything else is ignored with no word. The record names an Archestra no more than a link does:

1. On a double-click the setup starts the tray icon and hands it the link of the run (`archestra://connect?url=<origin>&run=<run>`). The tray icon takes it as it takes a link of the page: it adds an Archestra that the computer does not know with no question, and shows the connect on the line of the app. The setup ends with "Archestra is set up on this computer. The icon in the notification area goes on with the connect."
2. In a terminal (`archestra setup`), or when the tray icon does not start or does not take the link within 5 seconds, the setup goes on by itself. An Archestra that is a context is used as it is. Another one is added with no question: "Using the Archestra at `<host>`." with no context on the computer, else "Added the context `<name>`.". Then the connect of the run's app runs after "Archestra is set up on this computer.".

With no record, or with a run that Archestra does not give, the setup ends as before: go back to the Connect page and press Connect.

### No terminal window

`archestra.exe` is a console program, so that a command in a terminal prints there and the shell waits for it. A start with no terminal must show no console window: a link of the page, a double-click on the download, the app in the Start menu.

- The manifest of the program has `consoleAllocationPolicy` `detached`. Windows 11 version 24H2 and later then make no console for a start with no terminal; a start in a terminal shares the terminal's console as before.
- Earlier versions of Windows do not read that. They make a console window, and a run for a link, a double-click or the tray icon closes it at once (`FreeConsole`): the window shows for a moment.
- A run for a link or a double-click keeps its lines and asks nothing. The tray icon shows the connect. Where the tray icon does not start, the run says its end in a dialog of the tray icon's look, with the lines under it and Copy (`src/windowless.rs`).
- The program starts other programs so that none opens a console window of its own: with `CREATE_NO_WINDOW` when it reads their output, and when it has no console window itself.
- A command for a person that was started with no console and with nothing that reads its output (the Run dialog, a shortcut to `archestra connect`) gets a console window, as before.

### A computer from before contexts

With no `~/.archestra/contexts.json`, the program works from the files of before as if they were that file: the address of the MCP bridge's config file (that context keeps `~/.archestra/mcp-bridge/config.yaml`), the address of the last connect (`~/.archestra/connect/config.json`), and the address of each receipt. The current one is the context of the last connect, else the MCP bridge's. A command that only reads writes nothing; the first one that changes a context writes the file. `~/.archestra/connect/config.json` is still written at a connect, so an older program can read it.

## Connect and disconnect

```text
archestra connect [--host <host> | --context <name> | --url <url>] [--yes | --all | --again] [--no-sign-in] [--list [--json]] [--no-open]
archestra connect <app> [--host <host> | --context <name> | --url <url>] [--yes] [--no-sign-in] [--no-open]
archestra connect <app> --sign-in [--yes]
archestra connect <app> --part <part> [--part <part>…] [--yes] [--no-open]
archestra disconnect [--yes | --all] [--forget] [--list [--json]]
archestra disconnect <app> [--forget] [--yes]
archestra disconnect <app> --part <part> [--part <part>…] [--yes]
```

`<app>` is an id of `src/connect/apps.rs`, for example `claude-code`. `archestra connect --help` lists the ids.

### What `connect` does

1. **The deployment.** The Archestra of the current context, unless the run names another one (see [Which Archestra a run uses](#which-archestra-a-run-uses)). With none, the run asks for no address: it says to download the program from the Connect page, and ends with exit code 2. An address is reduced to its origin, so the address of a page works. It must be `https://`, or `http://` on this computer.
2. **Earlier runs.** It sends the revokes that wait, and puts back an app whose run did not finish (see [One app, all or nothing](#one-app-all-or-nothing)).
3. **The manifest.** `GET /api/archestra-cli/connect-manifest` names the apps the deployment offers, how to find each on the computer, and the program it serves. It holds no secret. A program older than `minProgramVersion` gets the served program first (download, SHA-256 check, install) and runs again with the same arguments. On macOS and Linux the newer program takes the place of this one (`exec`), so it has the same stdin and the same process id. Windows has no such call: there this program waits for the newer one, passes the Cancel of the tray icon on to it, and holds it in a job object, so the one who ends this program ends both. A Cancel that comes during the download ends the run before the newer program starts.
4. **The statuses.** One row for each app that the admin shows on the Connect page:

   | Status | Meaning | Ticked |
   | --- | --- | --- |
   | Not connected | Found, with no setup. | yes |
   | Disconnected (connects again with no approval) | Found, with no setup, and the deployment remembers it: a disconnect or a switch took it off. | yes |
   | Update available | Connected to this deployment by an older revision of the setup. | yes |
   | Connected | Connected to this deployment. | no |
   | Sign-in needed | Connected to this deployment, and the app is not signed in to the MCP gateway. | no |
   | Connected to `<context>` | Connected to another deployment: the name of its context, else its host. Connecting replaces that setup: a run that names the app does so with no question. | no |
   | Connected to an unknown deployment | Set up by an earlier version, and nothing names its deployment any more. Connecting replaces that setup. | no |
   | Not found | Not on this computer. | cannot be ticked |
   | App removed, setup left behind | Not on this computer any more, and its receipt is still there. `archestra disconnect` removes the setup. | cannot be ticked |

   A setup belongs to the deployment when the deployment ids are equal, or the addresses are, or the deployment says that it serves the address of the setup too (`POST /api/archestra-cli/known-origins`). `--list --json` names the statuses `not_connected`, `remembered`, `update_available`, `connected`, `connected_elsewhere`, `connected_unknown`, `not_found`, `app_removed`, `connect_page_only`, `needs_newer_program` and `unreadable`; Sign-in needed is `connected` with its `detail`. The list ends with whether the deployment is the connected one ("`<host>` is connected.", or "`<host>` is disconnected. A connect of an app connects it too."); `--json` has it as `connected` beside `deployment`.

   Under an app connected to this deployment, `--list` shows one line for each part of the setup (Tools, LLM proxy, Skills, Plugins, Launch check: "Connected", the plan's line, or "Needs a manual step" with the warning) and one for the sign-in. `--list --json` gives them as `parts` and `signIn` (`state` `done`, `needed` or `failed`, `at`, `asked`, `howTo`). Where the plan says how, the list asks the app whether it is signed in (`claude mcp get <gateway>` for Claude Code, at most 20 seconds), so a sign-in or sign-out made in the app shows; `asked` is false when the app did not answer and the state is the one the receipt keeps. A setup made by an earlier version of the program has no part lines.
5. **The program.** A program that runs from another folder copies itself to `~/.archestra/bin`, unless the program there is the same version or newer, and puts that folder on the `PATH`. It does not start the MCP bridge.
6. **One approval.** `POST /api/client-connections` starts a request for the ticked apps. The program opens the approval page in the browser (`--no-open` prints its address), and the user approves it there. The program works out one ticket for each approved app and gets that app's plan with it. A run with the connect run of a link or a download takes that run before it looks at the apps, and names it here (see [Connect runs](#connect-runs)).
7. **The apps, one after another.** Each plan runs as a whole or not at all. The program reports each result, and Archestra revokes a setup that was not applied. When the manifest's `resultFields` names `parts` and `signIn`, the report also carries the state of each part and of the sign-in, and a second report follows when the sign-in ends. A deployment that does not name them gets the report of before.
8. **The sign-in.** After the setup of an app, the program signs the app in to the MCP gateway with the app's own command (`claude mcp login <gateway>` for Claude Code, `codex mcp login <gateway>` for Codex). A first connect of one app ends with a sign-in of its own (a reconnect, and a run that connects several apps for the first time, have none: see [A deployment connects and disconnects as a whole](#a-deployment-connects-and-disconnects-as-a-whole)): before it, the program signs the app out of an earlier sign-in with the command the plan names (`signIn.signOut`, which the receipt keeps: `claude mcp logout <gateway>` for Claude Code, `codex mcp logout <gateway>` for Codex), with no terminal, no window and a limit of 20 seconds. The terminal says "Signing Claude Code out of its earlier sign-in to the MCP gateway." and nothing more when it went well; a sign-out that fails is one warning line, and the sign-in goes on. A plan with no sign-out command (from a deployment of before) keeps the earlier way: an app that says that it is signed in already is not signed in again. The sign-in asks nothing: a connect includes it. In a terminal it runs in that terminal. With no terminal it runs with its output captured, no window and a limit of 5 minutes, and it ends with the run. `--no-sign-in` leaves it out: the sign-out runs all the same, and the receipt says that the sign-in is needed. A sign-in that does not finish leaves the app set up: the run still succeeds, and the end says that the sign-in is needed and how.

   A command that runs only in a terminal (the plan's `signIn.terminal`, which the receipt keeps: Claude Code's `claude mcp login` and Codex's `codex mcp login` are two) then gets a pseudo-terminal that no person sees (`src/connect/pty.rs`). On Linux and macOS the command starts in a session of its own, on a terminal with no echo and 240 by 50 characters; on Windows it gets a pseudo-console (ConPTY, Windows 10 version 1809 or later), which has no window. The program types nothing into it: the browser finishes the sign-in. It reads what the command prints as plain lines, with no terminal control sequence (`src/connect/plain_lines.rs`; every event text loses them too). The time limit and the end of the program end the command: on Linux the end of the program sends it SIGTERM; on macOS the terminal is the command's controlling terminal, and the end of the program closes it, which hangs the command up (SIGHUP); on Windows a job object ends it and the closed pseudo-console ends its console processes. A browser that it opened stays open: on Linux the terminal is not the command's controlling terminal, because a session leader with one hangs up its own process group when it ends, and Claude Code starts its browser in that group. A plan with no `terminal` runs the command as before, and a program of before ignores the field.
9. **The end.** For each app, one line per part of the setup, the sign-in line ("Sign-in to the MCP gateway: Signed in", "Needed" or "Did not finish", with how to sign in), and the command that starts the app. The program starts no app. A step that the plan lets fail with a warning (for example a plugin that does not install) does not stop the run: its part's line then says that it needs a manual step, with the warning, in place of the plan's line for that part.

- `--host <host>` uses the context of the deployment at that host for this run: the Connect page's command names its deployment so. `--context <name>` uses that context for this run. `--url <url>` uses that address for this run; when it answers, it is saved as a context (the current one only when there was none). Only one of the three goes in a run.
- `--yes` shows no checklist: it takes the default ticks. A run that names an app asks nothing with or without it.
- `--all` connects every app found on the computer that the deployment offers and that is not connected to it, with no checklist. `--again` connects again every app that is connected to the deployment or that it remembers. Both are one run that takes itself back when an app fails (see [A deployment connects and disconnects as a whole](#a-deployment-connects-and-disconnects-as-a-whole)). They go with no `<app>`, and not together.
- `--no-sign-in` leaves out the sign-in; the end says how to sign in later.
- `archestra connect <app> --sign-in` runs only the sign-in of an app that is connected, with the command its receipt keeps (after its sign-out, as a connect does), keeps its end in the receipt and reports it to the receipt's deployment. It takes `--yes`, and no `--url`, `--context`, `--host`, `--no-open` or `--no-sign-in`. Exit code 1 when the sign-in did not finish.
- `--events` (hidden, for the tray icon) prints one JSON object per line on stdout in place of the lines: the approval (while it waits, with the code that the person compares with the browser), each app and each of its parts, the sign-out and the sign-in (`signIn`: `signing_out`, `signed_out`, `sign_out_failed`, then `waiting`, `done`, `failed`, `skipped`; the app's `started` event has `"signIn": true` when the run touches the sign-in), every line as a `line` event, and the exit code. `src/connect/events.rs` has the field names, the states and their order. `disconnect` takes it too.
- `--list` shows the statuses and changes nothing, also in `~/.archestra/contexts.json`. `--json` prints them as JSON.
- With no person at the terminal, a run needs `--yes`, `--list` or an `<app>`.
- Exit codes: 0 when every chosen app succeeded or there was nothing to do, 1 when an app failed, 2 when the command line asks for something the run cannot do.

### One part of an app

`<part>` is `tools` (the MCP gateway; also `gateway`, `mcp`), `proxy` (the LLM proxy; also `llm-proxy`), `skills`, `plugins` or `launch` (the launch check). The tray icon runs the same commands for a click on a part of a connected app (see [The tray icon](#the-tray-icon)).

- `disconnect <app> --part <part>` takes only the steps of that part off the computer (`removal::disconnect_parts`, as the launch check does part by part) and keeps the rest connected. The receipt drops the part from `parts`, keeps it in `off`, and drops the sign-in with the tools. With no resource part left (the launch check alone serves the others), the app is disconnected as a whole, as `disconnect <app>` does: its next connect turns on the parts that were on before, as after any disconnect (the parts turned off in that run are not kept off, else the setup would connect nothing). A part whose changes do not all come off stays on, with its line in `parts`. Archestra is not told: the setup there is the same.
- `connect <app> --part <part>` turns the part on again. A part that the setup gives connects again with no approval: the program gets the setup's fresh plan (`POST /api/client-connections/refresh`) and sets the app up with every part but the ones still kept off. A part that the setup does not give needs the approval in the browser: the row of the app starts from the parts that are on here, plus the new one (`exclude` of the app in `POST /api/client-connections`, which the deployment takes where its manifest lists `exclude` in `startFields`; the review names it `fromProgram`). The parts kept off here stay off in the new setup.
- A part that the setup shows with nothing written for it on the computer (a step the person does by hand) turns off too: the receipt only notes it.
- A connect of the whole app (`connect <app>`, `connect --again`) keeps the parts that are off, and so does a fresh approval when the deployment no longer gives the setup. A part that only comes with the others (the launch check) cannot be asked for: `connect <app> --part launch` with a setup that has none fails with no approval, unless another part it asks for starts one. A part that the approved setup does not have stays off, and the program says so. A deployment that does not list `exclude` in `startFields` starts the approval from the earlier setup, and the program says to turn the part on there. A click on the Connect page chose the parts: when the refresh says `fromPage`, the plan is applied whole and nothing stays off. `--part` goes with one `<app>`, and not with `--list`, `--all`, `--again`, `--sign-in`, `--run` or `--forget`.
- `--list`, `status` and the menu show a part that is off as "Off" (`off` in `--list --json`).

### One app, all or nothing

A plan is a list of steps: set or remove a key of a JSON file, write a file, add a block to a shell profile, run the app's own command. The engine (`src/connect/transaction.rs`) follows three rules, because no lock can keep another program out of a file for the length of a setup:

1. **Change only the setup's own part of a file.** A step never writes back a whole file that it read earlier. Codex's `config.toml` is TOML: the program changes the tables and keys of the setup in its text, and the comments, the order and the layout of the rest stay (`src/connect/toml_text.rs`).
2. **Each edit is short and checked.** Lock for this edit only (Claude Code's own `<file>.lock` folder where it has one), edit a fresh copy, replace the file in one rename, read back. No lock is held while a command or the network runs.
3. **Undo by key, never by file.** Each step writes its undo entry to the journal before its change. A failure replays the entries backwards. A value that someone else changed since is left as it is, and the summary names it. What the app writes into the setup's own table is not such a change: Codex puts each tool that the person always allows under `tools` of the MCP server's table, and the step names that path (`appKeys`), so a connect again keeps those approvals and a disconnect removes the table with them.

A commit writes the receipt with the undo entries. A disconnect replays them, so a rollback, a disconnect and the recovery after a crash are one piece of code. A run that died (Ctrl-C, a crash, a power loss) leaves its journal: the next `connect` or `disconnect` puts that app back first and reports the connect as failed, which revokes its setup. A run that died while it connected an app again is not reported so: its setup is kept. The app that is still connected with that setup stays as it was, and for the app that a context remembers the deployment is told `disconnected`.

### What `disconnect` does

It needs no approval: each receipt names its Archestra, and running the command is the consent. A disconnect keeps the setup where the deployment keeps setups (its manifest says `setupRefresh`); `--forget`, and every disconnect on a deployment that keeps none, ends it for good.

1. It shows the apps that have a receipt, all ticked, with their deployment (the name of its context, else its host), and the apps that an earlier version set up ("Set up by an earlier version"; `earlier_version` in `--list --json`).

   | Status | Meaning | Ticked |
   | --- | --- | --- |
   | `<context>` | Has a receipt, for this deployment or another one (`connected`). | yes |
   | Set up by an earlier version | A setup from before receipts (`earlier_version`). | yes |
   | App removed, setup left behind (`<context>`) | Has a receipt, and the app is not on this computer any more (`app_removed`). The apps' probes are built into the program, the same as the manifest's. | yes |
   | The reason | The receipt cannot be read (`unreadable`). | yes |

2. It replays the receipt's undo entries, then deletes the receipt: the app is as it was before its first connect. With the app gone, the steps that ran the app's own command are undone in its files without it: the program removes the setup's keys (the marketplace, its clone, the enabled plugins), and what only the app's command removes (its record of the installed plugins) stays, as do the emptied lists and folders that held the setup's keys.
3. **Kept.** It writes what the context of the deployment remembers of the app (`~/.archestra/contexts/<id>/clients/<app>.json`: the setup id and its token), and tells the deployment that the setup is off this computer (`POST /api/client-connections/result` with `outcome: "disconnected"`; with no answer nothing is lost). It runs no sign-out, and revokes neither a token nor the setup: the app keeps its sign-in to the MCP gateway where it stores it, and uses it again when the same gateway entry comes back.
4. **For good** (`--forget`, `archestra context remove`, `archestra uninstall`, and each disconnect on a deployment that keeps no setup). Before step 2 it signs the app out of the MCP gateway with the command the receipt keeps (`claude mcp logout <gateway>` for Claude Code, at most 20 seconds), while the app still finds the gateway in its settings: the app clears the sign-in it keeps, and revokes its tokens where the deployment names a revocation endpoint. The terminal says "Signing Claude Code out of the MCP gateway.". A sign-out that fails does not stop the disconnect: a note at the end says that the app may still hold its sign-in, and why. A receipt of an earlier program and a setup of an earlier version keep no such command, and nothing runs. Only a disconnect of the Tools part signs out (the launch check can take parts one by one). After step 2 it sends `POST /api/client-connections/revoke` with the setup's token, which revokes this setup and its skills link, and nothing else of the user: the user's other computers stay connected. With no answer, the token waits in `pending-revokes.json` for the next run. It deletes what was kept for the app. `archestra disconnect <app> --forget` also ends the setups of an app that is disconnected already, in every context that remembers it; such an app is not signed out, because the gateway is not in its settings any more.

- `--all` disconnects every app of the connected deployment with no checklist, as one run: when an app fails, the apps before it are connected again. The deployment stays connected, with no app.
- `--yes` asks nothing and disconnects every connected app, of any deployment.

**Claude Code sessions that are open.** Claude Code reads `settings.json` again when it changes, and an open session takes each variable of its `env` block that is set there. It does not take away a variable that the file no longer has: the session keeps the value. So after a run took the LLM proxy out (a disconnect, `archestra parts off proxy`, a connect to another Archestra whose proxy is off, a logout), an open session went on sending its model requests to the proxy that the computer left, without the header that says who asks, and the proxy refused each of them (401) until the session started again. A run that removes one of `ANTHROPIC_BASE_URL`, `ANTHROPIC_AUTH_TOKEN`, `ANTHROPIC_CUSTOM_HEADERS`, `ANTHROPIC_BEDROCK_BASE_URL`, `CLAUDE_CODE_USE_BEDROCK` and `AWS_BEARER_TOKEN_BEDROCK` from that block therefore writes it once more as the empty text, which Claude Code takes as "not set", keeps it for 2 seconds (Claude Code reads the file about a second after it is still), and removes it again (`src/connect/running_sessions.rs`). The file ends as the undo left it, and the open sessions use the provider directly, as a new session does. A run that replaces the address (another Archestra with its proxy on) writes it once: the open sessions take the new one. Codex reads its config only at its start: an open Codex session keeps the proxy of its start until it starts again.

**A sign-in that was ended in Archestra.** A person can revoke a computer on the Connect page. The program then still holds its tokens. A call that the deployment refuses for such a token (401) is made once more with a token from the refresh token; when that is refused too, the sign-in is over on this computer as well, and the run asks for a new approval, as on a computer that was never signed in (`Remote::post_signed_in`).

`archestra uninstall` disconnects every app first, those set up by an earlier version too. The uninstall ends every setup for good. The disconnect that the launch check offers at the start of the app keeps the setup, as `archestra disconnect` does.

### A deployment connects and disconnects as a whole

A client is connected to a deployment, or remembered by it, or neither. A deployment is connected or disconnected, and at most one is connected: the current context, unless `contexts.json` says `"disconnected": true`. The files of before read as they are: a current context with no such field is connected, and an app with a receipt is connected.

| Run | Command | What it does |
| --- | --- | --- |
| Disconnect a deployment | `archestra context disconnect [<name>]` | Takes every app that is connected to it off the computer, kept. The MCP bridge stops. |
| Connect a deployment | `archestra context connect [<name>]` | Connects again every app that it remembers. The MCP bridge comes back as it was. |
| Switch | `archestra context use <name>` | Disconnects the apps of the connected deployment, then connects the other one. An app that the other one never had is off, as it was before its first connect. |
| Connect all | `archestra connect --all` | Connects every found app that is not connected: the remembered ones again, the others for the first time. |
| Connect again | `archestra connect --again` | Gives every connected and every remembered app its setup as it is today. |
| Disconnect all | `archestra disconnect --all` | Takes every app of the connected deployment off, kept. The deployment stays connected. |

- **Cancel takes the run back.** Ctrl+C in a terminal during `connect --all` or `connect --again` (a second Ctrl+C ends the program where it stands), and Cancel in the menu of the tray icon, ask the run to cancel. The run finishes the step of the client that it works on, then takes back what it did: a client that it connected for the first time is disconnected for good (its new setup is revoked), and a client that it connected again is as before the run. It says "Cancelled.", then "archestra put back what this run changed: every client is as it was before." or what it could not put back, and exits with code 1. One thing cannot be put back: a setup that an earlier version made for another deployment, whose place the run took. Nothing keeps that setup, so the run says that the client is disconnected. The tray icon passes `--cancel-on-stdin` and writes the line `cancel` to the run; its menu says "Cancelling" with no second Cancel, waits up to 5 minutes, and its menu ends with "Cancelled. Every client is as it was before."
- **Every connect and disconnect hears the cancel.** `--cancel-on-stdin` (not in the help) is also taken by `connect <app>`, `disconnect [<app>]`, `disconnect --all`, and `context use`, `context connect` and `context disconnect`; in a terminal nothing changes for them. Each checks the cancel before each client, and again after its last one (`context disconnect`: before it marks the deployment disconnected), then says "Cancelled." and takes back what it did with the same trail as `connect --all`, ending with the same last lines and exit code 1. A cancel before the first change ends with the line that every client is as it was before. `connect <app>` takes back its whole run: what it did to the deployments on the way in too, while the approval waits, during the setup, and instead of the sign-in, which it then does not start. A failure of a `connect <app>` with no cancel keeps what it did to the deployments, as before. A `disconnect <app>` that took off a setup that is kept connects the app again from it. A setup that ended for good (`--forget`, or a deployment that keeps none) cannot be put back: the last lines say "archestra could not put everything back. `<App>` is disconnected: its setup was ended, so it needs a new approval." An app left disconnected in part is named the same way. A cancelled disconnect does not end what other contexts remember of the app (`--forget`). `archestra context remove` and `archestra uninstall` never hear a cancel.

- **A reconnect needs no approval.** For an app that the deployment remembers, or that is connected to it, the program asks for the setup's fresh plan with the setup's token (`POST /api/client-connections/refresh`), and applies it: no browser tab, no code. It takes the lock of the app before it asks, so that one setup is never asked for twice at once. The fresh plan carries a new token and the old one stops working, so the program writes the new token (into the receipt, or into what the context remembers) before it applies anything, also when the apply then fails. `archestra connect <app>` of such an app is a reconnect too.
- **First time.** An app that the deployment does not remember, or whose setup it no longer gives (404 or 410 to the refresh). In `--all` it joins the one approval of the run. In a run that only connects again (`--again`, `context connect`, `context use`) it is left as it is, the run goes on, and the summary says "`<App>` needs your approval again" with `archestra connect <app>` (the tray icon: "connect it on the Connect page"). Its new setup replaces the one that was kept, which is then revoked.
- **One approval.** A run that connects several apps for the first time makes one request, opens one approval page and shows one code. A run with first-time apps and reconnects asks the approval for the first-time ones only. A denied approval connects none of them; the reconnects of the run stand, and the exit code is 1.
- **The sign-in.** A run that connects more than one app for the first time signs none of them in to the MCP gateway: each says "Sign-in needed" with how to sign in, and the person signs in from the app. A run with exactly one first-time app signs it in as before. A reconnect never opens a sign-in: it asks the app whether it holds one (the plan's check, `claude mcp get <gateway>` for Claude Code) and says "Signed in" only when the app says so, else "Sign-in needed". A disconnect that keeps the setup leaves the app's sign-in where the app stores it (Claude Code: `mcpOAuth` in `.credentials.json` of its config folder, or the Keychain on macOS, under a key of the gateway's name and address), and the app uses it again when the same entry comes back.
- **All or nothing.** `context use`, `context connect`, `context disconnect`, `connect --all`, `connect --again` and `disconnect --all` take themselves back when an app fails: in reverse order, an app that the run connected is taken off again (kept), an app that it took off is connected again from what was kept, and the contexts and the MCP bridge are as before. The end says "archestra put back what this run changed: every client is as it was before.", or names what it could not put back. An app that is first time for the target is not a failure. A failed reconnect is reported as `disconnected`, never as `failed`: the setup stays kept.
- **A deployment that keeps no setup** (no `setupRefresh` in its manifest) is never asked for a fresh plan, and is not told `disconnected`. A disconnect there ends each setup for good, and each connect is a first time; `--again` fails there with "`<host>` cannot connect a client again without an approval. Run `archestra connect` to connect with an approval."
- `connect --all` leaves out the apps that it cannot set up, and says so at the end in one sentence for each reason, so that a long list names its reason once: "Connect Cursor and Codex on the Connect page.", "Update archestra to connect `<app>`." and "Can't read the setup of `<app>`." (`LeftOut` in `connecting.rs` writes them, and the tray icon finds them by it). With nothing left to connect it says what is connected instead, as a paragraph of its own: "Claude Code is already connected to `<host>`." ("No client on this computer can connect to `<host>`." when none is and the run left none out; with only clients left out, their sentences say what to do). `--again` with nothing to connect says "There is no client to reconnect to `<host>`."
- No run asks a question, apart from the one approval in the browser. `--yes` is accepted everywhere.

### Setups of an earlier version

The installer scripts of earlier versions wrote Claude Code's setup with no receipt: a startup check in `~/.archestra/claude-startup-guard.*`, a `# >>> archestra claude guard >>>` block in the shell profiles, and the gateway, permission rules, proxy keys and marketplace in Claude Code's files. For Codex they wrote `~/.archestra/codex-startup-guard.*`, a `# >>> archestra codex guard >>>` block, and the gateway, the model provider (between `# >>> archestra:<provider> >>>` markers), the direct tool mode, the marketplace and the plugins in `config.toml`, with an API-key sign-in in `auth.json` (`codex logout` takes it out). A disconnect gives the user's `config.toml` text back, the user's own `model_provider` included (from the installer's backup). The program finds such a setup by a list of its own (`src/connect/legacy/`), never by an address read from those files, and takes from the app's files only what points at an address that the startup check or the permission ledger names. When that address is this deployment's (or one it serves), the app shows Update available, and the connect replaces the earlier setup with the new one as one all-or-nothing run: a failure puts the earlier setup back. Another deployment, or one that nothing names any more, is replaced only when the person says so. `disconnect` removes the earlier setup with no deployment: it has no token to revoke, so the setup stays listed in Archestra until the user removes it with Manage on the Connect page, which disconnects the app on all of the user's computers. A connect that replaced an earlier setup leaves that setup listed too.

### The launch check

The setup of an app adds a shell function to the user's shell profiles. At each start of the app the function runs `archestra startup-check <app>`: it asks Archestra if the gateway and the proxy of the setup answer, refreshes the managed instructions and the skills marketplace, and shows a short screen where the user can skip the check or disconnect. The function fails open: when the program is missing, is too old or fails, the app starts as with no setup. Claude Code gets the instructions as a file (`--append-system-prompt-file`). Codex gets them as `-c developer_instructions="…"`, after the user's own `developer_instructions` from `config.toml`; with the LLM proxy, the check also has Codex call MCP tools directly rather than through its code mode, so that Archestra sees each tool call (`src/startup_check/catalog.rs`).

## Links

A page of Archestra can show `archestra://` links. A click starts the program. On Windows and on Linux desktops the tray icon, or the desktop's own dialogs, take the link and no terminal window opens (below).

```text
archestra://connect?url=<address>[&app=<app>][&run=<run>]
archestra://disconnect?app=<app>
archestra://context?url=<address>
```

`url` is percent-encoded and reduced to its origin; it must be `https://`, or `http://` on this computer. `run` is the connect run of the Connect page's click: 32 lowercase hexadecimal characters (see [Connect runs](#connect-runs)). Anything else is refused and changes nothing: another action or parameter, a parameter twice, a `run` of another shape or in a `disconnect`, a port, a user part, a path, a fragment, more than 2048 characters.

| Link | What the run does |
| --- | --- |
| `connect`, the address of a context | `archestra connect [<app>] --context <that one>`. The approval in the browser is the consent. The current context stays. |
| `connect`, another address | Adds the Archestra once its manifest answers, with no question, then connects with it. The first Archestra of the computer becomes the current context; another one does not. |
| `disconnect` | `archestra disconnect <app>`, with no question. |
| `context`, the address of a context | `archestra context use <that one>`, with no question: its apps come with it (see [A deployment connects and disconnects as a whole](#a-deployment-connects-and-disconnects-as-a-whole)). The tray icon shows the run in its menu, which ends "`<product>` now uses `<name>`". For the connected one nothing runs. |
| `context`, another address | `archestra context add <address> --use`, with no question; the tray icon adds it, then connects it, and its menu ends "Added `<name>`" with "`<product>` now uses it." It takes `url` only. |

- A link asks no yes-or-no question. Only a `connect` link that names no app and no run needs a person, for the checklist of apps: with no person at the terminal it refuses with one line that says what to run by hand.
- A `context` link never opens a terminal window: where nothing on a Linux desktop can show the run, it goes on with no window.
- The OS runs `archestra link --from-os <link>`. Only such a run in a terminal window of its own ends with "Press Enter to close this window.", so the window stays until it is read. `link` is not in the help.
- `links::parse` and `links::intent` return the link and what it would do as data, for callers that ask in a dialog in place of the terminal.
- On Windows `archestra link --from-os` hands the link to the tray icon and ends with "The tray icon took the link.": the tray icon runs the commands with no window and shows the run in its menu. When no tray icon runs, the run starts it first. Only when the tray icon does not start, or does not take the link within 5 seconds, the run follows the link itself, picks nothing (a link that needs the checklist of apps is refused), and says its end in a dialog.
- On Linux the desktop starts `archestra link --from-os` with no terminal. It hands the link to the tray icon in the same way, and starts it first when the desktop has a tray. On a desktop with no tray (GNOME as it comes) the run follows the link itself, with what the desktop has: the checklist of apps is a dialog of its helper (`zenity` or `kdialog`); the step that waits for the person (the code to compare in the browser, the address when the browser did not open, the sign-in to the MCP gateway) and the end of the run show in dialogs of that helper, once for each text, and do not hold the run up. The dialog of a waiting step closes when the run goes on, so an old code never stays beside the next step; the dialog of the end stays until the person closes it. Only where nothing can show the run (no helper) the run opens a terminal window with the command, which ends with "Press Enter to close this window."; with no terminal program either, it goes on with no terminal and says its end where it can.

`archestra connect` (not `--list`) writes the entry for the user, with no administrator rights: for the installed program, else for the file that runs. It writes again only when the entry is missing or names another file. A failure is a debug line, never a failed command.

| System | Entry |
| --- | --- |
| Windows | `HKCU\Software\Classes\archestra`: default value `URL:<product>`, `URL Protocol` = `""`, `DefaultIcon` = `<program>,0` (the logo), and `shell\open\command` = `"<program>" link --from-os "%1"`, and `shell\open` `FriendlyAppName` = `<product>`. The same name is in `HKCU\Software\Classes\Applications\archestra.exe` (`FriendlyAppName` = `<product>` on the key and under `shell\open`, with `NoOpenWith`), so a browser asks "Open Archestra?" (or "Open Acme AI?") and not "Open archestra.exe?". `<product>` is the `appName` of the current context, "Archestra" with none; the tray icon writes the values again when it changes. |
| Linux | `applications/archestra-link.desktop` in `$XDG_DATA_HOME` (`~/.local/share` without it), with `Name=<product>`, `Exec=<program> link --from-os %u` and `Terminal=false`. Then `xdg-mime default archestra-link.desktop x-scheme-handler/archestra`, when `xdg-mime` is on the `PATH`. An entry of an earlier program, with `Terminal=true`, is written again at the next `connect` or `setup`. |
| macOS | The app `~/Applications/Archestra.app` (`src/tray/launcher.rs`): its `Info.plist` names the `archestra` scheme (`CFBundleURLTypes`), and `lsregister -f` registers it with LaunchServices, only when it is in the home folder of the user of the user database (a run with another `HOME`, as the tests, leaves LaunchServices alone). macOS gives a link to the app as an Apple event (`GURL`): the tray icon that runs takes it itself; an app that LaunchServices started for it waits up to 2 seconds for the event and runs `archestra link --from-os <link>` with it, which hands it to the tray icon as on Windows. `uninstall` takes the app out of LaunchServices and removes it. |

### Connect runs

The Connect button of the page first asks Archestra for a connect run: one click, for one app, 15 minutes to take it. The link carries it as `run`, and so does the address of the download that the page starts when nothing took the run within about 2.5 seconds (see [Setup and the double-click](#setup-and-the-double-click)). A run is no credential: it lets the program name the click to Archestra, so that the page can follow the connect. The approval in the browser stays the consent.

- **The take.** The connect takes the run with `POST /api/client-connections/runs/take` (`{ run }`, no session), which answers with the app of the run. It takes it right after the manifest (a program that is too old runs again with the same arguments, and the newer one takes it), before it looks at the apps: for the address of a context at once, for another address right after the yes. Never before the yes: the computer tells an Archestra that it does not know nothing.
- **The app.** A run with no `app` connects the app that the run names. A run for another app than the one the link names stops the run with exit code 2: "The Connect page asked to connect `<App>`, and the link names `<App>`. Nothing was changed. Press Connect on the Connect page again."
- **A run that Archestra does not give** (taken already, expired, unknown, refused, or an Archestra of before) never stops the connect: it goes on without the run, says nothing of it, and only the log says why. With no app to go on with, the run ends with "Go back to the Connect page in your browser and press Connect.", or where links do not open the program, "Run `archestra connect --context <name>` in a terminal." (`--host <host>` when the run named its deployment so).
- **The approval.** `POST /api/client-connections` names the run (`run`) only after a take that succeeded: its body is strict. Archestra then follows that approval and its result in the state of the run. A reconnect of the app of the run names the run in its ask for the fresh plan in the same way, and a run that connects several apps for the first time names no run.
- **`archestra connect --run <run>`** (not in the help) carries the run of a link or a download to the connect. The tray icon passes it to the connect it runs for a link. It does not go with `--list` or `--sign-in`.

## The tray icon

On Windows, on macOS, and on a Linux desktop with a tray, `archestra tray` starts the tray icon in the background and ends; on Windows and macOS the double-click starts it after the setup. The tray icon is the same program, run as `archestra tray --foreground`. It shows the state of the computer and runs the commands for the person, so that nothing needs a terminal. It holds no tunnel: the MCP bridge stays a process of its own. On a Linux desktop with no tray, or with no desktop, `archestra tray` says "This desktop has no tray. Use the commands: `archestra --help`." and writes nothing.

```text
● staging
○ prod
Manage hosts
Choose what to connect ▸ │ ✓ LLM proxy
                         │ ✓ MCP gateway
                         │ ✓ Skills
                         │ ✓ Plugins
──────────────────────
ada@example.com
Log out
──────────────────────
▣! Claude Code
▣○ Cursor
▣○ Codex
──────────────────────
  Local MCPs        ▸ │ ● files
                     │ …
──────────────────────
Upload sessions
──────────────────────
Version 0.3.1
Quit
```

In the sketch `●` is a green dot, `○` a grey ring, `!` an amber dot with an exclamation mark, and `▣` the logo of a client with the sign of its state in its corner. An Archestra that does not sign this computer in has no "Choose what to connect" and no sign-in lines: it has "Connect all" in their place.

- The menu is built again each time it opens, from the files that the commands read: the contexts, the receipts, the MCP bridge as `bridge status` sees it. At the start, after a switch, and then about every minute (about 15 seconds after no answer), the tray icon asks the current Archestra for its manifest: for the connection, the apps that it offers, and the update. Each wait is from 75% to 125% of its length, by chance (`snapshot::check_wait`): the tray icons of many computers start together, at the start of a work day or when their Archestra answers again, and with one fixed wait they would all ask in the same second of every minute. Every 10 minutes it asks the connected apps whether they are signed in, which runs a command of each. An Archestra from before `archestra connect` has no manifest (it answers 404, or 400 when it serves the program already): it counts as connected, and the clients have only the line that opens its Connect page. The product name is the context's `appName`.
- The icon has a badge in its lower right corner for the connection to the Archestra of the current context: a green dot when it answered the last check, a red dot with a white exclamation mark when it did not (or when the contexts cannot be read), a grey dot with no context, while the current deployment is disconnected, or until the first check ends. A disconnect or a removal of the current deployment turns the dot grey at its start, not when the run ends (`Runs::leaving`), and the icon is drawn again as each run starts and ends, not only on its 3-second timer. `src/tray/badge.rs` draws it on the images of the icon: on Windows on the image of `assets/archestra.ico` of the size of the notification area, on Linux on each pixmap of the item, with `NewIcon` when it changes.
- A state is a sign, not a word. The menu puts the sign of a state before the label of its line, in the colours of the badge, and has no word for that state: a green dot (connected, done, running), a grey ring (not connected, stopped), a blue dot (in work), an amber dot with a white exclamation mark (it needs the person), a red dot with a white exclamation mark (failed). The lines with a sign: each host, each client, each step of a setup or of a run, and each MCP server of "Local MCPs". "Local MCPs" itself has no sign: the MCP bridge runs while the tray icon does. A client keeps its logo and has the sign as a badge in the lower right corner of it. The line of a step or of an MCP server has no action and is not greyed: a menu draws the picture of a greyed line in grey, which would take the colour from the sign. It is a plain line with no action: Windows 11 draws a line that is disabled in grey too (`MF_DISABLED` without `MF_GRAYED`), so on Windows the line is enabled with no command, and a click on it closes the menu; on Linux it is an item with no action. What a sign does not say stays a line of text behind the item: "Connected to prod", "Set up by an earlier version", "Stopped · starts when you connect". One state has words beside its sign: the line of a host whose Archestra does not answer says "Can't reach prod" (see the hosts below). The actions stay words. `model::Sign` names the signs, `src/tray/badge.rs` draws them, and `app_icons::picture` makes the picture of a line. A menu on GNOME draws no pictures on these lines (`freedesktop::shows_logos`): it keeps the words, which are the ones that the next items give in quotation marks, as does the tooltip.
- The hosts come first, one line each (a host is a deployment: a context), and a click on a host connects or disconnects it. The connected one has the sign of the connection, as the badge does: green when the last check got an answer, blue until the first check of a context ends, red when it got none. The red one has words too, "Can't reach staging": the sign alone does not say why it is red. Every other host has the grey ring. In words each line says its state after its name: "staging · Connected", "staging · Connecting", "staging · Can't reach", "staging · Disconnected". A host shows by the name a person gave it, and one with its default name by its host (`127.0.0.1:3611`). The tooltip says the product name and the connection ("Connected to staging", "Can't reach staging", "Connecting to staging", "Disconnected from staging", "Not connected" with no current host).
- A deployment connects and disconnects as a whole (see [A deployment connects and disconnects as a whole](#a-deployment-connects-and-disconnects-as-a-whole)). A click on the connected host disconnects it with its clients and its MCP bridge (`context disconnect <name> --events --cancel-on-stdin`); a click on another host, or on the current one while it is disconnected, connects it with the clients that it remembers (`context use <name> --events --cancel-on-stdin`). Each moves every client, with no question. It is one run: while it goes on, the line of each client shows that it is in work. The title says "Connecting to staging" or "Disconnecting from staging", then "Connected to staging" or "Disconnected from staging"; a run that failed says "staging is not connected" or "staging is still connected" with the reason and what was put back. A connect that moves no client needs no answer of the deployment, so the tray icon asks it at the end (`snapshot::answers`): when it does not answer, the end says "Can't reach staging" in place of "Connected to staging". Cancel takes the whole run back, as for "Connect all". While a run is in work a click on a host does nothing; its line keeps the colour of its sign. A host line has its own state, as a sign and, when the pointer rests on it, in words: "Can't reach", "Not connected" (the deployment answers, and this computer has no credential for it: a click connects it), "Connected", "Disconnected", and "Connecting" or "Disconnecting" during a run, when the line reads "Connecting to staging" or "Disconnecting from staging".
- "Manage hosts" stands under the hosts, also with no host yet, and opens the hosts window "Hosts": one row for each host with its sign, its name over its address (a host keeps its address under any name a person gives it), its state in words, and "Connect" or "Disconnect" (the same as a click on the host in the menu), "Rename" and "Remove"; then "Add from profile" and "Close". With no host it says "No hosts yet. Add one from its profile. Get it here: web app of the deployment → Connect → Download its profile." The window stays open while a run of its buttons goes on, and follows the hosts every few seconds; during a run its buttons are greyed. On macOS it is a window of AppKit (`src/tray/macos/hosts_window.rs`) laid out as a list of System Settings: the hosts in one rounded group with a hairline between two of them, each row with its sign, its name over its address (a long address is shortened in its middle), a pencil that renames the host and a trash button that removes it as "Remove" does, with no question. A name is a label until a click on it or on its pencil makes it a field, its text selected: Return or a click elsewhere in the window renames the host as `context rename` does (`actions::rename_to`), Esc puts the old name back, a name that is taken or refused is a message after which the row shows the old name, and then the field is a label again. So the window opens with no name in an edit, and while a name is edited the window is not laid out again. Everything under the pointer says so: the name and the two buttons show a rounded backdrop (the name also the text cursor), and every part has a tip in words, the state of the host on its sign and the whole address on the address. The window follows the pointer and draws the tips itself, so that they show also while another app is the active one, when macOS shows no tooltip. It has no "Connect", "Disconnect" or "Add from profile": a host connects and disconnects from its line in the menu, and a new host comes from its Connect page. Under the group stand "Connect a new host on its Connect page." and "Done" (Esc, which while a name is edited only ends the edit). With no host the group says "No hosts yet" and "Connect a host on its Connect page, and it shows here." in place of the note, and the footer has only "Done"; hosts that cannot be read show the reason beside a warning sign. On Windows it is a window of the tray icon's look (`src/tray/windows/hosts_window.rs`), laid out by `look::hosts_layout`. On Linux it is a list of the desktop's helper (`zenity --list --no-markup`, so a name is shown as it is, or `kdialog --menu`) with each host and "Add from profile"; a host opens a second list with "Connect" or "Disconnect", "Rename" and "Remove", and the first list comes back after each change until the person presses "Close". With no helper a notice in the log names `archestra context --help`.
  - **Add** opens the file dialog of the system ("Choose a profile. Get one here: web app of the deployment → Connect → Download its profile", the files "`<product>` profile (archestra-context*.json)" and "All files", in the Downloads folder) and does what `archestra context add <file>` does: it adds the deployment and connects nothing. The menu and the hosts window list it. The first host of a computer starts disconnected. A deployment that does not answer is added too, with what its profile says. A file that is no profile ("This file is not the profile of a deployment. Get one here: web app of the deployment → Connect → Download its profile.") or a deployment that is refused ("The deployment was not added: `<reason>`.") is a message, and nothing changes. On Windows it is the file dialog of Windows (`GetOpenFileNameW`), owned by the window of the tray icon; on Linux `zenity --file-selection` or `kdialog --getopenfilename`, and with neither a notice in the log that names `archestra context add <file>`.
  - **Rename** opens a small window "Rename deployment" with one field (the name, selected), the line "Address: `<address>`" that the person reads and cannot change, "Rename" and "Cancel". The name is the one thing of a deployment that a person chooses: the address is what the deployment is, and the rest comes from the deployment. Empty or unchanged: nothing. A name that another deployment has ("Another deployment has the name `<name>`.") or that the rule refuses ("A name has at most 63 characters and does not begin with -.") is a message, and the window opens again with the text. On Windows it is a window of the tray icon's look. Its field is a text field as Windows 11 draws one: the dialog draws the frame (round corners, a thin line around it, a stronger line under it that is thicker and has the person's accent colour while they type, `paint_field` in `src/tray/windows.rs`), and an `EDIT` control with no edge of its own holds the text inside it. The buttons end where the field ends. On Linux it is `zenity --entry` or `kdialog --inputbox` with the address over the label, and with neither a notice in the log that names `archestra context rename`.
  - **Remove** ends the deployment for good, with no question: it disconnects each app that is connected to it with `disconnect <app> --forget` (sign-out and revoke), then runs `archestra context remove`, which revokes what the removed one remembers. Nothing else changes: the removal of a deployment that is not connected leaves the connected one as it is, and the removal of the connected one leaves no deployment connected (the first line says "Not connected") until the person picks "Connect" of another one. A disconnect that fails stops the rest: "`<App>` could not be disconnected, so `<name>` was not removed." with the reason. A disconnect that the person cancelled stops the rest with no message: the menu says what came of the cancel. A warning of the removal is a notice in the log.
- Every text of the tray icon names the product of the current context: the menu, the tooltip, the titles and the texts of its dialogs, and the lines of the runs that it shows, in which the commands print "Archestra" (`model::branded`). A text about another deployment has that deployment's name when the program knows it.
- The icon of the tray icon and of its windows is the icon of the current deployment when it has one. The manifest names it (`icon`: `sha256`, and `darkSha256` for dark surfaces); the check fetches `/api/archestra-cli/icon` (`?theme=dark`) when the stored file is another one, and stores it as `~/.archestra/contexts/<id>/icon.ico` (`icon-dark.ico`) in one rename. A file of more than 1 MB, one whose SHA-256 is not the manifest's, or one without the images of `assets/archestra.ico` (the same widths and encodings) is refused and what is stored stays, as after a fetch that failed; a manifest with no icon deletes the stored files. A switch changes the icon within 3 seconds. On Windows the notification area takes the icon for dark surfaces on a dark taskbar, the windows when apps are dark; on Linux the item shows the one icon. The badge is drawn on it. `context remove` and `uninstall` delete the files with the folder of the context. The icon inside the program file itself cannot change: one signed file serves every deployment.
- "Connect all" stands at the top of the menu, under the hosts and over the clients, so that nobody connects the clients one by one: it connects every client of the current host, the first time too. It always shows, greyed when it has nothing to do and while a run is in work. On a connected host it runs `connect --all --yes --context <current> --events --cancel-on-stdin` while a client is there to connect, and only once a check of the deployment got an answer: until then the menu does not know which clients it sets up on its Connect page only, and such a client looks unconnected. On a host that is disconnected it is the same run, offered on the same terms, which connects the host with every client. No line disconnects them all: the click on the connected host does. "Connect all" does not ask first. It is one run, as a switch is. The approval and its code show only when the run asks for an approval. The end in the menu names the clients ("Claude Code and Cursor are connected to `<product>`"; from four clients it counts them: "5 clients are connected to `<product>`"), says which clients need a sign-in and where, which need the approval again, and the clients that the run left out, one sentence for each reason ("Connect Cursor on the Connect page."). A "Connect all" with nothing to do names what is connected ("Claude Code is already connected to `<product>`") and says only what is left after it; with no client connected it says "Nothing to connect" with what the run said. It has Cancel, which takes the whole run back (see [A deployment connects and disconnects as a whole](#a-deployment-connects-and-disconnects-as-a-whole)).
- "Log in" runs `login --context <current> --events --cancel-on-stdin`: one approval in the browser signs this computer in and connects every client. The run waits for that approval until the deployment drops the request (10 minutes), and closing the page does not end it. So while it waits, the lines of the account are "Connection code `<code>`" (the code to compare with the browser, once the run has it) and "Cancel log in", which acts while the rest of the menu is greyed: it ends the run at once, for a person who closed the page or whose sign-in there failed, and "Log in" is there again.
- "Local MCPs" is the MCP bridge of the connected deployment: it runs only with it. A connect of a deployment starts its MCP bridge when this computer is linked to it, a disconnect stops it, and the lines act only while the deployment is connected. While it is disconnected the one line says "Stopped · starts when you connect" ("Not set up on this computer" when the computer was never linked to it). The tray icon starts it at its own start, so it runs while the tray icon does, and its line has no sign; a bridge that stopped says "Stopped" inside, over "Start". Each MCP server has its own sign (green: running, blue: starting, red: failed, amber: it has no command, grey: stopped), and "No local MCP servers" stands for an empty list: the MCP bridge runs, and the person added no MCP server of this computer in the MCP registry of the deployment, so it has none to run. In words the first line behind it says "Running · 3 local MCP servers" or "Stopped", and each server "files: running". Its lines are the servers. There is no "Stop": "Start" shows only when the MCP bridge stopped (it ended, or `archestra bridge stop` stopped it), to start it again. A computer that is not linked has "Set up", which runs `bridge start`: the person approves the link in the browser. While a start is in work, its lines are what it waits for ("Waiting for your approval in the browser" on a computer that is not linked, else "Working") and "Cancel". The approval waits for up to 10 minutes, and the hosts and "Connect all" are greyed meanwhile: Cancel ends the start at once, with no message, so that a person who closed the page of the approval, or whose sign-in there failed, starts again with "Set up". Nothing is taken back: a start that waits for the approval wrote nothing yet. A start that its time limit ended is a notice in the log, as one that failed is. A connect does not make that link by itself: Archestra keeps one linked computer for each person, and a new link takes the place of the one before.
- Above Quit a greyed line with no action shows the version of the program that the tray icon runs ("Version 0.3.1"). The tray icon starts again from each update, so it is the version on this computer.
- The menu has no line that updates: the program updates itself (see [Update](#update)). When the check of the tray icon (about every minute) finds an update, the tray icon installs it with `update --events --auto`, with no window and no question, once it is ready: `--auto` updates only where Archestra allows automatic updates (`auto_update` of the program it serves), and only from an Archestra that the person chose (below), as `archestra` in the background does. Every updater asks the downloaded file for its version before it starts it: a file older than the installed program, or one that names no version, is not installed, and that counts as a try. An installed program that does not say its version in time may be newer: the update waits for the next try. An automatic update asks again after the download whether its Archestra is still the current, chosen one, and installs nothing when it is not. Where `archestra` in the background runs (or its state, or the lock of its MCP bridge, cannot be read), the tray icon leaves the install to it, also when it started during the download (`update --auto` then ends with exit code 3): it waits until no tool call runs, and an install from the tray icon would stop it in the middle of one. The tray icon installs by itself only from an Archestra that the person chose, compared by origin: the one the program was installed from (`~/.archestra/url`, which only `archestra install --url` and the MCP bridge of a linked deployment write; a link never does, and neither does the context file beside a download, which may be any file in the Downloads folder), or the connected deployment of a computer linked to it (its sign-in was approved in the browser). An approval that a deployment reports about itself (a receipt) is no consent of this computer. A link can add a deployment and make it the current one before anyone approved it. The update runs with that address (`update --events --auto --url <address>`), so the program comes from the Archestra that was checked. `archestra` in the background follows the same rule, downloads from the address it checked, and drops the update when that address is no longer the current, chosen one after its wait for tool calls. `archestra uninstall` waits for an update in work and holds the lock while it removes the program. A try of the tray icon counts once its download was right and its install step began, for the program that the run chose (the `sha256` of its `update` event) and for the one the check found, which Archestra may name apart, so a later check of either waits, and the update does not run when the current Archestra is another one than the check asked; a failed download is tried again at the next check. Only an update after which another program is in `~/.archestra/bin` than before it has the tray icon look again at once; one that failed, found another update in work or installed nothing waits for the next check. When the deployment's manifest has a newer format, the tray icon asks the program route instead, so it still gets the update that reads it. Ready means that nothing of it is in use: no run (a connect, a sign-in, a disconnect, an upload of the sessions), no dialog or window of it (the hosts window, the window of the session upload until it closes, also after its upload ended, a question), and no open menu. Each of them holds the update and the start again for as long as it lasts, and the first check after the tray icon is ready again finishes the pending update and starts the tray icon again; the log says once what held it. An open menu holds it for at most 2 minutes, as a desktop may not say that its menu closed. While it runs, a line with no action says "Updating", and the runs of the menu wait for it ("Another run is in work. Try again when it ends."). When the program in `~/.archestra/bin` is then another one, the tray icon starts again from it at the next check, once it is ready: a window opened during the download holds it. An update shows no notification: the menu shows "Version …" above Quit. An update that fails is a notice in the log, with the step and the reason ("The update did not finish"); the tray icon tries it again on the schedule of the retries (see [Update](#update)), and so does `archestra` in the background. One that installed its program and failed after it, at the start of `archestra` in the background, says that the program is updated, with the reason ("Acme AI is updated to version 9.9.9. the new program is installed, but…"), and the tray icon starts again from the new program at the next check, once it is ready. An update that `archestra` in the background (or `archestra update` in a terminal) installed while the tray icon ran does not end the tray icon: at its next check the tray icon sees that the program in `~/.archestra/bin` is another one than it runs, and starts again from it, once it is ready. A start that kept the old program is tried again on the schedule of the retries (`~/.archestra/tray/restarted-for` keeps the program and the tries), not at each check and not never; a build of a developer never does it, and never updates itself. On macOS the program that the tray icon runs is named by the stamp of its app (`Contents/Resources/program.sha256`): the copy in the app is signed again for the computer, which changes its bytes.
- The clients stand in the menu itself, one line each, with no submenu. A click on a client line opens the client in a new terminal window, in the person's own shell with its profile loaded (`tray::terminal`): Windows PowerShell on Windows, the login shell on macOS and Linux. A client on `PATH` runs by its name, so the shell function of its startup check runs first, as when the person types it. While a run works on the client, its line only shows its state, the steps of the run follow it as notes, and a line "Cancel" under them stops the run where it stops with no harm: a run that takes itself back (a connect, a disconnect, a run of all clients), or a sign-in, which ends at once. A connect that the tray icon made by itself and a sign-out have none. A run of all clients that waits for the approval in the browser, before it works on any client, has its "Cancel" after the clients. When the pointer rests on a client line, it says what is wrong in a few words ("Sign-in to MCP Gateway"), or the state. They are the clients that the program connects to the current context, in the order of the built-in list (`connect::apps::APPS`). A client that the program cannot connect there has no line: one that the Archestra of the context does not offer (its admin turned it off, or the Archestra does not know it), and one that it sets up on its Connect page only (it has no plan for the program, so this version of the program or of the Archestra does not connect it). The agents that the Connect page sets up by hand have no line either. With no answer from Archestra every app of the list has its line. A client that is connected, or in a run, keeps its line whatever the Archestra offers. The menu is the current context's: an app that is connected to another context says "Not connected" here. A connected client that waits for its sign-in has the line "Sign in to the MCP gateway" under it (`connect <app> --sign-in`), which the texts of the tray icon point to. A connected client has the sign of its setup: red when a step failed, amber when a step or the sign-in needs the person, else green; it is never greener than the steps behind it. A client that the deployment remembers says "Disconnected". An app that this computer does not have has no line. With no client to list, one line says "No supported app on this computer".
- The line of each app has the logo that the Connect page shows for it, before its label (`assets/app-logos.pixmaps`), with the sign of its state in its corner. On Windows the picture of a line is the bitmap of the menu item, at the size of the small icon for the scale of the screen where the menu opens; it stands in the column of the check marks, so the labels of a menu keep one left edge. On Linux it is the `icon-data` of the item, a PNG of 32 pixels, made once for each picture. A menu on GNOME has no logos and no signs: its AppIndicator extension draws none on a line that opens a submenu, such as "Local MCP bridge", so every line keeps its state in words (`freedesktop::shows_logos`).
- Each item runs the program as a child with no window (`CREATE_NO_WINDOW`): `connect <app> --yes --context <current> --events`, `disconnect <app> --yes --events`, `connect <app> --sign-in --yes --events` for "Sign in to the MCP gateway", `context use <name> --events`, `context disconnect <name> --events`, the three runs for all the clients, the `bridge` commands, and the update that the tray icon starts by itself (`update --events`). A run over the deployment or over all the clients runs alone. A click that would meet a run in work says "Another run is in work. Try again when it ends."
- A click on a switch of the menu turns it and leaves the menu open: each part of "Choose what to connect" (`model::Action::keeps_menu_open`). The line shows the new state at once, and the menu then follows the run as it does while it is open. On macOS a menu closes at a click on any line, so the line of a switch is a view of the program's own that takes the click (`src/tray/macos/switch_line.rs`). It draws the line as AppKit does, in the places that AppKit gives a menu line on this version of macOS, and it keeps the column of check marks while the switch is off, so the other lines do not move when it turns. On Windows a menu closes at a click on any line too, so while the menu is open a filter of the messages of its thread (`WH_MSGFILTER` with `MSGF_MENU`, `src/tray/windows/open_menu.rs`) takes the press and the release of the button on a switch, and Enter on one, before the menu sees them: the switch turns in the open menu, its submenu included. A click that the filter did not take closes the menu, which then opens again at the same point. On Linux the desktop draws the menu and closes it at the click; the tray icon then asks it to open the menu that holds the switch again (`ItemActivationRequested` of `com.canonical.dbusmenu`). A desktop that does not take the request leaves the menu closed.
- A connect, a disconnect and a sign-in, from the menu or from a link, follow the `--events` of the run (`src/tray/status.rs` turns them into steps). While the run goes on, the line of its app shows that it is in work, and the steps of the run follow it as notes, among them the step that waits for the person, such as the approval in the browser with the code to compare. In words the states are Waiting, Working, Waiting for you (the approval and the sign-in, which the person does in the browser), Approved, Connected, Disconnected, Needs a step, Signed in, Signed out, Needed, Failed, Cancelled, and Not started for a step that a run that ended did not reach. A note under a step only says what it needs or why it failed. A run that failed leaves its end under its client line until the next run of the client, or until a later run set the client up (its setup was written after the failure) or a run of all clients went well after it (not cancelled; a later one that fails does not bring the end back), as no notification says why; one of no single app (Connect all, a sign-in, a switch) leaves it once, under the first client listed, or alone when no client is listed. The step that waits for the person shows under its client line (the approval of a run of all clients once, under the first client listed): its title says what to do ("Approve in your browser"), and its note has the code in its sentence, with the address when the browser did not open. The line of each client of the run has Cancel: a connect or a disconnect takes back what it did (`--cancel-on-stdin`), the line says "Cancelling" with no second Cancel until the run ends; Cancel of a sign-in ends it at once. A second click on the app while its run goes on says "Another run is in work. Try again when it ends."
- The end shows in the menu. The tray icon shows no notifications or banners on any system: what it has to say (a failure with the first line of it, a warning) is a notice in its log (`actions::log_notice`). A followed link that ends before any run starts (a link it cannot read, a deployment it could not add, an app that is not connected, another run in work) says why in a dialog with OK, as does a click while another run is in work, as the person clicked it on a page and no menu line shows an answer. No window shows the lines of a run: the log of the tray icon keeps them.
- A connect is done when the app's receipt has a new setup: the app then reads "Connected", or "Sign-in needed" when its receipt says that the sign-in did not happen. A denied approval changes nothing, and the end in the menu says so. A cancelled connect or disconnect takes back what it did, and its end says what its last lines say: "Cancelled. Nothing was changed." (a disconnect: "Cancelled. `<app>` stays connected."), or "Cancelled." with what the run could not put back. A run that the tray icon ended after 5 minutes, before it said either, ends "Cancelled. The run ended before it put everything back. Check your clients in the menu."
- "Choose what to connect" has one switch for each part, with a check mark while it is on: a click turns that part on or off for every app, now and at each connect (`parts on <part>` or `parts off <part>`, with `--context <current>`). A part of one app turns on and off with `connect <app> --part <part>` and `disconnect <app> --part <part>` (see [One part of an app](#one-part-of-an-app)).
- The line of a connected app has the sign of its parts and its sign-in, as the receipt and the app say them (`connect::status`; the app is asked at the start, every 10 minutes and after each run). `archestra status` lists each part with its state and what a step needs.
- One tray icon runs for each user: it holds `~/.archestra/tray/tray.lock`. A second start ends at once.
- The tray icon does not start at login, and its menu has no switch for it. Older versions put it there (on Windows the `Run` value `ArchestraTray`, on macOS the LaunchAgent `~/Library/LaunchAgents/ai.archestra.tray.plist`, on Linux `~/.config/autostart/archestra-tray.desktop`): each start of the tray icon, and `uninstall`, removes that entry (`src/tray/login.rs`), and the start at login of the MCP bridge of an older version too.
- Each start lists the desktop app among the apps of the system, so that a person can start the tray icon again after Quit, with the name and the icon of the current deployment ("Archestra" and the logo of the program with none). On Windows it is the shortcut `<product>.lnk` in the Programs folder of the user's Start menu (the name without the characters that a file name cannot hold), with the stored icon of the deployment as its icon; on Linux `archestra.desktop` in the applications folder of the user (`$XDG_DATA_HOME`, else `~/.local/share`) with `Name=<product>`, and as its icon the largest image of the stored icon, written as `icon.png` beside it, else the logo in `icons/hicolor/256x256/apps/archestra.png`. Both run `<program> tray --foreground --from-menu`. The entry is written when it is missing or differs, and again when the name or the icon changes (a switch, a new manifest); a shortcut of another name that starts the tray icon goes in the same step, so there are never two. One that is right stays as it is (`src/tray/launcher.rs`). `uninstall` removes the shortcut under whatever name it has. Started from there while a tray icon runs, the run changes nothing: the tray icon that runs stays. On macOS the entry is the app `~/Applications/Archestra.app` (see [The tray icon on macOS](#the-tray-icon-on-macos)).
- Other runs reach it through a named pipe that only this computer can open (`PIPE_REJECT_REMOTE_CLIENTS`); its random name is in `~/.archestra/tray/tray.address`. On Linux, through the socket `~/.archestra/tray/tray.sock`. A line is one message: `link <link>`, `set-up`, `show` or `quit`.
- At its start the tray icon writes the SHA-256 of its program file in `~/.archestra/tray/tray.program`. When the setup of a double-click, or `archestra tray`, finds a tray icon that runs with another program than the installed one (or with no such file: a tray icon of before), it closes that tray icon and starts the installed program in its place. A run in work in the old tray icon ends with it.

### The tray icon on macOS

- The icon is an item of the menu bar (`NSStatusItem`) of an app with no Dock icon (`LSUIElement`), through the AppKit bindings of `objc2` (`src/tray/macos.rs`). Its picture is the mark of the logo in black or white, as the menu bar is light or dark, with the badge in its colour (`src/tray/menu_bar.rs`, `assets/macos/menu-bar.pixmaps`). A click shows the menu.
- The menu is the one of Windows, item for item, built again each time it opens. The detail of a line stands at its right edge. The logos and the signs of the lines are the images of the menu items.
- A run shows on the line of its app, as on Windows, with its steps under it, among them the step that waits for the person. The dialogs are alerts (`NSAlert`), the field of a dialog that asks for a text is in its alert, and the file dialog is the open panel of macOS in the Downloads folder. The tray icon shows no notifications or banners, on macOS as on Windows and Linux: a notice goes to the log.
- `~/Applications/Archestra.app` is written by the program (`src/tray/launcher.rs`), as `scripts/make-macos-app.sh` makes the release's app: the `Info.plist` of `assets/macos/Info.plist` with the version of the program and the name of the current deployment, `PkgInfo`, the icon of the deployment as an `.icns` (else `assets/archestra.icns`), and a copy of `~/.archestra/bin/archestra` as its program, with `Contents/Resources/program.sha256` naming the program it copies. The copy is a new file, with no quarantine of the download. Each time a part changes, `codesign --force --sign -` signs the app for this computer, so its signature covers what it holds, and LaunchServices registers it again. Each start of the tray icon, each start from the menu and the restart after an update bring it up to date. The program of the app is never updated in place: an update installs `~/.archestra/bin/archestra`, and the app copies it. A run of the app's program counts as the installed program (`connect::install`).
- `archestra tray` and a restart start the app with `open -n -g`.

### The tray icon on Linux

- The desktop has a tray when `org.kde.StatusNotifierWatcher` answers on the session bus with a host: KDE Plasma, Ubuntu's GNOME (its AppIndicator extension), and the other desktops that take StatusNotifierItems. GNOME as it comes has none.
- The icon is a StatusNotifierItem with its menu (`com.canonical.dbusmenu`), on the session bus through `zbus`, a D-Bus client written in Rust: the program links nothing from the system. The image is the one of Windows, at 11 sizes from 16 to 128 pixels, in the program. A click shows the menu.
- The menu is the one of Windows, item for item, drawn by the desktop in its own theme. The detail of a line comes after a tab.
- No window is the program's own. While a run goes on, the line of its app shows that it is in work, and the steps of the run follow it as notes, with the code to compare under the approval. The step that waits for the person (the code to compare in the browser, the sign-in to the MCP gateway) is one of those lines. The end of a run that failed is a notice in the log. A message, a field and a list are dialogs of the helper (`zenity` or `kdialog`, the desktop's own first).
- Started with no terminal, the tray icon waits up to 30 seconds for the tray of the desktop.

### Upload sessions

"Upload sessions" in the menu opens one dialog (`src/tray/upload_dialog.rs`, drawn by each system), the same flow as `archestra sessions upload`:

1. It reads the Claude Code sessions and says how many are new or changed since the last upload: "Upload 24 new Claude Code sessions from all projects to Archestra." Once per deployment, after the first connect, the dialog opens by itself, with no question first (`archestra connect` in a terminal opens the upload there too). Nothing goes before the person presses Upload.
2. "Leave some sessions out" makes the dialog grow: "Ask Claude in any session" with a short request and Copy, and "Paste what Claude wrote". Copy adds what the scan found: each project with its sessions, the folders they ran in and where their transcripts are, and the rule files and skills that go along. It also asks Claude to save the skip list to `~/.archestra/config.yaml` and to end its reply with the whole file in a code block. The box shows the file as Claude writes it, or the person pastes Claude's answer; the count follows it. A line that is not a rule says so, and Upload waits for it to be fixed.
3. Upload keeps the skip list in the `skip:` part of `~/.archestra/config.yaml` as YAML, then runs `archestra sessions upload --now`: the same dialog shows a bar and, under it, one line: the sign-in of this computer when it needs one, then how far the upload is. It has Stop and no box of lines. Closed during the upload, the dialog lets it go on; the log has its end.

`archestra sessions upload` does the same in a terminal: the count and the prompt. The prompt has Claude save the skip list itself; Enter then uploads. A pasted list, up to an empty line, is added to the skip list first. `archestra sessions upload --now` uploads at once.

- On macOS and Windows the dialog is a window of the program (`src/tray/macos/upload_window.rs`, `src/tray/windows/upload_window.rs`). On Linux it is a run of dialogs of the desktop's helper (`src/tray/linux/upload_dialogs.rs`); with no helper the menu has no Upload sessions, and `archestra sessions upload` does it in a terminal.
- The skip list leaves sessions out of this upload and the later ones (`src/sessions/skip.rs`): `project: <repo name>`, `folder: <path>` (`~` is the home folder; `/**` at the end adds its subfolders), `session: <id>`, and `file: <path>` for a rule file or a skill, each with why. A pasted list is read line by line, so a code fence, list marks and a reason after a dash are fine. In a folder or file, only `#` or a long dash (— or –) starts the reason, so `Tax - 2026` stays one name; a value in quotes ends at its closing quote. A line that names nothing in quotes, `project: ''`, is no rule: it leaves nothing out, and the next write of the list takes it away.
- The sessions that a review of an older program left out, and the projects it left out, move to the skip list once, with the comment "left out in an earlier review". A group that the review showed with no name, the sessions with no folder, becomes no line: the ids of its sessions keep them out. The rule files and skills it left out stay out.
- The upload signs the computer in when it has no device key for the context: the person approves it in the browser, once. The key is the one of the MCP bridge (`src/sessions/device.rs`).

## Files

| File | Purpose |
| --- | --- |
| `~/.archestra/bin/archestra` | The program that runs in the background, and that the shell functions of the connected apps run. |
| `~/.archestra/connections/<app>.json` | The receipt of an app's setup, mode 0600: its Archestra, the undo entries, the state of each part and of the sign-in. |
| `~/.archestra/config.yaml` | The config file of the device: `rooms:` turns rooms on, and `skip:` is the skip list of the upload of sessions, the sessions that no upload sends. The person or their agent writes it; a write of the skip list keeps the other parts as they are. |
| `~/.archestra/contexts.json` | The contexts and the current one, mode 0600, with `"disconnected": true` while the current one is disconnected. Fields that the program does not know stay in the file. There is none while the computer knows no context. |
| `~/.archestra/contexts/<id>/mcp-bridge.yaml` | The config file of the MCP bridge for one context, with the device key. |
| `~/.archestra/contexts/<id>/clients/<app>.json` | What the context remembers of an app that was taken off the computer, mode 0600: the setup id and its token, for a connect with no approval. A connect of the app, `disconnect <app> --forget`, `context remove` and `uninstall` delete it. |
| `~/.archestra/contexts/<id>/icon.ico`, `icon-dark.ico` | The icon of the deployment of one context, and the one for dark surfaces, as its manifest names them: the tray icon shows them. `icon.png` beside them on Linux: the image of the entry among the apps. |
| `~/.archestra/connect/config.json` | The address of the last connect, for an older program. It goes with the last receipt. |
| `~/.archestra/connect/journal/<app>.json` | The journal of a run on the app, mode 0600. It is there only during a run, or after one that died. |
| `~/.archestra/connect/locks/<app>.lock` | Keeps two `archestra` runs off one app. A lock that nobody refreshed for a minute is stale and is taken over. |
| `~/.archestra/connect/locks/<app>.lock.owner` | The process id of the run that holds the lock. A run that was ended (the Cancel of the tray icon, a closed terminal) cannot remove its lock; the next run sees that this process is gone and takes the lock at once. |
| `~/.archestra/connect/pending-revokes.json` | The revokes that Archestra did not take yet, mode 0600. |
| `~/.archestra/connect/startup/<app>.json`, `<app>.prompt.md`, `<app>.refresh` | What the launch check of an app needs: the addresses to ask, the managed instructions, and the time of the last marketplace refresh. |
| `~/.archestra/mcp-bridge/config.yaml` | The config file of the MCP bridge from before contexts. The context that took it over keeps it here. |
| `~/.archestra/mcp-bridge/mcp-bridge.log` | The log file. It also gets the stderr lines of the MCP servers. |
| `~/.archestra/mcp-bridge/mcp-bridge.log.1` | The log file before it, put aside when it grew over 5 MB. |
| `~/.archestra/mcp-bridge/mcp-bridge.lock`, `mcp-bridge.pid` | Windows and Linux: the MCP bridge in the background holds the lock while it runs, and writes its process id. |
| `~/.archestra/mcp-bridge/ai.archestra.mcp-bridge.plist` | The LaunchAgent of the MCP bridge on macOS. launchd does not read this folder at login. |
| `~/Applications/Archestra.app` | The app of the tray icon on macOS, which opens `archestra://` links. |
| `~/.archestra/tray/tray.lock`, `tray.pid` | Windows, macOS and Linux: the tray icon holds the lock while it runs, and writes its process id. |
| `~/.archestra/tray/tray.address` | Windows: the name of the named pipe of the tray icon that runs. |
| `~/.archestra/tray/tray.sock` | macOS and Linux: the socket of the tray icon that runs. |
| `~/.archestra/tray/tray.program` | Windows, macOS and Linux: the SHA-256 of the program file that the tray icon that runs started from. |
| `~/.archestra/tray/tray.log`, `tray.log.1` | Windows, macOS and Linux: the log file of the tray icon, and the one before it. |
| `~/.config/systemd/user/archestra-mcp-bridge.service` | The unit that runs the MCP bridge on Linux with a systemd user session. It is never enabled. |
| `~/.local/share/applications/archestra-link.desktop` | Opens `archestra://` links on Linux. |
| `~/.local/share/applications/archestra.desktop`, `~/.local/share/icons/hicolor/256x256/apps/archestra.png` | The desktop app in the app menu of a Linux desktop, with the name of the current deployment and its icon, else the logo: it starts the tray icon. |
| `<product>.lnk` in the Programs folder of the user's Start menu (`Archestra.lnk` with no deployment of another name) | The desktop app in the Start menu of Windows: it starts the tray icon. |
| `HKCU\Software\Classes\archestra` | Opens `archestra://` links on Windows. |
| `HKCU\Software\Classes\Applications\archestra.exe` | The name "Archestra" that a browser shows when it asks to open a link on Windows. |

On Windows `~` is `%USERPROFILE%`.

## Config

Archestra has the config of the device: for each desktop MCP server that the user installed, the command or the URL, the arguments that the user added to the command, and on or off.

| What | Who sets it | Where |
| --- | --- | --- |
| The command or the URL | An admin, for all users | The catalog item in the MCP registry |
| The arguments after the command | Each user, for their own installation | The Connect dialog; later **Edit arguments** in the Devices section of the MCP server in the MCP registry |

A user cannot change the command. The arguments are optional, and only a command has them: an item with a URL has none.

```yaml
control_plane:
  base_url: https://archestra.example.com
  tunnel_id: tunnel_6b1f0c2e4d5a4f7e8a9b0c1d2e3f4a5b
  api_key: archestra_dev_…
synced_at: 2026-11-10T12:00:00Z
mcp:
  commands:
  - channel: 7c1e0000-0000-4000-8000-00000000a094
    name: MATLAB
    command: matlab-mcp-server --stdio
    arguments:
    - --root
    - $HOME/My Models
    enabled: true
  server_urls: []
```

- A sync gets this config and writes it to the config file. The file is a copy: the user does not edit it, and a sync replaces its MCP entries.
- A sync writes the file only when Archestra has other MCP entries than the file. So `synced_at` in the file is the time of the last sync that changed the MCP entries (or of the first sync), not of the last sync.
- The client syncs when it starts, when Archestra says that the config changed, and every 5 minutes.
- If a sync fails, the file and the MCP servers stay as they are. If the client starts and cannot reach Archestra, it runs the MCP servers of the file.
- An item with a command is a stdio MCP server that the client starts. An item with a URL is an HTTP MCP server on this computer that the client connects to. An item with none of them, or one that is off, is not started.
- One command serves every system. A program on `PATH` (`matlab-mcp-server`) or a package runner (`npx -y some-mcp-server`, `uvx some-mcp-server`) works on macOS, Windows and Linux. On Windows a name with no extension is looked up with `PATHEXT`, so `npx` is `npx.cmd`.
- A command can have `$USER` and `$HOME` (also `${USER}`, `${HOME}`), and the Windows names `%USERNAME%` and `%USERPROFILE%` for the same two values. On Windows the values come from `USERNAME` and `USERPROFILE`. The client splits the command into arguments, then replaces the variables in each argument. No shell runs: no `~`, no pipes, no other variables.
- The split is shell-like: spaces separate arguments, and quotes keep spaces in one argument. On macOS and Linux a backslash escapes the next character; on Windows it is a part of the path (`C:\Users\$USER\bin\mcp.exe`).
- `arguments` are what the user added. The client puts them after the arguments of the command, each as one argument: it does not split them, so a space, a quote or a backslash in one is a part of it on every system. The same variables are replaced in them. The example above starts `matlab-mcp-server` with `--stdio`, `--root` and `/Users/anna/My Models`.
- An entry with no arguments has no `arguments` key. A command that is empty starts nothing, with or without arguments.
- A change of the command or of the arguments stops the MCP server and starts it again at the sync that brings the change. Archestra tells the client to sync at once.
- A program from before the arguments (older than 0.1.2) does not know the key: it starts the command with no arguments of the user. Archestra stores the arguments all the same, and tells the user in the Connect dialog and in **Edit arguments** that they need a newer program; they apply once the device runs one. The first version with arguments is `DESKTOP_MCP_ARGUMENTS_MIN_PROGRAM_VERSION` in `platform/shared/desktop-mcp.ts`: keep it equal to the `version` of `Cargo.toml` that first has them.
- The client runs the command with no question to the user.

## State, restart and log

- Each MCP server has a state: `no_command`, `starting`, `running`, `failed` (with the error) or `stopped`. The client reports the states to Archestra at the start, after each sync that changed the config file, and at each change.
- The Device tab of Personal Settings in Archestra and `archestra bridge status` show the state of each MCP server.
- Archestra can ask the client to sync, to start one MCP server again, and to give the last 200 stderr lines of a stdio MCP server. These requests come through the poll on the reserved channel `archestra-bridge`.
- Each stderr line of a stdio MCP server also goes to the log of the client, with the name of the MCP server in front.
- A log file over 5 MB is put aside as `mcp-bridge.log.1` (in place of the one before it), and a new log file starts. Windows and Linux: each time the MCP bridge starts in the background. macOS: each time `bridge start` hands over to launchd; launchd opens the log file itself.

## Systems

| | macOS | Windows | Linux |
| --- | --- | --- | --- |
| Install | `curl` from the Device tab of Personal Settings | PowerShell `irm` from the Device tab of Personal Settings | `curl` from the Device tab of Personal Settings |
| Runs in the background | launchd, as the job `ai.archestra.mcp-bridge` | a process of its own | the systemd user unit `archestra-mcp-bridge.service`; with no systemd user session, a process of its own |
| Start at login of an older version, which each start removes | the LaunchAgent in `~/Library/LaunchAgents` | the value `Archestra MCP bridge` in the `Run` key | the unit enabled; the XDG autostart entry `~/.config/autostart/archestra-mcp-bridge.desktop` |
| `bridge stop` | `launchctl bootout` | the stop request (below) | `systemctl --user stop`; the stop request for a process of its own |
| `uninstall` | `launchctl bootout`, removes both LaunchAgent files | the stop request, deletes the `Run` value | `systemctl --user disable --now`, removes the unit and the XDG autostart entry; the stop request for a process of its own |
| Log file | launchd writes it | the program writes it | the program writes it |

### macOS

launchd runs the MCP bridge, from a LaunchAgent that it does not read at login, so the background application is always `archestra`, at the top of the process chain of the MCP servers that it starts. A macOS permission that an MCP server needs, such as Screen Recording or Accessibility, is one the user gives to `archestra` in System Settings. The MCP bridge does not ask macOS for permissions itself.

### Windows

- `bridge start` stops the MCP bridge that runs first: Windows cannot replace a running `.exe`. It then starts the copy with no console (`DETACHED_PROCESS`).
- The MCP bridge in the background holds `mcp-bridge.lock`. `bridge stop` sets the named event `Local\ArchestraMcpBridgeStop`, which the MCP bridge waits for; it stops its MCP servers and ends. One that does not end in 10 seconds is terminated.
- Each stdio MCP server starts with no console window (`CREATE_NO_WINDOW`) and in a job object that ends all its processes when the MCP server stops, is restarted, or the MCP bridge ends in any way. `npx` starts `cmd.exe`, which starts `node`: the job ends all three.
- No terminal window: see [No terminal window](#no-terminal-window).
- The program file carries the Archestra logo as its icon and "Archestra" as its name (the FileDescription and ProductName of its version resource), so Explorer and Task Manager show "Archestra", not `archestra.exe`. These are parts of the file, and one signed file serves every deployment: the icon and the name inside the program file do not follow a deployment. What does is everything the program writes or draws: the tray icon, its windows, the entry among the apps, and the name in the browser's prompt for an `archestra://` link (see [The tray icon](#the-tray-icon)). `build.rs` adds them to Windows builds only, from `assets/archestra.ico`; the tray icon shows the same file. The build needs the resource compiler: `rc.exe` of the Windows SDK for the MSVC targets, `x86_64-w64-mingw32-windres` for a MinGW build on Linux.
- The tray icon is a process of its own, with a hidden window for the messages of its icon. Its dialogs are windows of their own, one per run, so the menu never waits: the window that asks for a name and the file dialog too, each in the thread of its click.
- The config file gets no mode: the profile folder is readable only by the user and the administrators.

### Linux

- `xdg-open` opens the approval page.
- A link opens no terminal window (see [Links](#links)); the tray icon is in [The tray icon on Linux](#the-tray-icon-on-linux).
- The systemd unit has the `PATH` of the shell that ran `bridge start`, as the LaunchAgent has, so `npx` from a version manager is found. It has no `Restart=`: a signed-out MCP bridge ends and waits for the user, as on macOS.
- With no systemd user session, the MCP bridge in the background holds `mcp-bridge.lock`; `bridge stop` sends it SIGTERM.

## Layout

- `src/main.rs` and `src/cli.rs`: the command line, `archestra <command> <component> [options]`. A new component is one more `Command` variant and a module in the library.
- `src/layout.rs`: the files in the home folder.
- `src/contexts/`: the contexts. `store.rs` has `contexts.json` and the computer from before contexts, `names.rs` the names, `context_file.rs` the context file, `mod.rs` the actions as functions that take the home folder and return data, and `commands.rs` what `archestra context` prints.
- `src/links/`: `archestra://` links. `mod.rs` reads a link and says what it would do, `commands.rs` is `archestra link`, `register.rs` the entry of each OS.
- `src/connect/`: `archestra connect`, `archestra disconnect` and `archestra setup`. `commands/` has the three runs, and in `moving.rs` the reconnect and the runs over a deployment and over several clients with their undo; `remembered.rs` has what a context remembers of a client that was taken off; `transaction.rs` the engine, `steps/` and `undo.rs` the changes and how each is undone, `plan.rs` what a plan may hold, `approval.rs` and `manifest.rs` the calls to Archestra.
- `src/startup_check/`: the launch check of a connected app.
- `src/bridge/`: the MCP bridge. `start.rs` and `stop.rs` are its two commands.
- `src/tray/`: the tray icon. `model.rs` (the menu), `status.rs` (the steps of a run) and `actions.rs` (what a click does) take plain data and are tested on every system; `snapshot.rs` reads that data, `child.rs` runs the program, `instance.rs` and `handover.rs` are the one tray icon and the messages of other runs, `login.rs` removes the start at login of older versions, `brand.rs` the name and the icon of the current deployment, `launcher.rs` the entry among the apps. `windows.rs` draws it on Windows; `linux.rs`, `linux/menu.rs` (the item and its menu on the bus) and `linux/desktop.rs` (the helper's dialogs) on Linux, with the parts that need no bus in `freedesktop.rs`, tested on every system. A tray icon for another system is one more file of that kind.
- `build.rs` and `assets/archestra.ico`: the icon and the name of the Windows program file.
- `assets/archestra-tray.pixmaps`: the images of the Linux tray icon, the Windows icon at each size, as `freedesktop::pixmaps` reads them.
- `assets/app-logos.pixmaps`: the logo of each app for its line of the tray menu, as `src/tray/app_icons.rs` reads it on every system: the mark of the app on its tile, as the Connect page of the web UI draws it, at each size of the small icon of Windows from 100% to 300% (16, 20, 24, 28, 32, 36, 40 and 48 pixels). `assets/app-logos.mjs` makes the file, and is not a part of the build. Run it again when a logo of the Connect page changes or `src/connect/apps.rs` gets an app: `node assets/app-logos.mjs` in this folder, with the packages of `platform` installed (`pnpm install`) and Playwright's Chromium (`pnpm --dir ../frontend exec playwright install chromium`). It serves the tile component of the frontend (`ClientIcon`) with the frontend's styles, in the light look of the default theme, from a Vite server of its own, draws the tile of each app at each size in a headless browser and writes the pixels: no picture is scaled. A test fails when an app has no logo in the file.
- The OS-specific code: `src/bridge/autostart/` (`mod.rs` has the start, the stop and what the systems share, then one file per OS), `src/bridge/instance.rs` (the lock and the stop request, Windows and Linux), `src/bridge/process_tree.rs` (Windows job objects), `src/bridge/command_line.rs` (the split and the `PATHEXT` lookup), `src/bridge/open_url.rs`.

## Release

The program is a file. Archestra serves one file for each system and CPU. The release process answers one question: where does Archestra get that file?

```
 your laptop      Tilt builds the file from your code
 staging          the file is in the platform image
 customers        the file is in the platform image
```

### The steps

```
 1. A pull request changes the program. You set a new version by hand.
        │ merge
        ▼
 2. CI builds the six files and stores them on GitHub as archestra-cli-v<version>.
        │
        ▼
 3. CI opens a second pull request, the lock: "use <version>". A maintainer merges it.
        │
        ▼
 4. Each platform image that is built after that contains <version>.
```

- **Version:** `version` in `Cargo.toml`. It is a name for one set of files. It is not the version of Archestra.
- **When to change it:** in each pull request that changes the binary. A check fails if you forget. Changes to `*.md`, `tests/**`, `release.lock.json` and `platform/rust-toolchain.toml` need no new version.
- **Step 2 ships to nobody.** It only stores the files. The workflow is `.github/workflows/build-archestra-cli.yml`.
- **The lock** is `release.lock.json`: the version, the URL, and the SHA-256 of each file. A stage of `platform/Dockerfile` downloads the files, checks each SHA-256, and puts them in `/app/archestra-cli/` with `manifest.json`.

### Why the lock is a second pull request

The lock holds the SHA-256 of each file. The files do not exist before step 2. CI does not build them in the first pull request, for three reasons:

- A pull request branch is not `main`: its files can be different from the released files.
- Six builds on three systems for each push are expensive.
- Code that is not reviewed must not publish.

### Before the lock is merged

- Images contain the version before it. Nothing breaks.
- Devices see no update.
- The backend has the new code already. So the backend must always work with the program before it.
- If nobody merges the lock, the new program does not ship. Nothing gives an alarm.

### Who gets a new program, and when

| Who | When |
| --- | --- |
| Staging | Soon after the lock is merged: staging follows `main`. |
| Customers | With the next Archestra release. The release contains the version that the lock names on that day. |
| A device | Within minutes, if Archestra serves a newer version, or another build of the same version. Never an older one. See [Update](#update). |

- No change of the program means no new file and no update, for any number of Archestra releases.
- The program has no release candidates of its own. An Archestra release candidate is the test of the program in it.
- Nothing builds from a `release/X.Y` branch. A fix gets to a stable line as a release from `main` and a backport of the lock.

### The first release

1. Merge the pull request that adds the feature. The workflow starts by itself.
2. CI publishes `archestra-cli-v0.1.0` and opens the lock pull request.
3. Merge the lock pull request.

Before step 3 the lock is empty (`"version": null`): images have no program, and the install command answers "not found". If step 2 fails, nothing is published and nothing breaks; correct the workflow and it runs again.

### Not done yet

- **The lock pull request is merged by hand.**

## Develop

This crate is its own Cargo workspace. Run the commands in this folder.

```bash
cargo fmt --check
cargo clippy --all-targets --locked -- -D warnings
cargo test --locked          # needs python3 for the test MCP servers
cargo build --release --locked
```

The Cargo feature `dev-commands` adds `archestra dev apply-plan <plan.json>` and `archestra dev undo <app>`: a plan file on the home folder of the process with no deployment, no approval and no network, and the setup off again with no revoke and no sign-out. It also adds `archestra dev terminal [--wait]`, which says whether its input and output are a terminal (its size, its echo, a controlling terminal) and prints a line with colour and a link: the stand-in of a sign-in that runs only in a terminal, for `tests/integration/pseudo_terminal.rs` on each system. Release builds leave it off, and a build without it does not know the word `dev` (a test checks both builds). The backend's Claude Code tests run each setup with today's installer script and with this program, and compare the home folders, when `ARCHESTRA_CLI_TEST_BIN` names such a build:

```bash
cargo clippy --all-targets --locked --features dev-commands -- -D warnings
cargo test --locked --features dev-commands
cargo build --locked --features dev-commands
cd ../backend && ARCHESTRA_CLI_TEST_BIN=$PWD/../archestra-cli/target/debug/archestra \
  npx vitest run src/services/agent-connection-setup/claude-code-parity.unit.test.ts \
  src/services/agent-connection-setup/claude-code-setup.unit.test.ts
```

In the merge queue, `Archestra CLI Checks` runs clippy and the tests with and without the feature, and `Backend Connect Setup Tests (archestra program)` runs these two backend files with the feature build and `ARCHESTRA_CLI_TEST_BIN_REQUIRED=true`, which fails instead of skipping when the program is missing. `Archestra CLI Clean Image (Linux)` runs `tests/clean-image/run.sh` (Docker): a static release build with the feature connects and disconnects Claude Code or Codex from each plan in `tests/fixtures/plans`, in a Debian container with no Node and no Python, once with git and once without it.

The tests run the client against a mock of the Archestra endpoints and two small MCP servers in `tests/fixtures/` that write, read and list files in a temporary folder (`python` on Windows). The tests of the background start use a temp home folder and recorders in place of `launchctl`, `systemctl`, the registry and the background process: they never touch the real home folder, launchd, systemd or the registry. The Linux and Windows logic is plain Rust with these recorders, so `cargo test` on macOS runs it too; CI runs the tests on macOS, Linux and Windows.

On Windows x86_64, `aws-lc-sys` needs NASM, or `AWS_LC_SYS_PREBUILT_NASM=1` for its prebuilt objects.

Archestra offers the program in its install command from the folder that `ARCHESTRA_CLI_DIR` names (default `/app/archestra-cli`, where the platform image has it).

With Tilt, the resource `archestra-cli-build` does it at `tilt up` and at each change of the program. It runs `platform/dev/build-archestra-cli-dev.sh`: a release build for this computer, put in `target/dev-clients/` with a `manifest.json` that names the version of `Cargo.toml` with `-dev`. Tilt sets `ARCHESTRA_CLI_DIR` to that folder when `.env` does not set it, so the install command of the local Archestra downloads the program of this checkout. Each build has another SHA-256, so a device that is linked to the local Archestra offers an update after it.

Without Tilt, put the release builds in a folder as `archestra-<system>-<cpu>` and set `ARCHESTRA_CLI_DIR` to that folder. A `manifest.json` with `{ "version": "…" }` in the folder gives the version; without it Archestra knows only the checksums:

| System | Files |
| --- | --- |
| macOS | `archestra-darwin-arm64`, `archestra-darwin-x86_64` |
| Linux | `archestra-linux-x86_64`, `archestra-linux-arm64` |
| Windows | `archestra-windows-x86_64.exe`, `archestra-windows-arm64.exe` |
