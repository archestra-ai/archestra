//! `archestra connect` and `archestra disconnect` end to end: each plan of
//! `tests/fixtures/plans` on a scratch home folder, with real processes. A
//! `claude` shim on `PATH` starts the Python stand-in
//! `tests/fixtures/claude_stub.py`, which changes Claude Code's files the
//! way `claude plugin ...` does and logs every call; a `codex` shim starts
//! `tests/fixtures/codex_stub.py`, which does the same for Codex.

use std::collections::BTreeMap;
use std::ffi::OsString;
use std::path::{Path, PathBuf};
use std::time::Duration;

use archestra_desktop::connect::command::{CommandEnv, find_program};
use archestra_desktop::connect::plan::Action;
use archestra_desktop::connect::transaction::{ConnectError, ConnectOutcome, DisconnectOutcome};
use archestra_desktop::connect::{
    AppSpec, ConnectRequest, Engine, Environment, Options, Plan, Recorder, Stop, StopAt,
    SystemRunner,
};
use serde_json::{Value, json};
use tempfile::TempDir;

use crate::harness::PYTHON;

pub(crate) const FIXTURES: &str = concat!(env!("CARGO_MANIFEST_DIR"), "/tests/fixtures");

/// The hand-written plan. The values it sets are checked one by one; every
/// other plan of the folder goes through the same runs and checks of the
/// tree.
const SAMPLE: &str = "claude-code-sample.json";

/// Every plan of `tests/fixtures/plans`, by file name.
pub(crate) fn plans() -> Vec<(String, Plan)> {
    let folder = Path::new(FIXTURES).join("plans");
    let mut plans: Vec<(String, Plan)> = std::fs::read_dir(&folder)
        .expect("plans folder")
        .map(|entry| entry.expect("entry").path())
        .filter(|path| {
            path.extension()
                .is_some_and(|extension| extension == "json")
        })
        .map(|path| {
            let text = std::fs::read_to_string(&path).expect("plan file");
            let name = path
                .file_name()
                .expect("name")
                .to_string_lossy()
                .into_owned();
            let plan = Plan::from_json(&text).unwrap_or_else(|error| panic!("{name}: {error}"));
            (name, plan)
        })
        .collect();
    plans.sort_by(|a, b| a.0.cmp(&b.0));
    assert!(!plans.is_empty(), "no plan in {}", folder.display());
    plans
}

const CLAUDE_JSON: &str = r#"{
  "numStartups": 12,
  "projects": {
    "/work/app": {
      "allowedTools": [],
      "mcpServers": {
        "notes": {
          "type": "stdio",
          "command": "notes-server"
        }
      }
    }
  },
  "theme": "dark",
  "userName": "Zoë"
}
"#;

/// In the format Claude Code (and the stand-in) writes: the stand-in
/// rewrites the whole file on each change.
const SETTINGS: &str = r#"{
  "model": "opus",
  "env": {
    "ANTHROPIC_API_KEY": "sk-ant-user",
    "ANTHROPIC_BASE_URL": "https://llm.internal.example",
    "ANTHROPIC_CUSTOM_HEADERS": "X-Team: platform"
  },
  "permissions": {
    "allow": [
      "Bash(ls:*)"
    ]
  }
}
"#;

/// The user's own Codex config: a connect keeps its text, and a disconnect
/// puts back the provider it chose.
const CODEX_CONFIG: &str = r#"# My Codex settings.
model = "gpt-5" # the default
model_provider = "openai"

[mcp_servers.notes]
command = "notes-server"
args = ["--quiet"]

[profiles.fast]
model = "gpt-5-mini"
"#;

/// A scratch computer: a home folder, a folder with the `claude` and `git`
/// shims, and the log of the stand-in.
pub(crate) struct Computer {
    dir: TempDir,
    /// `CLAUDE_CONFIG_DIR`, when the test sets it.
    pub(crate) config_dir: Option<PathBuf>,
}

impl Computer {
    pub(crate) fn new(with_config_dir: bool) -> Self {
        let dir = tempfile::tempdir().expect("temp dir");
        let home = dir.path().join("home");
        let config_dir = with_config_dir.then(|| home.join("claude-config"));
        let computer = Self { dir, config_dir };
        std::fs::create_dir_all(computer.home().join(".archestra").join("bin")).expect("home");
        std::fs::write(computer.home().join(".archestra/bin/archestra"), "program")
            .expect("program");
        let (claude_json, settings) = computer.claude_files();
        std::fs::create_dir_all(settings.parent().expect("parent")).expect("config dir");
        std::fs::write(claude_json, CLAUDE_JSON).expect(".claude.json");
        std::fs::write(settings, SETTINGS).expect("settings.json");
        let codex_config = computer.codex_config();
        std::fs::create_dir_all(codex_config.parent().expect("parent")).expect("codex home");
        std::fs::write(codex_config, CODEX_CONFIG).expect("config.toml");
        computer.write_shims();
        computer
    }

    /// A scratch computer whose stand-in `claude` knows the marketplaces of
    /// `plan` by the names their repositories give them.
    pub(crate) fn for_plan(plan: &Plan, with_config_dir: bool) -> Self {
        let computer = Self::new(with_config_dir);
        let names: BTreeMap<&str, &str> = plan
            .steps
            .iter()
            .filter_map(|step| match &step.action {
                Action::ClaudeCodeMarketplace(marketplace)
                | Action::CodexMarketplace(marketplace) => {
                    Some((marketplace.clone_url.as_str(), marketplace.name.as_str()))
                }
                _ => None,
            })
            .collect();
        let mut list = computer.log().into_os_string();
        list.push(".marketplaces.json");
        std::fs::write(list, serde_json::to_string(&names).expect("names")).expect("names file");
        // The ChatGPT app reads Codex's own folder in the home folder, also
        // where the person's shell names another one: it has the person's
        // settings too.
        if let (true, Some(dir)) = (plan.client_id == "chatgpt", &computer.config_dir) {
            let own = computer.home().join(".codex");
            std::fs::create_dir_all(&own).expect("Codex's own folder");
            std::fs::copy(dir.join("config.toml"), own.join("config.toml"))
                .expect("Codex's own settings");
        }
        computer
    }

