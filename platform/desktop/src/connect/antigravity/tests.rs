//! Antigravity's plans as the backend renders them
//! (`tests/fixtures/antigravity-plans`), connected and disconnected in a
//! scratch home folder, with the real git and a marketplace on disk.

use std::process::Command;

use serde_json::Value;

use super::*;
use crate::connect::plan::{Action, Plan};
use crate::connect::progress::Recorder;
use crate::connect::transaction::{ConnectRequest, Engine};
use crate::connect::{Hooks, Options, Stop, StopAt, SystemRunner};

const BASE_URL: &str = "https://archestra.example.com";
const PLUGIN: &str = ".gemini/config/plugins/acme-skills";
const CONFIG: &str = ".gemini/config/mcp_config.json";

struct Run {
    home: tempfile::TempDir,
    marketplace: tempfile::TempDir,
    env: Environment,
    progress: Recorder,
}

impl Run {
    fn new() -> Self {
        let home = tempfile::tempdir().expect("home");
        let run = Self {
            env: Environment::new(home.path()).with("PATH", std::env::var("PATH").expect("a PATH")),
            home,
            marketplace: tempfile::tempdir().expect("marketplace"),
            progress: Recorder::default(),
        };
        run.git(&["init", "--quiet"]);
        run.publish(&[
            (
                "plugins/acme-skills/skills/review/SKILL.md",
                Some("review 1"),
            ),
            (
                "plugins/acme-skills/skills/review/scripts/run.sh",
                Some("run 1"),
            ),
            ("plugins/acme-skills/skills/old/SKILL.md", Some("old")),
            // Of other apps: not a part of the plugin.
            ("plugins/acme-skills/.claude-plugin/plugin.json", Some("{}")),
            ("plugins/other/skills/other/SKILL.md", Some("other")),
        ]);
        run
    }

    fn git(&self, args: &[&str]) {
        let output = Command::new("git")
            .arg("-C")
            .arg(self.marketplace.path())
            .args(["-c", "user.name=test", "-c", "user.email=test@example.com"])
            .args(["-c", "commit.gpgsign=false", "-c", "core.autocrlf=false"])
            .args(args)
            .output()
            .expect("git");
        assert!(output.status.success(), "{output:?}");
    }

    /// A commit with these files. `None`: the file goes.
    fn publish(&self, files: &[(&str, Option<&str>)]) {
        for (rel, text) in files {
            let path = place(self.marketplace.path(), rel);
            match text {
                Some(text) => {
                    std::fs::create_dir_all(path.parent().expect("folder")).expect("folder");
                    std::fs::write(path, text).expect("write");
                }
                None => std::fs::remove_file(path).expect("remove"),
            }
        }
        self.git(&["add", "--all"]);
        self.git(&["commit", "--quiet", "--message", "skills"]);
    }

    /// The plan of the backend, with the marketplace on disk.
    fn plan(&self) -> Plan {
        let mut plan = fixture("all-macos");
        for step in &mut plan.steps {
            if let Action::AntigravityPlugin(plugin) = &mut step.action {
                plugin.clone_url = self.url();
            }
        }
        plan
    }

    fn url(&self) -> String {
        reqwest::Url::from_file_path(self.marketplace.path())
            .expect("url")
            .to_string()
    }

