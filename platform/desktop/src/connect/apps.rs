//! The apps `archestra connect` knows by itself, for a run with no
//! deployment to ask (`archestra disconnect`, `--help`, the startup check).
//! A deployment's manifest lists the same apps with what it offers for
//! each.

use std::path::PathBuf;

use super::command::CommandRunner;
use super::manifest::{self, ProbePath};
use super::paths::Environment;
use super::plan::{AppSpec, Part};
use crate::connect::approval;

/// One app that Archestra has a setup for.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct App {
    pub id: &'static str,
    pub label: &'static str,
    /// The app's own command: the only program besides `git` that a step
    /// of its plan may run. `None`: the app has no command.
    pub command: Option<&'static str>,
    /// How to find the app on this computer, as the manifest says: one
    /// probe that matches is enough.
    pub detect: &'static [Probe],
    /// The app opens as an app of the desktop, not as its command in a
    /// terminal: a click on its line in the menu of the tray icon starts
    /// it. `None`: an app that runs in a terminal.
    pub desktop: Option<DesktopApp>,
    /// The windows of an app that runs in a terminal too.
    pub windows: Option<Windows>,
}

/// How an app of the desktop is started.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct DesktopApp {
    /// macOS: the bundle identifiers of the app, today's first and then
    /// those of earlier versions, as `open -b` takes them.
    pub bundle_ids: &'static [&'static str],
    /// Windows: the program that the Store puts in
    /// `%LOCALAPPDATA%\Microsoft\WindowsApps` for the app.
    pub windows_program: &'static str,
    /// Windows: folders in the home folder that hold the app itself where
    /// it is not from the Store (Claude Desktop from its per-user
    /// installer). One of them is the app, as its program from the Store
    /// is; a folder of its data is not.
    pub windows_folders: &'static [&'static str],
    /// The folders of the app's command inside the app, from a folder of
    /// apps: ChatGPT carries the Codex that it runs. The commands of the
    /// app's setup look there first, so the setup needs no Codex of the
    /// person's own.
    pub command_dirs: &'static [&'static str],
}

/// The windows of an app that is also a command in a terminal (Antigravity):
/// a click on its line in the menu opens the first one that is installed,
/// and a terminal with the command where none is.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Windows {
    /// macOS: the bundle identifiers.
    pub bundle_ids: &'static [&'static str],
    /// Windows: the program files, from the home folder.
    pub windows_programs: &'static [&'static str],
    /// Linux: the commands on `PATH`.
    pub linux_commands: &'static [&'static str],
    /// Linux: the program files, from the home folder.
    pub linux_programs: &'static [&'static str],
}

/// A way to find an app.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Probe {
    /// A program on `PATH`.
    Command(&'static str),
    /// A file or a folder in the home folder, only on the systems listed
    /// (as the deployment names them); with none, on every system.
    Home {
        rel: &'static str,
        os: &'static [&'static str],
    },
    /// A file or a folder in a folder of apps (`/Applications` and
    /// `<home>/Applications` on macOS), only on the systems listed.
    App {
        rel: &'static str,
        os: &'static [&'static str],
    },
}