    /// Tells the stand-in the name the marketplace at `url` gives itself.
    pub(crate) fn name_marketplace(&self, url: &str, name: &str) {
        let mut list = self.log().into_os_string();
        list.push(".marketplaces.json");
        let mut names: BTreeMap<String, String> = std::fs::read_to_string(&list)
            .ok()
            .and_then(|text| serde_json::from_str(&text).ok())
            .unwrap_or_default();
        names.insert(url.to_owned(), name.to_owned());
        std::fs::write(list, serde_json::to_string(&names).expect("names")).expect("names file");
    }

    /// Takes the `claude` command away, as an uninstall of Claude Code does.
    pub(crate) fn remove_claude(&self) {
        let name = if cfg!(windows) {
            "claude.cmd"
        } else {
            "claude"
        };
        std::fs::remove_file(self.bin().join(name)).expect("remove the claude shim");
    }

    /// The stand-in fails each call whose arguments start with one of these
    /// lines, and changes nothing for it.
    pub(crate) fn fail_calls(&self, lines: &[&str]) {
        let mut list = self.log().into_os_string();
        list.push(".failing.json");
        std::fs::write(list, json!({ "argv": lines }).to_string()).expect("failing file");
    }

    pub(crate) fn home(&self) -> PathBuf {
        self.dir.path().join("home")
    }

    fn bin(&self) -> PathBuf {
        self.dir.path().join("bin")
    }

    fn log(&self) -> PathBuf {
        self.dir.path().join("claude.log")
    }

    /// The config folder Claude Code uses here.
    fn claude_dir(&self) -> PathBuf {
        self.config_dir
            .clone()
            .unwrap_or_else(|| self.home().join(".claude"))
    }

    /// Codex's `config.toml` here: in the config folder (`CODEX_HOME`)
    /// when the test sets one.
    pub(crate) fn codex_config(&self) -> PathBuf {
        self.config_dir
            .clone()
            .unwrap_or_else(|| self.home().join(".codex"))
            .join("config.toml")
    }

    /// `.claude.json` and `settings.json`.
    pub(crate) fn claude_files(&self) -> (PathBuf, PathBuf) {
        let claude_json = match &self.config_dir {
            Some(dir) => dir.join(".claude.json"),
            None => self.home().join(".claude.json"),
        };
        (claude_json, self.claude_dir().join("settings.json"))
    }

    pub(crate) fn json(&self, path: &Path) -> Value {
        serde_json::from_str(&std::fs::read_to_string(path).expect("read")).expect("json")
    }

    fn write_shims(&self) {
        let python = find_program(
            PYTHON,
            &CommandEnv {
                path: std::env::var_os("PATH"),
                pathext: std::env::var_os("PATHEXT"),
                ..CommandEnv::default()
            },
        )
        .expect("python is on PATH");
        let stub = Path::new(FIXTURES).join("claude_stub.py");
        let codex_stub = Path::new(FIXTURES).join("codex_stub.py");
        std::fs::create_dir_all(self.bin()).expect("bin");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let shims = [
                (
                    "claude",
                    format!(
                        "#!/bin/sh\nexec '{}' -B '{}' '{}' \"$@\"\n",
                        python.display(),
                        stub.display(),
                        self.log().display()
                    ),
                ),
                (
                    "codex",
                    format!(
                        "#!/bin/sh\nexec '{}' -B '{}' '{}' \"$@\"\n",
                        python.display(),
                        codex_stub.display(),
                        self.log().display()
                    ),
                ),
                ("git", "#!/bin/sh\nexit 0\n".to_owned()),
            ];
            for (name, text) in shims {
                let path = self.bin().join(name);
                std::fs::write(&path, text).expect("shim");
                std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755))
                    .expect("mode");
            }
        }
        #[cfg(windows)]
        {
            let shims = [
                (
                    "claude.cmd",
                    format!(
                        "@\"{}\" -B \"{}\" \"{}\" %*\r\n",
                        python.display(),
                        stub.display(),
                        self.log().display()
                    ),
                ),
                (
                    "codex.cmd",
                    format!(
                        "@\"{}\" -B \"{}\" \"{}\" %*\r\n",
                        python.display(),
                        codex_stub.display(),
                        self.log().display()
                    ),
                ),
                ("git.cmd", "@exit /b 0\r\n".to_owned()),
            ];
            for (name, text) in shims {
                std::fs::write(self.bin().join(name), text).expect("shim");
            }
        }
    }

    /// Puts a real git in place of the shim, with the home folder of this
    /// computer and no config of the real one. `false`: there is no git
    /// here, or the tests run where a git config of the real computer
    /// would be the one that git writes to.
    #[cfg(unix)]
    fn use_real_git(&self) -> bool {
        self.use_real_git_with("")
    }

    /// As [`Self::use_real_git`], with `variables` (`NAME=value ` words of
    /// a shell) for git.
    #[cfg(unix)]
    fn use_real_git_with(&self, variables: &str) -> bool {
        use std::os::unix::fs::PermissionsExt;
        // The program and git find the config of the user by these: a file
        // that they name is one of this computer, not of the scratch home.
        if std::env::var_os("GIT_CONFIG_GLOBAL").is_some()
            || std::env::var_os("XDG_CONFIG_HOME")
                .is_some_and(|folder| Path::new(&folder).join("git").join("config").exists())
        {
            return false;
        }
        let Some(git) = find_program(
            "git",
            &CommandEnv {
                path: std::env::var_os("PATH"),
                ..CommandEnv::default()
            },
        ) else {
            return false;
        };
        let shim = self.bin().join("git");
        std::fs::write(
            &shim,
            format!(
                "#!/bin/sh\nGIT_CONFIG_NOSYSTEM=1 {variables}exec '{}' \"$@\"\n",
                git.display()
            ),
        )
        .expect("shim");
        std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o755)).expect("mode");
        true
    }

    /// The environment of a terminal on this computer. With a config
    /// folder, zsh also reads its files from another folder (`ZDOTDIR`),
    /// and Codex uses the config folder as its home (`CODEX_HOME`).
    pub(crate) fn env(&self, with_config_dir: bool) -> Environment {
        let env = Environment::new(self.home()).with("PATH", OsString::from(self.bin()));
        match (&self.config_dir, with_config_dir) {
            (Some(dir), true) => env
                .with("CLAUDE_CONFIG_DIR", dir.clone())
                .with("CODEX_HOME", dir.clone())
                .with("ZDOTDIR", self.zdotdir()),
            _ => env,
        }
    }

    fn zdotdir(&self) -> PathBuf {
        self.home().join("zsh")
    }

    /// The shell profile files a connect writes here, with the shell of
    /// each.
    fn profiles(&self) -> Vec<(PathBuf, &'static str)> {
        if cfg!(windows) {
            vec![(
                self.home()
                    .join("Documents")
                    .join("WindowsPowerShell")
                    .join("profile.ps1"),
                "powershell",
            )]
        } else {
            let zsh = match self.config_dir {
                Some(_) => self.zdotdir(),
                None => self.home(),
            };
            vec![
                (self.home().join(".bashrc"), "bash"),
                (self.home().join(".profile"), "bash"),
                (zsh.join(".zshrc"), "zsh"),
            ]
        }
    }

    /// Every file (with its bytes) and folder of the home folder.
    pub(crate) fn tree(&self) -> BTreeMap<String, Option<Vec<u8>>> {
        fn walk(root: &Path, dir: &Path, out: &mut BTreeMap<String, Option<Vec<u8>>>) {
            for entry in std::fs::read_dir(dir).expect("read dir") {
                let path = entry.expect("entry").path();
                let name = path
                    .strip_prefix(root)
                    .expect("inside")
                    .to_string_lossy()
                    .replace('\\', "/");
                if path.is_dir() {
                    out.insert(format!("{name}/"), None);
                    walk(root, &path, out);
                } else {
                    out.insert(name, Some(std::fs::read(&path).expect("read")));
                }
            }
        }
        let mut out = BTreeMap::new();
        walk(&self.home(), &self.home(), &mut out);
        out
    }

    /// The calls of the stand-ins so far: `(arguments, CLAUDE_CONFIG_DIR)`
    /// for `claude`, `(arguments, CODEX_HOME)` for `codex`.
    pub(crate) fn calls(&self) -> Vec<(String, Option<String>)> {
        let Ok(text) = std::fs::read_to_string(self.log()) else {
            return Vec::new();
        };
        text.lines()
            .map(|line| {
                let record: Value = serde_json::from_str(line).expect("log line");
                assert_eq!(record["locks"], json!([]), "a lock was held: {record}");
                let argv: Vec<&str> = record["argv"]
                    .as_array()
                    .expect("argv")
                    .iter()
                    .map(|arg| arg.as_str().expect("arg"))
                    .collect();
                let config_dir = record
                    .get("configDir")
                    .unwrap_or(&record["claudeConfigDir"])
                    .as_str()
                    .map(str::to_owned);
                (argv.join(" "), config_dir)
            })
            .collect()
    }
}

