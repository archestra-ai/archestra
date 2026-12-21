//! The apps `archestra connect` knows by itself, for a run with no
//! deployment to ask (`archestra disconnect`, `--help`, the startup check).
//! A deployment's manifest lists the same apps with what it offers for
//! each.

use std::path::PathBuf;

use super::command::CommandRunner;
use super::manifest::{self, ProbePath};
use super::paths::Environment;
use super::plan::AppSpec;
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
    app(
        "chatgpt",
        "ChatGPT",
        None,
        &[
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
    app(
        "claude-desktop",
        "Claude Desktop",
        None,
        &[
            Probe::Home {
                rel: "Library/Application Support/Claude",
                os: &["macos"],
            },
            // Windows: the folder of the installer of before, then the app
            // as a package: the name of its program and its folder.
            windows("AppData/Roaming/Claude"),
            windows("AppData/Local/AnthropicClaude"),
            windows("AppData/Local/Microsoft/WindowsApps/claude-desktop.exe"),
            windows("AppData/Local/Packages/Claude_pzs8sxrjxfjjc"),
        ],
    ),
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

/// The version of app `id` on this computer, from `<command> --version`:
/// the first `major.minor.patch` it prints. `None`: the app has no
/// command, it is not on `PATH`, or it printed no version.
pub fn version_of(id: &str, env: &Environment, runner: &dyn CommandRunner) -> Option<String> {
    let command = find(id)?.command?;
    let command_env = super::command::CommandEnv {
        path: env.var("PATH").map(ToOwned::to_owned),
        pathext: env.var("PATHEXT").map(ToOwned::to_owned),
        set: Vec::new(),
        remove: Vec::new(),
    };
    let program = runner.find(command, &command_env)?;
    let output = runner
        .run(&program, &["--version".to_owned()], &command_env)
        .ok()
        .filter(|output| output.success)?;
    first_version(&output.output)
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
    /// The app has a window of its own, which the program opens with no
    /// terminal (Claude Desktop).
    pub fn opens_as_app(&self) -> bool {
        self.id == super::desktop::CLIENT_ID
    }

    /// The program can open the app for the person: in a terminal with its
    /// command, or as the app it is.
    pub fn can_open(&self) -> bool {
        self.command.is_some() || self.opens_as_app()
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
                Probe::Home { .. } => None,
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
        let env = Environment::new(home.path().to_path_buf()).with("PATH", "");
        let runner = crate::connect::SystemRunner;
        let desktop = find("claude-desktop").expect("Claude Desktop");
        assert!(!desktop.is_found(&env, &runner));
        // The folder of the macOS app counts on macOS only.
        let folder = home.path().join("Library/Application Support/Claude");
        std::fs::create_dir_all(&folder).expect("folder");
        assert_eq!(desktop.is_found(&env, &runner), cfg!(target_os = "macos"));
        assert_eq!(desktop.probes("macos").len(), 1);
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
