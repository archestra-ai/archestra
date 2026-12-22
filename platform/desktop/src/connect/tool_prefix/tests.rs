//! The sync against a scratch home folder with a receipt as a connect
//! writes it: the rules of `permissions.allow` and the descriptor. The
//! cases are those of the startup guard of the installer script.

use std::path::{Path, PathBuf};

use serde_json::{Value, json};

use super::*;
use crate::connect::command::SystemRunner;
use crate::connect::paths::{Environment, Paths};
use crate::connect::plan::{PROGRAM_VERSION, Part};
use crate::connect::receipt::RECEIPT_FORMAT;
use crate::connect::undo::{FilePrior, FileUndo, JsonListItems, UndoEntry};
use crate::connect::{Options, Quiet};

const OWNED: [&str; 4] = [
    "mcp__prod_gateway__archestra__get_remedy_plans",
    "mcp__prod_gateway__archestra__execute_remedy_plan",
    "mcp__prod_gateway__archestra__yell",
    "mcp__prod_gateway__archestra__ask_user",
];
const USER: [&str; 2] = ["Bash(git status)", "Read"];
/// Another gateway's rule under the old prefix: not the setup's.
const OTHER: &str = "mcp__other_gateway__archestra__yell";
const TOOLS: [&str; 7] = [
    "run_tool",
    "get_remedy_plans",
    "execute_remedy_plan",
    "list_peer_messages",
    "read_peer_message",
    "yell",
    "ask_user",
];
const STEP: &str = "claude-code.permissions";

fn branded() -> Vec<String> {
    OWNED
        .iter()
        .map(|rule| rule.replace("__archestra__", "__acme__"))
        .collect()
}

fn strings(rules: &[&str]) -> Vec<String> {
    rules.iter().map(|rule| (*rule).to_owned()).collect()
}

/// A home folder with Claude Code connected: a receipt that owns `owned`
/// in `permissions.allow`, and the descriptor with the old prefix.
struct Setup {
    dir: tempfile::TempDir,
    env: Environment,
}

impl Setup {
    fn new(owned: &[String], settings: Option<&Value>) -> Self {
        let dir = tempfile::tempdir().expect("home");
        let env = Environment::new(dir.path());
        let setup = Self { dir, env };
        if let Some(settings) = settings {
            setup.write_settings(&format!(
                "{}\n",
                serde_json::to_string_pretty(settings).expect("json")
            ));
        }
        let descriptor = setup.descriptor_text("archestra__");
        let path = setup.descriptor_path();
        std::fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        std::fs::write(&path, &descriptor).expect("descriptor");
        let paths = Paths::resolve(
            [
                Base::ArchestraDir,
                Base::ClaudeConfigDir,
                Base::ClaudeConfigHome,
            ],
            &setup.env,
            None,
        );
        let receipt = Receipt {
            format: RECEIPT_FORMAT,
            client_id: "claude-code".to_owned(),
            deployment_id: None,
            base_url: "https://archestra.example".to_owned(),
            setup_id: "setup-1".to_owned(),
            revision: 1,
            connected_at: "2026-12-10T12:00:00Z".to_owned(),
            program_version: PROGRAM_VERSION.to_owned(),
            paths,
            undo: vec![
                UndoEntry {
                    step_id: STEP.to_owned(),
                    part: Some(Part::Tools),
                    undo: Undo::JsonListItems(JsonListItems {
                        file: setup.settings_path(),
                        at: allow_path(),
                        added: owned.to_vec(),
                        borrowed: Vec::new(),
                        removed: Vec::new(),
                        created_list: false,
                        created_parents: 0,
                        created_file: false,
                        created_dirs: Vec::new(),
                        blank: None,
                    }),
                },
                UndoEntry {
                    step_id: "claude-code.startup.descriptor".to_owned(),
                    part: Some(Part::Launch),
                    undo: Undo::File(FileUndo {
                        path,
                        replaced: FilePrior::Absent { absent: true },
                        wrote: Some(bytes_hash(descriptor.as_bytes())),
                        created_dirs: Vec::new(),
                    }),
                },
            ],
            revoke_token: "revoke".to_owned(),
            parts: Vec::new(),
            sign_in: None,
            off: Vec::new(),
            origins: Vec::new(),
        };
        receipt.save(setup.home()).expect("receipt");
        setup
    }

