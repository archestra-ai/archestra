# Archestra Desktop

The `archestra` program on users' computers: one Rust binary that is the CLI, the tray app (`Archestra.app` on macOS) and the MCP bridge.

- **Connect:** `archestra connect` sets up Claude Code, Codex, the ChatGPT desktop app, Claude Desktop and Antigravity for an Archestra deployment; `disconnect` undoes it.
- **Agent:** `archestra background`, started now and at each login. It updates the program and is the one process that asks Archestra; the tray icon reads what it found from its local API.
- **MCP bridge:** lets agents in Archestra use MCP servers that only run on this computer. The agent runs it while it is on. The computer polls Archestra; Archestra never connects in.
- **Tray:** status, hosts and clients, session upload.

User docs: [`docs/pages/reference/archestra-cli.md`](../../docs/pages/reference/archestra-cli.md).

## Layout

| Path | What |
| --- | --- |
| `src/main.rs`, `src/cli.rs` | Commands |
| `src/contexts/` | Deployments the computer knows (`contexts.json`) |
| `src/connect/` | `connect` / `disconnect` / `setup`: plans, steps, undo |
| `src/connect/desktop/` | Claude Desktop: its profile, credential and gateway steps, the app's quit and start, and `archestra mcp-gateway` |
| `src/connect/antigravity.rs` | Antigravity: the shared skills as its plugin, and their daily update from the agent |
| `src/agent/` | The agent (`archestra background`): its start by the OS now and at login, its lock, its watch of the current Archestra, and its local API for the tray icon |
| `src/bridge/` | MCP bridge: one part that the agent runs while it is on |
| `src/local_socket.rs` | The local channel between two processes of the user: the tray's hand-over and the agent's API |
| `src/tray/` | Tray app: shared model in `model.rs`, one backend per OS (`macos.rs`, `windows.rs`, `linux.rs`) |
| `src/sessions/`, `src/nocturne/` | Claude Code session upload and Nocturne proposals |
| `src/rooms/` | Rooms |
| `src/update.rs` | Self-update (forward only) |
| `src/links/` | `archestra://` links |
| `tests/integration/` | Integration tests against a mock Archestra |
| `tests/fixtures/compatibility/` | Frozen fixtures: never edit to pass a test |

## Develop

Run from this folder:

```bash
cargo fmt --check
cargo clippy --all-targets --locked -- -D warnings
cargo test --locked    # needs python3
```

- `--features dev-commands` adds `archestra dev …` for tests. Release builds leave it off.
- Windows x86_64: set `AWS_LC_SYS_PREBUILT_NASM=1` (or install NASM).
- With Tilt, the `desktop-build` resource builds this checkout and serves it from the local Archestra (`ARCHESTRA_CLI_DIR`).
- CI: `Desktop Checks` (macOS, Linux, Windows) lints PRs that change the program's inputs. Such a PR also runs the tests on Linux and Windows and the clean-image check (`tests/clean-image`), and cannot enter the merge queue until they pass. The queue repeats lint and the Linux tests; the macOS tests run nightly and for a release.

### Keychain access for macOS dev builds

Why: the Keychain ties a sign-in to the signature of the program that saved it. Only a program signed with a certificate Apple issued to a team (the release, or your Apple Development certificate) keeps access across rebuilds, so only such a program uses the Keychain. An unsigned macOS build (plain `cargo build`, Tilt without the certificate, tests) is a dev build: it never calls the Keychain, keeps its own sign-in in `~/.archestra/grants/<key>.dev.json` (mode 0600), apart from the release's, and that sign-in lasts one hour; then run `archestra login` again. A deployment that lists `lifetimeSeconds` in its manifest's `grantFields` ends the grant after the hour itself; an older one gives an ordinary grant, which the dev build revokes when it next runs after the hour. A dev build stops using the Keychain as soon as it has this version: what an earlier dev build kept there stays untouched, and the dev build signs in once more into its file. Windows and Linux use their credential store in every build.

One Mac runs the release or a dev build, not both in turn. The two keep apart only their sign-ins: app setups, the MCP bridge (one device per person in Archestra) and queued revokes are shared, and each build reaches only what its own sign-in made. To switch, run `archestra logout` with the build you leave, then `archestra login` with the other, which connects the apps again. An earlier dev build may have left a sign-in in `~/.archestra/grants/<key>.json` with a 30-day refresh token: `archestra logout` from that earlier build, or from the release, ends it.

Once per Mac:

1. Xcode > Settings > Accounts > **+** > Apple ID (a free one works).
2. Select the team > **Manage Certificates…** > **+** > **Apple Development**.
3. Check that `security find-identity -v -p codesigning` lists `Apple Development: …`. If it says `0 valid identities found`, open Apple's [WWDR G3 intermediate certificate](https://www.apple.com/certificateauthority/AppleWWDRCAG3.cer) to add it to the login keychain.
4. On the first signed build, enter your login password and choose **Always Allow**.

Then `platform/dev/build-desktop-dev.sh` (Tilt `desktop-build`) signs every build as `ai.archestra.cli.dev`. Sign a plain build with `sh scripts/sign-macos-dev.sh target/release/archestra`.

## Compatibility

One program serves several Archestras of several versions. Every change keeps three rules:

1. **Only forward.** Nothing installs an older program over a newer one.
2. **Keep what older programs wrote.** Add fields with defaults; never rename, remove or change one.
3. **Talk to every Archestra from 1.6.0 on.** New routes need a 404/400 fallback; new request fields only when the manifest lists them.

`tests/integration/compatibility.rs` enforces these.

## Release

1. Merge PRs with conventional titles (`feat(desktop): …`, `fix(desktop): …`). Never bump the version by hand.
2. `release-please-desktop.yml` keeps one release PR open: `chore(archestra-desktop): release X.Y.Z` (version, `Cargo.lock`, `CHANGELOG.md`).
3. Merge it when you want a release. `build-desktop.yml` builds 6 binaries + 2 macOS disk images, signs them (one approval in #approvals), attests them and publishes `archestra-desktop-vX.Y.Z`.
4. CI opens the lock PR (`release.lock.json`, auto-merge). Platform images built after it carry that version.

- Staging gets it once the lock merges. Customers get it with the next Archestra release. Devices update within minutes, forward only.
- Try a branch's build before merging: run `build-desktop.yml` on the branch (unsigned, not published).
- Changes outside this folder (e.g. `archestra-rs/nocturne-core`) ship with the next release but do not open one by themselves.
