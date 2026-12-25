//! The transaction against a scratch home folder, with a stand-in for
//! `claude` that changes files the way the real one does (written in Rust
//! here; the integration tests use a Python one).

use std::collections::BTreeMap;
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::{Arc, Mutex};
use std::time::{Duration, Instant, SystemTime};

use serde_json::{Value, json};

use super::*;
use crate::connect::command::CommandOutput;
use crate::connect::files::tests::{REFUSED_MOVES, REPLACE_FAILS};
use crate::connect::json_text::Document;
use crate::connect::progress::Recorder;
use crate::connect::undo::Undo;
use crate::connect::{FileHook, Hooks, Options, Stop, StopAt, Timings};

const BASE_URL: &str = "https://archestra.example";

const CLAUDE_JSON: &str = r#"{
  "numStartups": 3,
  "projects": {
    "/work/app": {
      "mcpServers": {
        "archestra": {
          "type": "http",
          "url": "https://old.example/mcp"
        },
        "other": {
          "type": "stdio"
        }
      },
      "allowedTools": []
    }
  },
  "theme": "dark"
}
"#;

const SETTINGS: &str = r#"{
  "model": "opus",
  "env": {
    "ANTHROPIC_API_KEY": "sk-user",
    "ANTHROPIC_CUSTOM_HEADERS": "X-Archestra-Agent-Id: old\nX-User: 1",
    "OTHER": "1"
  },
  "permissions": {
    "allow": [
      "Bash(ls:*)"
    ]
  }
}
"#;

/// Every file (with its bytes) and folder under `root`, by relative path.
fn tree(root: &Path) -> BTreeMap<String, Option<Vec<u8>>> {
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
    walk(root, root, &mut out);
    out
}

/// A scratch home folder with an installed program and Claude Code's
/// files.
struct Home {
    dir: tempfile::TempDir,
}

impl Home {
    fn new() -> Self {
        let home = Self {
            dir: tempfile::tempdir().expect("home"),
        };
        home.write(".archestra/bin/archestra", "program");
        home.write(".claude.json", CLAUDE_JSON);
        home.write(".claude/settings.json", SETTINGS);
        home.write("notes.txt", "old\n");
        home
    }

    fn path(&self) -> &Path {
        self.dir.path()
    }

    fn file(&self, rel: &str) -> PathBuf {
        rel.split('/')
            .fold(self.path().to_path_buf(), |path, part| path.join(part))
    }

    fn write(&self, rel: &str, text: &str) {
        let path = self.file(rel);
        std::fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        std::fs::write(path, text).expect("write");
    }

    fn read(&self, rel: &str) -> String {
        std::fs::read_to_string(self.file(rel)).expect("read")
    }

    fn json(&self, rel: &str) -> Value {
        serde_json::from_str(&self.read(rel)).expect("json")
    }

    fn tree(&self) -> BTreeMap<String, Option<Vec<u8>>> {
        tree(self.path())
    }

    fn env(&self) -> Environment {
        Environment::new(self.path())
    }

    /// Edits a JSON file as another program would, keeping its text.
    fn edit_json(&self, rel: &str, at: &[&str], value: Option<Value>) {
        let at: Vec<String> = at.iter().map(|key| (*key).to_owned()).collect();
        let document = Document::parse(self.read(rel).as_bytes()).expect("parse");
        let document = match value {
            Some(value) => document.set(&at, &value),
            None => document.remove(&at),
        }
        .expect("edit");
        std::fs::write(self.file(rel), document.text()).expect("write");
    }
}

/// Edits a JSON file of the stand-in `claude`, keeping its text.
fn edit_file(path: &Path, change: impl FnOnce(Document) -> Option<Document>) -> bool {
    let bytes = std::fs::read(path).unwrap_or_default();
    let Ok(document) = Document::parse(&bytes) else {
        return false;
    };
    match change(document) {
        None => false,
        Some(document) if document.is_empty_object() && !path.ends_with("settings.json") => {
            let _ = std::fs::remove_file(path);
            if let Some(parent) = path.parent() {
                let _ = std::fs::remove_dir(parent);
            }
            true
        }
        Some(document) => {
            std::fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
            std::fs::write(path, document.text()).expect("write");
            true
        }
    }
}

fn keys(keys: &[&str]) -> Vec<String> {
    keys.iter().map(|key| (*key).to_owned()).collect()
}

/// A stand-in for `claude` (and `git`): plugins in
/// `plugins/installed_plugins.json`, marketplaces in `settings.json`.
struct FakeClaude {
    config_dir: PathBuf,
    found: Vec<&'static str>,
    calls: Mutex<Vec<Vec<String>>>,
    /// The checks each call makes: no file lock is held.
    lock_seen: AtomicBool,
    /// A call whose arguments contain one of these fails and changes
    /// nothing.
    failing: Mutex<Vec<String>>,
    /// `plugin install` also enables the plugin in `settings.json`, and
    /// `plugin uninstall` takes it out again, as the real one does.
    enables: AtomicBool,
}

impl FakeClaude {
    fn new(home: &Home) -> Self {
        Self::finding(home, vec!["claude", "git"])
    }

    fn finding(home: &Home, found: Vec<&'static str>) -> Self {
        Self {
            config_dir: home.file(".claude"),
            found,
            calls: Mutex::new(Vec::new()),
            lock_seen: AtomicBool::new(false),
            failing: Mutex::new(Vec::new()),
            enables: AtomicBool::new(false),
        }
    }

    /// Makes every call whose arguments contain `text` fail.
    fn fail(&self, text: &str) {
        self.failing.lock().expect("failing").push(text.to_owned());
    }

    fn fail_nothing(&self) {
        self.failing.lock().expect("failing").clear();
    }

    fn calls(&self) -> Vec<String> {
        self.calls
            .lock()
            .expect("calls")
            .iter()
            .map(|call| call.join(" "))
            .collect()
    }

    fn effect(&self, args: &[String]) -> bool {
        let plugins = self
            .config_dir
            .join("plugins")
            .join("installed_plugins.json");
        let settings = self.config_dir.join("settings.json");
        let args: Vec<&str> = args.iter().map(String::as_str).collect();
        let joined = args.join(" ");
        if self
            .failing
            .lock()
            .expect("failing")
            .iter()
            .any(|text| joined.contains(text.as_str()))
        {
            return false;
        }
        let enables = self.enables.load(Ordering::SeqCst);
        match args.as_slice() {
            ["plugin", "install", reference] => {
                if enables {
                    edit_file(&settings, |doc| {
                        doc.set(&keys(&["enabledPlugins", reference]), &json!(true))
                            .ok()
                    });
                }
                edit_file(&plugins, |doc| {
                    doc.set(&keys(&["plugins", reference]), &json!([{"scope": "user"}]))
                        .ok()
                })
            }
            ["plugin", "uninstall", reference] => {
                if enables {
                    edit_file(&settings, |doc| {
                        doc.remove(&keys(&["enabledPlugins", reference])).ok()
                    });
                }
                edit_file(&plugins, |doc| {
                    doc.get(&keys(&["plugins", reference]))?;
                    let doc = doc.remove(&keys(&["plugins", reference])).ok()?;
                    if doc.get(&keys(&["plugins"])) == Some(&json!({})) {
                        return doc.remove(&keys(&["plugins"])).ok();
                    }
                    Some(doc)
                })
            }
            ["plugin", "marketplace", "add", "--scope", "user", url] => {
                let name = url
                    .rsplit('/')
                    .next()
                    .unwrap_or_default()
                    .trim_end_matches(".git");
                edit_file(&settings, |doc| {
                    doc.set(
                        &keys(&["extraKnownMarketplaces", name, "source"]),
                        &json!({"source": "git", "url": url}),
                    )
                    .ok()
                })
            }
            ["plugin", "marketplace", "remove", "--scope", "user", name] => {
                if enables {
                    // The real one uninstalls the marketplace's plugins too.
                    let suffix = format!("@{name}");
                    let of_marketplace = |doc: &Document, parent: &str| -> Vec<String> {
                        doc.get(&keys(&[parent]))
                            .and_then(Value::as_object)
                            .into_iter()
                            .flat_map(|plugins| plugins.keys())
                            .filter(|reference| reference.ends_with(&suffix))
                            .cloned()
                            .collect()
                    };
                    for (file, parent) in [(&settings, "enabledPlugins"), (&plugins, "plugins")] {
                        edit_file(file, |doc| {
                            let mut doc = doc.clone();
                            for reference in of_marketplace(&doc, parent) {
                                doc = doc.remove(&keys(&[parent, &reference])).ok()?;
                            }
                            Some(doc)
                        });
                    }
                }
                edit_file(&settings, |doc| {
                    let doc = doc.remove(&keys(&["extraKnownMarketplaces", name])).ok()?;
                    if doc.get(&keys(&["extraKnownMarketplaces"])) == Some(&json!({})) {
                        return doc.remove(&keys(&["extraKnownMarketplaces"])).ok();
                    }
                    Some(doc)
                })
            }
            _ => true,
        }
    }
}

impl CommandRunner for FakeClaude {
    fn find(&self, name: &str, _env: &CommandEnv) -> Option<PathBuf> {
        self.found.contains(&name).then(|| PathBuf::from(name))
    }

    fn run(&self, program: &Path, args: &[String], _env: &CommandEnv) -> io::Result<CommandOutput> {
        let mut call = vec![program.to_string_lossy().into_owned()];
        call.extend(args.iter().cloned());
        self.calls.lock().expect("calls").push(call);
        let lock = |path: PathBuf| {
            path.with_file_name(format!(
                "{}.lock",
                path.file_name().unwrap_or_default().to_string_lossy()
            ))
        };
        if lock(self.config_dir.join("settings.json")).exists()
            || lock(self.config_dir.parent().expect("home").join(".claude.json")).exists()
        {
            self.lock_seen.store(true, Ordering::SeqCst);
        }
        let success = self.effect(args);
        Ok(CommandOutput {
            success,
            code: Some(if success { 0 } else { 1 }),
            output: format!("ran {}\n", args.join(" ")),
        })
    }
}

fn timings() -> Timings {
    Timings {
        edit_lock_wait: Duration::from_secs(5),
        edit_lock_stale: Duration::from_secs(20),
        app_lock_wait: Duration::from_millis(200),
        app_lock_stale: Duration::from_secs(60),
        app_lock_refresh: Duration::from_millis(50),
        session_leave_wait: Duration::from_millis(400),
        ..Timings::default()
    }
}

fn app() -> AppSpec {
    AppSpec {
        client_id: "claude-code".to_owned(),
        command: "claude".to_owned(),
    }
}

fn plan_with(setup: &str, steps: Value) -> Plan {
    Plan::from_value(json!({
        "format": 1, "clientId": "claude-code", "setupId": setup, "revision": 1,
        "baseUrl": BASE_URL, "deploymentId": "d1", "needsGit": false,
        "steps": steps,
        "ending": {"parts": [], "signIn": null, "launch": ["claude"], "notes": []},
        "revokeToken": format!("revoke-{setup}")
    }))
    .expect("plan")
}

fn plan(steps: Value) -> Plan {
    plan_with("s1", steps)
}

fn request() -> ConnectRequest {
    ConnectRequest {
        base_url: BASE_URL.to_owned(),
        adopted: Vec::new(),
        off: Vec::new(),
    }
}

struct Run<'a> {
    env: Environment,
    runner: &'a dyn CommandRunner,
    progress: Recorder,
    hooks: Hooks,
}

impl<'a> Run<'a> {
    fn new(home: &Home, runner: &'a dyn CommandRunner) -> Self {
        Self {
            env: home.env(),
            runner,
            progress: Recorder::default(),
            hooks: Hooks::default(),
        }
    }

    fn engine(&self) -> Engine<'_> {
        Engine {
            env: &self.env,
            runner: self.runner,
            progress: &self.progress,
            options: Options {
                timings: timings(),
                hooks: self.hooks.clone(),
                ..Options::default()
            },
        }
    }

    fn connect(&self, plan: &Plan) -> Result<ConnectOutcome, ConnectError> {
        let engine = self.engine();
        let mut session = engine.open(app()).expect("open");
        session.connect(plan, &request())
    }

    fn disconnect(&self) -> Result<DisconnectOutcome, DisconnectError> {
        let engine = self.engine();
        let mut session = engine.open(app()).expect("open");
        session.disconnect(None)
    }
}

fn file(base: &str, rel: &str) -> Value {
    json!({"base": base, "rel": rel})
}

fn settings_file() -> Value {
    file("claudeConfigDir", "settings.json")
}

fn claude_json() -> Value {
    file("claudeConfigHome", ".claude.json")
}

fn install(id: &str, reference: &str) -> Value {
    json!({"id": id, "type": "command", "part": "plugins",
        "argv": ["claude", "plugin", "install", reference],
        "onFailure": {"warn": format!("Could not install {reference}.")},
        "undo": {"argv": ["claude", "plugin", "uninstall", reference],
                 "cleanup": [{"type": "jsonRemove", "file": settings_file(), "at": ["enabledPlugins", reference]}]},
        "present": {"file": file("claudeConfigDir", "plugins/installed_plugins.json"), "at": ["plugins", reference]}})
}

fn marketplace() -> Value {
    json!({"id": "marketplace", "type": "claudeCodeMarketplace", "part": "skills", "name": "org-skills",
        "cloneUrl": "https://user:s3cret@archestra.example/skills/abc/org-skills.git", "autoUpdate": true})
}

/// One step of each type, each with the home folder it changes.
fn one_step_each() -> Vec<(&'static str, Value, bool)> {
    // (name, step, a disconnect gives the exact tree back too)
    vec![
        (
            "fileWrite in new folders",
            json!({"id": "w", "type": "fileWrite", "path": file("archestraDir", "startup/claude-code/check.json"), "content": "{}\n", "mode": "executable"}),
            true,
        ),
        (
            "fileWrite over a file",
            json!({"id": "w", "type": "fileWrite", "path": file("home", "notes.txt"), "content": "new\n", "mode": "readable"}),
            true,
        ),
        (
            "jsonSet in a new file",
            json!({"id": "s", "type": "jsonSet", "file": file("claudeConfigDir", "new/deeper.json"), "at": ["a", "b"], "value": {"z": 1, "y": [true]}}),
            true,
        ),
        (
            "jsonSet of a new key",
            json!({"id": "s", "type": "jsonSet", "file": claude_json(), "at": ["mcpServers", "archestra"], "value": {"type": "http", "url": "https://archestra.example/mcp"}}),
            true,
        ),
        (
            "jsonSet that replaces",
            json!({"id": "s", "type": "jsonSet", "file": settings_file(), "at": ["model"], "value": "sonnet"}),
            true,
        ),
        (
            "jsonSet if absent",
            json!({"id": "s", "type": "jsonSet", "file": settings_file(), "at": ["model"], "value": "sonnet", "ifAbsent": true}),
            true,
        ),
        (
            "jsonRemove",
            json!({"id": "r", "type": "jsonRemove", "file": settings_file(), "at": ["env", "ANTHROPIC_API_KEY"], "when": {"stringStartsWith": ["sk-"]}}),
            true,
        ),
        (
            "jsonRemove of an owned key",
            json!({"id": "r", "type": "jsonRemove", "file": settings_file(), "at": ["env", "ANTHROPIC_API_KEY"], "owned": true}),
            false,
        ),
        (
            "jsonRemove with anyKey",
            json!({"id": "r", "type": "jsonRemove", "file": claude_json(), "at": ["projects", {"anyKey": true}, "mcpServers", "archestra"]}),
            true,
        ),
        (
            "jsonListAdd",
            json!({"id": "l", "type": "jsonListAdd", "file": settings_file(), "at": ["permissions", "allow"], "values": ["a", "Bash(ls:*)", "b"]}),
            true,
        ),
        (
            "jsonListAdd of a new list",
            json!({"id": "l", "type": "jsonListAdd", "file": settings_file(), "at": ["sandbox", "network", "allow"], "values": ["x"]}),
            true,
        ),
        (
            "jsonStringLines that drops a line",
            json!({"id": "h", "type": "jsonStringLines", "file": settings_file(), "at": ["env", "ANTHROPIC_CUSTOM_HEADERS"], "dropNames": ["X-Archestra-Agent-Id"], "lines": ["X-Archestra-Agent-Id: claude-code"]}),
            false,
        ),
        (
            "jsonStringLines of a new key",
            json!({"id": "h", "type": "jsonStringLines", "file": settings_file(), "at": ["env", "NEW_HEADERS"], "dropNames": [], "lines": ["A: 1", "B: 2"]}),
            true,
        ),
        ("command", install("install", "p@m"), true),
        ("claudeCodeMarketplace", marketplace(), true),
        (
            "note",
            json!({"id": "n", "type": "note", "level": "info", "text": "Hello"}),
            true,
        ),
        ("profileBlock in new files", profile_block("fn\n"), true),
    ]
}