    fn home(&self) -> &Path {
        self.dir.path()
    }

    fn settings_path(&self) -> PathBuf {
        self.home().join(".claude/settings.json")
    }

    fn descriptor_path(&self) -> PathBuf {
        descriptor::descriptor_path(&self.home().join(".archestra"), "claude-code")
    }

    fn descriptor_text(&self, prefix: &str) -> String {
        format!(
            "{{\n  \"format\": 1,\n  \"clientId\": \"claude-code\",\n  \"toolPrefix\": \"{prefix}\",\n  \"permissions\": {{\n    \"serverName\": \"prod_gateway\",\n    \"stepId\": \"{STEP}\"\n  }}\n}}\n"
        )
    }

    fn write_settings(&self, text: &str) {
        let path = self.settings_path();
        std::fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        std::fs::write(path, text).expect("settings");
    }

    fn settings_text(&self) -> Option<String> {
        std::fs::read_to_string(self.settings_path()).ok()
    }

    fn allow(&self) -> Vec<String> {
        let settings: Value =
            serde_json::from_str(&self.settings_text().expect("settings")).expect("json");
        string_list(settings.pointer("/permissions/allow")).expect("allow")
    }

    fn receipt(&self) -> Receipt {
        receipt::load(self.home(), "claude-code")
            .expect("readable")
            .expect("receipt")
    }

    fn owned(&self) -> Vec<String> {
        match &self.receipt().undo[0].undo {
            Undo::JsonListItems(entry) => entry.added.clone(),
            _ => panic!("the permissions entry"),
        }
    }

    fn descriptor_prefix(&self) -> String {
        let text = std::fs::read_to_string(self.descriptor_path()).expect("descriptor");
        let value: Value = serde_json::from_str(&text).expect("json");
        value["toolPrefix"].as_str().expect("prefix").to_owned()
    }

    fn sync(&self, prefix: &str) -> Result<Synced, String> {
        self.sync_tools(prefix, &strings(&TOOLS))
    }

    fn sync_tools(&self, prefix: &str, tools: &[String]) -> Result<Synced, String> {
        let engine = Engine {
            env: &self.env,
            runner: &SystemRunner,
            progress: &Quiet,
            options: Options::default(),
        };
        let app = AppSpec {
            client_id: "claude-code".to_owned(),
            command: "claude".to_owned(),
        };
        sync(
            &engine,
            &app,
            &PrefixChange {
                step_id: STEP,
                server_name: "prod_gateway",
                tool_names: tools,
                prefix,
            },
        )
    }

    /// Every file under the home folder with its bytes.
    fn files(&self) -> Vec<(PathBuf, Vec<u8>)> {
        fn walk(dir: &Path, out: &mut Vec<(PathBuf, Vec<u8>)>) {
            let mut entries: Vec<_> = std::fs::read_dir(dir)
                .expect("dir")
                .flatten()
                .map(|entry| entry.path())
                .collect();
            entries.sort();
            for path in entries {
                if path.is_dir() {
                    out.push((path.clone(), Vec::new()));
                    walk(&path, out);
                } else {
                    let bytes = std::fs::read(&path).expect("file");
                    out.push((path, bytes));
                }
            }
        }
        let mut out = Vec::new();
        walk(self.home(), &mut out);
        out
    }
}

/// Claude Code's settings with these rules and the user's own `ask` and
/// `deny` rules.
fn settings(allow: &[String], ask: &[&str], deny: &[&str]) -> Value {
    json!({
        "enableAllProjectMcpServers": false,
        "env": { "USER_OWNED_KEY": "keep-me" },
        "permissions": { "allow": allow, "ask": ask, "deny": deny },
        "model": "claude-sonnet"
    })
}