/// The paths that differ between two trees, each with its text on both
/// sides: the message of a failed comparison.
pub(crate) fn differences(
    left: &BTreeMap<String, Option<Vec<u8>>>,
    right: &BTreeMap<String, Option<Vec<u8>>>,
) -> String {
    let text = |bytes: Option<&Option<Vec<u8>>>| match bytes {
        None => "(missing)".to_owned(),
        Some(None) => "(folder)".to_owned(),
        Some(Some(bytes)) => String::from_utf8_lossy(bytes).into_owned(),
    };
    left.keys()
        .chain(right.keys())
        .collect::<std::collections::BTreeSet<_>>()
        .into_iter()
        .filter(|path| left.get(*path) != right.get(*path))
        .map(|path| {
            format!(
                "--- {path}\n{}\n+++ {path}\n{}\n",
                text(left.get(path)),
                text(right.get(path))
            )
        })
        .collect()
}

pub(crate) struct Run {
    pub(crate) env: Environment,
    pub(crate) progress: Recorder,
    pub(crate) options: Options,
}

impl Run {
    pub(crate) fn new(computer: &Computer, with_config_dir: bool) -> Self {
        Self {
            env: computer.env(with_config_dir),
            progress: Recorder::default(),
            options: Options::default(),
        }
    }

    pub(crate) fn engine(&self) -> Engine<'_> {
        Engine {
            env: &self.env,
            runner: &SystemRunner,
            progress: &self.progress,
            options: self.options.clone(),
        }
    }

    pub(crate) fn connect(&self, plan: &Plan) -> Result<ConnectOutcome, ConnectError> {
        let engine = self.engine();
        let mut session = engine.open(app_for(&plan.client_id)).expect("open");
        session.connect(
            plan,
            &ConnectRequest {
                // The run talks to the deployment that sent the plan.
                base_url: plan.base_url.clone(),
                adopted: Vec::new(),
                off: Vec::new(),
            },
        )
    }

    fn disconnect(&self, client_id: &str) -> DisconnectOutcome {
        let engine = self.engine();
        let mut session = engine.open(app_for(client_id)).expect("open");
        session.disconnect(None).expect("disconnect")
    }
}

pub(crate) fn app() -> AppSpec {
    app_for("claude-code")
}

/// The app of a plan: Claude Code or Codex.
pub(crate) fn app_for(client_id: &str) -> AppSpec {
    let command = match client_id {
        "claude-code" => "claude",
        // The ChatGPT desktop app's setup runs Codex's command.
        "codex" | "chatgpt" => "codex",
        other => panic!("no stand-in for {other}"),
    };
    AppSpec {
        client_id: client_id.to_owned(),
        command: command.to_owned(),
    }
}