#[test]
fn every_step_type_is_undone_exactly() {
    for (name, step, disconnect_exact) in one_step_each() {
        // A rollback after the step.
        let home = Home::new();
        let before = home.tree();
        let claude = FakeClaude::new(&home);
        let mut run = Run::new(&home, &claude);
        run.hooks.fault = Some(Stop {
            step: 0,
            at: StopAt::AfterChange,
        });
        let error = run.connect(&plan(json!([step.clone()]))).expect_err(name);
        assert!(
            matches!(error, ConnectError::Failed { .. }),
            "{name}: {error}"
        );
        assert_eq!(home.tree(), before, "{name}: rollback");

        // A connect, then a disconnect.
        let run = Run::new(&home, &claude);
        run.connect(&plan(json!([step])))
            .unwrap_or_else(|error| panic!("{name}: {error}"));
        if name != "note" && name != "jsonSet if absent" {
            assert_ne!(home.tree(), before, "{name}: connect changed nothing");
        }
        let outcome = run
            .disconnect()
            .unwrap_or_else(|error| panic!("{name}: {error}"));
        assert!(
            outcome.left_alone.is_empty(),
            "{name}: {:?}",
            outcome.left_alone
        );
        if disconnect_exact {
            assert_eq!(home.tree(), before, "{name}: disconnect");
        }
    }
}

/// A disconnect takes the LLM proxy out of Claude Code's settings. An open
/// session keeps a variable that the file loses, so the file has the
/// address of the proxy as the empty text for a moment, which the session
/// reads as "not set", and then the file is as before the setup, to the
/// byte. A setup that replaces the address (another Archestra) writes it
/// once, with no empty text between.
#[test]
fn a_disconnect_makes_open_sessions_leave_the_llm_proxy() {
    let proxy = |url: &str| {
        plan(json!([{
            "id": "proxy", "part": "proxy", "type": "jsonSet", "file": settings_file(),
            "at": ["env", "ANTHROPIC_BASE_URL"], "value": url
        }]))
    };
    let home = Home::new();
    let before = home.tree();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    run.connect(&proxy("https://a.example/v1/anthropic"))
        .expect("connect");
    let address =
        |home: &Home| home.json(".claude/settings.json")["env"]["ANTHROPIC_BASE_URL"].clone();
    assert_eq!(address(&home), "https://a.example/v1/anthropic");

    // Another Archestra: the open sessions take the new address as it is.
    let seen = std::sync::Mutex::new(Vec::new());
    let watch = |until: &std::sync::atomic::AtomicBool| {
        let sample = || {
            if let Ok(bytes) = std::fs::read(home.file(".claude/settings.json"))
                && let Ok(value) = serde_json::from_slice::<Value>(&bytes)
            {
                let now = value["env"]["ANTHROPIC_BASE_URL"].clone();
                let mut seen = seen.lock().expect("seen");
                if seen.last() != Some(&now) {
                    seen.push(now);
                }
            }
        };
        while !until.load(std::sync::atomic::Ordering::Relaxed) {
            sample();
            std::thread::sleep(Duration::from_millis(5));
        }
        // The last write can land between two polls: read the settled file once more.
        sample();
    };
    let done = std::sync::atomic::AtomicBool::new(false);
    std::thread::scope(|scope| {
        scope.spawn(|| watch(&done));
        run.connect(&proxy("https://b.example/v1/anthropic"))
            .expect("the other Archestra");
        done.store(true, std::sync::atomic::Ordering::Relaxed);
    });
    assert!(
        !seen.lock().expect("seen").contains(&json!("")),
        "a replaced address is never the empty text: {seen:?}"
    );
    assert_eq!(address(&home), "https://b.example/v1/anthropic");

    // The disconnect: the empty text for the open sessions, then nothing.
    seen.lock().expect("seen").clear();
    let done = std::sync::atomic::AtomicBool::new(false);
    std::thread::scope(|scope| {
        scope.spawn(|| watch(&done));
        let outcome = run.disconnect().expect("disconnect");
        assert!(outcome.left_alone.is_empty(), "{:?}", outcome.left_alone);
        done.store(true, std::sync::atomic::Ordering::Relaxed);
    });
    let seen = seen.into_inner().expect("seen");
    assert!(seen.contains(&json!("")), "{seen:?}");
    assert_eq!(seen.last(), Some(&Value::Null), "{seen:?}");
    assert_eq!(home.tree(), before, "the files are the person's again");
}

#[test]
fn what_a_disconnect_does_not_put_back() {
    // An owned removal stays removed; a dropped header line stays dropped.
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    run.connect(&plan(json!([
        {"id": "r", "type": "jsonRemove", "file": settings_file(), "at": ["env", "ANTHROPIC_API_KEY"], "owned": true},
        {"id": "h", "type": "jsonStringLines", "file": settings_file(), "at": ["env", "ANTHROPIC_CUSTOM_HEADERS"], "dropNames": ["x-archestra-agent-id"], "lines": ["X-Archestra-Agent-Id: claude-code"]}
    ])))
    .expect("connect");
    assert_eq!(
        home.json(".claude/settings.json")["env"]["ANTHROPIC_CUSTOM_HEADERS"],
        "X-User: 1\nX-Archestra-Agent-Id: claude-code"
    );
    run.disconnect().expect("disconnect");
    let settings = home.json(".claude/settings.json");
    assert_eq!(settings["env"].get("ANTHROPIC_API_KEY"), None);
    assert_eq!(settings["env"]["ANTHROPIC_CUSTOM_HEADERS"], "X-User: 1");
}

/// Codex writes its "Always allow" of a tool into the table of the MCP
/// server that the setup wrote (`tools`). That is the app's, not the
/// person's: a connect again keeps it, and a disconnect takes it away with
/// the table. An address that the person changed is theirs, and stays.
#[test]
fn what_the_app_writes_at_its_app_keys_goes_with_the_setup() {
    let home = Home::new();
    home.write(".codex/config.toml", "model = \"gpt-5\"\n");
    let before = home.tree();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    let gateway = plan(json!([{
        "id": "mcp",
        "type": "tomlSet",
        "file": file("codexHome", "config.toml"),
        "at": ["mcp_servers", "archestra"],
        "value": {
            "url": "https://archestra.example/mcp",
            "tools": {"archestra__yell": {"approval_mode": "approve"}}
        },
        "appKeys": [["tools"]]
    }]));
    let always_allow = |home: &Home| {
        let config = home.read(".codex/config.toml");
        home.write(
            ".codex/config.toml",
            &format!(
                "{config}\n[mcp_servers.archestra.tools.archestra__run_tool]\napproval_mode = \"approve\"\n"
            ),
        );
    };

    run.connect(&gateway).expect("connect");
    always_allow(&home);
    run.connect(&gateway).expect("connect again");
    let config = home.read(".codex/config.toml");
    assert!(config.contains("archestra__run_tool"), "{config}");
    assert!(config.contains("archestra__yell"), "{config}");
    // A later plan approves other helpers: the connect writes them, takes
    // out the one it no longer has, and keeps the person's own.
    let later = plan(json!([{
        "id": "mcp",
        "type": "tomlSet",
        "file": file("codexHome", "config.toml"),
        "at": ["mcp_servers", "archestra"],
        "value": {
            "url": "https://archestra.example/mcp",
            "tools": {"archestra__new": {"approval_mode": "approve"}}
        },
        "appKeys": [["tools"]]
    }]));
    run.connect(&later).expect("connect with other helpers");
    let config = home.read(".codex/config.toml");
    assert!(config.contains("archestra__new"), "{config}");
    assert!(!config.contains("archestra__yell"), "{config}");
    assert!(config.contains("archestra__run_tool"), "{config}");
    let outcome = run.disconnect().expect("disconnect");
    assert!(outcome.left_alone.is_empty(), "{:?}", outcome.left_alone);
    assert_eq!(home.tree(), before, "disconnect");

    run.connect(&gateway).expect("connect");
    always_allow(&home);
    let config = home.read(".codex/config.toml");
    home.write(
        ".codex/config.toml",
        &config.replace("https://archestra.example/mcp", "https://mine.example/mcp"),
    );
    let outcome = run.disconnect().expect("disconnect");
    assert_eq!(outcome.left_alone.len(), 1, "{:?}", outcome.left_alone);
    assert!(
        home.read(".codex/config.toml")
            .contains("https://mine.example/mcp")
    );
}

/// A plan with one step of each kind that changes files, in a realistic
/// order.
fn full_plan() -> Plan {
    plan(json!([
        {"id": "stale", "type": "jsonRemove", "part": "tools", "file": claude_json(), "at": ["projects", {"anyKey": true}, "mcpServers", "archestra"], "owned": true},
        {"id": "mcp", "type": "jsonSet", "part": "tools", "say": "Adding tools", "file": claude_json(), "at": ["mcpServers", "archestra"], "value": {"type": "http", "url": "https://archestra.example/mcp"}},
        {"id": "allow", "type": "jsonListAdd", "part": "tools", "file": settings_file(), "at": ["permissions", "allow"], "values": ["mcp__archestra__run_tool"]},
        {"id": "key", "type": "jsonRemove", "part": "proxy", "file": settings_file(), "at": ["env", "ANTHROPIC_API_KEY"]},
        {"id": "base-url", "type": "jsonSet", "part": "proxy", "file": settings_file(), "at": ["env", "ANTHROPIC_BASE_URL"], "value": "https://archestra.example/v1/anthropic"},
        {"id": "headers", "type": "jsonStringLines", "part": "proxy", "file": settings_file(), "at": ["env", "ANTHROPIC_CUSTOM_HEADERS"], "dropNames": ["x-archestra-agent-id"], "lines": ["X-Archestra-Agent-Id: claude-code"]},
        marketplace(),
        install("install", "org-skills@org-skills"),
        {"id": "check", "type": "fileWrite", "part": "launch", "path": file("archestraDir", "startup/claude-code.json"), "content": "{\"v\": 1}\n"},
        profile_block("claude() { command claude \"$@\"; }\n")
    ]))
}

/// A part turned off on this computer leaves the plan with its steps; with
/// the tools goes the sign-in to the MCP gateway.
#[test]
fn a_plan_without_parts_has_none_of_their_steps() {
    let full = full_plan();
    assert!(full.shown_parts().contains(&Part::Proxy));
    assert_eq!(full.without_parts(&[]), full);

    let no_proxy = full.without_parts(&[Part::Proxy]);
    assert!(!no_proxy.shown_parts().contains(&Part::Proxy));
    assert!(
        no_proxy
            .steps
            .iter()
            .all(|step| step.part != Some(Part::Proxy))
    );
    assert_eq!(
        no_proxy.steps.len(),
        full.steps
            .iter()
            .filter(|step| step.part != Some(Part::Proxy))
            .count()
    );
    assert_eq!(no_proxy.ending.sign_in, full.ending.sign_in);

    let no_tools = full.without_parts(&[Part::Tools, Part::Launch]);
    assert_eq!(
        no_tools.shown_parts(),
        full.shown_parts()
            .into_iter()
            .filter(|part| !matches!(part, Part::Tools | Part::Launch))
            .collect::<Vec<_>>()
    );
    assert_eq!(no_tools.ending.sign_in, None);
}

#[test]
fn a_fault_at_each_step_rolls_back_to_the_exact_tree() {
    let steps = full_plan().steps.len();
    for step in 0..steps {
        for at in [StopAt::BeforeChange, StopAt::AfterChange] {
            let home = Home::new();
            let before = home.tree();
            let claude = FakeClaude::new(&home);
            let mut run = Run::new(&home, &claude);
            run.hooks.fault = Some(Stop { step, at });
            let error = run.connect(&full_plan()).expect_err("fault");
            match &error {
                ConnectError::Failed {
                    rollback,
                    revoke_token,
                    ..
                } => {
                    assert!(rollback.not_put_back.is_empty(), "{step}: {rollback:?}");
                    assert_eq!(revoke_token, "revoke-s1");
                }
                other => panic!("step {step}: {other}"),
            }
            assert_eq!(home.tree(), before, "fault at step {step} {at:?}");
        }
    }
}

#[test]
fn a_crash_and_the_recovery_give_the_exact_tree() {
    let steps = full_plan().steps.len();
    for step in 0..steps {
        for at in [StopAt::BeforeChange, StopAt::AfterChange] {
            let home = Home::new();
            let before = home.tree();
            let claude = FakeClaude::new(&home);
            let mut run = Run::new(&home, &claude);
            run.hooks.crash = Some(Stop { step, at });
            let error = run.connect(&full_plan()).expect_err("crash");
            assert!(matches!(error, ConnectError::Stopped), "{error}");
            let journal = journal::journal_path(home.path(), "claude-code");
            // A step that changes nothing never reaches "before change".
            if at == StopAt::AfterChange || journal.exists() {
                assert!(journal.exists(), "step {step} {at:?}: no journal");
                let run = Run::new(&home, &claude);
                let engine = run.engine();
                let session = engine.open(app()).expect("open");
                let recovery = session.recovered().expect("recovered");
                assert_eq!(recovery.revoke_token.as_deref(), Some("revoke-s1"));
                assert!(!recovery.committed);
                assert!(recovery.rollback.not_put_back.is_empty());
                drop(session);
            }
            assert_eq!(home.tree(), before, "crash at step {step} {at:?}");
        }
    }
}

#[test]
fn a_crash_after_the_receipt_counts_as_committed() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    let outcome = run.connect(&full_plan()).expect("connect");
    // The journal of the run, as if the process died before removing it.
    let journal = Journal {
        format: 1,
        client_id: "claude-code".to_owned(),
        mode: JournalMode::Connect,
        state: JournalState::Applying,
        started_at: now(),
        base_url: BASE_URL.to_owned(),
        setup_id: Some("s1".to_owned()),
        revoke_token: Some("revoke-s1".to_owned()),
        paths: outcome.receipt.paths.clone(),
        commit: Some(files::bytes_hash(
            &std::fs::read(receipt::receipt_path(home.path(), "claude-code")).expect("receipt"),
        )),
        entries: Vec::new(),
    };
    journal.save(home.path()).expect("journal");
    let after = home.tree();
    let engine = run.engine();
    let session = engine.open(app()).expect("open");
    assert!(session.recovered().expect("recovered").committed);
    drop(session);
    let mut expected = after;
    expected.remove(".archestra/connect/journal/claude-code.json");
    expected.remove(".archestra/connect/journal/");
    expected.remove(".archestra/connect/");
    assert_eq!(home.tree(), expected);
}

/// A shell that reads its commands from its input: it runs until the input
/// closes.
fn waiting_process() -> std::process::Child {
    let shell = if cfg!(windows) { "cmd" } else { "sh" };
    std::process::Command::new(shell)
        .stdin(std::process::Stdio::piped())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()
        .expect(shell)
}