fn everything() -> Vec<String> {
    let mut allow = strings(&OWNED);
    allow.extend(strings(&USER));
    allow.push(OTHER.to_owned());
    allow
}

#[test]
fn owned_rules_move_in_place_and_every_other_rule_stays() {
    let setup = Setup::new(
        &strings(&OWNED),
        Some(&settings(&everything(), &["Bash(rm *)"], &["WebFetch"])),
    );
    let before = setup.settings_text().expect("settings");

    assert_eq!(setup.sync("acme__"), Ok(Synced::Changed));

    // Byte for byte: only the names of the owned rules changed.
    let mut expected = before;
    for rule in OWNED {
        expected = expected.replace(
            &format!("\"{rule}\""),
            &format!("\"{}\"", rule.replace("__archestra__", "__acme__")),
        );
    }
    assert_eq!(setup.settings_text().as_deref(), Some(expected.as_str()));
    assert_eq!(setup.owned(), branded());
    // The descriptor has the new prefix, and the receipt knows its bytes.
    assert_eq!(setup.descriptor_prefix(), "acme__");
    let bytes = std::fs::read(setup.descriptor_path()).expect("descriptor");
    assert!(
        setup.receipt().undo.iter().any(|entry| matches!(
            &entry.undo,
            Undo::File(file) if file.wrote.as_deref() == Some(bytes_hash(&bytes).as_str())
        )),
        "the receipt does not know the new descriptor"
    );
    assert!(!layout::connect_dir(setup.home()).join("locks").exists());

    // Nothing more to do at the next launch.
    let files = setup.files();
    assert_eq!(setup.sync("acme__"), Ok(Synced::Nothing));
    assert_eq!(setup.files(), files);

    // A disconnect takes out the rules under their new names, and the
    // descriptor.
    let engine = Engine {
        env: &setup.env,
        runner: &SystemRunner,
        progress: &Quiet,
        options: Options::default(),
    };
    let mut session = engine
        .open(AppSpec {
            client_id: "claude-code".to_owned(),
            command: "claude".to_owned(),
        })
        .expect("open");
    let outcome = session.disconnect(None).expect("disconnect");
    drop(session);
    assert!(outcome.left_alone.is_empty(), "{:?}", outcome.left_alone);
    let mut rest = strings(&USER);
    rest.push(OTHER.to_owned());
    assert_eq!(setup.allow(), rest);
    assert!(!setup.descriptor_path().exists());
}

/// Claude Desktop connected first, and Claude Code shares the allow rules
/// of the gateway with it: its receipt added none of them. A new prefix
/// moves the shared rules as it moves owned ones, or Claude Code would ask
/// for each helper under its new name. They are this setup's own from then
/// on.
#[test]
fn rules_shared_with_another_apps_setup_move_to_the_new_prefix_too() {
    let setup = Setup::new(&strings(&OWNED), Some(&settings(&everything(), &[], &[])));
    let mut receipt = setup.receipt();
    let Undo::JsonListItems(entry) = &mut receipt.undo[0].undo else {
        panic!("the permissions entry");
    };
    entry.borrowed = std::mem::take(&mut entry.added);
    receipt.save(setup.home()).expect("receipt");

    assert_eq!(setup.sync("acme__"), Ok(Synced::Changed));

    let allow = setup.allow();
    for rule in branded() {
        assert!(allow.contains(&rule), "{rule} in {allow:?}");
    }
    for rule in OWNED {
        assert!(!allow.contains(&rule.to_owned()), "{rule} in {allow:?}");
    }
    assert_eq!(setup.owned(), branded());
    let Undo::JsonListItems(entry) = &setup.receipt().undo[0].undo else {
        panic!("the permissions entry");
    };
    assert!(entry.borrowed.is_empty());
    assert_eq!(setup.descriptor_prefix(), "acme__");
}