/// In the order Archestra lists them.
pub const APPS: &[App] = &[
    app(
        "claude-code",
        "Claude Code",
        Some("claude"),
        &[
            Probe::Command("claude"),
            home(".local/bin/claude"),
            home(".claude/local/claude"),
        ],
    ),
    app(
        "cursor",
        "Cursor",
        None,
        &[Probe::Command("cursor"), home(".cursor")],
    ),
    app(
        "codex",
        "Codex",
        Some("codex"),
        // The `codex` command, or where Codex's own installer puts it. Not
        // `~/.codex`: Codex in an editor (its VS Code extension) makes that
        // folder with a program of its own, and the setup runs `codex`.
        &[
            Probe::Command("codex"),
            Probe::Home {
                rel: ".local/bin/codex",
                os: &["macos", "linux"],
            },
            windows("AppData/Local/Programs/OpenAI/Codex/bin/codex.exe"),
        ],
    ),
    desktop(
        app(
            "chatgpt",
            "ChatGPT",
            // The desktop app has no command of its own. Its local
            // conversations run Codex and read Codex's settings, which the
            // `codex` command changes.
            Some("codex"),
            &[
                // The app, of any version (`com.openai.codex` today,
                // `com.openai.chat` before), then the folder of the app of
                // before.
                Probe::App {
                    rel: "ChatGPT.app",
                    os: &["macos"],
                },
                Probe::Home {
                    rel: "Library/Application Support/com.openai.chat",
                    os: &["macos"],
                },
                // Windows has the app from the Store: the name of its program
                // and the folders of its package, under its name of today and
                // its name of before.
                windows("AppData/Local/Microsoft/WindowsApps/chatgpt-desktop.exe"),
                windows("AppData/Local/Packages/OpenAI.Codex_2p2nqsd0c76g0"),
                windows("AppData/Local/Packages/OpenAI.ChatGPT-Desktop_2p2nqsd0c76g0"),
            ],
        ),
        DesktopApp {
            bundle_ids: &["com.openai.codex", "com.openai.chat"],
            windows_program: "chatgpt-desktop.exe",
            windows_folders: &[],
            command_dirs: &["ChatGPT.app/Contents/Resources/codex-cli/bin"],
        },
    ),
    desktop(
        app(
            "claude-desktop",
            "Claude Desktop",
            // It has no command: its setup changes its files only.
            None,
            &[
                // The app, then the folder of its data.
                Probe::App {
                    rel: "Claude.app",
                    os: &["macos"],
                },
                Probe::Home {
                    rel: "Library/Application Support/Claude",
                    os: &["macos"],
                },
                // Windows: the folder of the installer of before, then the
                // app as a package: the name of its program and its folder.
                windows("AppData/Roaming/Claude"),
                windows("AppData/Local/AnthropicClaude"),
                windows("AppData/Local/Microsoft/WindowsApps/claude-desktop.exe"),
                windows("AppData/Local/Packages/Claude_pzs8sxrjxfjjc"),
            ],
        ),
        DesktopApp {
            bundle_ids: &[super::desktop::BUNDLE_ID],
            windows_program: "claude-desktop.exe",
            windows_folders: &["AppData/Local/AnthropicClaude"],
            command_dirs: &[],
        },
    ),
    // The app, its IDE and its CLI read one configuration, so they are one
    // app here, found by any of the three. Not by `~/.gemini`: Gemini CLI
    // has that folder too.
    App {
        windows: Some(Windows {
            bundle_ids: &["com.google.antigravity", "com.google.antigravity-ide"],
            windows_programs: &[
                "AppData/Local/Programs/Antigravity/Antigravity.exe",
                "AppData/Local/Programs/Antigravity IDE/Antigravity IDE.exe",
            ],
            linux_commands: &["antigravity-app", "antigravity", "antigravity-ide"],
            linux_programs: &["Applications/Antigravity.AppImage"],
        }),
        ..app(
            "antigravity",
            "Antigravity",
            Some("agy"),
            &[
                Probe::Command("agy"),
                Probe::Home {
                    rel: ".local/bin/agy",
                    os: &["macos", "linux"],
                },
                windows("AppData/Local/agy/bin/agy.exe"),
                // The one that the extension of VS Code keeps for itself.
                Probe::Home {
                    rel: ".gemini/bin/agy",
                    os: &["macos", "linux"],
                },
                windows(".gemini/bin/agy.exe"),
                Probe::App {
                    rel: "Antigravity.app",
                    os: &["macos"],
                },
                Probe::App {
                    rel: "Antigravity IDE.app",
                    os: &["macos"],
                },
                windows("AppData/Local/Programs/Antigravity"),
                windows("AppData/Local/Programs/Antigravity IDE"),
                Probe::Home {
                    rel: "Applications/Antigravity.AppImage",
                    os: &["linux"],
                },
                Probe::Command("antigravity-app"),
                Probe::Command("antigravity"),
                Probe::Command("antigravity-ide"),
            ],
        )
    },
    app(
        "copilot-cli",
        "Copilot CLI",
        Some("copilot"),
        &[Probe::Command("copilot"), home(".copilot")],
    ),
    app(
        "opencode",
        "OpenCode",
        Some("opencode"),
        &[Probe::Command("opencode"), home(".config/opencode")],
    ),
    app(
        "kilo",
        "Kilo Code",
        Some("kilo"),
        &[Probe::Command("kilo"), home(".config/kilo")],
    ),
    app("pi", "Pi", Some("pi"), &[Probe::Command("pi"), home(".pi")]),
    app(
        "kimi-code",
        "Kimi Code",
        Some("kimi"),
        &[Probe::Command("kimi"), home(".kimi")],
    ),
    app(
        "grok-build",
        "Grok Build",
        Some("grok"),
        &[Probe::Command("grok"), home(".grok")],
    ),
];

/// The ids of every line of the list of the tray icon, in its order. Each
/// has a logo.
pub fn listed_ids() -> impl Iterator<Item = &'static str> {
    APPS.iter().map(|app| app.id)
}

/// The page of the app's maker that installs it: the tray icon opens it
/// for an app that this computer does not have.
pub fn install_page(id: &str) -> Option<&'static str> {
    Some(match id {
        "claude-code" => "https://claude.com/product/claude-code",
        "cursor" => "https://cursor.com/download",
        "codex" => "https://developers.openai.com/codex/cli",
        "chatgpt" => "https://chatgpt.com/download",
        "claude-desktop" => "https://claude.com/download",
        "antigravity" => "https://antigravity.google/download",
        "copilot-cli" => {
            "https://docs.github.com/en/copilot/how-tos/copilot-cli/set-up-copilot-cli/install-copilot-cli"
        }
        "opencode" => "https://opencode.ai/docs",
        "kilo" => "https://kilo.ai/install",
        "pi" => "https://pi.dev",
        "kimi-code" => "https://www.kimi.com/code",
        "grok-build" => "https://grok.com/build",
        _ => return None,
    })
}