#[test]
fn the_recovery_removes_temporary_files_that_a_dead_run_left() {
    let home = Home::new();
    let before = home.tree();
    let claude = FakeClaude::new(&home);
    let mut run = Run::new(&home, &claude);
    run.hooks.crash = Some(Stop {
        step: 0,
        at: StopAt::AfterChange,
    });
    let error = run
        .connect(&plan(json!([
            {"id": "x", "type": "jsonSet", "file": settings_file(), "at": ["env", "X"], "value": "1"}
        ])))
        .expect_err("crash");
    assert!(matches!(error, ConnectError::Stopped), "{error}");
    // A process that is gone, one that still runs, and this one.
    let mut gone = waiting_process();
    drop(gone.stdin.take());
    gone.wait().expect("wait");
    let mut waiting = waiting_process();
    let running = waiting.id();
    let name = |pid: u32| format!(".claude/settings.json.{pid}.0.archestra-tmp");
    home.write(&name(gone.id()), "{}");
    home.write(
        &format!(
            ".archestra/connect/journal/claude-code.json.{}.3.archestra-tmp",
            gone.id()
        ),
        "{}",
    );
    home.write(&name(running), "{}");
    home.write(&name(std::process::id()), "{}");
    // A name of another program stays as it is.
    home.write(".claude/settings.json.archestra-tmp", "{}");

    run.hooks.crash = None;
    let engine = run.engine();
    let session = engine.open(app()).expect("open");
    assert!(!session.recovered().expect("recovered").committed);
    drop(session);
    drop(waiting.stdin.take());
    waiting.wait().expect("wait");

    let mut expected = before;
    for rel in [
        name(running),
        name(std::process::id()),
        ".claude/settings.json.archestra-tmp".to_owned(),
    ] {
        expected.insert(rel.clone(), Some(b"{}".to_vec()));
    }
    assert_eq!(home.tree(), expected);
}

/// On Windows a replace moves the file away before it puts the new one in
/// its place. A run that died between the two left no file at the name: the
/// recovery puts it back, and only then undoes the run. An old copy whose
/// replace was done stays where it is: the person deleted the file since.
/// For a link (dotfiles), all of it is beside the file that the link names.
#[test]
fn the_recovery_puts_back_a_file_that_a_dead_replace_moved_away() {
    for (died_in_the_replace, linked) in [(true, false), (true, true), (false, false)] {
        if linked && cfg!(windows) {
            continue;
        }
        let home = Home::new();
        let settings = if linked {
            "dotfiles/claude.json"
        } else {
            ".claude/settings.json"
        };
        #[cfg(unix)]
        if linked {
            home.write(settings, SETTINGS);
            let link = home.file(".claude/settings.json");
            std::fs::remove_file(&link).expect("remove");
            std::os::unix::fs::symlink("../dotfiles/claude.json", link).expect("link");
        }
        let mut expected = home.tree();
        let claude = FakeClaude::new(&home);
        let mut run = Run::new(&home, &claude);
        run.hooks.crash = Some(Stop {
            step: 0,
            at: StopAt::BeforeChange,
        });
        let error = run
            .connect(&plan(json!([
                {"id": "x", "type": "jsonSet", "file": settings_file(), "at": ["env", "X"], "value": "1"}
            ])))
            .expect_err("crash");
        assert!(matches!(error, ConnectError::Stopped), "{error}");
        let mut gone = waiting_process();
        drop(gone.stdin.take());
        gone.wait().expect("wait");
        let temporary = format!("{settings}.{}.0.archestra-tmp", gone.id());
        let aside = format!("{temporary}.old");
        std::fs::rename(home.file(settings), home.file(&aside)).expect("move");
        if died_in_the_replace {
            home.write(&temporary, r#"{"env":{"X":"1"}}"#);
        } else {
            let old = expected.remove(settings).expect("settings");
            expected.insert(aside, old);
        }

        run.hooks.crash = None;
        let engine = run.engine();
        let session = engine.open(app()).expect("open");
        let recovered = session.recovered().expect("recovered");
        assert!(recovered.rollback.is_complete(), "{:?}", recovered.rollback);
        drop(session);
        assert_eq!(
            home.tree(),
            expected,
            "in the replace: {died_in_the_replace}, a link: {linked}"
        );
    }
}

#[test]
fn connect_twice_changes_nothing_and_disconnect_twice_finds_nothing() {
    let home = Home::new();
    let before = home.tree();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    let first = run.connect(&full_plan()).expect("connect");
    let after = home.tree();
    let second = run.connect(&full_plan()).expect("again");
    let mut receipt = second.receipt.clone();
    receipt.connected_at.clone_from(&first.receipt.connected_at);
    assert_eq!(receipt, first.receipt);
    let mut now = home.tree();
    let receipt_file = ".archestra/connections/claude-code.json".to_owned();
    now.insert(receipt_file.clone(), after[&receipt_file].clone());
    assert_eq!(now, after);
    // The org-skills marketplace was matching the second time.
    assert!(run.progress.text().contains("already registered"));

    run.disconnect().expect("disconnect");
    assert_eq!(home.tree(), after_full_disconnect(before));
    assert!(matches!(
        run.disconnect(),
        Err(DisconnectError::NotConnected { .. })
    ));
}

/// The tree a disconnect of [`full_plan`] gives: the owned removal of the
/// stale per-project gateway and the dropped header line stay.
fn after_full_disconnect(
    mut before: BTreeMap<String, Option<Vec<u8>>>,
) -> BTreeMap<String, Option<Vec<u8>>> {
    let claude_json = Document::parse(CLAUDE_JSON.as_bytes())
        .expect("parse")
        .remove(&keys(&["projects", "/work/app", "mcpServers", "archestra"]))
        .expect("remove");
    let settings = Document::parse(SETTINGS.as_bytes())
        .expect("parse")
        .set(
            &keys(&["env", "ANTHROPIC_CUSTOM_HEADERS"]),
            &json!("X-User: 1"),
        )
        .expect("set");
    before.insert(
        ".claude.json".to_owned(),
        Some(claude_json.text().as_bytes().to_vec()),
    );
    before.insert(
        ".claude/settings.json".to_owned(),
        Some(settings.text().as_bytes().to_vec()),
    );
    before
}

#[test]
fn the_receipt_and_journal_hold_no_secret_of_the_marketplace() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    let mut run = Run::new(&home, &claude);
    run.hooks.crash = Some(Stop {
        step: 8,
        at: StopAt::AfterChange,
    });
    run.connect(&full_plan()).expect_err("crash");
    let journal = std::fs::read_to_string(journal::journal_path(home.path(), "claude-code"))
        .expect("journal");
    assert!(!journal.contains("s3cret"), "{journal}");
    assert!(!run.progress.text().contains("s3cret"));
    let run = Run::new(&home, &claude);
    drop(run.engine().open(app()).expect("recover"));
    run.connect(&full_plan()).expect("connect");
    let receipt = std::fs::read_to_string(receipt::receipt_path(home.path(), "claude-code"))
        .expect("receipt");
    assert!(!receipt.contains("s3cret"), "{receipt}");
    assert!(receipt.contains("\"part\": \"proxy\""));
}

#[test]
fn another_writer_of_another_key_keeps_its_change() {
    let steps = json!([
        {"id": "a", "type": "jsonSet", "file": settings_file(), "at": ["env", "A"], "value": "1"},
        {"id": "b", "type": "jsonSet", "file": settings_file(), "at": ["env", "B"], "value": "2"}
    ]);
    for fault in [false, true] {
        let home = Home::new();
        let claude = FakeClaude::new(&home);
        let mut run = Run::new(&home, &claude);
        let writer_home = home.path().to_path_buf();
        run.hooks.after_step = Some(Arc::new(move |step| {
            if step == 0 {
                let path = writer_home.join(".claude").join("settings.json");
                let text = std::fs::read_to_string(&path).expect("read");
                let document = Document::parse(text.as_bytes())
                    .expect("parse")
                    .set(&keys(&["model"]), &json!("haiku"))
                    .expect("set");
                std::fs::write(&path, document.text()).expect("write");
            }
        }));
        if fault {
            run.hooks.fault = Some(Stop {
                step: 1,
                at: StopAt::AfterChange,
            });
            run.connect(&plan(steps.clone())).expect_err("fault");
            let expected = Document::parse(SETTINGS.as_bytes())
                .expect("parse")
                .set(&keys(&["model"]), &json!("haiku"))
                .expect("set");
            assert_eq!(home.read(".claude/settings.json"), expected.text());
        } else {
            run.connect(&plan(steps.clone())).expect("connect");
            let settings = home.json(".claude/settings.json");
            assert_eq!(settings["model"], "haiku");
            assert_eq!(settings["env"]["A"], "1");
            assert_eq!(settings["env"]["B"], "2");
        }
    }
}

#[test]
fn a_writer_that_replaces_the_file_before_the_rename_is_seen() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    let mut run = Run::new(&home, &claude);
    let once = Arc::new(AtomicBool::new(false));
    run.hooks.before_rename = Some(Arc::new(move |path: &Path| {
        if path.ends_with("settings.json") && !once.swap(true, Ordering::SeqCst) {
            let text = std::fs::read_to_string(path).expect("read");
            let document = Document::parse(text.as_bytes())
                .expect("parse")
                .set(&keys(&["theme"]), &json!("light"))
                .expect("set");
            // Claude Code saves by replacing the file.
            let temporary = path.with_extension("other");
            std::fs::write(&temporary, document.text()).expect("write");
            std::fs::rename(&temporary, path).expect("rename");
        }
    }));
    run.connect(&plan(json!([
        {"id": "a", "type": "jsonSet", "file": settings_file(), "at": ["env", "A"], "value": "1"}
    ])))
    .expect("connect");
    let settings = home.json(".claude/settings.json");
    assert_eq!(settings["theme"], "light");
    assert_eq!(settings["env"]["A"], "1");
}

/// A person who deletes `settings.json` once, after the check of an edit
/// and right before its rename.
fn deletes_the_settings_after_the_check() -> Option<FileHook> {
    let once = AtomicBool::new(false);
    Some(Arc::new(move |path: &Path| {
        if path.ends_with("settings.json") && !once.swap(true, Ordering::SeqCst) {
            std::fs::remove_file(path).expect("the person deletes it");
        }
    }))
}

/// What the person deleted does not come back. The setup needs the file, so
/// a connect makes a new one with the setup's own key alone, and the
/// journal and the receipt say that it made it: a rollback and a disconnect
/// take it away again.
#[test]
fn a_file_deleted_right_before_a_connects_rename_does_not_come_back() {
    for fault in [false, true] {
        let home = Home::new();
        let mut after = home.tree();
        after.remove(".claude/settings.json");
        let claude = FakeClaude::new(&home);
        let mut run = Run::new(&home, &claude);
        run.hooks.after_check = deletes_the_settings_after_the_check();
        run.hooks.fault = fault.then_some(Stop {
            step: 0,
            at: StopAt::AfterChange,
        });
        let connected = run.connect(&plan(json!([
            {"id": "a", "type": "jsonSet", "file": settings_file(), "at": ["env", "A"], "value": "1"}
        ])));
        if fault {
            let error = connected.expect_err("fault");
            let ConnectError::Failed { rollback, .. } = error else {
                panic!("{error}");
            };
            assert!(rollback.is_complete(), "{rollback:?}");
        } else {
            connected.expect("connect");
            assert_eq!(
                home.json(".claude/settings.json"),
                json!({"env": {"A": "1"}})
            );
            let outcome = run.disconnect().expect("disconnect");
            assert!(outcome.left_alone.is_empty(), "{:?}", outcome.left_alone);
        }
        assert_eq!(home.tree(), after, "fault: {fault}");
    }
}

/// The same in a disconnect, which needs no file: it stays deleted.
#[test]
fn a_file_deleted_right_before_a_disconnects_rename_stays_deleted() {
    let home = Home::new();
    let mut after = home.tree();
    after.remove(".claude/settings.json");
    let claude = FakeClaude::new(&home);
    let mut run = Run::new(&home, &claude);
    run.connect(&plan(json!([
        {"id": "a", "type": "jsonSet", "file": settings_file(), "at": ["env", "A"], "value": "1"},
        {"id": "l", "type": "jsonListAdd", "file": settings_file(), "at": ["permissions", "allow"], "values": ["x"]}
    ])))
    .expect("connect");
    run.hooks.after_check = deletes_the_settings_after_the_check();
    let outcome = run.disconnect().expect("disconnect");
    assert!(outcome.left_alone.is_empty(), "{:?}", outcome.left_alone);
    assert!(outcome.receipt.is_none());
    assert_eq!(home.tree(), after);
}

/// A disconnect that has one of the person's own values to give back. What
/// the setup had taken out goes into a new file, alone. What the setup had
/// written over is gone with the file: it is listed, and no file is made.
#[test]
fn a_disconnect_gives_back_a_key_it_took_out_when_the_file_was_deleted() {
    let taken_out = json!([
        {"id": "r", "type": "jsonRemove", "file": settings_file(), "at": ["env", "ANTHROPIC_API_KEY"]}
    ]);
    let written_over = json!([
        {"id": "o", "type": "jsonSet", "file": settings_file(), "at": ["env", "OTHER"], "value": "2"}
    ]);
    for (steps, left_alone, end) in [
        (
            taken_out,
            vec![],
            Some(json!({"env": {"ANTHROPIC_API_KEY": "sk-user"}})),
        ),
        (written_over, vec!["env.OTHER"], None),
    ] {
        let home = Home::new();
        let claude = FakeClaude::new(&home);
        let mut run = Run::new(&home, &claude);
        run.connect(&plan(steps)).expect("connect");
        run.hooks.after_check = deletes_the_settings_after_the_check();
        let outcome = run.disconnect().expect("disconnect");
        let left: Vec<&str> = outcome
            .left_alone
            .iter()
            .map(|left| left.key.as_str())
            .collect();
        assert_eq!(left, left_alone);
        let now = home
            .file(".claude/settings.json")
            .exists()
            .then(|| home.json(".claude/settings.json"));
        assert_eq!(now, end);
    }
}

/// What a replace on Windows can leave: the file of `settings.json` is at
/// the old name of the edit's temporary file, and another program saved
/// `new` at the name since. Once.
fn moves_the_settings_away(new: &'static str) -> Option<FileHook> {
    let once = AtomicBool::new(false);
    Some(Arc::new(move |path: &Path| {
        if !path.ends_with("settings.json") || once.swap(true, Ordering::SeqCst) {
            return;
        }
        let temporary = std::fs::read_dir(path.parent().expect("folder"))
            .expect("read")
            .map(|entry| entry.expect("entry").path())
            .find(|path| path.to_string_lossy().ends_with(".archestra-tmp"))
            .expect("the temporary file of the edit");
        let mut aside = temporary.into_os_string();
        aside.push(".old");
        std::fs::rename(path, aside).expect("move");
        std::fs::write(path, new).expect("another program");
    }))
}

/// The files beside `settings.json` whose name starts with its own, each
/// with its text.
fn beside_the_settings(home: &Home) -> Vec<(String, String)> {
    home.tree()
        .into_iter()
        .filter_map(|(name, bytes)| {
            let name = name.strip_prefix(".claude/settings.json.")?.to_owned();
            Some((name, String::from_utf8(bytes?).expect("text")))
        })
        .collect()
}

fn a_key() -> Plan {
    plan(json!([
        {"id": "a", "type": "jsonSet", "file": settings_file(), "at": ["env", "A"], "value": "1"}
    ]))
}

/// Another program held the file while the edit replaced it, and let go
/// since: the rollback puts the file back, so the message is right to say
/// so.
#[test]
fn a_rollback_puts_back_a_file_that_a_failed_replace_moved_away() {
    let home = Home::new();
    let before = home.tree();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    REPLACE_FAILS.set(true);
    REFUSED_MOVES.set(2 * files::HELD_TRIES);
    let error = run.connect(&a_key()).expect_err("held");
    assert_eq!(REFUSED_MOVES.get(), 0);
    let ConnectError::Failed {
        message, rollback, ..
    } = error
    else {
        panic!("{error}");
    };
    assert!(rollback.is_complete(), "{rollback:?}");
    assert!(
        message.ends_with("Everything archestra changed for Claude Code was put back."),
        "{message}"
    );
    assert_eq!(home.tree(), before);
}