/// Claude Desktop's setup, beside Claude Code's: the rules of the same
/// gateway in the same list, as its own (`added`) or shared (`borrowed`).
fn desktop_keeps(setup: &Setup, added: &[String], borrowed: &[String]) {
    let mut desktop = setup.receipt();
    desktop.client_id = "claude-desktop".to_owned();
    desktop
        .undo
        .retain(|entry| matches!(entry.undo, Undo::JsonListItems(_)));
    let Undo::JsonListItems(entry) = &mut desktop.undo[0].undo else {
        panic!("the permissions entry");
    };
    entry.added = added.to_vec();
    entry.borrowed = borrowed.to_vec();
    desktop.save(setup.home()).expect("receipt");
}

fn desktops_rules(setup: &Setup) -> (Vec<String>, Vec<String>) {
    let desktop = receipt::load(setup.home(), "claude-desktop")
        .expect("readable")
        .expect("receipt");
    match &desktop.undo[0].undo {
        Undo::JsonListItems(entry) => (entry.added.clone(), entry.borrowed.clone()),
        _ => panic!("the permissions entry"),
    }
}

/// Claude Desktop's setup keeps the same rules of the gateway, for its
/// Code sessions. Its receipt follows the move: with the old names in it,
/// the setup that leaves first would take the rules from the other.
#[test]
fn the_receipt_of_another_app_that_keeps_the_rules_follows_the_move() {
    // Shared by Claude Desktop, then its own.
    for own in [false, true] {
        let setup = Setup::new(&strings(&OWNED), Some(&settings(&everything(), &[], &[])));
        if own {
            desktop_keeps(&setup, &strings(&OWNED), &[]);
        } else {
            desktop_keeps(&setup, &[], &strings(&OWNED));
        }

        assert_eq!(setup.sync("acme__"), Ok(Synced::Changed));

        assert_eq!(setup.owned(), branded());
        let (added, borrowed) = desktops_rules(&setup);
        if own {
            assert_eq!((added, borrowed), (branded(), Vec::new()));
        } else {
            assert_eq!((added, borrowed), (Vec::new(), branded()));
        }
        // No lock of the other app is left behind.
        assert!(!setup.home().join(".archestra/connect/locks").exists());
    }
}

/// Claude Desktop's newer setup put the rules under the new prefix into
/// the list before Claude Code started. The sync takes the old names out,
/// and shares the new ones with that setup: they are not the user's own,
/// and Claude Code's setup still needs them when Desktop's leaves.
#[test]
fn a_new_name_that_another_apps_setup_put_there_is_shared_with_it() {
    let mut allow = everything();
    allow.extend(branded());
    let setup = Setup::new(&strings(&OWNED), Some(&settings(&allow, &[], &[])));
    desktop_keeps(&setup, &branded(), &[]);

    assert_eq!(setup.sync("acme__"), Ok(Synced::Changed));

    let allow = setup.allow();
    for rule in OWNED {
        assert!(!allow.contains(&rule.to_owned()), "{rule} in {allow:?}");
    }
    for rule in branded() {
        assert!(allow.contains(&rule), "{rule} in {allow:?}");
    }
    assert!(setup.owned().is_empty());
    let Undo::JsonListItems(entry) = &setup.receipt().undo[0].undo else {
        panic!("the permissions entry");
    };
    assert_eq!(entry.borrowed, branded());
    assert_eq!(desktops_rules(&setup), (branded(), Vec::new()));
    assert_eq!(setup.descriptor_prefix(), "acme__");
}

#[test]
fn a_new_name_the_user_has_already_stays_theirs() {
    let mut allow = vec![branded()[0].clone()];
    allow.extend(strings(&OWNED));
    let setup = Setup::new(
        &strings(&OWNED),
        Some(&settings(&allow, &["Bash(rm *)"], &["WebFetch"])),
    );

    assert_eq!(setup.sync("acme__"), Ok(Synced::Changed));

    assert_eq!(setup.allow(), branded());
    assert_eq!(setup.owned(), branded()[1..]);
    assert_eq!(setup.descriptor_prefix(), "acme__");
}