const fn app(
    id: &'static str,
    label: &'static str,
    command: Option<&'static str>,
    detect: &'static [Probe],
) -> App {
    App {
        id,
        label,
        command,
        detect,
        desktop: None,
        windows: None,
    }
}

const fn desktop(app: App, desktop: DesktopApp) -> App {
    App {
        desktop: Some(desktop),
        ..app
    }
}

const fn home(rel: &'static str) -> Probe {
    Probe::Home { rel, os: &[] }
}

const fn windows(rel: &'static str) -> Probe {
    Probe::Home {
        rel,
        os: &["windows"],
    }
}

/// The app with this id.
pub fn find(id: &str) -> Option<&'static App> {
    APPS.iter().find(|app| app.id == id)
}

/// The app whose setup changes the same settings as the setup of `id`:
/// the ChatGPT app runs Codex, and both read Codex's `config.toml` (the
/// model provider, the gateway, the marketplace). Two setups there would
/// each undo the other's keys, so one of the two is set up at a time: a
/// connect of one takes the place of the other's setup. The tray icon does
/// so on its own only where that setup does not do for both
/// ([`shared_setup`]). `None` too where the two read other
/// folders ([`settings_folder`]): a `CODEX_HOME` of the shell is Codex's,
/// and never ChatGPT's.
pub fn shares_settings_with(id: &str, env: &Environment) -> Option<&'static App> {
    let other = the_other_of(id)?;
    same_folder(&settings_folder(id, env), &settings_folder(other.id, env)).then_some(other)
}

/// Whether a setup of the app that shares the settings of `id` is on this
/// computer: a receipt, or a setup from before receipts.
pub fn shared_settings_in_use(id: &str, env: &Environment) -> Option<&'static App> {
    let other = shares_settings_with(id, env)?;
    let set_up = !matches!(super::receipt::load(env.home(), other.id), Ok(None))
        || super::legacy::find(other.id, env).is_some();
    set_up.then_some(other)
}

/// What an app with no setup of its own gets from the setup of the app that
/// shares its settings ([`shares_settings_with`]).
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SharedSetup {
    /// All of it: the app is connected as the other one is.
    Whole,
    /// The app sends its requests to the LLM proxy, and the proxy does not
    /// see each of its tool calls: a setup of its own makes them direct.
    ToolCallsUnseen,
}

/// What `receipt`, the setup of the app that shares the settings of `id`,
/// gives to `id`.
///
/// Both setups write the gateway, the marketplace and the model provider
/// into the one `config.toml`. They differ in how they make the tool calls
/// direct for the LLM proxy: ChatGPT's setup does it in `config.toml`, so
/// Codex gets it too. Codex's does it in the launcher of the shell, which
/// ChatGPT, started by the system, never runs.
pub fn shared_setup(id: &str, receipt: &super::receipt::Receipt) -> SharedSetup {
    if id == "chatgpt" && has_part(receipt, Part::Proxy) {
        SharedSetup::ToolCallsUnseen
    } else {
        SharedSetup::Whole
    }
}

/// Whether the setup of `receipt` has the part, and it is on. A receipt of
/// before keeps no parts: its steps say which it has.
pub fn has_part(receipt: &super::receipt::Receipt, part: Part) -> bool {
    !receipt.off.contains(&part)
        && (receipt.part_switches().contains(&(part, true))
            || receipt.undo.iter().any(|entry| entry.part == Some(part)))
}

/// The parts of the setup of `receipt` that connect the app to Archestra,
/// also those that are off on this computer.
pub fn parts_of(receipt: &super::receipt::Receipt) -> Vec<Part> {
    Part::ALL
        .into_iter()
        .filter(|part| part.is_resource())
        .filter(|part| receipt.off.contains(part) || has_part(receipt, *part))
        .collect()
}

/// What Codex loses or gets back when ChatGPT's setup takes the place of
/// its own. Only the person decides that: nothing connects ChatGPT on its
/// own then.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum CodexChange {
    /// The plugins that Codex got from Archestra go: a setup of ChatGPT has
    /// only its own.
    PluginsGo,
    /// A part comes back that is off, or was left out, for Codex alone.
    PartsComeBack,
}