/// The other program still holds the file at the rollback: the message
/// says where the file is and claims nothing, the journal stays, and the
/// next run puts everything back. The same for a disconnect.
#[test]
fn a_file_that_stays_moved_away_is_named_and_put_back_by_the_next_run() {
    for disconnect in [false, true] {
        let home = Home::new();
        let claude = FakeClaude::new(&home);
        let run = Run::new(&home, &claude);
        if disconnect {
            run.connect(&a_key()).expect("connect");
        }
        let before = home.tree();
        REPLACE_FAILS.set(true);
        REFUSED_MOVES.set(usize::MAX);
        let (message, rollback) = if disconnect {
            match run.disconnect().expect_err("held") {
                DisconnectError::Failed { message, put_back } => (message, put_back),
                error => panic!("{error}"),
            }
        } else {
            match run.connect(&a_key()).expect_err("held") {
                ConnectError::Failed {
                    message, rollback, ..
                } => (message, *rollback),
                error => panic!("{error}"),
            }
        };
        REFUSED_MOVES.set(0);
        assert_eq!(rollback.not_put_back.len(), 1, "{rollback:?}");
        assert!(message.contains(".archestra-tmp.old"), "{message}");
        assert!(message.contains("at its next run"), "{message}");
        assert!(!home.file(".claude/settings.json").exists());
        assert!(journal::journal_path(home.path(), "claude-code").exists());

        let engine = run.engine();
        let session = engine.open(app()).expect("open");
        let recovered = session.recovered().expect("recovered");
        assert!(recovered.rollback.is_complete(), "{:?}", recovered.rollback);
        drop(session);
        assert_eq!(home.tree(), before, "disconnect: {disconnect}");
    }
}

/// Another program saved a new file at the name meanwhile: it stays, and so
/// does the file from before. The person hears where that one is, and a
/// rollback does not say that everything is back.
#[test]
fn a_file_from_before_that_cannot_go_back_is_named() {
    for fault in [false, true] {
        let home = Home::new();
        let claude = FakeClaude::new(&home);
        let mut run = Run::new(&home, &claude);
        run.hooks.before_rename = moves_the_settings_away(r#"{"theme":"light"}"#);
        run.hooks.fault = fault.then_some(Stop {
            step: 0,
            at: StopAt::AfterChange,
        });
        let connected = run.connect(&a_key());
        assert!(
            run.progress.text().contains(".archestra-tmp.old"),
            "{}",
            run.progress.text()
        );
        let mut end = json!({"theme": "light"});
        if fault {
            let error = connected.expect_err("fault");
            let ConnectError::Failed {
                message, rollback, ..
            } = error
            else {
                panic!("{error}");
            };
            assert!(!rollback.is_complete(), "{rollback:?}");
            assert!(!message.contains("Everything"), "{message}");
            assert!(message.contains(".archestra-tmp.old"), "{message}");
        } else {
            connected.expect("connect");
            end["env"] = json!({"A": "1"});
        }
        assert_eq!(home.json(".claude/settings.json"), end);
        let beside = beside_the_settings(&home);
        assert_eq!(beside.len(), 1, "{beside:?}");
        assert!(beside[0].0.ends_with(".archestra-tmp.old"), "{beside:?}");
        assert_eq!(beside[0].1, SETTINGS);
    }
}

/// The tidy after a disconnect has no journal, and nothing says when it
/// fails: a file that a replace moved away for good would be lost without a
/// word. It uses no replace that can stop halfway, so the file is there.
#[test]
fn the_tidy_after_a_disconnect_leaves_no_file_at_another_name() {
    for (set, file, rel) in [
        ("jsonSet", settings_file(), ".claude/settings.json"),
        (
            "tomlSet",
            file("codexHome", "config.toml"),
            ".codex/config.toml",
        ),
    ] {
        let home = Home::new();
        home.write(".codex/config.toml", "model = \"gpt-5\"\n");
        let before = home.tree();
        let claude = FakeClaude::new(&home);
        let mut run = Run::new(&home, &claude);
        let key = |id: &str| json!({"id": id, "type": set, "file": file, "at": ["made", id], "value": "1"});
        // The parent that the first setup made is still in use when the
        // disconnect takes its key out: it goes with the tidy.
        run.connect(&plan(json!([key("a")]))).expect("connect");
        run.connect(&plan_with("s2", json!([key("b"), key("a")])))
            .expect("again");
        let edits = Arc::new(std::sync::atomic::AtomicUsize::new(0));
        let counted = edits.clone();
        run.hooks.after_rename = Some(Arc::new(move |_: &Path| {
            // Both keys are out. The next edit is the tidy.
            if counted.fetch_add(1, Ordering::SeqCst) == 1 {
                REPLACE_FAILS.set(true);
                REFUSED_MOVES.set(usize::MAX);
            }
        }));
        run.disconnect().expect("disconnect");
        REPLACE_FAILS.set(false);
        REFUSED_MOVES.set(0);
        assert!(home.file(rel).exists(), "{set}: the file is gone");
        assert_eq!(edits.load(Ordering::SeqCst), 3, "{set}");
        assert_eq!(home.tree(), before, "{set}");
    }
}

/// The person emptied a list that the setup had made: the undo takes the
/// empty list away and has nothing to put back, so the journal does not
/// name the file. No rollback would come back for it.
#[test]
fn an_undo_that_journals_nothing_leaves_no_file_at_another_name() {
    let home = Home::new();
    let before = home.tree();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    run.connect(&plan(json!([
        {"id": "l", "type": "jsonListAdd", "file": settings_file(), "at": ["made"], "values": ["x"]}
    ])))
    .expect("connect");
    home.edit_json(".claude/settings.json", &["made"], Some(json!([])));
    REPLACE_FAILS.set(true);
    REFUSED_MOVES.set(usize::MAX);
    let outcome = run.disconnect();
    REPLACE_FAILS.set(false);
    REFUSED_MOVES.set(0);
    assert!(
        home.file(".claude/settings.json").exists(),
        "the file is gone: {outcome:?}"
    );
    outcome.expect("disconnect");
    assert_eq!(home.tree(), before);
}

#[test]
fn a_writer_that_saves_an_older_copy_is_seen_by_the_read_back() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    let mut run = Run::new(&home, &claude);
    let once = Arc::new(AtomicBool::new(false));
    run.hooks.after_rename = Some(Arc::new(move |path: &Path| {
        if path.ends_with("settings.json") && !once.swap(true, Ordering::SeqCst) {
            std::fs::write(path, SETTINGS).expect("older copy");
        }
    }));
    run.connect(&plan(json!([
        {"id": "a", "type": "jsonSet", "file": settings_file(), "at": ["env", "A"], "value": "1"}
    ])))
    .expect("connect");
    assert_eq!(home.json(".claude/settings.json")["env"]["A"], "1");
    assert!(
        run.progress.text().contains("makes its change again"),
        "{}",
        run.progress.text()
    );
}

#[test]
fn a_key_changed_before_a_rollback_is_left_alone_and_listed() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    let mut run = Run::new(&home, &claude);
    let writer_home = home.path().to_path_buf();
    run.hooks.after_step = Some(Arc::new(move |step| {
        if step == 0 {
            let path = writer_home.join(".claude").join("settings.json");
            let text = std::fs::read_to_string(&path).expect("read");
            let document = Document::parse(text.as_bytes())
                .expect("parse")
                .set(&keys(&["env", "A"]), &json!("mine"))
                .expect("set");
            std::fs::write(&path, document.text()).expect("write");
        }
    }));
    run.hooks.fault = Some(Stop {
        step: 1,
        at: StopAt::AfterChange,
    });
    let error = run
        .connect(&plan(json!([
            {"id": "a", "type": "jsonSet", "file": settings_file(), "at": ["env", "A"], "value": "1"},
            {"id": "b", "type": "jsonSet", "file": settings_file(), "at": ["env", "B"], "value": "2"}
        ])))
        .expect_err("fault");
    let ConnectError::Failed { rollback, .. } = error else {
        panic!("{error}");
    };
    assert_eq!(rollback.left_alone.len(), 1, "{rollback:?}");
    assert_eq!(rollback.left_alone[0].key, "env.A");
    let settings = home.json(".claude/settings.json");
    assert_eq!(settings["env"]["A"], "mine");
    assert_eq!(settings["env"].get("B"), None);
    assert!(
        run.progress.text().contains("env.A in"),
        "{}",
        run.progress.text()
    );
}

#[test]
fn an_edit_waits_for_a_lock_that_its_holder_keeps_fresh() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    let settings = home.file(".claude/settings.json");
    let lock = home.file(".claude/settings.json.lock");
    std::fs::create_dir(&lock).expect("lock");
    let holder = {
        let lock = lock.clone();
        let settings = settings.clone();
        std::thread::spawn(move || {
            let started = Instant::now();
            while started.elapsed() < Duration::from_millis(1200) {
                crate::connect::lock::touch(&lock, SystemTime::now()).expect("touch");
                std::thread::sleep(Duration::from_millis(100));
            }
            let text = std::fs::read_to_string(&settings).expect("read");
            let document = Document::parse(text.as_bytes())
                .expect("parse")
                .set(&keys(&["theme"]), &json!("light"))
                .expect("set");
            std::fs::write(&settings, document.text()).expect("write");
            std::fs::remove_dir(&lock).expect("unlock");
        })
    };
    std::thread::sleep(Duration::from_millis(50));
    let started = Instant::now();
    run.connect(&plan(json!([
        {"id": "a", "type": "jsonSet", "file": settings_file(), "at": ["env", "A"], "value": "1"}
    ])))
    .expect("connect");
    holder.join().expect("holder");
    assert!(started.elapsed() >= Duration::from_secs(1));
    let settings = home.json(".claude/settings.json");
    assert_eq!(settings["theme"], "light");
    assert_eq!(settings["env"]["A"], "1");
}

#[test]
fn a_stale_lock_is_taken_over() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    let lock = home.file(".claude.json.lock");
    std::fs::create_dir(&lock).expect("lock");
    crate::connect::lock::touch(&lock, SystemTime::now() - Duration::from_secs(30)).expect("age");
    let started = Instant::now();
    run.connect(&plan(json!([
        {"id": "s", "type": "jsonSet", "file": claude_json(), "at": ["mcpServers", "archestra"], "value": {"type": "http"}}
    ])))
    .expect("connect");
    assert!(started.elapsed() < Duration::from_secs(3));
    assert!(!lock.exists());
}

#[test]
fn the_longest_lock_hold_of_a_plan_stays_under_a_second_and_no_lock_is_held_by_a_command() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    let outcome = run.connect(&full_plan()).expect("connect");
    assert!(outcome.longest_lock_hold > Duration::ZERO);
    assert!(
        outcome.longest_lock_hold < Duration::from_secs(1),
        "{:?}",
        outcome.longest_lock_hold
    );
    assert!(!claude.lock_seen.load(Ordering::SeqCst));
    assert!(
        claude
            .calls()
            .iter()
            .any(|call| call.contains("plugin install"))
    );
}

#[test]
fn two_runs_on_one_app_are_kept_apart() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    let engine = run.engine();
    let session = engine.open(app()).expect("first");
    let second = run.engine();
    let error = second.open(app()).err().expect("busy");
    assert!(matches!(error, SessionError::Busy(_)));
    assert_eq!(
        error.to_string(),
        "another archestra run is working on claude-code. Wait for it to finish, then try again."
    );
    drop(session);
    drop(second.open(app()).expect("free again"));
}

#[test]
fn an_update_keeps_what_the_first_setup_replaced() {
    let home = Home::new();
    let before = home.tree();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    let step = |value: &str| json!([{"id": "model", "type": "jsonSet", "file": settings_file(), "at": ["model"], "value": value}]);
    run.connect(&plan_with("s1", step("sonnet")))
        .expect("first");
    let outcome = run
        .connect(&plan_with("s2", step("haiku")))
        .expect("update");
    match &outcome.receipt.undo[0].undo {
        Undo::JsonKey(entry) => assert_eq!(entry.replaced.value(), Some(&json!("opus"))),
        other => panic!("{other:?}"),
    }
    assert_eq!(outcome.receipt.setup_id, "s2");
    assert_eq!(home.json(".claude/settings.json")["model"], "haiku");
    run.disconnect().expect("disconnect");
    assert_eq!(home.tree(), before);
}

#[test]
fn an_update_removes_what_the_new_plan_no_longer_has() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    run.connect(&plan_with("s1", json!([
        {"id": "x", "type": "jsonSet", "file": settings_file(), "at": ["env", "X"], "value": "1"},
        {"id": "y", "type": "jsonSet", "file": settings_file(), "at": ["env", "Y"], "value": "1"},
        {"id": "list", "type": "jsonListAdd", "file": settings_file(), "at": ["permissions", "allow"], "values": ["a", "b"]},
        {"id": "headers", "type": "jsonStringLines", "file": settings_file(), "at": ["env", "H"], "dropNames": [], "lines": ["A: 1", "B: 1"]},
        install("p1", "one@m"),
        install("p2", "two@m")
    ])))
    .expect("first");
    let outcome = run
        .connect(&plan_with("s2", json!([
            {"id": "x", "type": "jsonSet", "file": settings_file(), "at": ["env", "X"], "value": "2"},
            {"id": "list", "type": "jsonListAdd", "file": settings_file(), "at": ["permissions", "allow"], "values": ["a", "c"]},
            {"id": "headers", "type": "jsonStringLines", "file": settings_file(), "at": ["env", "H"], "dropNames": [], "lines": ["C: 1"]},
            install("p1", "one@m")
        ])))
        .expect("update");
    assert!(outcome.kept.is_empty(), "{:?}", outcome.kept);
    let settings = home.json(".claude/settings.json");
    assert_eq!(settings["env"]["X"], "2");
    assert_eq!(settings["env"].get("Y"), None);
    assert_eq!(
        settings["permissions"]["allow"],
        json!(["Bash(ls:*)", "a", "c"])
    );
    assert_eq!(settings["env"]["H"], "C: 1");
    let plugins = home.json(".claude/plugins/installed_plugins.json");
    assert!(plugins["plugins"].get("one@m").is_some());
    assert_eq!(plugins["plugins"].get("two@m"), None);
    assert!(
        claude
            .calls()
            .contains(&"claude plugin uninstall two@m".to_owned())
    );
    assert_eq!(outcome.receipt.undo.len(), 4);
}