/// What a plan carries that no receipt, journal or output may hold as
/// text: every `redact` value, every header value of a `jsonStringLines`
/// step, the credential of each `cloneUrl` (its password, or the token in
/// its path), and each value a `jsonSet` writes that starts like a key the
/// plan removes elsewhere (`arch_…`).
fn secrets_of(plan: &Plan) -> Vec<String> {
    let key_prefixes: Vec<String> = plan
        .steps
        .iter()
        .filter_map(|step| match &step.action {
            Action::JsonRemove(remove) => remove.when.as_ref()?.string_starts_with.clone(),
            _ => None,
        })
        .flatten()
        .collect();
    let mut secrets = Vec::new();
    for step in &plan.steps {
        match &step.action {
            Action::Command(command) => secrets.extend(command.redact.iter().cloned()),
            Action::JsonStringLines(lines) => secrets.extend(
                lines
                    .lines
                    .iter()
                    .filter_map(|line| Some(line.split_once(':')?.1.trim().to_owned()))
                    // The agent id of the sample plan is the app's id, which
                    // every receipt names.
                    .filter(|value| value != &plan.client_id),
            ),
            Action::JsonSet(set) => secrets.extend(
                set.value
                    .as_str()
                    .filter(|value| key_prefixes.iter().any(|prefix| value.starts_with(prefix)))
                    .map(str::to_owned),
            ),
            // Codex's provider carries the virtual key, and the key a
            // client passes through, as values of the table.
            Action::TomlSet(set) => {
                let header =
                    |name: &str| set.value["http_headers"][name].as_str().map(str::to_owned);
                secrets.extend(
                    set.value["experimental_bearer_token"]
                        .as_str()
                        .map(str::to_owned),
                );
                secrets.extend(header("X-Archestra-Virtual-Key"));
            }
            Action::ClaudeCodeMarketplace(marketplace) | Action::CodexMarketplace(marketplace) => {
                let url = reqwest::Url::parse(&marketplace.clone_url).expect("clone URL");
                secrets.extend(url.password().map(str::to_owned));
                let segments: Vec<&str> = url.path_segments().into_iter().flatten().collect();
                secrets.extend(
                    segments
                        .windows(2)
                        .filter(|pair| pair[0] == "skill-marketplace")
                        .map(|pair| pair[1].to_owned()),
                );
            }
            _ => {}
        }
    }
    secrets.retain(|secret| !secret.is_empty());
    secrets
}

#[test]
fn every_plan_has_secrets_to_look_for() {
    // The check below is only as good as this list: each generated plan
    // with a key, a header or a marketplace gives at least one.
    for (name, plan) in plans() {
        let has_secret_steps = plan.steps.iter().any(|step| {
            matches!(
                step.action,
                Action::ClaudeCodeMarketplace(_)
                    | Action::CodexMarketplace(_)
                    | Action::JsonStringLines(_)
            )
        });
        if has_secret_steps && name != SAMPLE {
            assert!(!secrets_of(&plan).is_empty(), "{name}");
        }
    }
}

/// The values the sample plan sets, after its connect.
fn check_sample(computer: &Computer) {
    let (claude_json, settings) = computer.claude_files();
    let settings = computer.json(&settings);
    assert_eq!(
        computer.json(&claude_json)["mcpServers"]["archestra"],
        json!({"type": "http", "url": "https://archestra.example/v1/mcp/claude-code"})
    );
    assert_eq!(
        settings["permissions"]["allow"],
        json!([
            "Bash(ls:*)",
            "mcp__archestra__search_tools",
            "mcp__archestra__run_tool"
        ])
    );
    assert_eq!(
        settings["env"]["ANTHROPIC_BASE_URL"],
        "https://archestra.example/v1/anthropic/claude-code"
    );
    assert_eq!(
        settings["env"]["ANTHROPIC_CUSTOM_HEADERS"],
        "X-Team: platform\nX-Archestra-Agent-Id: claude-code"
    );
    assert_eq!(settings["env"]["ANTHROPIC_API_KEY"], "sk-ant-user");
    assert_eq!(
        settings["extraKnownMarketplaces"]["archestra-skills"]["autoUpdate"],
        true
    );
    assert_eq!(
        settings["enabledPlugins"],
        json!({"archestra-skills@archestra-skills": true, "review@archestra-skills": true})
    );
    assert!(
        computer
            .claude_dir()
            .join("plugins/marketplaces/archestra-skills")
            .is_dir()
    );
    let descriptor = computer
        .home()
        .join(".archestra/connect/startup/claude-code.json");
    assert!(descriptor.is_file());
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(&descriptor)
            .expect("descriptor")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600);
    }
    // The launch block, in each profile file of this system, with the text
    // of its shell.
    let plan: Value = serde_json::from_str(
        &std::fs::read_to_string(Path::new(FIXTURES).join("plans").join(SAMPLE)).expect("plan"),
    )
    .expect("json");
    let shells = plan["steps"]
        .as_array()
        .expect("steps")
        .iter()
        .find(|step| step["type"] == "profileBlock")
        .map(|step| step["shells"].clone())
        .expect("profileBlock step");
    let line_end = if cfg!(windows) { "\r\n" } else { "\n" };
    for (file, shell) in computer.profiles() {
        let text = shells[shell]
            .as_str()
            .expect("text")
            .replace('\n', line_end);
        assert_eq!(
            std::fs::read_to_string(&file).expect("profile"),
            format!(
                "# >>> archestra claude-code-startup-check >>>{line_end}{text}# <<< archestra claude-code-startup-check <<<{line_end}"
            ),
            "{}",
            file.display()
        );
    }
}

/// The `claude` calls a plan makes, and those of its undo.
fn plugin_calls(plan: &Plan) -> (Vec<String>, Vec<String>) {
    let text = serde_json::to_value(plan).expect("plan");
    let mut connect = Vec::new();
    let mut undo = Vec::new();
    for step in text["steps"].as_array().expect("steps") {
        match step["type"].as_str() {
            Some("claudeCodeMarketplace") => {
                let name = step["name"].as_str().expect("name");
                connect.push(format!(
                    "plugin marketplace add --scope user {}",
                    step["cloneUrl"].as_str().expect("url")
                ));
                undo.push(format!("plugin marketplace remove --scope user {name}"));
            }
            Some("codexMarketplace") => {
                let name = step["name"].as_str().expect("name");
                connect.push(format!(
                    "plugin marketplace add {}",
                    step["cloneUrl"].as_str().expect("url")
                ));
                undo.push(format!("plugin marketplace remove {name}"));
            }
            // The stand-in has no download of its own: the catalog is the
            // one it came with. A disconnect only removes the file.
            Some("codexModelCatalog") => connect.push("debug models --bundled".to_owned()),
            Some("command") => {
                let words = |argv: &Value| {
                    argv.as_array().expect("argv")[1..]
                        .iter()
                        .map(|arg| arg.as_str().expect("arg"))
                        .collect::<Vec<_>>()
                        .join(" ")
                };
                connect.push(words(&step["argv"]));
                // A command with nothing to undo, such as the one that
                // clears Codex's own sign-in, runs nothing at a disconnect.
                if step["undo"]["argv"].is_array() {
                    undo.push(words(&step["undo"]["argv"]));
                }
            }
            _ => {}
        }
    }
    undo.reverse();
    (connect, undo)
}