/// How ChatGPT's setup changes Codex in the place of `codex`, its receipt.
/// `off_for_all`: the parts off for every app, which stay off. Codex's
/// skills are not looked at where it never had them: the setup of ChatGPT
/// is then asked for with none (`connecting::starts_without`).
pub fn change_for_codex(
    codex: &super::receipt::Receipt,
    off_for_all: &[Part],
) -> Option<CodexChange> {
    let stays_off = |part: &Part| off_for_all.contains(part);
    if has_part(codex, Part::Plugins) {
        Some(CodexChange::PluginsGo)
    } else if codex.off.iter().any(|part| !stays_off(part))
        || !(has_part(codex, Part::Tools) || stays_off(&Part::Tools))
    {
        Some(CodexChange::PartsComeBack)
    } else {
        None
    }
}

/// The first Codex that gets the gateway's token from the program at each
/// connection (`http_headers_helper`): `CODEX_HEADERS_HELPER_MIN_VERSION`
/// of the deployment's Codex plan.
pub const CODEX_WITH_HEADERS_HELPER: &str = "0.152.0";

/// Whether the Codex of app `id` is too old for the gateway in `receipt`,
/// the setup of the app that shares its settings. The deployment made that
/// setup for the Codex of the other app: ChatGPT may carry a newer one than
/// the person's own `codex`. A version that cannot be read is new enough,
/// as for the deployment.
///
/// It runs `codex --version`: not for the thread of the menu.
pub fn too_old_for_the_tools(
    id: &str,
    receipt: &super::receipt::Receipt,
    env: &Environment,
    runner: &dyn CommandRunner,
) -> bool {
    // A gateway with no sign-in of its own is one with the helper.
    let helper =
        receipt.sign_in.is_none() && receipt.part_switches().contains(&(Part::Tools, true));
    helper
        && version_of(id, env, runner)
            .is_some_and(|own| manifest::is_older(&own, CODEX_WITH_HEADERS_HELPER))
}

/// Codex's folder as the setup of app `id` changes it: the one its receipt
/// keeps, when it is set up. Else, for an app of the desktop, Codex's own
/// folder in the home folder: the system starts that app, not a shell, so
/// it never has the `CODEX_HOME` of the shell that runs this program.
pub fn settings_folder(id: &str, env: &Environment) -> PathBuf {
    let base = super::paths::Base::CodexHome;
    if let Ok(Some(receipt)) = super::receipt::load(env.home(), id)
        && let Some(folder) = receipt.paths.get(base)
    {
        return folder.to_path_buf();
    }
    match find(id) {
        Some(app) if app.desktop.is_some() => env.home().join(".codex"),
        _ => env.resolve(base),
    }
}

fn the_other_of(id: &str) -> Option<&'static App> {
    match id {
        "codex" => find("chatgpt"),
        "chatgpt" => find("codex"),
        _ => None,
    }
}

/// Whether two paths name one folder, also through a link.
fn same_folder(one: &std::path::Path, other: &std::path::Path) -> bool {
    let real =
        |path: &std::path::Path| std::fs::canonicalize(path).unwrap_or_else(|_| path.to_path_buf());
    real(one) == real(other)
}

/// The version of app `id` on this computer, from `<command> --version`:
/// the first `major.minor.patch` it prints. `None`: the app has no
/// command, it is not on `PATH`, or it printed no version in time. The tray
/// icon asks for it on the thread of its checks, which a command that hangs
/// must not hold.
pub fn version_of(id: &str, env: &Environment, runner: &dyn CommandRunner) -> Option<String> {
    let command = find(id)?.command?;
    let command_env = super::command::CommandEnv {
        path: command_path(id, env),
        pathext: env.var("PATHEXT").map(ToOwned::to_owned),
        set: Vec::new(),
        remove: Vec::new(),
    };
    let program = runner.find(command, &command_env)?;
    let output = runner
        .run_within(
            &program,
            &["--version".to_owned()],
            &command_env,
            super::status::CHECK_LIMIT,
        )
        .ok()
        .filter(|output| output.success)?;
    first_version(&output.output)
}

/// The `PATH` for the commands of app `id`: the one of the environment,
/// after the folders of the command that the app carries
/// ([`DesktopApp::command_dirs`]), where the command is there. So ChatGPT's
/// setup runs the Codex that ChatGPT runs, and the person's own `codex`
/// only for a ChatGPT that carries none.
pub fn command_path(id: &str, env: &Environment) -> Option<std::ffi::OsString> {
    let path = env.var("PATH").map(ToOwned::to_owned);
    let carried = find(id).map(|app| app.carried_command_dirs(env));
    let Some(carried) = carried.filter(|carried| !carried.is_empty()) else {
        return path;
    };
    let folders = carried
        .into_iter()
        .chain(path.iter().flat_map(std::env::split_paths));
    std::env::join_paths(folders).ok().or(path)
}

/// The first `major.minor.patch` of `text`.
fn first_version(text: &str) -> Option<String> {
    text.split(|c: char| !(c.is_ascii_digit() || c == '.'))
        .map(|word| word.trim_matches('.'))
        .find(|word| {
            let parts: Vec<&str> = word.split('.').collect();
            parts.len() == 3 && parts.iter().all(|part| !part.is_empty())
        })
        .map(str::to_owned)
}