#[test]
fn a_journal_that_stays_after_the_commit_keeps_the_leftovers_in_the_receipt() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    let mut run = Run::new(&home, &claude);
    let second = || {
        plan_with(
            "s2",
            json!([
                {"id": "x", "type": "jsonSet", "file": settings_file(), "at": ["env", "X"], "value": "2"}
            ]),
        )
    };
    run.connect(&plan_with("s1", json!([
        {"id": "x", "type": "jsonSet", "file": settings_file(), "at": ["env", "X"], "value": "1"},
        {"id": "y", "type": "jsonSet", "file": settings_file(), "at": ["env", "Y"], "value": "1"}
    ])))
    .expect("first");
    // The journal cannot be removed: a folder stands in its place.
    let saved: Arc<Mutex<Option<Vec<u8>>>> = Arc::default();
    let keep = saved.clone();
    run.hooks.before_journal_removal = Some(Arc::new(move |path: &Path| {
        *keep.lock().expect("saved") = Some(std::fs::read(path).expect("journal"));
        std::fs::remove_file(path).expect("journal");
        std::fs::create_dir(path).expect("folder");
    }));

    let outcome = run.connect(&second()).expect("update");

    // The receipt is as the commit says: it still holds `Y`, which stays.
    assert_eq!(outcome.kept.len(), 1);
    assert_eq!(outcome.receipt.undo.len(), 2);
    let receipt_file = receipt::receipt_path(home.path(), "claude-code");
    assert_eq!(
        std::fs::read_to_string(&receipt_file).expect("receipt"),
        outcome.receipt.to_text()
    );
    assert_eq!(home.json(".claude/settings.json")["env"]["Y"], "1");

    // The journal as the run left it: the next run counts it as committed
    // and puts nothing back.
    let journal = journal::journal_path(home.path(), "claude-code");
    std::fs::remove_dir(&journal).expect("folder");
    let bytes = saved.lock().expect("saved").take().expect("journal");
    std::fs::write(&journal, bytes).expect("journal");
    run.hooks.before_journal_removal = None;
    let engine = run.engine();
    let session = engine.open(app()).expect("open");
    assert!(session.recovered().expect("recovered").committed);
    drop(session);
    assert!(!journal.exists());
    let settings = home.json(".claude/settings.json");
    assert_eq!(
        (&settings["env"]["X"], &settings["env"]["Y"]),
        (&json!("2"), &json!("1"))
    );

    // The next connect takes the leftover out.
    let again = run.connect(&second()).expect("again");
    assert!(again.kept.is_empty(), "{:?}", again.kept);
    assert_eq!(again.receipt.undo.len(), 1);
    assert_eq!(home.json(".claude/settings.json")["env"].get("Y"), None);
}

#[test]
fn a_failed_undo_in_a_disconnect_puts_everything_back() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    run.connect(&plan(json!([
        {"id": "mcp", "type": "jsonSet", "file": claude_json(), "at": ["mcpServers", "archestra"], "value": {"type": "http"}},
        {"id": "a", "type": "jsonSet", "file": settings_file(), "at": ["env", "A"], "value": "1"},
        {"id": "l", "type": "jsonListAdd", "file": settings_file(), "at": ["permissions", "allow"], "values": ["x"]},
        profile_block("fn\n")
    ])))
    .expect("connect");
    // The user breaks `.claude.json`: its undo (the last) fails, after the
    // profile files (made for the block) were already taken out.
    home.write(".claude.json", "{ not json");
    let after = home.tree();
    let error = run.disconnect().expect_err("fails");
    let DisconnectError::Failed { message, put_back } = &error else {
        panic!("{error}");
    };
    assert!(put_back.not_put_back.is_empty(), "{put_back:?}");
    assert!(message.contains("stays connected"), "{message}");
    assert_eq!(home.tree(), after);
}

/// A disconnect journal that stays is rolled back by the next run. The
/// disconnect does that itself while the receipt is still there, so the
/// setup never comes back without a receipt.
#[test]
fn a_disconnect_whose_journal_cannot_be_removed_puts_everything_back() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    let mut run = Run::new(&home, &claude);
    let before = home.tree();
    run.connect(&plan(json!([
        {"id": "a", "type": "jsonSet", "file": settings_file(), "at": ["env", "A"], "value": "1"},
        {"id": "l", "type": "jsonListAdd", "file": settings_file(), "at": ["permissions", "allow"], "values": ["x"]},
        profile_block("fn\n")
    ])))
    .expect("connect");
    let connected = home.tree();
    // The journal cannot be removed: a folder stands in its place.
    let saved: Arc<Mutex<Option<Vec<u8>>>> = Arc::default();
    let keep = saved.clone();
    run.hooks.before_journal_removal = Some(Arc::new(move |path: &Path| {
        *keep.lock().expect("saved") = Some(std::fs::read(path).expect("journal"));
        std::fs::remove_file(path).expect("journal");
        std::fs::create_dir(path).expect("folder");
    }));

    let error = run.disconnect().expect_err("fails");
    let DisconnectError::Failed { message, put_back } = &error else {
        panic!("{error}");
    };
    assert!(put_back.not_put_back.is_empty(), "{put_back:?}");
    assert!(
        message.contains("claude-code stays connected: archestra put back what it had taken out."),
        "{message}"
    );

    // The journal as the run left it: the next run puts back what is
    // already back, and the setup still has its receipt.
    let journal = journal::journal_path(home.path(), "claude-code");
    std::fs::remove_dir(&journal).expect("folder");
    let bytes = saved.lock().expect("saved").take().expect("journal");
    std::fs::write(&journal, bytes).expect("journal");
    run.hooks.before_journal_removal = None;
    let engine = run.engine();
    let session = engine.open(app()).expect("open");
    drop(session);
    assert!(!journal.exists());
    assert_eq!(home.tree(), connected);

    // The next disconnect takes the whole setup out.
    let outcome = run.disconnect().expect("disconnect");
    assert!(outcome.left_behind.is_empty(), "{:?}", outcome.left_behind);
    assert_eq!(home.tree(), before);
}

#[test]
fn a_disconnect_without_the_app_still_removes_the_keys() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    run.connect(&full_plan()).expect("connect");
    // The real `claude` would have enabled the plugin in settings.json.
    home.edit_json(
        ".claude/settings.json",
        &["enabledPlugins"],
        Some(json!({"org-skills@org-skills": true})),
    );
    let gone = FakeClaude::finding(&home, Vec::new());
    let run = Run::new(&home, &gone);
    let outcome = run.disconnect().expect("disconnect");
    assert!(outcome.left_behind.is_empty(), "{:?}", outcome.left_behind);
    assert!(gone.calls().is_empty());
    let settings = home.json(".claude/settings.json");
    // The contract removes the marketplace's key; the map it was in stays.
    assert_eq!(settings["extraKnownMarketplaces"], json!({}));
    assert_eq!(settings["enabledPlugins"], json!({}));
    assert_eq!(settings["env"].get("ANTHROPIC_BASE_URL"), None);
    assert!(!receipt::receipt_path(home.path(), "claude-code").exists());
}

#[test]
fn a_command_that_fails_its_undo_stays_in_a_reduced_receipt() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    run.connect(&plan(json!([
        {"id": "a", "type": "jsonSet", "file": settings_file(), "at": ["env", "A"], "value": "1"},
        {"id": "p", "type": "command", "argv": ["claude", "plugin", "install", "p@m"],
         "undo": {"argv": ["claude", "plugin", "uninstall", "nothing@m"]}}
    ])))
    .expect("connect");
    let outcome = run.disconnect().expect("disconnect");
    assert_eq!(outcome.left_behind.len(), 1);
    assert_eq!(home.json(".claude/settings.json")["env"].get("A"), None);
    let receipt = outcome.receipt.expect("reduced receipt");
    assert_eq!(receipt.undo.len(), 1);
    assert!(receipt.undo[0].is_command());
    assert!(outcome.revoke_token.is_none());
}

/// A part whose uninstall fails stays on: its line stays in the receipt's
/// parts, so the list and the tray menu still show it.
#[test]
fn a_part_that_does_not_all_come_off_keeps_its_line() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    run.connect(&plan(json!([
        {"id": "base-url", "type": "jsonSet", "part": "proxy", "file": settings_file(), "at": ["env", "ANTHROPIC_BASE_URL"], "value": "https://archestra.example/v1"},
        {"id": "p", "type": "command", "part": "plugins", "argv": ["claude", "plugin", "install", "p@m"],
         "undo": {"argv": ["claude", "plugin", "uninstall", "p@m"]}}
    ])))
    .expect("connect");
    let shown = |receipt: &Receipt| -> Vec<String> {
        receipt
            .parts
            .iter()
            .map(|status| status.part.clone())
            .collect()
    };
    let before = receipt::load(home.path(), "claude-code")
        .expect("load")
        .expect("receipt");
    assert_eq!(shown(&before), ["proxy", "plugins"]);
    claude.fail("uninstall");
    let engine = run.engine();
    let mut session = engine.open(app()).expect("open");
    let outcome = session
        .disconnect_parts(&[Part::Proxy, Part::Plugins])
        .expect("parts");
    drop(session);
    assert_eq!(outcome.left_behind.len(), 1, "{outcome:?}");
    let receipt = outcome.receipt.expect("reduced receipt");
    assert_eq!(shown(&receipt), ["plugins"]);
    let saved = receipt::load(home.path(), "claude-code")
        .expect("load")
        .expect("receipt");
    assert_eq!(shown(&saved), ["plugins"]);
}

#[test]
fn disconnect_parts_takes_out_only_those_parts() {
    let home = Home::new();
    let before = home.tree();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    run.connect(&plan(json!([
        {"id": "mcp", "type": "jsonSet", "part": "tools", "file": claude_json(), "at": ["mcpServers", "archestra"], "value": {"type": "http"}},
        {"id": "allow", "type": "jsonListAdd", "part": "tools", "file": settings_file(), "at": ["permissions", "allow"], "values": ["mcp__archestra__run_tool"]},
        {"id": "base-url", "type": "jsonSet", "part": "proxy", "file": settings_file(), "at": ["env", "ANTHROPIC_BASE_URL"], "value": "https://archestra.example/v1"},
        {"id": "headers", "type": "jsonStringLines", "part": "proxy", "file": settings_file(), "at": ["env", "ANTHROPIC_CUSTOM_HEADERS"], "dropNames": [], "lines": ["X-Archestra-Agent-Id: claude-code"]}
    ])))
    .expect("connect");
    let engine = run.engine();
    let mut session = engine.open(app()).expect("open");
    let outcome = session.disconnect_parts(&[Part::Proxy]).expect("proxy");
    drop(session);
    assert!(outcome.revoke_token.is_none());
    let settings = home.json(".claude/settings.json");
    assert_eq!(settings["env"].get("ANTHROPIC_BASE_URL"), None);
    assert_eq!(
        settings["env"]["ANTHROPIC_CUSTOM_HEADERS"],
        "X-Archestra-Agent-Id: old\nX-User: 1"
    );
    assert_eq!(
        settings["permissions"]["allow"],
        json!(["Bash(ls:*)", "mcp__archestra__run_tool"])
    );
    assert!(
        home.json(".claude.json")["mcpServers"]
            .get("archestra")
            .is_some()
    );
    let receipt = receipt::load(home.path(), "claude-code")
        .expect("load")
        .expect("receipt");
    assert_eq!(
        receipt
            .undo
            .iter()
            .map(|entry| entry.step_id.as_str())
            .collect::<Vec<_>>(),
        ["mcp", "allow"]
    );
    assert!(
        receipt
            .undo
            .iter()
            .all(|entry| entry.part == Some(Part::Tools))
    );

    let outcome = run.disconnect().expect("disconnect");
    assert_eq!(outcome.revoke_token.as_deref(), Some("revoke-s1"));
    assert_eq!(home.tree(), before);

    // Only the parts asked for, and when nothing is left, a full one.
    run.connect(&plan(json!([
        {"id": "base-url", "type": "jsonSet", "part": "proxy", "file": settings_file(), "at": ["env", "ANTHROPIC_BASE_URL"], "value": "https://archestra.example/v1"}
    ])))
    .expect("connect");
    let engine = run.engine();
    let mut session = engine.open(app()).expect("open");
    let outcome = session
        .disconnect_parts(&[Part::Proxy, Part::Tools])
        .expect("all");
    drop(session);
    assert_eq!(outcome.revoke_token.as_deref(), Some("revoke-s1"));
    assert!(outcome.receipt.is_none());
    assert_eq!(home.tree(), before);
}

#[test]
fn refusals_change_nothing() {
    let home = Home::new();
    let before = home.tree();
    let claude = FakeClaude::finding(&home, vec!["claude"]);
    let run = Run::new(&home, &claude);

    let mut git_plan = full_plan();
    git_plan.needs_git = true;
    let error = run.connect(&git_plan).expect_err("no git");
    assert!(matches!(error, ConnectError::GitMissing { .. }));
    assert_eq!(
        error.to_string(),
        "Install git, or untick skills and plugins on the approval page. Nothing was changed."
    );
    assert_eq!(error.revoke_token(), Some("revoke-s1"));
    assert_eq!(home.tree(), before);

    let mut wrong = full_plan();
    wrong.base_url = "https://elsewhere.example".to_owned();
    assert!(matches!(run.connect(&wrong), Err(ConnectError::Refused(_))));
    assert_eq!(home.tree(), before);

    // A receipt of a newer format.
    home.write(
        ".archestra/connections/claude-code.json",
        r#"{"format": 9}"#,
    );
    let with_receipt = home.tree();
    let error = run.connect(&full_plan()).expect_err("newer");
    assert!(error.to_string().contains("archestra update"), "{error}");
    assert!(matches!(run.disconnect(), Err(DisconnectError::Receipt(_))));
    assert_eq!(home.tree(), with_receipt);
}

#[test]
fn a_second_config_folder_is_refused() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    run.connect(&full_plan()).expect("connect");
    let after = home.tree();
    let mut other = Run::new(&home, &claude);
    other.env = home
        .env()
        .with(CLAUDE_CONFIG_DIR, home.file("other-claude"));
    let error = other.connect(&full_plan()).expect_err("other folder");
    assert!(
        matches!(error, ConnectError::OtherConfigFolder { .. }),
        "{error}"
    );
    assert!(
        error
            .to_string()
            .contains(&home.file(".claude").display().to_string())
    );
    assert_eq!(home.tree(), after);
    // A disconnect uses the receipt's folder, whatever the terminal says.
    other.disconnect().expect("disconnect");
    assert!(
        home.json(".claude/settings.json")["env"]
            .get("ANTHROPIC_BASE_URL")
            .is_none()
    );
}

#[test]
fn adopted_entries_count_as_the_old_receipt() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    // A setup from before receipts left the gateway in `.claude.json`.
    home.edit_json(
        ".claude.json",
        &["mcpServers"],
        Some(json!({"archestra": {"type": "http", "url": "https://old"}})),
    );
    let adopted = vec![UndoEntry {
        step_id: "mcp".to_owned(),
        part: Some(Part::Tools),
        undo: Undo::JsonKey(crate::connect::undo::JsonKey {
            file: home.file(".claude.json"),
            at: keys(&["mcpServers", "archestra"]),
            replaced: crate::connect::undo::Prior::of(None),
            wrote: crate::connect::json_text::value_hash(
                &json!({"type": "http", "url": "https://old"}),
            ),
            created_parents: 1,
            created_file: false,
            created_dirs: Vec::new(),
            blank: None,
            app_keys: Vec::new(),
            app_own: Vec::new(),
        }),
    }];
    let run = Run::new(&home, &claude);
    let engine = run.engine();
    let mut session = engine.open(app()).expect("open");
    session
        .connect(
            &plan(json!([
                {"id": "mcp", "type": "jsonSet", "file": claude_json(), "at": ["mcpServers", "archestra"], "value": {"type": "http", "url": "https://new"}}
            ])),
            &ConnectRequest {
                base_url: BASE_URL.to_owned(),
                adopted,
                off: Vec::new(),
            },
        )
        .expect("connect");
    drop(session);
    run.disconnect().expect("disconnect");
    // The adopted setup's key and its parent are gone: the tree of a home
    // that never had a setup.
    assert_eq!(home.read(".claude.json"), CLAUDE_JSON);
}

const BLOCK: &str = "claude-code-startup-check";

/// A `profileBlock` step with the same text for every shell.
fn profile_block(text: &str) -> Value {
    json!({"id": "wrapper", "type": "profileBlock", "part": "launch", "block": BLOCK,
        "shells": {"bash": text, "zsh": text, "powershell": text}})
}

#[cfg(unix)]
fn start_marker() -> String {
    format!("# >>> archestra {BLOCK} >>>")
}

#[cfg(unix)]
fn end_marker() -> String {
    format!("# <<< archestra {BLOCK} <<<")
}

/// The profile files of this system in a scratch home, as a step picks
/// them now.
fn profile_files_of(home: &Home) -> Vec<PathBuf> {
    crate::connect::profile::profile_files(
        crate::connect::profile::Os::CURRENT,
        home.path(),
        None,
        &home.path().join("Documents"),
    )
    .into_iter()
    .map(|(file, _)| file)
    .collect()
}

