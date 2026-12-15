# archestra

The program a user runs on their own computer to connect it to Archestra. Today it has one component, the MCP bridge.

The MCP bridge is the tunnel client. It lets agents in Archestra use MCP servers that only work on that computer, such as the ones that control a desktop application.

The computer opens every connection: the client polls Archestra for MCP messages and posts the answers. Archestra never connects to the computer. The wire protocol is the one of the OpenAI `tunnel-client` (its `docs/protocol.md`), with no `shard_token`.

## Commands

```bash
archestra login --url https://archestra.example.com
archestra logout
archestra bridge start --url https://archestra.example.com
archestra bridge stop
archestra bridge status
archestra bridge enable-auto-start
archestra bridge disable-auto-start
archestra update
archestra uninstall
```

The commands of a component are `archestra <component> <action>`. `update` and `uninstall` are commands of the program: there is no update or uninstall of the MCP bridge alone.

| Command | What it does | What it leaves alone |
| --- | --- | --- |
| `login` | Logs the program in as the person: one approval in the browser, then OAuth tokens of theirs in `~/.archestra/login.json`. | The MCP bridge and its device key. |
| `logout` | Revokes those tokens in Archestra and deletes them on the device. | The MCP bridge and its device key. |
| `bridge start` | Starts the MCP bridge in the background. | Auto-start, except at the first start. |
| `bridge stop` | Stops the MCP bridge that runs in the background. | Auto-start, the config file and the device key. |
| `bridge status` | Shows if the MCP bridge runs, if auto-start is on, which Archestra the device is linked to, the version, the log file and, while it runs, the update that waits and the state of each MCP server. | Everything: it only reads. |
| `bridge enable-auto-start` | Turns auto-start on: the MCP bridge starts at each login. | What runs now. |
| `bridge disable-auto-start` | Turns auto-start off. | What runs now. |
| `update` | Gets the program that Archestra serves now, and starts the MCP bridge again with it. | Auto-start, the config file and the device key. |
| `uninstall` | Removes the program with the MCP bridge from the computer. | MCP servers and other programs on the computer. |