    fn engine(&self, hooks: Hooks) -> Engine<'_> {
        Engine {
            env: &self.env,
            runner: &SystemRunner,
            progress: &self.progress,
            options: Options {
                hooks,
                ..Options::default()
            },
        }
    }

    fn connect_with(&self, plan: &Plan, hooks: Hooks) -> Result<(), String> {
        let engine = self.engine(hooks);
        let app = crate::connect::apps::find(CLIENT_ID).expect("Antigravity");
        let mut session = engine.open(app.spec()).map_err(|error| error.to_string())?;
        session
            .connect(
                plan,
                &ConnectRequest {
                    base_url: BASE_URL.to_owned(),
                    ..ConnectRequest::default()
                },
            )
            .map(|_| ())
            .map_err(|error| error.to_string())
    }

    fn connect(&self) {
        self.connect_with(&self.plan(), Hooks::default())
            .expect("connect");
    }

    fn disconnect(&self) -> Vec<LeftAlone> {
        let engine = self.engine(Hooks::default());
        let app = crate::connect::apps::find(CLIENT_ID).expect("Antigravity");
        let mut session = engine.open(app.spec()).expect("open");
        session.disconnect(None).expect("disconnect").left_alone
    }

    fn disconnect_part(&self, part: crate::connect::plan::Part) {
        let engine = self.engine(Hooks::default());
        let app = crate::connect::apps::find(CLIENT_ID).expect("Antigravity");
        let mut session = engine.open(app.spec()).expect("open");
        session.disconnect_parts(&[part]).expect("disconnect");
    }

    fn write(&self, rel: &str, text: &str) {
        let path = place(self.home.path(), rel);
        std::fs::create_dir_all(path.parent().expect("folder")).expect("folder");
        std::fs::write(path, text).expect("write");
    }

    fn read(&self, rel: &str) -> Option<String> {
        std::fs::read_to_string(place(self.home.path(), rel)).ok()
    }

    /// Every file and folder of the home folder, but the program's own.
    fn tree(&self) -> BTreeMap<String, Option<Vec<u8>>> {
        fn walk(root: &Path, at: &Path, out: &mut BTreeMap<String, Option<Vec<u8>>>) {
            for entry in std::fs::read_dir(at).expect("folder").flatten() {
                let path = entry.path();
                let rel = path.strip_prefix(root).expect("inside");
                let rel = rel.to_string_lossy().replace('\\', "/");
                if rel == ".archestra" {
                    continue;
                }
                if path.is_dir() {
                    walk(root, &path, out);
                    out.insert(rel, None);
                } else {
                    out.insert(rel, Some(std::fs::read(&path).expect("read")));
                }
            }
        }
        let mut out = BTreeMap::new();
        walk(self.home.path(), self.home.path(), &mut out);
        out
    }

    fn folder(&self) -> PathBuf {
        connected_plugin(self.home.path()).expect("connected").1
    }

    fn state(&self) -> State {
        State::load(self.home.path(), &self.folder())
            .expect("read")
            .expect("a state")
    }

    fn refresh_after(&self, seconds: u64) -> Result<Refreshed, String> {
        let now = self.state().refreshed_at + seconds;
        refresh(self.home.path(), &SystemRunner, now)
    }
}

fn fixture(name: &str) -> Plan {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/antigravity-plans")
        .join(format!("antigravity-{name}.json"));
    Plan::from_json(&std::fs::read_to_string(path).expect("fixture")).expect("plan")
}

#[test]
fn every_plan_of_the_backend_is_one_that_the_program_takes() {
    for name in [
        "all-macos",
        "all-windows",
        "mcp-only-linux",
        "no-grant-macos",
    ] {
        assert_eq!(fixture(name).client_id, CLIENT_ID, "{name}");
    }
}