/// Connect, connect again, disconnect: each plan, with and without
/// `CLAUDE_CONFIG_DIR` (`CODEX_HOME` for Codex).
fn connect_and_disconnect(with_config_dir: bool) {
    for (name, plan) in plans() {
        let computer = Computer::for_plan(&plan, with_config_dir);
        let before = computer.tree();
        let run = Run::new(&computer, true);
        let expected_dir = command_config_dir(&computer, &plan);
        let (connect_calls, undo_calls) = plugin_calls(&plan);

        // Connect.
        let outcome = run
            .connect(&plan)
            .unwrap_or_else(|error| panic!("{name}: {error}\n{}", run.progress.text()));
        assert!(
            outcome.left_alone.is_empty(),
            "{name}: {:?}",
            outcome.left_alone
        );
        assert!(
            outcome.longest_lock_hold < Duration::from_secs(1),
            "{name}: a lock was held for {:?}",
            outcome.longest_lock_hold
        );
        let calls = computer.calls();
        assert_eq!(
            calls.iter().map(|call| call.0.clone()).collect::<Vec<_>>(),
            connect_calls,
            "{name}"
        );
        assert!(
            calls.iter().all(|call| call.1 == expected_dir),
            "{name}: {calls:?}"
        );
        if name == SAMPLE {
            check_sample(&computer);
        }
        let receipt_key = format!(".archestra/connections/{}.json", plan.client_id);
        let receipt_path = computer.home().join(&receipt_key);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = std::fs::metadata(&receipt_path)
                .expect("receipt")
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
        let receipt_text = std::fs::read_to_string(&receipt_path).expect("receipt");
        for secret in secrets_of(&plan) {
            assert!(
                !receipt_text.contains(&secret),
                "{name}: the receipt has a secret"
            );
            assert!(
                !run.progress.text().contains(&secret),
                "{name}: the output has a secret:\n{}",
                run.progress.text()
            );
        }
        let config_base = match plan.client_id.as_str() {
            "codex" | "chatgpt" => archestra_desktop::connect::Base::CodexHome,
            _ => archestra_desktop::connect::Base::ClaudeConfigDir,
        };
        let config_home = match (plan.client_id.as_str(), &computer.config_dir) {
            ("codex", Some(dir)) => dir.clone(),
            // The system starts the ChatGPT app, not a shell: it never has
            // the `CODEX_HOME` of the person's shell.
            ("codex" | "chatgpt", _) => computer.home().join(".codex"),
            _ => computer.claude_dir(),
        };
        assert_eq!(
            outcome.receipt.paths.get(config_base),
            Some(config_home.as_path()),
            "{name}"
        );
        assert!(!computer.home().join(".archestra/connect/journal").exists());
        let after = computer.tree();
        assert!(
            !after
                .keys()
                .any(|path| path.ends_with(".lock/") || path.ends_with(".archestra-lock/")),
            "{name}: a lock folder stayed"
        );

        // Connect again: nothing changes, and the receipt is the same apart
        // from its time. The marketplace matches, so it is not added again;
        // the commands run again (the contract does not skip them).
        let again = run.connect(&plan).expect("connect again");
        let mut receipt = again.receipt.clone();
        receipt
            .connected_at
            .clone_from(&outcome.receipt.connected_at);
        assert_eq!(receipt, outcome.receipt, "{name}");
        let repeated: Vec<String> = connect_calls
            .iter()
            .filter(|call| !call.starts_with("plugin marketplace"))
            .cloned()
            .collect();
        let connected_calls = connect_calls.len() + repeated.len();
        assert_eq!(
            computer.calls()[connect_calls.len()..]
                .iter()
                .map(|call| call.0.clone())
                .collect::<Vec<_>>(),
            repeated,
            "{name}"
        );
        let mut now = computer.tree();
        now.insert(receipt_key.clone(), after[&receipt_key].clone());
        assert!(
            now == after,
            "{name}: the second connect changed files\n{}",
            differences(&after, &now)
        );

        // Disconnect, from a terminal without CLAUDE_CONFIG_DIR (or
        // CODEX_HOME): the receipt's config folder counts.
        let disconnect = Run::new(&computer, false);
        let outcome = disconnect.disconnect(&plan.client_id);
        assert!(
            outcome.left_alone.is_empty(),
            "{name}: {:?}",
            outcome.left_alone
        );
        assert!(
            outcome.left_behind.is_empty(),
            "{name}: {:?}",
            outcome.left_behind
        );
        assert!(outcome.receipt.is_none());
        assert_eq!(outcome.revoke_token, Some(plan.revoke_token.clone()));
        let calls = computer.calls();
        assert_eq!(
            calls[connected_calls..]
                .iter()
                .map(|call| call.0.clone())
                .collect::<Vec<_>>(),
            undo_calls,
            "{name}"
        );
        assert!(
            calls.iter().all(|call| call.1 == expected_dir),
            "{name}: {calls:?}"
        );
        let now = computer.tree();
        assert!(
            now == before,
            "{name}: the disconnect left a change\n{}",
            differences(&before, &now)
        );
    }
}

#[test]
fn each_plan_connects_and_disconnects_exactly() {
    connect_and_disconnect(false);
}

#[test]
fn each_plan_connects_and_disconnects_exactly_with_a_config_folder() {
    connect_and_disconnect(true);
}

/// The sample plan: its marketplace has its credential in the user part of
/// the clone URL.
#[cfg(unix)]
fn sample_plan() -> Plan {
    plans()
        .into_iter()
        .find(|(name, _)| name == SAMPLE)
        .expect("the sample plan")
        .1
}

/// The setting of git for the marketplace of the sample plan.
#[cfg(unix)]
const SAMPLE_GIT_SETTING: &str =
    "[credential \"https://archestra.example/v1/skills/git/archestra-skills.git\"]\n\thelper = \n";