impl App {
    /// The setup closes the app and starts it again, because the app reads
    /// its settings only at its start (Claude Desktop). The tray icon does
    /// not do that on its own: a setup that no person asked for, the first
    /// one or a newer one, waits for a moment when the app is closed.
    pub fn closed_for_its_setup(&self) -> bool {
        self.id == super::desktop::CLIENT_ID
    }

    /// The rest of the app's setup depends on which parts are on: Claude
    /// Desktop takes the gateway from its profile with the LLM proxy, and
    /// as a local server without it. After a part of such an app went off,
    /// its fresh plan is fitted to what is on.
    pub fn fits_its_parts(&self) -> bool {
        self.id == super::desktop::CLIENT_ID
    }

    /// The program can open the app for the person: as the app of the
    /// desktop it is, or in a terminal with its command.
    pub fn can_open(&self) -> bool {
        self.desktop.is_some() || self.command.is_some()
    }

    /// What the engine needs to know of the app. An app with no command
    /// runs none: the engine then refuses every command step but `git`.
    pub fn spec(&self) -> AppSpec {
        AppSpec {
            client_id: self.id.to_owned(),
            command: self.command.unwrap_or_default().to_owned(),
        }
    }

    /// The program file of the app's command on this computer: the command
    /// on `PATH`, else the file of that name where the app's own installer
    /// puts it. `None`: the app has no command, or it is not found.
    pub fn program(&self, env: &Environment, runner: &dyn CommandRunner) -> Option<PathBuf> {
        let command = self.command?;
        self.program_on_path(env, runner).or_else(|| {
            let platform = approval::platform();
            self.detect.iter().find_map(|probe| match *probe {
                Probe::Home { rel, os } if os.is_empty() || os.contains(&platform) => {
                    let file = env.home().join(rel);
                    let named = file
                        .file_stem()
                        .is_some_and(|stem| stem.eq_ignore_ascii_case(command));
                    (named && file.is_file()).then_some(file)
                }
                _ => None,
            })
        })
    }

    /// The folders inside the app that hold its command, on this computer.
    fn carried_command_dirs(&self, env: &Environment) -> Vec<PathBuf> {
        let (Some(command), Some(desktop)) = (self.command, &self.desktop) else {
            return Vec::new();
        };
        env.applications()
            .into_iter()
            .flat_map(|apps| desktop.command_dirs.iter().map(move |rel| apps.join(rel)))
            .filter(|folder| folder.join(command).is_file())
            .collect()
    }

    /// Whether an app of the desktop is installed: the app itself, not a
    /// folder of data that a removed app leaves behind. `true` for an app
    /// that runs in a terminal, which its probes find by its command.
    pub fn installed(&self, env: &Environment, runner: &dyn CommandRunner) -> bool {
        let Some(desktop) = &self.desktop else {
            return true;
        };
        let own: Vec<manifest::Probe> = self
            .places_of_the_app(desktop, approval::platform())
            .into_iter()
            .map(|(base, rel)| manifest::Probe::Path {
                path: ProbePath {
                    base: base.to_owned(),
                    rel: rel.to_owned(),
                },
            })
            .collect();
        manifest::any_found(&own, env, runner)
    }

    /// Where an app of the desktop itself is on the system `platform`, as
    /// a base and a path in it: its bundle in a folder of apps, its program
    /// from the Store, or the folder of its own installer. Not a folder of
    /// its data.
    fn places_of_the_app(
        &self,
        desktop: &DesktopApp,
        platform: &str,
    ) -> Vec<(&'static str, &'static str)> {
        self.detect
            .iter()
            .filter_map(|probe| match *probe {
                Probe::App { rel, os } if os.contains(&platform) => {
                    Some((manifest::APPLICATIONS_BASE, rel))
                }
                Probe::Home { rel, os }
                    if os.contains(&platform)
                        && (rel.ends_with(desktop.windows_program)
                            || desktop.windows_folders.contains(&rel)) =>
                {
                    Some(("home", rel))
                }
                _ => None,
            })
            .collect()
    }

    /// Whether the commands of the app's setup can run: the app has no
    /// command, or its command is on this computer ([`command_path`]). An
    /// app of the desktop is found by its app, not by its command.
    pub fn command_found(&self, env: &Environment, runner: &dyn CommandRunner) -> bool {
        let Some(command) = self.command else {
            return true;
        };
        let command_env = super::command::CommandEnv {
            path: command_path(self.id, env),
            pathext: env.var("PATHEXT").map(ToOwned::to_owned),
            set: Vec::new(),
            remove: Vec::new(),
        };
        runner.find(command, &command_env).is_some()
    }