#[test]
fn a_connect_adds_tools_and_skills_and_a_disconnect_takes_only_them() {
    let run = Run::new();
    run.write(
        CONFIG,
        "{\n  \"mcpServers\": {\n    \"mine\": { \"command\": \"mine\" }\n  }\n}\n",
    );
    run.write(".gemini/config/plugins/mine/plugin.json", "{}");
    let before = run.tree();

    run.connect();

    let config: Value = serde_json::from_str(&run.read(CONFIG).expect("config")).expect("json");
    assert_eq!(config["mcpServers"]["mine"]["command"], "mine");
    assert_eq!(
        config["mcpServers"]["prod_gateway"],
        json!({
            "command": crate::layout::program_path(run.home.path()).to_string_lossy(),
            "args": [
                "mcp-gateway", "--url", BASE_URL,
                "--resource", "https://archestra.example.com/v1/mcp/prod-gateway",
            ],
        })
    );
    let files: Vec<String> = run
        .tree()
        .into_iter()
        .filter(|(rel, bytes)| rel.starts_with(PLUGIN) && bytes.is_some())
        .map(|(rel, _)| rel[PLUGIN.len() + 1..].to_owned())
        .collect();
    assert_eq!(
        files,
        [
            "plugin.json",
            "skills/old/SKILL.md",
            "skills/review/SKILL.md",
            "skills/review/scripts/run.sh",
        ]
    );
    let manifest: Value = serde_json::from_str(
        &run.read(&format!("{PLUGIN}/plugin.json"))
            .expect("manifest"),
    )
    .expect("json");
    assert_eq!(manifest["name"], "acme-skills");
    // The fetch leaves nothing behind, and the address is in no file that
    // Antigravity or git keeps.
    let url = run.url();
    assert!(
        run.tree()
            .values()
            .flatten()
            .all(|bytes| { !String::from_utf8_lossy(bytes).contains(&url) })
    );
    let own: Vec<String> = std::fs::read_dir(own_folder(run.home.path()))
        .expect("own folder")
        .flatten()
        .map(|entry| entry.file_name().to_string_lossy().into_owned())
        .collect();
    assert!(
        own.iter().all(|name| !name.starts_with("fetch-")),
        "{own:?}"
    );

    assert!(run.disconnect().is_empty());
    assert_eq!(run.tree(), before);
    assert!(!own_folder(run.home.path()).exists());
}

#[test]
fn a_connect_again_takes_the_new_skills_and_keeps_what_someone_added() {
    let run = Run::new();
    run.connect();
    run.write(&format!("{PLUGIN}/skills/mine/SKILL.md"), "mine");
    run.publish(&[
        (
            "plugins/acme-skills/skills/review/SKILL.md",
            Some("review 2"),
        ),
        ("plugins/acme-skills/skills/old/SKILL.md", None),
    ]);

    run.connect();

    let review = format!("{PLUGIN}/skills/review/SKILL.md");
    assert_eq!(run.read(&review).as_deref(), Some("review 2"));
    assert!(!place(run.home.path(), &format!("{PLUGIN}/skills/old")).exists());

    // What a person changed or added stays at the disconnect; the changed
    // file is named, since the setup made it.
    run.write(&review, "changed by hand");
    let left: Vec<PathBuf> = run.disconnect().into_iter().map(|left| left.file).collect();
    assert_eq!(left, [place(run.home.path(), &review)]);
    assert_eq!(run.read(&review).as_deref(), Some("changed by hand"));
    assert!(
        run.read(&format!("{PLUGIN}/skills/mine/SKILL.md"))
            .is_some()
    );
    assert!(run.read(&format!("{PLUGIN}/plugin.json")).is_none());
}

#[test]
fn a_plugin_of_someone_else_in_its_place_stays_and_the_connect_fails() {
    let run = Run::new();
    run.write(&format!("{PLUGIN}/plugin.json"), "{\"name\":\"theirs\"}");
    let before = run.tree();

    let error = run
        .connect_with(&run.plan(), Hooks::default())
        .expect_err("refused");

    assert!(error.contains("plugin.json is there already"), "{error}");
    assert_eq!(run.tree(), before);
}

#[cfg(unix)]
#[test]
fn it_writes_through_no_link_in_the_plugins_folder() {
    let run = Run::new();
    let elsewhere = tempfile::tempdir().expect("elsewhere");
    run.write(&format!("{PLUGIN}/notes.txt"), "mine");
    std::os::unix::fs::symlink(
        elsewhere.path(),
        place(run.home.path(), &format!("{PLUGIN}/skills")),
    )
    .expect("link");

    let error = run
        .connect_with(&run.plan(), Hooks::default())
        .expect_err("refused");

    assert!(error.contains("is a link"), "{error}");
    assert_eq!(
        std::fs::read_dir(elsewhere.path()).expect("read").count(),
        0
    );
}