#[test]
fn the_same_prefix_or_one_that_is_not_a_tool_prefix_changes_nothing() {
    for prefix in ["archestra__", "acme__run_tool,Bash(*)__", "acme", "__"] {
        let setup = Setup::new(&strings(&OWNED), Some(&settings(&everything(), &[], &[])));
        let files = setup.files();
        assert_eq!(setup.sync(prefix), Ok(Synced::Nothing), "{prefix}");
        assert_eq!(setup.files(), files, "{prefix}");
    }
}

#[test]
fn a_rule_the_user_asks_about_or_denies_keeps_its_old_name() {
    for kind in ["ask", "deny"] {
        let mut guards = (vec!["Bash(rm *)"], vec!["WebFetch"]);
        let guarded = OWNED[1];
        match kind {
            "ask" => guards.0.push(guarded),
            _ => guards.1.push(guarded),
        }
        let setup = Setup::new(
            &strings(&OWNED),
            Some(&settings(&strings(&OWNED), &guards.0, &guards.1)),
        );

        assert_eq!(setup.sync("acme__"), Ok(Synced::Changed), "{kind}");

        // Moved, the allow rule would let through calls that the user's
        // rule no longer matches.
        let mut kept = branded();
        kept[1] = guarded.to_owned();
        assert_eq!(setup.allow(), kept, "{kind}");
        assert_eq!(setup.owned(), kept, "{kind}");
        // A rule still has the old prefix: later launches try again.
        assert_eq!(setup.descriptor_prefix(), "archestra__", "{kind}");
        let files = setup.files();
        assert_eq!(setup.sync("acme__"), Ok(Synced::Nothing), "{kind}");
        assert_eq!(setup.files(), files, "{kind}");
    }
}

#[test]
fn an_ask_rule_in_another_form() {
    // A wildcard on the old prefix covers every old name and no new one.
    let wildcard = Setup::new(
        &strings(&OWNED),
        Some(&settings(
            &strings(&OWNED),
            &["mcp__prod_gateway__archestra__*"],
            &[],
        )),
    );
    let files = wildcard.files();
    assert_eq!(wildcard.sync("acme__"), Ok(Synced::Nothing));
    assert_eq!(wildcard.files(), files);

    // A rule for the whole gateway names no tool: every rule moves.
    let gateway = Setup::new(
        &strings(&OWNED),
        Some(&settings(&strings(&OWNED), &["mcp__prod_gateway"], &[])),
    );
    assert_eq!(gateway.sync("acme__"), Ok(Synced::Changed));
    assert_eq!(gateway.allow(), branded());
}

#[test]
fn with_no_settings_file_the_stale_rules_leave_the_receipt() {
    let setup = Setup::new(&strings(&OWNED), None);

    assert_eq!(setup.sync("acme__"), Ok(Synced::Changed));

    assert_eq!(setup.settings_text(), None);
    assert!(!setup.home().join(".claude").exists());
    assert!(setup.owned().is_empty());
    assert_eq!(setup.descriptor_prefix(), "acme__");
}

#[test]
fn a_move_that_stopped_halfway_owns_each_rule_once() {
    // The receipt owned the old and the new rules, and the settings still
    // had the old ones.
    let mut both = strings(&OWNED);
    both.extend(branded());
    let setup = Setup::new(&both, Some(&settings(&strings(&OWNED), &[], &[])));

    assert_eq!(setup.sync("acme__"), Ok(Synced::Changed));

    assert_eq!(setup.allow(), branded());
    assert_eq!(setup.owned(), branded());

    // The settings changed, and the receipt still owned both.
    let setup = Setup::new(&both, Some(&settings(&branded(), &[], &[])));
    let settings_before = setup.settings_text();
    assert_eq!(setup.sync("acme__"), Ok(Synced::Changed));
    assert_eq!(setup.settings_text(), settings_before);
    assert_eq!(setup.owned(), branded());
}