/// With a real git, a connect writes the setting that keeps the credential
/// of the marketplace from git's credential helpers into the git config of
/// the home folder, and a disconnect takes the setting and the file out.
#[cfg(unix)]
#[test]
fn the_git_setting_of_a_marketplace_comes_and_goes_with_its_setup() {
    let plan = sample_plan();
    let computer = Computer::for_plan(&plan, false);
    if !computer.use_real_git() {
        return;
    }
    // The stand-in of Claude Code also logs the last setting that git gets
    // from the environment of each command.
    let settings_log = computer.bin().join("git-settings.log");
    {
        use std::os::unix::fs::PermissionsExt;
        let (shim, stand_in) = (
            computer.bin().join("claude"),
            computer.bin().join("claude-stand-in"),
        );
        std::fs::rename(&shim, &stand_in).expect("the stand-in");
        std::fs::write(
            &shim,
            format!(
                "#!/bin/sh\nlast=$((${{GIT_CONFIG_COUNT:-0}} - 1))\neval \"key=\\${{GIT_CONFIG_KEY_$last:-none}}\"\necho \"$1 $2 $key\" >> '{}'\nexec '{}' \"$@\"\n",
                settings_log.display(),
                stand_in.display()
            ),
        )
        .expect("shim");
        std::fs::set_permissions(&shim, std::fs::Permissions::from_mode(0o755)).expect("mode");
    }
    let config = computer.home().join(".gitconfig");
    let before = computer.tree();
    let run = Run::new(&computer, true);
    let outcome = run
        .connect(&plan)
        .unwrap_or_else(|error| panic!("{error}\n{}", run.progress.text()));
    assert_eq!(
        std::fs::read_to_string(&config).expect("the git config"),
        SAMPLE_GIT_SETTING
    );
    // Every command of the run has the setting of the marketplace's
    // address in its environment too: the registration and the installs.
    let commands = std::fs::read_to_string(&settings_log).expect("the log");
    assert!(commands.lines().count() > 1, "{commands}");
    for command in commands.lines() {
        assert!(
            command.ends_with(
                " credential.https://archestra.example/v1/skills/git/archestra-skills.git.helper"
            ),
            "{commands}"
        );
    }
    assert!(
        run.progress.text().contains(
            "Set your git config to keep the credential of the \"archestra-skills\" marketplace"
        ),
        "{}",
        run.progress.text()
    );
    let receipt_key = format!(".archestra/connections/{}.json", plan.client_id);
    let receipt = std::fs::read_to_string(computer.home().join(&receipt_key)).expect("receipt");
    assert!(receipt.contains("\"noHelper\""), "{receipt}");
    for secret in secrets_of(&plan) {
        assert!(!receipt.contains(&secret), "the receipt has a secret");
    }

    // Connect again: the setting is the setup's, and nothing changes.
    let after = computer.tree();
    let again = run.connect(&plan).expect("connect again");
    let mut same = again.receipt.clone();
    same.connected_at.clone_from(&outcome.receipt.connected_at);
    assert_eq!(same, outcome.receipt);
    let mut now = computer.tree();
    now.insert(receipt_key.clone(), after[&receipt_key].clone());
    assert!(now == after, "{}", differences(&after, &now));

    Run::new(&computer, false).disconnect(&plan.client_id);
    let now = computer.tree();
    assert!(now == before, "{}", differences(&before, &now));
}

/// Two apps with a marketplace at one address: the setting stays until
/// the last of them is disconnected. A config file of the user stays, with
/// what the user has in it.
#[cfg(unix)]
#[test]
fn the_git_setting_stays_until_the_last_app_of_the_address_goes() {
    let claude = sample_plan();
    let (_, mut codex) = plans()
        .into_iter()
        .find(|(name, _)| name == "codex-skills-plugins-macos.json")
        .expect("a Codex plan");
    let url =
        "https://archestra:another-secret@archestra.example/v1/skills/git/archestra-skills.git";
    let mut name = None;
    for step in &mut codex.steps {
        if let Action::CodexMarketplace(marketplace) = &mut step.action {
            marketplace.clone_url = url.to_owned();
            name = Some(marketplace.name.clone());
        }
    }
    let computer = Computer::for_plan(&claude, false);
    computer.name_marketplace(url, &name.expect("the marketplace of the Codex plan"));
    if !computer.use_real_git() {
        return;
    }
    let config = computer.home().join(".gitconfig");
    let own = "[user]\n\tname = Ada\n";
    std::fs::write(&config, own).expect("the config of the user");
    let before = computer.tree();
    let text = || std::fs::read_to_string(&config).expect("the git config");
    let with_setting = format!("{own}{SAMPLE_GIT_SETTING}");

    let run = Run::new(&computer, true);
    for plan in [&claude, &codex] {
        run.connect(plan)
            .unwrap_or_else(|error| panic!("{error}\n{}", run.progress.text()));
        assert_eq!(text(), with_setting, "{}", plan.client_id);
    }
    Run::new(&computer, false).disconnect(&codex.client_id);
    assert_eq!(
        text(),
        with_setting,
        "Claude Code still has the marketplace"
    );
    Run::new(&computer, false).disconnect(&claude.client_id);
    assert_eq!(text(), own);
    let now = computer.tree();
    assert!(now == before, "{}", differences(&before, &now));
}

/// A marketplace step that runs a second time in one run, because another
/// program wrote the settings without the marketplace meanwhile: the
/// setting that the run wrote stays the setup's, and the disconnect takes
/// it out with its file.
#[cfg(unix)]
#[test]
fn a_marketplace_step_that_runs_again_keeps_the_git_setting_the_setup_s() {
    let plan = sample_plan();
    let (index, name) = plan
        .steps
        .iter()
        .enumerate()
        .find_map(|(index, step)| match &step.action {
            Action::ClaudeCodeMarketplace(marketplace) => Some((index, marketplace.name.clone())),
            _ => None,
        })
        .expect("the marketplace step");
    let computer = Computer::for_plan(&plan, false);
    if !computer.use_real_git() {
        return;
    }
    let before = computer.tree();
    let mut run = Run::new(&computer, true);
    let (claude, home) = (computer.bin().join("claude"), computer.home());
    run.options.hooks.after_step = Some(std::sync::Arc::new(move |step| {
        if step == index {
            let removed = std::process::Command::new(&claude)
                .args(["plugin", "marketplace", "remove", "--scope", "user", &name])
                .env("HOME", &home)
                .env_remove("CLAUDE_CONFIG_DIR")
                .status()
                .expect("the stand-in");
            assert!(removed.success());
        }
    }));
    let outcome = run
        .connect(&plan)
        .unwrap_or_else(|error| panic!("{error}\n{}", run.progress.text()));
    assert!(
        run.progress.text().contains("archestra makes it again"),
        "{}",
        run.progress.text()
    );
    let receipt = serde_json::to_value(&outcome.receipt).expect("receipt");
    let setting = receipt["undo"]
        .as_array()
        .expect("entries")
        .iter()
        .find_map(|entry| entry.get("noHelper"))
        .expect("the setting of git")[0]
        .clone();
    assert_eq!(setting["wasPresent"], json!(false), "{setting}");
    assert_eq!(
        setting["file"],
        json!(computer.home().join(".gitconfig")),
        "{setting}"
    );

    Run::new(&computer, false).disconnect(&plan.client_id);
    let now = computer.tree();
    assert!(now == before, "{}", differences(&before, &now));
}