    /// The program file of the app's command on `PATH`: a shell finds it by
    /// its name. `None`: the app has no command, or `PATH` does not have it.
    pub fn program_on_path(
        &self,
        env: &Environment,
        runner: &dyn CommandRunner,
    ) -> Option<PathBuf> {
        let command = self.command?;
        let command_env = super::command::CommandEnv {
            path: env.var("PATH").map(ToOwned::to_owned),
            pathext: env.var("PATHEXT").map(ToOwned::to_owned),
            set: Vec::new(),
            remove: Vec::new(),
        };
        runner.find(command, &command_env)
    }

    /// Whether the app is on this computer, by the probes of this system.
    pub fn is_found(&self, env: &Environment, runner: &dyn CommandRunner) -> bool {
        manifest::any_found(&self.probes(approval::platform()), env, runner)
            && self.installed(env, runner)
    }

    /// The probes of the app on `platform`, as the manifest of a deployment
    /// gives them.
    fn probes(&self, platform: &str) -> Vec<manifest::Probe> {
        self.detect
            .iter()
            .filter_map(|probe| match *probe {
                Probe::Command(name) => Some(manifest::Probe::Command {
                    name: name.to_owned(),
                }),
                Probe::Home { rel, os } if os.is_empty() || os.contains(&platform) => {
                    Some(manifest::Probe::Path {
                        path: ProbePath {
                            base: "home".to_owned(),
                            rel: rel.to_owned(),
                        },
                    })
                }
                Probe::App { rel, os } if os.contains(&platform) => Some(manifest::Probe::Path {
                    path: ProbePath {
                        base: manifest::APPLICATIONS_BASE.to_owned(),
                        rel: rel.to_owned(),
                    },
                }),
                Probe::Home { .. } | Probe::App { .. } => None,
            })
            .collect()
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn a_version_is_the_first_one_the_app_prints() {
        assert_eq!(
            super::first_version("2.1.347 (Claude Code)").as_deref(),
            Some("2.1.347")
        );
        assert_eq!(
            super::first_version("codex-cli 0.177.1\n").as_deref(),
            Some("0.177.1")
        );
        assert_eq!(super::first_version("v1.2 beta"), None);
    }

    use super::*;

    #[test]
    fn every_app_has_the_page_that_installs_it() {
        for app in APPS {
            let page = install_page(app.id).unwrap_or_else(|| panic!("{}", app.id));
            assert!(page.starts_with("https://"), "{page}");
        }
        assert_eq!(install_page("no-such-app"), None);
    }

    #[test]
    fn every_app_is_found_by_its_id() {
        for app in APPS {
            assert_eq!(find(app.id), Some(app));
        }
        assert_eq!(
            find("claude-code").map(|app| app.spec().command),
            Some("claude".to_owned())
        );
        assert_eq!(find("emacs"), None);
    }

    /// `tests/fixtures/apps.json` is what the backend's manifest lists (a
    /// backend test writes it): the two lists must be the same.
    #[test]
    fn the_apps_are_the_apps_of_the_manifest() {
        let listed: Vec<serde_json::Value> =
            serde_json::from_str(include_str!("../../tests/fixtures/apps.json"))
                .expect("apps.json");
        let known: Vec<serde_json::Value> = APPS
            .iter()
            .map(|app| {
                let detect: Vec<serde_json::Value> = app
                    .detect
                    .iter()
                    .map(|probe| match *probe {
                        Probe::Command(name) => {
                            serde_json::json!({ "kind": "command", "name": name })
                        }
                        Probe::Home { rel, os } => {
                            let mut probe = serde_json::json!({
                                "kind": "path",
                                "path": { "base": "home", "rel": rel },
                            });
                            if !os.is_empty() {
                                probe["os"] = serde_json::json!(os);
                            }
                            probe
                        }
                        Probe::App { rel, os } => serde_json::json!({
                            "kind": "path",
                            "path": { "base": "applications", "rel": rel },
                            "os": os,
                        }),
                    })
                    .collect();
                serde_json::json!({
                    "id": app.id,
                    "label": app.label,
                    "command": app.command,
                    "detect": detect,
                })
            })
            .collect();
        assert_eq!(known, listed);
    }

    #[test]
    fn an_app_is_found_by_the_probes_of_this_system() {
        let home = tempfile::tempdir().expect("temp home");
        let system = tempfile::tempdir().expect("system apps");
        let env = Environment::new(home.path().to_path_buf())
            .with("PATH", "")
            .with_system_applications(system.path());
        let runner = crate::connect::SystemRunner;
        let desktop = find("claude-desktop").expect("Claude Desktop");
        assert!(!desktop.is_found(&env, &runner));
        // The folder of data that a removed app left is not the app.
        let folder = home.path().join("Library/Application Support/Claude");
        std::fs::create_dir_all(&folder).expect("folder");
        assert!(!desktop.is_found(&env, &runner));
        // The app itself counts, on macOS only.
        std::fs::create_dir_all(home.path().join("Applications/Claude.app/Contents/MacOS"))
            .expect("app");
        assert_eq!(desktop.is_found(&env, &runner), cfg!(target_os = "macos"));
        assert_eq!(desktop.probes("macos").len(), 2);
        assert_eq!(desktop.probes("linux").len(), 0);
        // Windows has the desktop apps as packages of the Store too: each
        // is found by the folder of its package.
        let rels = |id: &str| -> Vec<String> {
            find(id)
                .expect("app")
                .probes("windows")
                .into_iter()
                .filter_map(|probe| match probe {
                    manifest::Probe::Path { path } => Some(path.rel),
                    _ => None,
                })
                .collect()
        };
        assert!(
            rels("claude-desktop")
                .contains(&"AppData/Local/Packages/Claude_pzs8sxrjxfjjc".to_owned())
        );
        assert!(
            rels("chatgpt")
                .contains(&"AppData/Local/Packages/OpenAI.Codex_2p2nqsd0c76g0".to_owned())
        );

        let claude = find("claude-code").expect("Claude Code");
        assert!(!claude.is_found(&env, &runner));
        std::fs::create_dir_all(home.path().join(".local/bin")).expect("bin");
        std::fs::write(home.path().join(".local/bin/claude"), "").expect("file");
        assert!(claude.is_found(&env, &runner));
    }

    /// On Windows, Claude Desktop is the app from the Store or the one of
    /// its own per-user installer, which setups of before found by its
    /// folder. A folder of data that a removed app left is neither.
    #[test]
    fn claude_desktop_on_windows_is_its_store_program_or_its_installers_folder() {
        let app = find("claude-desktop").expect("Claude Desktop");
        let desktop = app.desktop.expect("an app of the desktop");
        assert_eq!(
            app.places_of_the_app(&desktop, "windows"),
            [
                ("home", "AppData/Local/AnthropicClaude"),
                (
                    "home",
                    "AppData/Local/Microsoft/WindowsApps/claude-desktop.exe"
                ),
            ]
        );
        assert_eq!(
            app.places_of_the_app(&desktop, "macos"),
            [(manifest::APPLICATIONS_BASE, "Claude.app")]
        );
        assert!(app.places_of_the_app(&desktop, "linux").is_empty());
        // ChatGPT has no installer of its own there.
        let chatgpt = find("chatgpt").expect("ChatGPT");
        assert_eq!(
            chatgpt.places_of_the_app(&chatgpt.desktop.expect("an app"), "windows"),
            [(
                "home",
                "AppData/Local/Microsoft/WindowsApps/chatgpt-desktop.exe"
            )]
        );
    }

    #[test]
    fn chatgpt_is_found_by_its_app_in_either_folder_of_apps() {
        let home = tempfile::tempdir().expect("temp home");
        let system = tempfile::tempdir().expect("system apps");
        let env = Environment::new(home.path().to_path_buf())
            .with("PATH", "")
            .with_system_applications(system.path());
        let runner = crate::connect::SystemRunner;
        let chatgpt = find("chatgpt").expect("ChatGPT");
        assert!(!chatgpt.is_found(&env, &runner));
        // Today's app and an earlier version have the same name.
        for folder in [system.path(), &home.path().join("Applications")] {
            std::fs::create_dir_all(folder.join("ChatGPT.app/Contents/MacOS")).expect("app");
            assert_eq!(chatgpt.is_found(&env, &runner), cfg!(target_os = "macos"));
            std::fs::remove_dir_all(folder.join("ChatGPT.app")).expect("remove");
        }
        // The folder of data that a removed app left is not the app. The
        // probe stays in the list for a program of before, which knows no
        // folder of apps.
        std::fs::create_dir_all(
            home.path()
                .join("Library/Application Support/com.openai.chat"),
        )
        .expect("old folder");
        assert!(!chatgpt.is_found(&env, &runner));
    }

    /// ChatGPT carries the Codex that it runs: the commands of its setup
    /// find that one before the person's own, and Codex's setup never does.
    #[cfg(unix)]
    #[test]
    fn the_commands_of_chatgpts_setup_run_the_codex_that_chatgpt_carries() {
        use std::os::unix::fs::PermissionsExt;
        let home = tempfile::tempdir().expect("temp home");
        let own = home.path().join("bin");
        let env = Environment::new(home.path().to_path_buf()).with("PATH", &own);
        let runner = crate::connect::SystemRunner;
        let chatgpt = find("chatgpt").expect("ChatGPT");
        // No Codex at all: the setup's commands cannot run.
        assert_eq!(command_path("chatgpt", &env), Some(own.clone().into()));
        assert!(!chatgpt.command_found(&env, &runner));
        let program = |folder: &std::path::Path| {
            std::fs::create_dir_all(folder).expect("folder");
            std::fs::write(folder.join("codex"), "").expect("codex");
            std::fs::set_permissions(folder.join("codex"), std::fs::Permissions::from_mode(0o755))
                .expect("mode");
        };
        // The person's own Codex does for a ChatGPT that carries none.
        program(&own);
        assert!(chatgpt.command_found(&env, &runner));
        let carried = home
            .path()
            .join("Applications/ChatGPT.app/Contents/Resources/codex-cli/bin");
        program(&carried);
        assert_eq!(
            command_path("chatgpt", &env),
            Some(std::env::join_paths([&carried, &own]).expect("PATH"))
        );
        std::fs::remove_dir_all(&own).expect("remove");
        assert!(chatgpt.command_found(&env, &runner));
        // Codex is the person's own program: its setup looks on `PATH` only.
        assert_eq!(command_path("codex", &env), Some(own.into()));
        assert!(!find("codex").expect("Codex").command_found(&env, &runner));
    }

    #[test]
    fn codex_and_chatgpt_share_their_settings_and_no_other_app_does() {
        let home = tempfile::tempdir().expect("temp home");
        let env = Environment::new(home.path().to_path_buf());
        assert_eq!(
            shares_settings_with("codex", &env).map(|app| app.id),
            Some("chatgpt")
        );
        assert_eq!(
            shares_settings_with("chatgpt", &env).map(|app| app.id),
            Some("codex")
        );
        for app in APPS
            .iter()
            .filter(|app| !["codex", "chatgpt"].contains(&app.id))
        {
            assert!(shares_settings_with(app.id, &env).is_none(), "{}", app.id);
        }
        // A `CODEX_HOME` of the shell is Codex's own: the ChatGPT app never
        // has it, so the two read other folders and share nothing.
        let work = home.path().join("work");
        std::fs::create_dir_all(&work).expect("work");
        let shell = env.clone().with("CODEX_HOME", &work);
        assert_eq!(
            settings_folder("chatgpt", &shell),
            home.path().join(".codex")
        );
        assert_eq!(settings_folder("codex", &shell), work);
        assert!(shares_settings_with("codex", &shell).is_none());
        assert!(shares_settings_with("chatgpt", &shell).is_none());
        // Another name of one folder is that folder.
        #[cfg(unix)]
        {
            std::os::unix::fs::symlink(&work, home.path().join(".codex")).expect("link");
            assert_eq!(
                shares_settings_with("chatgpt", &shell).map(|app| app.id),
                Some("codex")
            );
        }
    }

    /// A receipt from before the parts says by its undo entries that it has
    /// the LLM proxy.
    #[test]
    fn the_proxy_of_a_receipt_with_no_parts_is_in_its_undo_entries() {
        use crate::connect::receipt::Receipt;

        let receipt = |undo: serde_json::Value| -> Receipt {
            serde_json::from_value(serde_json::json!({
                "format": crate::connect::receipt::RECEIPT_FORMAT,
                "clientId": "codex",
                "baseUrl": "https://acme.example.com",
                "setupId": "setup",
                "revision": 1,
                "connectedAt": "2026-12-11T12:00:00Z",
                "programVersion": "1.0.0",
                "paths": {},
                "undo": undo,
                "revokeToken": "token",
            }))
            .expect("a receipt")
        };
        let entry = |part: Part| {
            serde_json::json!([{
                "stepId": "codex.step",
                "part": part.name(),
                "kind": "file",
                "path": "/home/u/.codex/config.toml",
                "replaced": { "absent": true },
                "wrote": null,
            }])
        };
        let with_proxy = receipt(entry(Part::Proxy));
        assert!(with_proxy.parts.is_empty());
        assert_eq!(
            shared_setup("chatgpt", &with_proxy),
            SharedSetup::ToolCallsUnseen
        );
        assert_eq!(shared_setup("codex", &with_proxy), SharedSetup::Whole);
        let tools_only = receipt(entry(Part::Tools));
        assert_eq!(shared_setup("chatgpt", &tools_only), SharedSetup::Whole);
    }

    #[test]
    fn codex_is_found_by_its_program_and_not_by_its_folder() {
        let home = tempfile::tempdir().expect("temp home");
        let env = Environment::new(home.path().to_path_buf()).with("PATH", "");
        let runner = crate::connect::SystemRunner;
        let codex = find("codex").expect("Codex");
        // Codex in an editor makes `~/.codex` with a program of its own:
        // with no `codex` command, Codex is not on this computer.
        std::fs::create_dir_all(home.path().join(".codex")).expect("folder");
        assert!(!codex.is_found(&env, &runner));
        let program = if cfg!(windows) {
            "AppData/Local/Programs/OpenAI/Codex/bin/codex.exe"
        } else {
            ".local/bin/codex"
        };
        let program = home.path().join(program);
        std::fs::create_dir_all(program.parent().expect("folder")).expect("bin");
        std::fs::write(&program, "").expect("file");
        assert!(codex.is_found(&env, &runner));
    }
}