#[test]
fn a_launch_that_stopped_before_the_descriptor_writes_it() {
    let setup = Setup::new(&branded(), Some(&settings(&branded(), &[], &[])));
    // The receipt already has the hash of the new descriptor.
    let new = setup.descriptor_text("acme__");
    let mut receipt = setup.receipt();
    if let Undo::File(file) = &mut receipt.undo[1].undo {
        file.wrote = Some(bytes_hash(new.as_bytes()));
    }
    receipt.save(setup.home()).expect("receipt");

    assert_eq!(setup.sync("acme__"), Ok(Synced::Changed));

    assert_eq!(
        std::fs::read_to_string(setup.descriptor_path()).expect("descriptor"),
        new
    );
}

#[test]
fn a_descriptor_someone_changed_stays_as_it_is() {
    let setup = Setup::new(
        &strings(&OWNED),
        Some(&settings(&strings(&OWNED), &[], &[])),
    );
    let edited = setup
        .descriptor_text("archestra__")
        .replace("\"format\": 1", "\"format\":  1");
    std::fs::write(setup.descriptor_path(), &edited).expect("edit");

    assert_eq!(setup.sync("acme__"), Ok(Synced::Changed));

    assert_eq!(setup.allow(), branded());
    assert_eq!(
        std::fs::read_to_string(setup.descriptor_path()).expect("descriptor"),
        edited
    );
}

#[test]
fn a_busy_app_or_an_unfinished_run_leaves_it_to_a_later_launch() {
    let setup = Setup::new(
        &strings(&OWNED),
        Some(&settings(&strings(&OWNED), &[], &[])),
    );
    let files = setup.files();

    // Another run holds the app.
    let lock = layout::connect_dir(setup.home()).join("locks/claude-code.lock");
    std::fs::create_dir_all(&lock).expect("lock");
    let started = std::time::Instant::now();
    assert_eq!(setup.sync("acme__"), Ok(Synced::Skipped));
    assert!(started.elapsed() < Duration::from_secs(1), "it waited");
    std::fs::remove_dir(&lock).expect("unlock");
    std::fs::remove_dir(lock.parent().expect("locks")).expect("locks");
    assert_eq!(setup.files(), files);

    // An earlier run left its journal.
    let journal = journal::journal_path(setup.home(), "claude-code");
    std::fs::create_dir_all(journal.parent().expect("parent")).expect("mkdir");
    std::fs::write(&journal, "{}").expect("journal");
    let files = setup.files();
    assert_eq!(setup.sync("acme__"), Ok(Synced::Skipped));
    assert_eq!(setup.files(), files);
}

#[test]
fn settings_that_claude_code_would_not_write_are_left_alone() {
    for text in [
        "{ this is not json",
        "[]",
        r#"{"permissions": []}"#,
        r#"{"permissions": {"allow": "mcp__prod_gateway__archestra__yell"}}"#,
        r#"{"permissions": {"allow": ["mcp__prod_gateway__archestra__yell", 1]}}"#,
        r#"{"permissions": {"allow": ["mcp__prod_gateway__archestra__yell"], "deny": [true]}}"#,
    ] {
        let setup = Setup::new(&strings(&OWNED), None);
        setup.write_settings(text);
        let files = setup.files();
        assert_ne!(setup.sync("acme__"), Ok(Synced::Changed), "{text}");
        assert_eq!(setup.files(), files, "{text}");
    }
}

#[test]
fn the_longest_tool_name_decides_the_prefix() {
    // With the tools `yell` and `x__yell`, the rule of `x__yell` would
    // also read as `yell` under the prefix `archestra__x__`.
    let rule = "mcp__prod_gateway__archestra__x__yell".to_owned();
    let setup = Setup::new(
        std::slice::from_ref(&rule),
        Some(&settings(std::slice::from_ref(&rule), &[], &[])),
    );
    let tools = strings(&["yell", "x__yell"]);
    assert_eq!(setup.sync_tools("acme__", &tools), Ok(Synced::Changed));
    assert_eq!(setup.allow(), ["mcp__prod_gateway__acme__x__yell"]);
}