/// A git config that git cannot write: the connect goes on and says so,
/// and the receipt has no setting, so that one the person writes later is
/// theirs.
#[cfg(unix)]
#[test]
fn a_git_config_that_cannot_be_written_leaves_no_setting_in_the_receipt() {
    let plan = sample_plan();
    let computer = Computer::for_plan(&plan, false);
    let missing = computer.bin().join("no-such-folder").join("config");
    if !computer.use_real_git_with(&format!("GIT_CONFIG_GLOBAL='{}' ", missing.display())) {
        return;
    }
    let before = computer.tree();
    let run = Run::new(&computer, true);
    run.connect(&plan)
        .unwrap_or_else(|error| panic!("{error}\n{}", run.progress.text()));
    assert!(
        run.progress
            .text()
            .contains("Could not set your git config for the \"archestra-skills\" marketplace"),
        "{}",
        run.progress.text()
    );
    let receipt_key = format!(".archestra/connections/{}.json", plan.client_id);
    let receipt = std::fs::read_to_string(computer.home().join(&receipt_key)).expect("receipt");
    assert!(!receipt.contains("noHelper"), "{receipt}");
    assert!(!computer.home().join(".gitconfig").exists());

    Run::new(&computer, false).disconnect(&plan.client_id);
    let now = computer.tree();
    assert!(now == before, "{}", differences(&before, &now));
}

/// A run that fails takes the setting of git out again with the rest.
#[cfg(unix)]
#[test]
fn a_failed_run_takes_the_git_setting_out_again() {
    let plan = sample_plan();
    let computer = Computer::for_plan(&plan, false);
    if !computer.use_real_git() {
        return;
    }
    let before = computer.tree();
    let mut run = Run::new(&computer, true);
    run.options.hooks.fault = Some(Stop {
        step: plan.steps.len() - 1,
        at: StopAt::AfterChange,
    });
    let error = run.connect(&plan).expect_err("fault");
    assert!(matches!(error, ConnectError::Failed { .. }), "{error}");
    // The run did write it.
    assert!(
        run.progress
            .text()
            .contains("Set your git config to keep the credential"),
        "{}",
        run.progress.text()
    );
    let now = computer.tree();
    assert!(now == before, "{}", differences(&before, &now));
}

#[test]
fn a_failed_step_rolls_back_through_the_stand_in() {
    for (name, plan) in plans() {
        let computer = Computer::for_plan(&plan, false);
        let before = computer.tree();
        let mut run = Run::new(&computer, true);
        let last = plan.steps.len() - 1;
        run.options.hooks.fault = Some(Stop {
            step: last,
            at: StopAt::AfterChange,
        });
        let error = run.connect(&plan).expect_err("fault");
        let ConnectError::Failed {
            rollback,
            revoke_token,
            ..
        } = &error
        else {
            panic!("{name}: {error}");
        };
        assert!(rollback.not_put_back.is_empty(), "{name}: {rollback:?}");
        assert!(rollback.left_alone.is_empty(), "{name}: {rollback:?}");
        assert_eq!(revoke_token, &plan.revoke_token);
        let (connect_calls, undo_calls) = plugin_calls(&plan);
        let calls: Vec<String> = computer.calls().into_iter().map(|call| call.0).collect();
        assert_eq!(calls, [connect_calls, undo_calls].concat(), "{name}");
        let now = computer.tree();
        assert!(
            now == before,
            "{name}: the rollback left a change\n{}",
            differences(&before, &now)
        );
    }
}

#[test]
fn a_crash_is_rolled_back_by_the_next_run() {
    for (name, plan) in plans() {
        // After the first command (a plugin install), or halfway; and after
        // the last step, when the journal holds every step.
        let first = plan
            .steps
            .iter()
            .position(|step| matches!(step.action, Action::Command(_)))
            .unwrap_or(plan.steps.len() / 2);
        for step in [first, plan.steps.len() - 1] {
            crash_and_recover(&name, &plan, step);
        }
    }
}

fn crash_and_recover(name: &str, plan: &Plan, step: usize) {
    let computer = Computer::for_plan(plan, true);
    let before = computer.tree();
    let mut run = Run::new(&computer, true);
    run.options.hooks.crash = Some(Stop {
        step,
        at: StopAt::AfterChange,
    });
    assert!(matches!(run.connect(plan), Err(ConnectError::Stopped)));
    let journal_path = computer.home().join(format!(
        ".archestra/connect/journal/{}.json",
        plan.client_id
    ));
    let journal = std::fs::read_to_string(&journal_path).expect("journal");
    for secret in secrets_of(plan) {
        assert!(
            !journal.contains(&secret),
            "{name}: the journal at step {step} has a secret"
        );
    }
    // The next run, from another terminal, puts everything back first.
    let next = Run::new(&computer, false);
    let engine = next.engine();
    let session = engine.open(app_for(&plan.client_id)).expect("open");
    let recovery = session.recovered().expect("a recovery");
    assert!(!recovery.committed);
    assert_eq!(recovery.revoke_token, Some(plan.revoke_token.clone()));
    assert!(
        recovery.rollback.not_put_back.is_empty(),
        "{name}: {recovery:?}"
    );
    drop(session);
    let calls = computer.calls();
    let expected_dir = command_config_dir(&computer, plan);
    assert!(calls.iter().all(|call| call.1 == expected_dir));
    assert_eq!(
        computer.tree(),
        before,
        "{name}: the recovery left a change"
    );
}