#[cfg(unix)]
#[test]
fn profile_blocks_go_into_each_shell_file_and_come_out_exactly() {
    use std::os::unix::fs::PermissionsExt;

    let home = Home::new();
    // No final line end; CRLF and an earlier block of the same name; and
    // zsh reads its files from a folder that does not exist yet.
    home.write(".bashrc", "export A=1");
    let old_block = format!(
        "a\r\n{}\r\nold\r\n{}\r\nb\r\n",
        start_marker(),
        end_marker()
    );
    home.write(".bash_profile", &old_block);
    let before = home.tree();
    let claude = FakeClaude::new(&home);
    let mut run = Run::new(&home, &claude);
    run.env = home
        .env()
        .with(crate::connect::paths::ZDOTDIR, home.file("zsh"));
    let steps = json!([
        {"id": "wrapper", "type": "profileBlock", "part": "launch", "block": BLOCK,
         "shells": {"bash": "bash-fn\n", "zsh": "zsh-fn\n", "powershell": "ps-fn\n"}}
    ]);

    // A rollback after the step gives every byte back.
    run.hooks.fault = Some(Stop {
        step: 0,
        at: StopAt::AfterChange,
    });
    run.connect(&plan(steps.clone())).expect_err("fault");
    assert_eq!(home.tree(), before);
    run.hooks.fault = None;

    run.connect(&plan(steps.clone())).expect("connect");
    assert_eq!(
        home.read(".bashrc"),
        format!(
            "export A=1\n{}\nbash-fn\n{}\n",
            start_marker(),
            end_marker()
        )
    );
    assert_eq!(
        home.read(".bash_profile"),
        format!(
            "a\r\n{}\r\nbash-fn\r\n{}\r\nb\r\n",
            start_marker(),
            end_marker()
        )
    );
    assert_eq!(
        home.read("zsh/.zshrc"),
        format!("{}\nzsh-fn\n{}\n", start_marker(), end_marker())
    );
    let mode = std::fs::metadata(home.file("zsh/.zshrc"))
        .expect("zshrc")
        .permissions()
        .mode();
    assert_eq!(mode & 0o777, 0o644);
    // `.bash_profile` exists, so no `.profile` is made; no PowerShell file.
    assert!(!home.file(".profile").exists());
    assert!(!home.file("Documents").exists());

    // Again: nothing changes.
    let after = home.tree();
    run.connect(&plan(steps)).expect("again");
    let mut now = home.tree();
    let receipt = ".archestra/connections/claude-code.json".to_owned();
    now.insert(receipt.clone(), after[&receipt].clone());
    assert_eq!(now, after);

    // The disconnect puts the earlier block back, and removes the rest.
    run.disconnect().expect("disconnect");
    assert_eq!(home.tree(), before);
}

#[cfg(unix)]
#[test]
fn a_profile_that_is_a_symbolic_link_stays_a_link() {
    let home = Home::new();
    home.write("dotfiles/bashrc", "export A=1\n");
    std::os::unix::fs::symlink(home.file("dotfiles/bashrc"), home.file(".bashrc")).expect("link");
    let before = home.tree();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    let outcome = run
        .connect(&plan(json!([profile_block("fn\n")])))
        .expect("connect");
    let link = std::fs::symlink_metadata(home.file(".bashrc")).expect("link");
    assert!(link.file_type().is_symlink());
    assert!(home.read("dotfiles/bashrc").contains("\nfn\n"));
    // The receipt names the file the link points at.
    assert!(outcome.receipt.undo.iter().any(|entry| matches!(
        &entry.undo,
        Undo::ProfileBlock(block) if block.file == home.file("dotfiles/bashrc").canonicalize().expect("real")
    )));
    run.disconnect().expect("disconnect");
    assert!(
        std::fs::symlink_metadata(home.file(".bashrc"))
            .expect("link")
            .file_type()
            .is_symlink()
    );
    // `.profile` was made for the block and is gone again.
    assert_eq!(home.tree(), before);
}

#[cfg(unix)]
#[test]
fn a_profile_file_an_earlier_setup_made_goes_with_the_block_that_replaced_its_own() {
    let home = Home::new();
    home.write(".bashrc", "export A=1\n");
    let before = home.tree();
    // The installer of an earlier version put its block into `.bashrc` and
    // made `.bash_profile` and `.zshrc` for it.
    let old = "# >>> archestra claude guard >>>\nclaude() { command claude \"$@\"; }\n# <<< archestra claude guard <<<\n";
    home.write(".bashrc", &format!("export A=1\n{old}"));
    home.write(".bash_profile", old);
    home.write(".zshrc", old);
    let adopted = crate::connect::legacy::find_on(
        crate::connect::profile::Os::Unix,
        "claude-code",
        &home.env(),
    )
    .expect("an earlier setup")
    .entries;
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    let engine = run.engine();
    let mut session = engine.open(app()).expect("open");
    let outcome = session
        .connect(
            &plan(json!([profile_block("fn\n")])),
            &ConnectRequest {
                base_url: BASE_URL.to_owned(),
                adopted,
                off: Vec::new(),
            },
        )
        .expect("connect");
    drop(session);
    assert!(outcome.kept.is_empty() && outcome.left_alone.is_empty());
    // Only the new block is left, after the user's own lines.
    let new = format!("{}\nfn\n{}\n", start_marker(), end_marker());
    assert_eq!(home.read(".bashrc"), format!("export A=1\n{new}"));
    assert_eq!(home.read(".bash_profile"), new);
    assert_eq!(home.read(".zshrc"), new);
    // The files the earlier setup made go with the new block.
    run.disconnect().expect("disconnect");
    assert_eq!(home.tree(), before);
}

#[test]
fn an_update_of_a_profile_block_replaces_it_and_a_disconnect_removes_it() {
    let home = Home::new();
    let before = home.tree();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    run.connect(&plan_with("s1", json!([profile_block("one\n")])))
        .expect("first");
    let outcome = run
        .connect(&plan_with("s2", json!([profile_block("two\n")])))
        .expect("update");
    for file in profile_files_of(&home) {
        let text = std::fs::read_to_string(&file).expect("profile");
        assert!(text.contains("two") && !text.contains("one"), "{text}");
    }
    // The receipt still says there was no block before the first setup.
    assert!(outcome.receipt.undo.iter().all(|entry| match &entry.undo {
        Undo::ProfileBlock(block) => block.replaced.is_none() && block.created_file,
        _ => true,
    }));
    run.disconnect().expect("disconnect");
    assert_eq!(home.tree(), before);
}

#[test]
fn a_profile_block_someone_changed_is_left_alone_and_listed() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    run.connect(&plan(json!([profile_block("fn\n")])))
        .expect("connect");
    let file = profile_files_of(&home)[0].clone();
    let edited = std::fs::read_to_string(&file)
        .expect("profile")
        .replace("fn", "my-fn");
    std::fs::write(&file, &edited).expect("edit");
    let outcome = run.disconnect().expect("disconnect");
    assert!(
        outcome.left_alone.iter().any(|item| item
            .to_string()
            .starts_with(&format!("the \"{BLOCK}\" block in "))),
        "{:?}",
        outcome.left_alone
    );
    assert_eq!(std::fs::read_to_string(&file).expect("kept"), edited);
}

#[test]
fn disconnect_parts_takes_out_the_launch_block_alone() {
    let home = Home::new();
    let before = home.tree();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    run.connect(&plan(json!([
        {"id": "mcp", "type": "jsonSet", "part": "tools", "file": claude_json(), "at": ["mcpServers", "archestra"], "value": {"type": "http"}},
        profile_block("fn\n")
    ])))
    .expect("connect");
    let files = profile_files_of(&home);
    assert!(files.iter().all(|file| file.exists()));
    let engine = run.engine();
    let mut session = engine.open(app()).expect("open");
    let outcome = session.disconnect_parts(&[Part::Launch]).expect("launch");
    drop(session);
    assert!(outcome.revoke_token.is_none());
    // The files were made for the block: they are gone with it.
    assert!(files.iter().all(|file| !file.exists()));
    assert!(
        home.json(".claude.json")["mcpServers"]
            .get("archestra")
            .is_some()
    );
    let receipt = receipt::load(home.path(), "claude-code")
        .expect("load")
        .expect("receipt");
    assert_eq!(
        receipt
            .undo
            .iter()
            .map(|entry| entry.step_id.as_str())
            .collect::<Vec<_>>(),
        ["mcp"]
    );
    run.disconnect().expect("disconnect");
    assert_eq!(home.tree(), before);
}

// Regressions of the engine review: one test per finding.

// The marketplace passwords of two setups. Made at run time: they stand for
// the server's credentials, which are never constants.
fn one() -> String {
    (u64::from(std::process::id()) * 2).to_string()
}

fn two() -> String {
    (u64::from(std::process::id()) * 2 + 1).to_string()
}

fn marketplace_with(password: &str) -> Value {
    json!({"id": "marketplace", "type": "claudeCodeMarketplace", "part": "skills", "name": "org-skills",
        "cloneUrl": format!("https://user:{password}@archestra.example/skills/abc/org-skills.git"), "autoUpdate": true})
}

fn declared_source(home: &Home) -> Value {
    home.json(".claude/settings.json")["extraKnownMarketplaces"]["org-skills"]["source"]["url"]
        .clone()
}

/// Important 1: the server makes a new marketplace credential for each
/// setup, so a re-connect replaces the source. Its rollback registers the
/// earlier source again, and the earlier setup's plugins stay.
#[test]
fn a_failed_reconnect_registers_the_earlier_marketplace_source_again() {
    let steps = |password: &str| {
        json!([
            marketplace_with(password),
            install("install", "org-skills@org-skills"),
            {"id": "last", "type": "jsonSet", "file": settings_file(), "at": ["env", "LAST"], "value": password}
        ])
    };
    for (fault, crash) in [
        (
            Some(Stop {
                step: 2,
                at: StopAt::AfterChange,
            }),
            None,
        ),
        (
            Some(Stop {
                step: 0,
                at: StopAt::AfterChange,
            }),
            None,
        ),
        (
            Some(Stop {
                step: 0,
                at: StopAt::BeforeChange,
            }),
            None,
        ),
        (
            None,
            Some(Stop {
                step: 1,
                at: StopAt::AfterChange,
            }),
        ),
    ] {
        let home = Home::new();
        let claude = FakeClaude::new(&home);
        let run = Run::new(&home, &claude);
        run.connect(&plan_with("s1", steps(&one()))).expect("first");
        let connected = home.tree();
        let mut run = Run::new(&home, &claude);
        run.hooks.fault = fault;
        run.hooks.crash = crash;
        let error = run
            .connect(&plan_with("s2", steps(&two())))
            .expect_err("stopped");
        let rollback = match &error {
            ConnectError::Failed {
                rollback, message, ..
            } => {
                assert!(
                    message.contains("Everything archestra changed"),
                    "{message}"
                );
                (**rollback).clone()
            }
            ConnectError::Stopped => {
                let run = Run::new(&home, &claude);
                let engine = run.engine();
                let session = engine.open(app()).expect("recover");
                session.recovered().expect("recovered").rollback.clone()
            }
            other => panic!("{other}"),
        };
        assert!(rollback.is_complete(), "{fault:?} {crash:?}: {rollback:?}");
        assert_eq!(
            declared_source(&home),
            format!(
                "https://user:{}@archestra.example/skills/abc/org-skills.git",
                one()
            )
        );
        assert_eq!(home.tree(), connected, "{fault:?} {crash:?}");
        let receipt = receipt::load(home.path(), "claude-code")
            .expect("load")
            .expect("receipt");
        assert_eq!(receipt.setup_id, "s1");
        assert!(receipt.undo.iter().any(|entry| entry.is_command()));
        let calls = claude.calls();
        assert!(
            !calls.contains(&"claude plugin uninstall org-skills@org-skills".to_owned()),
            "{calls:?}"
        );
    }
}

/// Claude Code uninstalls the plugins of a marketplace that it removes. A
/// re-connect that replaced the source and failed registers the earlier
/// source again and installs those plugins again, with the value each had
/// in `enabledPlugins`.
#[test]
fn a_failed_reconnect_installs_the_plugins_of_the_marketplace_again() {
    let steps = |password: &str| {
        json!([
            marketplace_with(password),
            install("install", "org-skills@org-skills"),
            {"id": "last", "type": "jsonSet", "file": settings_file(), "at": ["env", "LAST"], "value": password}
        ])
    };
    // The run stops after the marketplace step (the plugin is gone with the
    // earlier source), or after the last step (the run installed it again).
    for (step, turned_off) in [(0, false), (2, false), (0, true)] {
        let home = Home::new();
        let claude = FakeClaude::new(&home);
        claude.enables.store(true, Ordering::SeqCst);
        let run = Run::new(&home, &claude);
        run.connect(&plan_with("s1", steps(&one()))).expect("first");
        if turned_off {
            home.edit_json(
                ".claude/settings.json",
                &["enabledPlugins", "org-skills@org-skills"],
                Some(json!(false)),
            );
        }
        let connected = home.json(".claude/settings.json");
        let installed = home.json(".claude/plugins/installed_plugins.json");
        let mut run = Run::new(&home, &claude);
        run.hooks.fault = Some(Stop {
            step,
            at: StopAt::AfterChange,
        });
        let error = run
            .connect(&plan_with("s2", steps(&two())))
            .expect_err("stopped");
        match &error {
            ConnectError::Failed {
                rollback, message, ..
            } => {
                assert!(rollback.is_complete(), "{step}: {rollback:?}");
                assert!(
                    message.contains("Everything archestra changed"),
                    "{message}"
                );
            }
            other => panic!("{other}"),
        }
        assert_eq!(
            home.json(".claude/settings.json"),
            connected,
            "{step} {turned_off}"
        );
        assert_eq!(
            home.json(".claude/plugins/installed_plugins.json"),
            installed,
            "{step} {turned_off}"
        );
    }
}

/// The reason of a failed step ends its own sentence: the message has one
/// full stop after it, not two.
#[test]
fn a_marketplace_that_cannot_be_registered_fails_the_run_in_plain_sentences() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    claude.fail("marketplace add");
    let run = Run::new(&home, &claude);
    let error = run
        .connect(&plan(json!([marketplace_with(&one())])))
        .expect_err("failed");
    assert_eq!(
        error.to_string(),
        "Step \"marketplace\" did not work: Could not register the \"org-skills\" marketplace: `claude plugin marketplace add` failed with exit code 1. Shared skills were not installed. Everything archestra changed for Claude Code was put back."
    );
}

/// A tray icon that macOS started had only the `PATH` of launchd, and the
/// marketplace failed with no reason: the message says that `claude` is not
/// on the PATH.
#[test]
fn a_marketplace_with_no_claude_on_the_path_says_so() {
    let home = Home::new();
    let claude = FakeClaude::finding(&home, vec!["git"]);
    let run = Run::new(&home, &claude);
    let error = run
        .connect(&plan(json!([marketplace_with(&one())])))
        .expect_err("failed");
    assert_eq!(
        error.to_string(),
        "Step \"marketplace\" did not work: Could not register the \"org-skills\" marketplace: archestra could not find `claude` on the PATH. Shared skills were not installed. Everything archestra changed for Claude Code was put back."
    );
}

