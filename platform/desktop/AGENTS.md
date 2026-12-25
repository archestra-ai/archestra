# desktop

The `archestra` program on users' computers (CLI, tray app, MCP bridge). `README.md` maps the folder; the code, its comments and the tests are the spec.

## Compatibility (never break it)

One program on a computer serves several Archestras of several versions. Every change keeps these three rules:

1. **Only forward.** `update::update_of` is the one rule of an update: a newer version, or the same version with another SHA-256. Never an older one, never one whose version is unknown. No path (update, setup, `install`, `bridge start`) puts an older program in place of a newer one.
2. **Keep what an older program wrote.** Local files keep their `format`; add fields with `#[serde(default)]`, never rename, remove or change the meaning of one. Never drop the data of a context other than the one a command acts on.
3. **Talk to every Archestra from 1.6.0 on.** A new route needs a fallback for 404/400; a new request field is sent only when the manifest lists it (`resultFields`, `startFields`); a new answer field is optional.

`tests/integration/compatibility.rs` checks these against frozen fixtures in `tests/fixtures/compatibility`. Never edit a fixture to make a test pass: add a fallback to the program. Add a fixture when a release line or a new local file ships.

## Names that stay `archestra-cli`

Installed programs, operators and infra depend on these: `/api/archestra-cli/*`, `ARCHESTRA_CLI_DIR` and `/app/archestra-cli`, the `archestra-cli/<version>` User-Agent, the Nocturne sink id `archestra_cli`, and the `archestra-cli-release` environment. Do not rename them.

## Keychain on macOS

Every Keychain call goes through `src/grant/secrets.rs`, which makes one at a time: two threads on one item can deadlock inside Security.framework, and a stuck write then blocks every program's writes to the login keychain. Never call `security_framework` for an item from anywhere else.

Only a program signed by an Apple-issued team certificate uses the Keychain (`src/grant/secrets.rs`). An unsigned macOS build is a dev build (`secrets::dev_build`): it never calls the Keychain and keeps a fixed, one-hour sign-in in its own file, `grants/<key>.dev.json` (`grant::DEV_GRANT_LIFETIME_SECONDS`; the deployment's `grantFields` lists `lifetimeSeconds`, and the program ends the sign-in itself where it does not). `~/Applications/Archestra.app` has no signature of its own: its program is a hard link to the installed one (a byte copy where that is quarantined or on another volume), so it runs under the release's signature (`tray::launcher`). Only the sign-ins are apart: one Mac runs the release or a dev build, not both in turn (README.md). To test Keychain behaviour with a dev build, the Mac needs the setup in README.md, "Keychain access for macOS dev builds". Without it, `scripts/sign-macos-dev.sh` says so and the build uses the file. macOS finds the login keychain under `$HOME`, so a run with a temporary `HOME` has no Keychain, but launchd jobs are the user's, not the home folder's: `install`, `connect` or `bridge start` with a scratch `HOME` replace the real `ai.archestra.agent` job (and its LaunchAgent in the real `~/Library/LaunchAgents`), and a tray started with a scratch `HOME` inside the real one registers its app with LaunchServices, where it can take `archestra://` links. Keep scratch homes outside the real home, or clean up after (`launchctl bootstrap` the real LaunchAgent, `lsregister -u` the app). Keep the scratch `HOME` path short: the tray's hand-over socket, `$HOME/.archestra/tray/tray.sock`, must fit the 104-byte limit of a Unix socket path, or the tray ends at its start.

## Checks

Run from this folder: `cargo test --locked`, `cargo clippy --all-targets --locked` (also with `--target x86_64-pc-windows-gnu` when you touch Windows code), `cargo fmt --check`.