/// What of the setup of `plan` is still in the files of the app: each key
/// it sets and each plugin it installs that does not hold what the person
/// had `before`, and each line that names the deployment, the program, the
/// marketplace, or a value the plan adds to a list or a text. The launch
/// check (the profile files and `.archestra`) aside.
fn marks_left(
    computer: &Computer,
    plan: &Plan,
    before: &BTreeMap<String, Option<Vec<u8>>>,
) -> Vec<String> {
    let host = reqwest::Url::parse(&plan.base_url)
        .expect("the address of the plan")
        .host_str()
        .expect("a host")
        .to_owned();
    let mut marks = vec![host, ".archestra/bin/archestra".to_owned()];
    for step in &plan.steps {
        match &step.action {
            Action::ClaudeCodeMarketplace(marketplace) | Action::CodexMarketplace(marketplace) => {
                marks.push(format!("@{}", marketplace.name))
            }
            Action::JsonListAdd(list) => marks.extend(list.values.iter().cloned()),
            Action::JsonStringLines(lines) => marks.extend(lines.lines.iter().cloned()),
            _ => {}
        }
    }
    let mut hits = Vec::new();
    let file_of = |file: &archestra_desktop::connect::plan::PathRef| {
        use archestra_desktop::connect::Base;
        let home = computer.home();
        let base = match file.base {
            Base::Home | Base::ClaudeConfigHome => home,
            Base::ArchestraDir => home.join(".archestra"),
            Base::ClaudeConfigDir => home.join(".claude"),
            Base::CodexHome => home.join(".codex"),
            Base::ClaudeDesktopDir => home.join("Library/Application Support/Claude-3p"),
            Base::ClaudeDesktopStandardDir => home.join("Library/Application Support/Claude"),
        };
        base.join(&file.rel)
    };
    for step in &plan.steps {
        let (file, at) = match &step.action {
            Action::JsonSet(set) | Action::TomlSet(set) => (&set.file, &set.at),
            Action::JsonSetProgramCommand(set) => (&set.file, &set.at),
            Action::Command(command) => match &command.present {
                Some(present) => (&present.file, &present.at),
                None => continue,
            },
            _ => continue,
        };
        let path = file_of(file);
        let name = path
            .strip_prefix(computer.home())
            .expect("inside")
            .to_string_lossy()
            .replace('\\', "/");
        let now = std::fs::read(&path)
            .ok()
            .and_then(|bytes| parse_at(&path, &bytes, at));
        let had = before
            .get(&name)
            .and_then(Option::as_ref)
            .and_then(|bytes| parse_at(&path, bytes, at));
        if let Some(now) = now.filter(|now| Some(now) != had.as_ref()) {
            hits.push(format!("{name}: {} = {now}", at.join(".")));
        }
    }
    for (path, bytes) in computer.tree() {
        let Some(bytes) = bytes else { continue };
        if path.starts_with(".archestra/")
            || [".bashrc", ".profile", ".zshrc"].contains(&path.as_str())
            || path.ends_with(".ps1")
        {
            continue;
        }
        let text = String::from_utf8_lossy(&bytes);
        for line in text.lines() {
            if marks.iter().any(|mark| line.contains(mark.as_str())) {
                hits.push(format!("{path}: {}", line.trim()));
            }
        }
        if path.contains("/marketplaces/") {
            hits.push(format!("{path}: (marketplace file)"));
        }
    }
    hits
}

/// The config folder that the commands of the plan's app run with: the
/// one of the test computer, when it has one. The ChatGPT app is started
/// by the system and never has the `CODEX_HOME` of the person's shell, so
/// its commands run on Codex's own folder.
fn command_config_dir(computer: &Computer, plan: &Plan) -> Option<String> {
    computer
        .config_dir
        .as_ref()
        .filter(|_| plan.client_id != "chatgpt")
        .map(|dir| dir.display().to_string())
}

/// The value at `at` in a JSON or TOML file.
fn parse_at(path: &Path, bytes: &[u8], at: &[String]) -> Option<Value> {
    if path
        .extension()
        .is_some_and(|extension| extension == "toml")
    {
        return archestra_desktop::connect::toml_text::TomlDoc::parse(bytes)
            .ok()?
            .get(at);
    }
    let value: Value = serde_json::from_slice(bytes).ok()?;
    at.iter()
        .try_fold(&value, |value, key| value.get(key))
        .cloned()
}

/// An earlier setup that no receipt keeps (its receipt is gone): a connect
/// takes it over, and the disconnect leaves nothing of either, in every
/// part of every plan.
#[test]
fn an_earlier_setup_that_no_receipt_keeps_goes_with_the_disconnect() {
    let mut failures = String::new();
    for (name, plan) in plans() {
        let computer = Computer::for_plan(&plan, false);
        let before = computer.tree();
        let run = Run::new(&computer, true);
        run.connect(&plan)
            .unwrap_or_else(|error| panic!("{name}: {error}"));
        std::fs::remove_file(
            computer
                .home()
                .join(format!(".archestra/connections/{}.json", plan.client_id)),
        )
        .expect("receipt");
        run.connect(&plan)
            .unwrap_or_else(|error| panic!("{name}: {error}"));
        run.disconnect(&plan.client_id);
        let hits = marks_left(&computer, &plan, &before);
        if !hits.is_empty() {
            failures.push_str(&format!("===== {name}\n{}\n", hits.join("\n")));
        }
    }
    assert!(failures.is_empty(), "{failures}");
}

/// An earlier setup that no receipt keeps, and a connect with every part
/// the person chooses off: the connect takes out what that setup left of
/// them.
#[test]
fn an_earlier_setup_of_the_parts_that_are_off_goes_with_a_connect() {
    use archestra_desktop::connect::plan::Part;
    let off = vec![Part::Proxy, Part::Tools, Part::Skills, Part::Plugins];
    let mut failures = String::new();
    for (name, plan) in plans() {
        let receipt = format!(".archestra/connections/{}.json", plan.client_id);
        let computer = Computer::for_plan(&plan, false);
        let before = computer.tree();
        let run = Run::new(&computer, true);
        run.connect(&plan)
            .unwrap_or_else(|error| panic!("{name}: {error}"));
        std::fs::remove_file(computer.home().join(&receipt)).expect("receipt");
        let engine = run.engine();
        let mut session = engine.open(app_for(&plan.client_id)).expect("open");
        session
            .connect(
                &plan.without_parts(&off),
                &ConnectRequest {
                    base_url: plan.base_url.clone(),
                    adopted: Vec::new(),
                    off: off.clone(),
                },
            )
            .unwrap_or_else(|error| panic!("{name}: {error}"));
        drop(session);
        let hits = marks_left(&computer, &plan, &before);
        if !hits.is_empty() {
            failures.push_str(&format!("===== {name}\n{}\n", hits.join("\n")));
        }
    }
    assert!(failures.is_empty(), "{failures}");
}