/// When a plugin cannot be installed again, the rollback says so and names
/// the command.
#[test]
fn a_plugin_that_cannot_be_installed_again_is_named() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    claude.enables.store(true, Ordering::SeqCst);
    let run = Run::new(&home, &claude);
    let steps = |password: &str| {
        json!([
            marketplace_with(password),
            install("install", "org-skills@org-skills"),
        ])
    };
    run.connect(&plan_with("s1", steps(&one()))).expect("first");
    claude.fail("plugin install");
    let mut run = Run::new(&home, &claude);
    run.hooks.fault = Some(Stop {
        step: 0,
        at: StopAt::AfterChange,
    });
    let error = run
        .connect(&plan_with("s2", steps(&two())))
        .expect_err("stopped");
    let ConnectError::Failed {
        rollback, message, ..
    } = &error
    else {
        panic!("{error}");
    };
    assert!(!rollback.is_complete(), "{rollback:?}");
    assert_eq!(
        rollback.kept,
        vec![
            "The plugin \"org-skills@org-skills\" could not be installed again. To install it, run `claude plugin install org-skills@org-skills`."
                .to_owned()
        ]
    );
    assert!(
        !message.contains("Everything archestra changed"),
        "{message}"
    );
    assert_eq!(
        declared_source(&home),
        format!(
            "https://user:{}@archestra.example/skills/abc/org-skills.git",
            one()
        )
    );
}

/// Important 1 and nit 12: when the earlier source cannot be registered
/// again, the marketplace keeps this run's source, and the run says so
/// instead of "Everything was put back".
#[test]
fn a_marketplace_that_cannot_get_its_earlier_source_keeps_this_runs() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    let steps = |password: &str| {
        json!([
            marketplace_with(password),
            {"id": "last", "type": "jsonSet", "file": settings_file(), "at": ["env", "LAST"], "value": password}
        ])
    };
    run.connect(&plan_with("s1", steps(&one()))).expect("first");
    claude.fail(&format!("user:{}@", one()));
    let mut run = Run::new(&home, &claude);
    run.hooks.fault = Some(Stop {
        step: 1,
        at: StopAt::AfterChange,
    });
    let error = run
        .connect(&plan_with("s2", steps(&two())))
        .expect_err("fault");
    let ConnectError::Failed {
        rollback, message, ..
    } = &error
    else {
        panic!("{error}");
    };
    assert_eq!(rollback.kept.len(), 1, "{rollback:?}");
    assert!(!message.contains("Everything"), "{message}");
    assert!(message.contains("source of this run"), "{message}");
    assert!(!message.contains(&format!("{}@", two())), "{message}");
    assert_eq!(
        declared_source(&home),
        format!(
            "https://user:{}@archestra.example/skills/abc/org-skills.git",
            two()
        )
    );
    assert_eq!(
        home.json(".claude/settings.json")["extraKnownMarketplaces"]["org-skills"]["autoUpdate"],
        true
    );
    assert!(!run.progress.text().contains(&format!("user:{}@", two())));
    // No journal is left: nothing waits to be put back.
    assert!(!journal::journal_path(home.path(), "claude-code").exists());
}

/// Important 2: a plan without the auth token (passthrough) after one with
/// it (virtual key) gives the user's own token back, with no false "changed
/// after the setup wrote it" line, also at the disconnect.
#[test]
fn switching_to_passthrough_gives_the_users_own_token_back() {
    let virtual_key = json!([
        {"id": "auth-token", "type": "jsonSet", "part": "proxy", "file": settings_file(), "at": ["env", "ANTHROPIC_AUTH_TOKEN"], "value": "arch_virtual_key_value"}
    ]);
    let passthrough = json!([
        {"id": "stale-auth-token", "type": "jsonRemove", "part": "proxy", "file": settings_file(), "at": ["env", "ANTHROPIC_AUTH_TOKEN"], "when": {"stringStartsWith": ["arch_", "archestra_"]}, "owned": true},
        {"id": "base-url", "type": "jsonSet", "part": "proxy", "file": settings_file(), "at": ["env", "ANTHROPIC_BASE_URL"], "value": "https://archestra.example/v1"}
    ]);
    for own in [Some("sk-user-own"), None] {
        let home = Home::new();
        if let Some(own) = own {
            home.edit_json(
                ".claude/settings.json",
                &["env", "ANTHROPIC_AUTH_TOKEN"],
                Some(json!(own)),
            );
        }
        let before = home.tree();
        let claude = FakeClaude::new(&home);
        let run = Run::new(&home, &claude);
        run.connect(&plan_with("s1", virtual_key.clone()))
            .expect("virtual key");
        let with_virtual_key = home.tree();

        // A rollback of the switch gives the virtual key back.
        let mut failing = Run::new(&home, &claude);
        failing.hooks.fault = Some(Stop {
            step: 1,
            at: StopAt::AfterChange,
        });
        failing
            .connect(&plan_with("s2", passthrough.clone()))
            .expect_err("fault");
        assert_eq!(home.tree(), with_virtual_key, "{own:?}");

        let outcome = run
            .connect(&plan_with("s2", passthrough.clone()))
            .expect("passthrough");
        assert!(outcome.left_alone.is_empty(), "{:?}", outcome.left_alone);
        assert!(
            !run.progress
                .text()
                .contains("changed after the setup wrote it"),
            "{}",
            run.progress.text()
        );
        let env = home.json(".claude/settings.json")["env"].clone();
        assert_eq!(
            env.get("ANTHROPIC_AUTH_TOKEN"),
            own.map(|own| json!(own)).as_ref()
        );
        let receipt = std::fs::read_to_string(receipt::receipt_path(home.path(), "claude-code"))
            .expect("receipt");
        assert!(!receipt.contains("arch_virtual_key_value"), "{receipt}");

        let outcome = run.disconnect().expect("disconnect");
        assert!(outcome.left_alone.is_empty(), "{:?}", outcome.left_alone);
        assert_eq!(home.tree(), before, "{own:?}");
    }
}

/// Important 3: an uninstall that fails keeps the plugin in the receipt,
/// although the cleanup removes the very key that tells it is installed.
#[test]
fn a_failed_uninstall_keeps_the_plugin_in_the_receipt() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    claude.enables.store(true, Ordering::SeqCst);
    let run = Run::new(&home, &claude);
    let reference = "p@m";
    run.connect(&plan(json!([
        {"id": "a", "type": "jsonSet", "file": settings_file(), "at": ["env", "A"], "value": "1"},
        {"id": "p", "type": "command", "part": "plugins", "argv": ["claude", "plugin", "install", reference],
         "undo": {"argv": ["claude", "plugin", "uninstall", reference],
                  "cleanup": [{"type": "jsonRemove", "file": settings_file(), "at": ["enabledPlugins", reference]}]},
         "present": {"file": settings_file(), "at": ["enabledPlugins", reference]}}
    ])))
    .expect("connect");
    claude.fail("uninstall");
    let outcome = run.disconnect().expect("disconnect");
    assert_eq!(outcome.left_behind.len(), 1, "{outcome:?}");
    let receipt = outcome.receipt.expect("reduced receipt");
    assert_eq!(receipt.undo.len(), 1);
    assert!(receipt.undo[0].is_command());
    assert!(
        home.json(".claude/plugins/installed_plugins.json")["plugins"]
            .get(reference)
            .is_some()
    );
    // The key that tells the plugin is there stays for the next try.
    assert_eq!(
        home.json(".claude/settings.json")["enabledPlugins"][reference],
        true
    );
    claude.fail_nothing();
    let outcome = run.disconnect().expect("again");
    assert!(outcome.left_behind.is_empty());
    assert!(outcome.receipt.is_none());
    assert!(!home.file(".claude/plugins/installed_plugins.json").exists());
}

/// A `.claude.json` of many MB, with `projects` entries that each have the
/// stale gateway.
fn big_claude_json(projects: usize, with_server: usize) -> String {
    let mut text = String::from("{\n  \"numStartups\": 3,\n  \"projects\": {\n");
    for index in 0..projects {
        let server = if index < with_server {
            ",\n        \"archestra\": {\n          \"type\": \"http\",\n          \"url\": \"https://old.example/mcp\"\n        }"
        } else {
            ""
        };
        let history: Vec<String> = (0..20)
            .map(|line| format!("          {{\"display\": \"command {line} of project {index} with some text\", \"pastedContents\": {{}}}}"))
            .collect();
        text.push_str(&format!(
            "    \"/work/project-{index}\": {{\n      \"mcpServers\": {{\n        \"other\": {{\n          \"type\": \"stdio\"\n        }}{server}\n      }},\n      \"history\": [\n{}\n      ],\n      \"allowedTools\": []\n    }}{}\n",
            history.join(",\n"),
            if index + 1 < projects { "," } else { "" }
        ));
    }
    text.push_str("  },\n  \"theme\": \"dark\"\n}\n");
    text
}

/// Important 4: a removal from a big `.claude.json` with many matches
/// keeps Claude Code's lock only for a check and a rename.
#[test]
fn a_big_claude_json_keeps_its_lock_for_a_short_time() {
    let home = Home::new();
    let text = big_claude_json(1600, 60);
    assert!(text.len() > 3_000_000, "{}", text.len());
    home.write(".claude.json", &text);
    let before = home.tree();
    let claude = FakeClaude::new(&home);
    let steps = json!([
        {"id": "stale", "type": "jsonRemove", "part": "tools", "file": claude_json(), "at": ["projects", {"anyKey": true}, "mcpServers", "archestra"], "owned": true},
        {"id": "mcp", "type": "jsonSet", "part": "tools", "file": claude_json(), "at": ["mcpServers", "archestra"], "value": {"type": "http", "url": "https://archestra.example/mcp"}}
    ]);
    // The rollback gives the exact text back.
    let mut run = Run::new(&home, &claude);
    run.hooks.fault = Some(Stop {
        step: 1,
        at: StopAt::AfterChange,
    });
    run.connect(&plan(steps.clone())).expect_err("fault");
    assert!(home.tree() == before, "the rollback changed the big file");

    let run = Run::new(&home, &claude);
    let outcome = run.connect(&plan(steps)).expect("connect");
    // Before the fix this was about 14 s in a debug build. A check and a
    // rename take about 1 ms; the bound leaves room for a slow machine.
    assert!(
        outcome.longest_lock_hold < Duration::from_secs(1),
        "{:?}",
        outcome.longest_lock_hold
    );
    let after = home.json(".claude.json");
    let projects = after["projects"].as_object().expect("projects");
    assert_eq!(projects.len(), 1600);
    assert!(
        projects
            .values()
            .all(|project| project["mcpServers"].get("archestra").is_none())
    );
    // Only the removed members are gone from the text.
    let expected = Document::parse(text.as_bytes())
        .expect("parse")
        .remove_all(
            &(0..60)
                .map(|index| {
                    keys(&[
                        "projects",
                        &format!("/work/project-{index}"),
                        "mcpServers",
                        "archestra",
                    ])
                })
                .collect::<Vec<_>>(),
        )
        .expect("remove")
        .set(
            &keys(&["mcpServers", "archestra"]),
            &json!({"type": "http", "url": "https://archestra.example/mcp"}),
        )
        .expect("set");
    assert!(home.read(".claude.json") == expected.text());
}

/// Important 5: neither the receipt nor the journal holds a header value
/// or a key the setup wrote.
#[test]
fn the_receipt_and_journal_hold_no_key_the_setup_wrote() {
    let steps = json!([
        {"id": "auth-token", "type": "jsonSet", "part": "proxy", "file": settings_file(), "at": ["env", "ANTHROPIC_AUTH_TOKEN"], "value": "arch_virtual_key_value"},
        {"id": "headers", "type": "jsonStringLines", "part": "proxy", "file": settings_file(), "at": ["env", "ANTHROPIC_CUSTOM_HEADERS"], "dropNames": ["x-archestra-agent-id", "x-archestra-virtual-key"],
         "lines": ["X-Archestra-Agent-Id: claude-code", "X-Archestra-Virtual-Key: arch_passthrough_value"]},
        {"id": "last", "type": "jsonSet", "part": "proxy", "file": settings_file(), "at": ["env", "LAST"], "value": "1"}
    ]);
    let secrets = ["arch_virtual_key_value", "arch_passthrough_value"];
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    // A journal at each point of the first connect and of a second one.
    for setup in ["s1", "s2"] {
        for step in 0..3 {
            let mut run = Run::new(&home, &claude);
            run.hooks.crash = Some(Stop {
                step,
                at: StopAt::AfterChange,
            });
            run.connect(&plan_with(setup, steps.clone()))
                .expect_err("crash");
            let journal =
                std::fs::read_to_string(journal::journal_path(home.path(), "claude-code"))
                    .expect("journal");
            for secret in secrets {
                assert!(!journal.contains(secret), "{setup} {step}: {journal}");
            }
            drop(run.engine().open(app()).expect("recover"));
        }
        let run = Run::new(&home, &claude);
        run.connect(&plan_with(setup, steps.clone()))
            .expect("connect");
        let receipt = std::fs::read_to_string(receipt::receipt_path(home.path(), "claude-code"))
            .expect("receipt");
        for secret in secrets {
            assert!(!receipt.contains(secret), "{setup}: {receipt}");
        }
    }
    let run = Run::new(&home, &claude);
    run.disconnect().expect("disconnect");
    let env = home.json(".claude/settings.json")["env"].clone();
    assert_eq!(env["ANTHROPIC_CUSTOM_HEADERS"], "X-User: 1");
    assert_eq!(env.get("ANTHROPIC_AUTH_TOKEN"), None);
}

/// Important 6: a link to a file that is not there fails the step, and the
/// link stays.
#[cfg(unix)]
#[test]
fn a_link_to_a_missing_file_fails_the_step_and_stays() {
    let cases = [
        (
            ".claude/settings.json",
            json!({"id": "s", "type": "jsonSet", "file": settings_file(), "at": ["env", "A"], "value": "1"}),
        ),
        (".bashrc", profile_block("fn\n")),
        (
            "notes.txt",
            json!({"id": "w", "type": "fileWrite", "path": file("home", "notes.txt"), "content": "new\n"}),
        ),
    ];
    for (rel, step) in cases {
        let home = Home::new();
        let link = home.file(rel);
        let _ = std::fs::remove_file(&link);
        let target = home.file("dotfiles/missing");
        std::os::unix::fs::symlink(&target, &link).expect("link");
        let claude = FakeClaude::new(&home);
        let run = Run::new(&home, &claude);
        let error = run.connect(&plan(json!([step]))).expect_err(rel);
        let text = error.to_string();
        assert!(
            text.contains("which is not there, so archestra did not change it"),
            "{rel}: {text}"
        );
        assert!(text.contains(&target.display().to_string()), "{text}");
        let metadata = std::fs::symlink_metadata(&link).expect("link");
        assert!(metadata.file_type().is_symlink(), "{rel}");
        assert_eq!(std::fs::read_link(&link).expect("target"), target);
        assert!(!target.exists());
        assert!(
            !home
                .file(".archestra/connections/claude-code.json")
                .exists()
        );
    }
}

/// Important 7: the user's header text, with `\r\n`, a blank line and a
/// final line end, comes back byte for byte.
#[test]
fn header_lines_come_back_byte_for_byte() {
    let step = json!([
        {"id": "h", "type": "jsonStringLines", "file": settings_file(), "at": ["env", "ANTHROPIC_CUSTOM_HEADERS"], "dropNames": ["x-archestra-agent-id"], "lines": ["X-Archestra-Agent-Id: claude-code"]},
        {"id": "last", "type": "jsonSet", "file": settings_file(), "at": ["env", "LAST"], "value": "1"}
    ]);
    for user in [
        "X-User: 1\r\n\r\nX-Other: 2\n",
        "X-User: 1\r\nX-Other: 2",
        "\n",
    ] {
        let home = Home::new();
        home.edit_json(
            ".claude/settings.json",
            &["env", "ANTHROPIC_CUSTOM_HEADERS"],
            Some(json!(user)),
        );
        let before = home.tree();
        let claude = FakeClaude::new(&home);
        let mut run = Run::new(&home, &claude);
        run.hooks.fault = Some(Stop {
            step: 1,
            at: StopAt::AfterChange,
        });
        run.connect(&plan(step.clone())).expect_err("fault");
        assert_eq!(home.tree(), before, "rollback of {user:?}");
        let run = Run::new(&home, &claude);
        run.connect(&plan(step.clone())).expect("connect");
        run.connect(&plan_with("s2", step.clone())).expect("again");
        run.disconnect().expect("disconnect");
        assert_eq!(home.tree(), before, "disconnect of {user:?}");

        // The user added a line since: only the setup's line goes.
        run.connect(&plan(step.clone())).expect("connect");
        let connected = home.json(".claude/settings.json")["env"]["ANTHROPIC_CUSTOM_HEADERS"]
            .as_str()
            .expect("text")
            .to_owned();
        let separator = if connected.ends_with('\n') { "" } else { "\n" };
        home.edit_json(
            ".claude/settings.json",
            &["env", "ANTHROPIC_CUSTOM_HEADERS"],
            Some(json!(format!("{connected}{separator}X-Later: 3"))),
        );
        run.disconnect().expect("disconnect");
        let expected = if user.ends_with('\n') {
            format!("{user}X-Later: 3")
        } else {
            format!("{user}\nX-Later: 3")
        };
        assert_eq!(
            home.json(".claude/settings.json")["env"]["ANTHROPIC_CUSTOM_HEADERS"],
            expected.as_str(),
            "{user:?}"
        );
    }
}