- The first `bridge start` asks for approval in the browser, then writes `~/.archestra/mcp-bridge/config.yaml`.
- `bridge start` then copies the program to `~/.archestra/bin/archestra` (`archestra.exe` on Windows) and continues there in the background. The command in the terminal ends. See [Systems](#systems).
- The first start on a computer (no config file yet) also turns auto-start on and puts the `archestra` command on the `PATH` of the user. A later start keeps what `bridge enable-auto-start` and `bridge disable-auto-start` set, and brings an auto-start entry that is there up to date.
- `bridge enable-auto-start` needs a computer that is signed in, and uses the default config file.
- An MCP bridge started with `--foreground` runs in the terminal; stop it there with Ctrl-C.

Options of `bridge start`: `--url <url>`, `--config <path>`, `--foreground` (stay in the terminal), `--no-open`, `--background` (the OS sets it). The other commands have no options.

### Login

`archestra login` makes the program act as the person in their Archestra. It is not the sign-in of the MCP bridge: that one links the device and gives it a device key, which only the tunnel endpoints take.

The program is an OAuth client of Archestra: the public client `archestra-cli`, which Archestra knows without a registration. It uses the authorization code flow with PKCE and a loopback redirect (RFC 8252).

1. The program listens on a free port of `127.0.0.1`, and makes a PKCE verifier and a `state`, both random.
2. It prints the authorization URL (`/api/auth/oauth2/authorize`, scopes `api offline_access`, challenge method `S256`, redirect `http://127.0.0.1:<port>/callback`) and opens it (`--no-open`: it only prints it). The person signs in and approves on the consent page.
3. The browser comes back to the listener with the code. A request with another `state` or path is refused, and the wait goes on, for ten minutes at most.
4. The program gives the code and the verifier to `/api/auth/oauth2/token`, and gets an access token (about an hour) and a refresh token (30 days from its last use).
5. It asks `GET /api/user/me` who it is, and writes `~/.archestra/login.json` (mode `0600`): the address, both tokens, when the access token ends, and who the person is.

- The address is `--url`, else the one of the login before, else the one of `archestra install`.
- The API takes `Authorization: Bearer <access token>` only for a token of this client with the `api` scope. The request has the permissions the person has at that moment. No other client can ask for the `api` scope.
- `login::authorization` gives the header of a call. An access token with less than a minute left is replaced first, with the refresh token; each use of a refresh token gives a new one. A call that gets a 401 is made again one time with a new access token: signing out of the browser that approved the login ends its access token, not its refresh token.
- Two programs that replace the tokens at the same time take turns with `~/.archestra/login.lock`: the second one reads what the first one got.
- A login on a device that is logged in already revokes the login before it.
- Where rooms or the dreamer are on (`~/.archestra/config.yaml`), the login connects them: their connection has `login: true` and no key. `rooms connect` and `dreamer connect` with a pasted key still work.
- `archestra logout` revokes the refresh token with `/api/auth/oauth2/revoke` (RFC 7009), which ends its access token too. Then it deletes the file, and the connection of the rooms and of the dreamer when they used the login. If Archestra does not answer, the device is logged out all the same and the terminal says where to disconnect the program by hand.
- `archestra uninstall` logs out too.
- The browser has to run on the computer of the program. A shell on another computer has no login yet.

### The `archestra` command on the PATH

The first start puts `~/.archestra/bin` on the `PATH` of the user, so `archestra bridge stop` works in each new terminal. A terminal that is open already does not see the change.

| System | Where |
| --- | --- |
| macOS, Linux | Two lines at the end of the startup file of the shell of the user (`$SHELL`): `~/.zshrc` (in `$ZDOTDIR` when it is set), `~/.bashrc` (`~/.bash_profile` on macOS), or `~/.profile` for another shell. fish gets the file `~/.config/fish/conf.d/archestra.fish`. |
| Windows | The folder in the `Path` value of `HKEY_CURRENT_USER\Environment`, with the type that the value had. No administrator rights. |

- Nothing changes when the folder is on the `PATH` already.
- The first of the two lines is a comment that says who added them. `archestra uninstall` removes the two lines from each of these files, and the folder from the `Path` value.

### Update

The program follows the Archestra that it is connected to. The checksum decides, not the version:

1. With each request the MCP bridge sends its system and CPU (`X-Tunnel-Client-Target`, for example `darwin-arm64`), its version, and the SHA-256 of its file (`X-Tunnel-Client-Sha256`).
2. Each sync answer names the program that Archestra serves for that system and CPU: `program: { version, sha256, auto_update }`.
3. Another SHA-256 than the one of the program that runs is an update. That also holds for an Archestra that went back to an older program.

`archestra update` then does two steps:

1. It downloads the program to `~/.archestra/bin/archestra-update` and checks its SHA-256 against the one of the sync answer. Nothing is touched before that is right.
2. The downloaded program installs itself: it runs as `archestra bridge start`, which copies it over the installed program and starts the MCP bridge again.

The MCP bridge that the OS runs does the same two steps by itself, when Archestra allows it (`auto_update`) and no command is in work. `archestra update` does them at once.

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
- The MCP bridge tries one program two times at most, and the second time only after a new start of the MCP bridge. One program is one file that Archestra serves, known by its SHA-256. The SHA-256 of the last try and the number of tries are in `~/.archestra/mcp-bridge/update-tried`. A download that failed or had another SHA-256 is not a try.

### Uninstall

`archestra uninstall` does these steps in this order:

1. It stops the MCP bridge and removes all that the OS keeps for it. If this fails, nothing more is removed.
2. It asks Archestra to remove the device (`DELETE /v1/tunnels/<tunnel id>` with the device key), so the Device tab does not show the computer any more. If Archestra does not answer, the uninstall goes on and the terminal shows where to remove the device by hand.
3. It logs out, as `archestra logout` does: the login of `archestra login` is revoked in Archestra and deleted on the device.
4. It deletes `~/.archestra/mcp-bridge`: the config file with the device key, and the log files.
5. It deletes `~/.archestra/bin/archestra`. Windows cannot delete the file of a running program, so a hidden `cmd` deletes it a few seconds after the command ends.
6. It removes `~/.archestra/bin` and `~/.archestra` only when they are empty: other Archestra tools can keep files there.
7. It takes the `archestra` command off the `PATH` of the user.

## Files

| File | Purpose |
| --- | --- |
| `~/.archestra/bin/archestra` | The program that runs in the background. |
| `~/.archestra/login.json` | The login: the address of Archestra and the OAuth tokens of the person. `login.lock` beside it is held while they are replaced. |
| `~/.archestra/mcp-bridge/config.yaml` | The config file of the MCP bridge. |
| `~/.archestra/mcp-bridge/mcp-bridge.log` | The log file. It also gets the stderr lines of the MCP servers. |
| `~/.archestra/mcp-bridge/mcp-bridge.log.1` | The log file before it, put aside when it grew over 5 MB. |
| `~/.archestra/mcp-bridge/mcp-bridge.lock`, `mcp-bridge.pid` | Windows and Linux: the MCP bridge in the background holds the lock while it runs, and writes its process id. |
| `~/Library/LaunchAgents/ai.archestra.mcp-bridge.plist` | The LaunchAgent of the MCP bridge on macOS, when it is in the start at login. |
| `~/.archestra/mcp-bridge/ai.archestra.mcp-bridge.plist` | The same LaunchAgent, when it is not in the start at login: launchd does not read this folder at login. |
| `HKCU\Software\Microsoft\Windows\CurrentVersion\Run`, value `Archestra MCP bridge` | The start at login on Windows. |
| `~/.config/systemd/user/archestra-mcp-bridge.service` | The unit that runs the MCP bridge on Linux with a systemd user session. It is enabled when the MCP bridge is in the start at login. |
| `~/.config/autostart/archestra-mcp-bridge.desktop` | The start at login on Linux with no systemd user session. |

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
- A log file over 5 MB is put aside as `mcp-bridge.log.1` (in place of the one before it), and a new log file starts. Windows and Linux: each time the MCP bridge starts in the background. macOS: each time `bridge start` hands over to launchd; launchd opens the log file itself, so a start at login does not put it aside.

## Systems

| | macOS | Windows | Linux |
| --- | --- | --- | --- |
| Install | `curl` from the Device tab of Personal Settings | PowerShell `irm` from the Device tab of Personal Settings | `curl` from the Device tab of Personal Settings |
| Runs in the background | launchd, as the job `ai.archestra.mcp-bridge` | a process of its own | the systemd user unit `archestra-mcp-bridge.service`; with no systemd user session, a process of its own |
| In the start at login when | the LaunchAgent is in `~/Library/LaunchAgents` | the `Run` key has the value `Archestra MCP bridge` | the unit is enabled (`systemctl --user enable`); with no systemd user session, the XDG autostart entry is there |
| `bridge stop` | `launchctl bootout` | the stop request (below) | `systemctl --user stop`; the stop request for a process of its own |
| `uninstall` | `launchctl bootout`, removes both LaunchAgent files | the stop request, deletes the `Run` value | `systemctl --user disable --now`, removes the unit and the XDG autostart entry; the stop request for a process of its own |
| Log file | launchd writes it | the program writes it | the program writes it |

### macOS

launchd runs the MCP bridge also when it is not in the start at login, so the background application is always `archestra`, at the top of the process chain of the MCP servers that it starts. A macOS permission that an MCP server needs, such as Screen Recording or Accessibility, is one the user gives to `archestra` in System Settings. The MCP bridge does not ask macOS for permissions itself.

### Windows

- `bridge start` stops the MCP bridge that runs first: Windows cannot replace a running `.exe`. It then starts the copy with no console (`DETACHED_PROCESS`).
- The MCP bridge in the background holds `mcp-bridge.lock`. `bridge stop` sets the named event `Local\ArchestraMcpBridgeStop`, which the MCP bridge waits for; it stops its MCP servers and ends. One that does not end in 10 seconds is terminated.
- Each stdio MCP server starts with no console window (`CREATE_NO_WINDOW`) and in a job object that ends all its processes when the MCP server stops, is restarted, or the MCP bridge ends in any way. `npx` starts `cmd.exe`, which starts `node`: the job ends all three.
- At login the `Run` value starts a console program: Windows shows a console window for a moment, until the program closes it.
- The config file gets no mode: the profile folder is readable only by the user and the administrators.

### Linux

- `xdg-open` opens the approval page.
- The systemd unit has the `PATH` of the shell that ran `bridge start`, as the LaunchAgent has, so `npx` from a version manager is found. It has no `Restart=`: a signed-out MCP bridge ends and waits for the user, as on macOS.
- With the XDG autostart, the MCP bridge in the background holds `mcp-bridge.lock`; `bridge stop` sends it SIGTERM.

## Layout

- `src/main.rs` and `src/cli.rs`: the command line, `archestra <command> <component> [options]`. A new component is one more `Command` variant and a module in the library.
- `src/layout.rs`: the files in the home folder.
- `src/login.rs`: `archestra login` and `archestra logout`.
- `src/bridge/`: the MCP bridge. `start.rs` and `stop.rs` are its two commands.
- The OS-specific code: `src/bridge/autostart/` (`mod.rs` has the two commands and what the systems share, then one file per OS), `src/bridge/instance.rs` (the lock and the stop request, Windows and Linux), `src/bridge/process_tree.rs` (Windows job objects), `src/bridge/command_line.rs` (the split and the `PATHEXT` lookup), `src/bridge/open_url.rs`.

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
| A device | At its next sync, if Archestra serves a file with another SHA-256. See [Update](#update). |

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

The tests run the client against a mock of the Archestra endpoints and two small MCP servers in `tests/fixtures/` that write, read and list files in a temporary folder (`python` on Windows). The tests of the start at login use a temp home folder and recorders in place of `launchctl`, `systemctl`, the registry and the background process: they never touch the real home folder, launchd, systemd or the registry. The Linux and Windows logic is plain Rust with these recorders, so `cargo test` on macOS runs it too; CI runs the tests on macOS, Linux and Windows.

On Windows x86_64, `aws-lc-sys` needs NASM, or `AWS_LC_SYS_PREBUILT_NASM=1` for its prebuilt objects.

Archestra offers the program in its install command from the folder that `ARCHESTRA_CLI_DIR` names (default `/app/archestra-cli`, where the platform image has it).

With Tilt, the resource `archestra-cli-build` does it at `tilt up` and at each change of the program. It runs `platform/dev/build-archestra-cli-dev.sh`: a release build for this computer, put in `target/dev-clients/` with a `manifest.json` that names the version of `Cargo.toml` with `-dev`. Tilt sets `ARCHESTRA_CLI_DIR` to that folder when `.env` does not set it, so the install command of the local Archestra downloads the program of this checkout. Each build has another SHA-256, so a device that is linked to the local Archestra offers an update after it.

Without Tilt, put the release builds in a folder as `archestra-<system>-<cpu>` and set `ARCHESTRA_CLI_DIR` to that folder. A `manifest.json` with `{ "version": "…" }` in the folder gives the version; without it Archestra knows only the checksums:

| System | Files |
| --- | --- |
| macOS | `archestra-darwin-arm64`, `archestra-darwin-x86_64` |
| Linux | `archestra-linux-x86_64`, `archestra-linux-arm64` |
| Windows | `archestra-windows-x86_64.exe`, `archestra-windows-arm64.exe` |