#[test]
fn a_marketplace_that_does_not_answer_changes_nothing_and_is_not_named() {
    let run = Run::new();
    let before = run.tree();
    let mut plan = run.plan();
    let gone = "http://token:archestra_skc_secret@127.0.0.1:9/skills/repo.git";
    for step in &mut plan.steps {
        if let Action::AntigravityPlugin(plugin) = &mut step.action {
            plugin.clone_url = gone.to_owned();
        }
    }

    let error = run
        .connect_with(&plan, Hooks::default())
        .expect_err("no answer");

    assert!(error.contains("git did not fetch them"), "{error}");
    assert!(!error.contains("archestra_skc_secret"), "{error}");
    assert!(!run.progress.text().contains("archestra_skc_secret"));
    assert_eq!(run.tree(), before);
}

#[test]
fn a_run_that_fails_after_the_skills_puts_back_what_was_there() {
    let run = Run::new();
    let before = run.tree();
    let skills = run
        .plan()
        .steps
        .iter()
        .position(|step| matches!(step.action, Action::AntigravityPlugin(_)))
        .expect("the step");
    let fails = || Hooks {
        fault: Some(Stop {
            step: skills,
            at: StopAt::AfterChange,
        }),
        ..Hooks::default()
    };

    run.connect_with(&run.plan(), fails())
        .expect_err("a first setup");
    assert_eq!(run.tree(), before);

    // An update that fails: the skills stay, with the address of before.
    run.connect();
    let url = link::read(run.home.path(), &run.folder()).expect("read");
    let other = Run::new();
    run.connect_with(&other.plan(), fails())
        .expect_err("an update");
    assert!(
        run.read(&format!("{PLUGIN}/skills/review/SKILL.md"))
            .is_some()
    );
    assert_eq!(
        link::read(run.home.path(), &run.folder()).expect("read"),
        url
    );
    run.disconnect();
    assert_eq!(run.tree(), before);
}

#[test]
fn the_agent_brings_new_skills_once_a_day() {
    let run = Run::new();
    assert_eq!(
        refresh(run.home.path(), &SystemRunner, now_seconds()),
        Ok(Refreshed::NotNow),
        "not connected"
    );
    run.connect();
    run.publish(&[("plugins/acme-skills/skills/new/SKILL.md", Some("new"))]);
    let new = format!("{PLUGIN}/skills/new/SKILL.md");

    assert_eq!(run.refresh_after(60), Ok(Refreshed::NotNow));
    assert!(run.read(&new).is_none());

    assert_eq!(
        run.refresh_after(REFRESH_INTERVAL_SECONDS),
        Ok(Refreshed::Done)
    );
    assert_eq!(run.read(&new).as_deref(), Some("new"));

    // While a run has Antigravity, the agent leaves it alone.
    let timings = crate::connect::Timings::default();
    let lock = AppLock::acquire(
        &crate::connect::transaction::lock_path(&run.env, CLIENT_ID),
        Duration::ZERO,
        timings.app_lock_stale,
        timings.app_lock_refresh,
    )
    .expect("the lock");
    assert_eq!(
        run.refresh_after(REFRESH_INTERVAL_SECONDS),
        Ok(Refreshed::NotNow)
    );
    drop(lock);

    run.disconnect();
    assert!(run.read(&new).is_none());
}

/// One part at a time, on a computer that had no folder of Antigravity: the
/// tools go first, and the last part takes the folders with it.
#[test]
fn the_parts_come_off_alone_and_leave_no_empty_folder() {
    use crate::connect::plan::Part;
    let run = Run::new();
    let before = run.tree();
    run.connect();

    run.disconnect_part(Part::Tools);
    assert!(run.read(CONFIG).is_none());
    assert!(run.read(&format!("{PLUGIN}/plugin.json")).is_some());

    run.disconnect_part(Part::Skills);
    assert_eq!(run.tree(), before);
}