/// No header line and no header key: the key stays away while connected.
#[test]
fn no_header_lines_add_no_key() {
    let step = json!([
        {"id": "h", "type": "jsonStringLines", "file": settings_file(), "at": ["env", "ANTHROPIC_CUSTOM_HEADERS"], "dropNames": [], "lines": []},
        {"id": "x", "type": "jsonSet", "file": settings_file(), "at": ["env", "X"], "value": "1"}
    ]);
    let home = Home::new();
    home.edit_json(
        ".claude/settings.json",
        &["env", "ANTHROPIC_CUSTOM_HEADERS"],
        None,
    );
    let before = home.tree();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    let outcome = run.connect(&plan(step.clone())).expect("connect");
    assert_eq!(
        home.json(".claude/settings.json")["env"].get("ANTHROPIC_CUSTOM_HEADERS"),
        None
    );
    assert_eq!(outcome.receipt.undo.len(), 1);
    run.connect(&plan_with("s2", step)).expect("again");
    run.disconnect().expect("disconnect");
    assert_eq!(home.tree(), before);
}

/// Important 8: a replaced or removed object comes back with its key order
/// and its number text.
#[test]
fn a_replaced_object_comes_back_byte_for_byte() {
    let server = "{\"url\": \"https://mine.example\", \"type\": \"http\", \"timeout\": 1.50, \"retries\": 1e2}";
    let cases = [
        json!({"id": "s", "type": "jsonSet", "file": claude_json(), "at": ["mcpServers", "prod_gateway"], "value": {"type": "http", "url": "https://archestra.example/mcp"}}),
        json!({"id": "r", "type": "jsonRemove", "file": claude_json(), "at": ["mcpServers", "prod_gateway"]}),
    ];
    for step in cases {
        let home = Home::new();
        home.write(
            ".claude.json",
            &format!("{{\n  \"mcpServers\": {{\n    \"prod_gateway\": {server},\n    \"other\": {{}}\n  }},\n  \"theme\": \"dark\"\n}}\n"),
        );
        let before = home.tree();
        let claude = FakeClaude::new(&home);
        let steps = json!([step, {"id": "last", "type": "jsonSet", "file": settings_file(), "at": ["env", "LAST"], "value": "1"}]);
        let mut run = Run::new(&home, &claude);
        run.hooks.fault = Some(Stop {
            step: 1,
            at: StopAt::AfterChange,
        });
        run.connect(&plan(steps.clone())).expect_err("fault");
        assert_eq!(home.tree(), before, "rollback of {step}");
        let run = Run::new(&home, &claude);
        run.connect(&plan(steps.clone())).expect("connect");
        run.connect(&plan_with("s2", steps)).expect("again");
        run.disconnect().expect("disconnect");
        assert_eq!(home.tree(), before, "disconnect of {step}");
    }
}

/// Important 9: an empty (or white space only) file stays as it was.
#[test]
fn a_blank_settings_file_stays_blank() {
    let steps = json!([
        {"id": "a", "type": "jsonSet", "file": settings_file(), "at": ["env", "A"], "value": "1"},
        {"id": "l", "type": "jsonListAdd", "file": settings_file(), "at": ["permissions", "allow"], "values": ["x"]},
        {"id": "h", "type": "jsonStringLines", "file": settings_file(), "at": ["env", "H"], "dropNames": [], "lines": ["A: 1"]}
    ]);
    for blank in ["", "  \n", "\r\n"] {
        let home = Home::new();
        home.write(".claude/settings.json", blank);
        let before = home.tree();
        let claude = FakeClaude::new(&home);
        let mut run = Run::new(&home, &claude);
        run.hooks.fault = Some(Stop {
            step: 2,
            at: StopAt::AfterChange,
        });
        run.connect(&plan(steps.clone())).expect_err("fault");
        assert_eq!(home.tree(), before, "rollback of {blank:?}");
        let run = Run::new(&home, &claude);
        run.connect(&plan(steps.clone())).expect("connect");
        assert_eq!(home.json(".claude/settings.json")["env"]["A"], "1");
        run.disconnect().expect("disconnect");
        assert_eq!(home.tree(), before, "disconnect of {blank:?}");
    }
}

/// Nit 1: a failed disconnect puts entries back in the reverse order of
/// their undo, so that two entries on one key end on the newer value.
#[test]
fn a_failed_disconnect_puts_back_in_the_reverse_order() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    run.connect(&plan(json!([
        {"id": "broken", "type": "jsonSet", "file": claude_json(), "at": ["mcpServers", "x"], "value": 1},
        {"id": "k", "type": "jsonSet", "file": settings_file(), "at": ["K"], "value": "two"}
    ])))
    .expect("connect");
    // A receipt with two entries on one key: "one" was set first, then
    // "two" over it.
    let mut receipt = receipt::load(home.path(), "claude-code")
        .expect("load")
        .expect("receipt");
    let Undo::JsonKey(two) = &receipt.undo[1].undo else {
        panic!("{:?}", receipt.undo[1]);
    };
    let mut one = two.clone();
    one.wrote = crate::connect::json_text::value_hash(&json!("one"));
    let mut two = two.clone();
    two.replaced = crate::connect::undo::Prior::of(Some(&json!("one")));
    receipt.undo[1].undo = Undo::JsonKey(two);
    receipt.undo.insert(
        1,
        UndoEntry {
            step_id: "k-first".to_owned(),
            part: None,
            undo: Undo::JsonKey(one),
        },
    );
    receipt.save(home.path()).expect("save");
    // The undo of the first entry, the last to run, fails.
    home.write(".claude.json", "{ not json");
    let error = run.disconnect().expect_err("fails");
    let DisconnectError::Failed { put_back, message } = &error else {
        panic!("{error}");
    };
    assert!(put_back.is_complete(), "{put_back:?}");
    assert!(
        message.contains("put back what it had taken out"),
        "{message}"
    );
    assert_eq!(home.json(".claude/settings.json")["K"], "two");
}

/// Nit 3: a command that fails with a warning runs once.
#[test]
fn a_command_that_fails_with_a_warning_runs_once() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    claude.fail("plugin install");
    let run = Run::new(&home, &claude);
    run.connect(&plan(json!([install("install", "p@m")])))
        .expect("connect");
    let installs = claude
        .calls()
        .iter()
        .filter(|call| call.contains("plugin install"))
        .count();
    assert_eq!(installs, 1, "{:?}", claude.calls());
    assert_eq!(
        run.progress
            .text()
            .matches("Could not install p@m.")
            .count(),
        1
    );
}

/// Nit 4: a rollback puts a list element back where it was.
#[test]
fn a_rollback_puts_a_list_element_back_at_its_place() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    let step = |value: &str| {
        json!([
            {"id": "l", "type": "jsonListAdd", "file": settings_file(), "at": ["permissions", "allow"], "values": [value]},
            {"id": "last", "type": "jsonSet", "file": settings_file(), "at": ["env", "LAST"], "value": value}
        ])
    };
    run.connect(&plan_with("s1", step("X"))).expect("first");
    // The user moves the element to the middle of the list.
    home.edit_json(
        ".claude/settings.json",
        &["permissions", "allow"],
        Some(json!(["a", "Bash(ls:*)", "X", "c"])),
    );
    let before = home.tree();
    let mut run = Run::new(&home, &claude);
    run.hooks.fault = Some(Stop {
        step: 1,
        at: StopAt::AfterChange,
    });
    run.connect(&plan_with("s2", step("Y"))).expect_err("fault");
    assert_eq!(
        home.json(".claude/settings.json")["permissions"]["allow"],
        json!(["a", "Bash(ls:*)", "X", "c"])
    );
    assert_eq!(home.tree(), before);
}

/// Nit 5: a parent object that an entry the new plan dropped made still
/// goes at the disconnect.
#[test]
fn a_parent_made_by_a_dropped_entry_goes_at_the_disconnect() {
    let home = Home::new();
    let before = home.tree();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    run.connect(&plan_with("s1", json!([
        {"id": "a", "type": "jsonSet", "file": settings_file(), "at": ["sandbox", "inner", "A"], "value": "1"}
    ])))
    .expect("first");
    run.connect(&plan_with("s2", json!([
        {"id": "b", "type": "jsonSet", "file": settings_file(), "at": ["sandbox", "inner", "B"], "value": "1"}
    ])))
    .expect("update");
    run.disconnect().expect("disconnect");
    assert_eq!(home.tree(), before);
}

/// Nit 13: a journal of a newer format, or one that cannot be read, is
/// refused with what to do, and nothing changes.
#[test]
fn a_journal_that_cannot_be_read_says_what_to_do() {
    let home = Home::new();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    let path = journal::journal_path(home.path(), "claude-code");
    for (text, expected) in [
        (r#"{"format": 9, "entries": []}"#, "in format 9"),
        ("{ not json", "move it away"),
    ] {
        std::fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        std::fs::write(&path, text).expect("journal");
        let before = home.tree();
        let engine = run.engine();
        let error = engine.open(app()).err().expect("refused");
        let message = error.to_string();
        assert!(matches!(error, SessionError::JournalFile(_)), "{message}");
        assert!(message.contains("archestra update"), "{message}");
        assert!(message.contains(expected), "{message}");
        assert_eq!(home.tree(), before);
    }
}

/// A receipt of an earlier build, whose `jsonStringLines` entry kept its
/// lines as text, still reads, and its disconnect takes the lines out. A
/// journal's list element with no place goes back last.
#[test]
fn entries_of_an_earlier_build_still_read() {
    let home = Home::new();
    let before = home.tree();
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    run.connect(&plan(json!([
        {"id": "h", "type": "jsonStringLines", "file": settings_file(), "at": ["env", "NEW"], "dropNames": [], "lines": ["A: 1", "B: 2"]}
    ])))
    .expect("connect");
    let path = receipt::receipt_path(home.path(), "claude-code");
    let mut stored: Value =
        serde_json::from_str(&std::fs::read_to_string(&path).expect("receipt")).expect("json");
    let entry = stored["undo"][0].as_object_mut().expect("entry");
    for key in ["addedHashes", "replaced", "wrote"] {
        entry.remove(key);
    }
    entry.insert("added".to_owned(), json!(["A: 1", "B: 2"]));
    entry.insert("dropped".to_owned(), json!([]));
    entry.insert("keyWasAbsent".to_owned(), json!(true));
    std::fs::write(&path, serde_json::to_string_pretty(&stored).expect("text")).expect("write");
    run.disconnect().expect("disconnect");
    assert_eq!(home.tree(), before);

    let item: crate::connect::undo::ListItem = serde_json::from_value(json!("x")).expect("element");
    assert_eq!(item.index, usize::MAX);
    let item: crate::connect::undo::ListItem =
        serde_json::from_value(json!({"value": "x", "index": 2})).expect("element");
    assert_eq!(item.index, 2);
}

/// The gateway entry of a grant setup: the entry with the helper line that
/// fetches its token.
fn gateway_with_helper() -> Value {
    json!([{"id": "claude-code.mcp", "type": "jsonSetProgramCommand", "part": "tools",
        "file": claude_json(), "at": ["mcpServers", "archestra"],
        "args": ["token", "--for", "mcp"],
        "within": {"value": {"type": "http", "url": "https://archestra.example/v1/mcp/g"},
                   "key": "headersHelper"}}])
}

/// An earlier setup of the same gateway, with no helper line, that no
/// receipt keeps any more: the setup takes it as its own, and a disconnect
/// does not bring the gateway back.
#[test]
fn the_same_gateway_without_its_helper_is_not_put_back() {
    let home = Home::new();
    let earlier = json!({"type": "http", "url": "https://archestra.example/v1/mcp/g"});
    home.edit_json(
        ".claude.json",
        &["mcpServers"],
        Some(json!({"archestra": earlier})),
    );
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    run.connect(&plan(gateway_with_helper())).expect("connect");
    let entry = &home.json(".claude.json")["mcpServers"]["archestra"];
    assert!(entry["headersHelper"].is_string(), "{entry}");
    run.disconnect().expect("disconnect");
    let servers = &home.json(".claude.json")["mcpServers"];
    assert_eq!(servers.get("archestra"), None, "{servers}");
}

/// A server of another address in the place stays the person's: a
/// disconnect puts it back. (Another gateway of the same deployment is an
/// earlier setup's, and goes.)
#[test]
fn another_server_in_the_place_is_put_back() {
    let home = Home::new();
    let theirs = json!({"type": "http", "url": "https://mcp.internal.example/v1/mcp/other"});
    home.edit_json(
        ".claude.json",
        &["mcpServers"],
        Some(json!({"archestra": theirs.clone()})),
    );
    let claude = FakeClaude::new(&home);
    let run = Run::new(&home, &claude);
    run.connect(&plan(gateway_with_helper())).expect("connect");
    run.disconnect().expect("disconnect");
    assert_eq!(home.json(".claude.json")["mcpServers"]["archestra"], theirs);
}

/// A marketplace that the new plan has under another name, at the same
/// address: its entry takes over the setting of git, and the entry that
/// goes gives none back.
#[test]
fn a_marketplace_under_a_new_name_takes_over_the_setting_of_git() {
    use crate::connect::undo::{MarketplaceEntry, NoHelper};

    let setting = |address: &str, was_present: bool, file: Option<&str>| NoHelper {
        address: address.to_owned(),
        was_present,
        file: file.map(PathBuf::from),
    };
    let entry = |name: &str, no_helper: Vec<NoHelper>| UndoEntry {
        step_id: "marketplace".to_owned(),
        part: None,
        undo: Undo::ClaudeCodeMarketplace(MarketplaceEntry {
            name: name.to_owned(),
            was_present: false,
            claude_config_dir: PathBuf::from("/claude"),
            restore: None,
            no_helper,
        }),
    };
    let here = "https://archestra.example/skills/marketplace.git";
    let before = "http://localhost:3000/skills/marketplace.git";
    let mut gone = entry(
        "old-name",
        vec![
            setting(here, false, Some("/home/.gitconfig")),
            setting(before, false, None),
        ],
    );
    // The step of the new name found the setting in place, with no entry
    // of its own in the old receipt.
    let mut entries = vec![entry("new-name", vec![setting(here, true, None)])];
    take_over_no_helper(&mut gone, &mut entries);
    assert_eq!(
        entries[0].no_helper(),
        [setting(here, false, Some("/home/.gitconfig"))]
    );
    // The setting of an address that the new plan does not have goes with
    // the entry.
    assert_eq!(gone.no_helper(), [setting(before, false, None)]);

    // The setting was the user's own, and the new step wrote none: it
    // stays the user's.
    let mut gone = entry("old-name", vec![setting(here, true, None)]);
    let mut entries = vec![entry("new-name", vec![setting(here, true, None)])];
    take_over_no_helper(&mut gone, &mut entries);
    assert_eq!(entries[0].no_helper(), [setting(here, true, None)]);
    assert!(gone.no_helper().is_empty());
}
