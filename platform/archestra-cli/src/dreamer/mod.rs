//! The dreamer: finds what repeats in a person's coding agent sessions and
//! proposes changes to their agent setup. This module is its part on a
//! device: `archestra dreamer mine` reviews the person's Claude Code sessions
//! with the Miner of `dreamer_core`, one `claude -p` call per part of a
//! session, and sends Archestra a record of each session and the person's
//! agent setup. Archestra does the rest.
//!
//! A person connects the device with their API key (`dreamer connect`). A
//! second run reviews only the new prompts of a session that grew, and none
//! of one that did not change.
//!
//! The feature is off by default. It is on for a device whose
//! `~/.archestra/config.yaml` says so:
//!
//! ```yaml
//! dreamer:
//!   enabled: true
//! ```

mod api;
mod git;
mod mine;
mod setup;
mod state;

use std::fs;
use std::io::{self, IsTerminal, Write};
use std::path::Path;
use std::process::ExitCode;
use std::sync::Arc;

use dreamer_core::{ClaudeCode, Part, Session, SessionSource};
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

use crate::rooms::Failure;
use api::{Archestra, BATCH, RecordBody};
use mine::Reviewed;
use state::{Connection, Mined, Store, is_file_name, to_review};

/// The variable `dreamer connect` reads the API key from, when it is set.
const API_KEY_VARIABLE: &str = "ARCHESTRA_API_KEY";
/// The newest sessions with a record that `mine` looks at.
pub const DEFAULT_LIMIT: usize = 500;
/// The sessions `mine` reviews at the same time.
pub const DEFAULT_JOBS: usize = 8;

/// An `archestra dreamer` command.
#[derive(Debug, PartialEq, Eq)]
pub enum DreamerCommand {
    Connect { url: String },
    Mine { limit: usize, jobs: usize },
}

#[derive(Debug, thiserror::Error)]
pub enum DreamerError {
    #[error("{0}")]
    Message(String),
    #[error(transparent)]
    Archestra(#[from] Failure),
    #[error("cannot read or write the files of the dreamer: {0}")]
    Io(#[from] io::Error),
    #[error("the home folder of the user is not known")]
    NoHome,
}

type Result<T> = std::result::Result<T, DreamerError>;

fn fail<T>(text: impl Into<String>) -> Result<T> {
    Err(DreamerError::Message(text.into()))
}

/// The dreamer is on for this device: its config file says so.
pub fn enabled() -> bool {
    std::env::home_dir().is_some_and(|home| enabled_in(&home))
}

/// The part of `~/.archestra/config.yaml` that this module reads.
#[derive(Default, serde::Deserialize)]
#[serde(default)]
struct DeviceConfig {
    dreamer: DreamerConfig,
}

#[derive(Default, serde::Deserialize)]
#[serde(default)]
struct DreamerConfig {
    enabled: bool,
}

/// No file, or one that cannot be read, is the dreamer off.
pub(crate) fn enabled_in(home: &Path) -> bool {
    fs::read_to_string(crate::layout::device_config_path(home))
        .ok()
        .and_then(|text| serde_saphyr::from_str::<DeviceConfig>(&text).ok())
        .is_some_and(|config| config.dreamer.enabled)
}

/// Runs an `archestra dreamer` command.
pub fn run(command: DreamerCommand) -> Result<ExitCode> {
    let home = std::env::home_dir().ok_or(DreamerError::NoHome)?;
    let runtime = tokio::runtime::Builder::new_multi_thread()
        .enable_all()
        .build()?;
    runtime.block_on(async {
        match command {
            DreamerCommand::Connect { url } => {
                // A wrong address is said before the key is asked for.
                crate::rooms::api::base(&url).map_err(DreamerError::Message)?;
                connect(&home, &url, &api_key()?).await?;
                Ok(ExitCode::SUCCESS)
            }
            DreamerCommand::Mine { limit, jobs } => mine(&home, limit, jobs).await,
        }
    })
}

/// Forgets the connection when it used the login, which ended. One made
/// with a key stays. What the dreamer has of each session stays.
pub(crate) fn forget_login(home: &Path) -> io::Result<()> {
    let store = Store::new(home);
    match store.connection() {
        Ok(Some(connection)) if connection.login => store.remove_connection(),
        _ => Ok(()),
    }
}

/// Connects with the login of `archestra login`: no key.
pub(crate) async fn connect_with_login(home: &Path, url: &str) -> Result<()> {
    connect_as(home, url, None).await
}

/// Connects to an Archestra with the person's API key.
async fn connect(home: &Path, url: &str, key: &str) -> Result<()> {
    connect_as(home, url, Some(key)).await
}

/// `key`: the API key, or `None` to use the login. Either is tried before
/// it is kept.
async fn connect_as(home: &Path, url: &str, key: Option<&str>) -> Result<()> {
    let url = crate::rooms::api::base(url).map_err(DreamerError::Message)?;
    let connection = Connection {
        url: url.clone(),
        key: key.unwrap_or_default().to_owned(),
        login: key.is_none(),
    };
    match Archestra::of(home, &connection).await?.check().await {
        Ok(()) => {}
        Err(failure) if failure.is_status(404) => {
            return fail(format!(
                "the dreamer is not turned on in the Archestra at {url}; its administrator sets ARCHESTRA_DREAMER_ENABLED=true there"
            ));
        }
        Err(failure) => return Err(failure.into()),
    }
    Store::new(home).save_connection(&connection)?;
    println!(
        "Connected to {url}. `archestra dreamer mine` sends it the records of your Claude Code sessions."
    );
    Ok(())
}

/// The API key: from the variable, or one line of standard input, which a
/// terminal does not show. Never an argument, which would land in the shell
/// history.
fn api_key() -> Result<String> {
    let key = match std::env::var(API_KEY_VARIABLE) {
        Ok(key) if !key.trim().is_empty() => key,
        _ => crate::rooms::key_input::read()?,
    };
    let key = key.trim().to_owned();
    if key.is_empty() || key.chars().any(char::is_control) {
        return fail(format!(
            "give the API key on standard input or in {API_KEY_VARIABLE}"
        ));
    }
    Ok(key)
}

/// A session to review now.
struct Todo {
    id: String,
    session: Session,
    parts: Vec<Part>,
    before: Option<Mined>,
}

/// The reviews of one run that failed. Private sessions are not counted: the
/// output never mentions them.
#[derive(Default)]
struct Counts {
    failed: usize,
    /// Records Archestra took as they were reviewed.
    sent: u64,
    /// Records kept here because sending them failed.
    unsent: usize,
    /// Why the last session that failed did.
    last_failure: Option<String>,
}

/// Sends Archestra the agent setup and the records it does not have yet, then
/// reviews the newest sessions and sends each record as soon as it is ready.
async fn mine(home: &Path, limit: usize, jobs: usize) -> Result<ExitCode> {
    let store = Store::new(home);
    let Some(connection) = store.connection()? else {
        return fail("not connected to Archestra; run `archestra login --url <url>`");
    };
    let archestra = Archestra::of(home, &connection).await?;
    let Some(_lock) = store.lock_mining()? else {
        return fail("`archestra dreamer mine` runs already on this device");
    };

    let todo = pick(home, &store, limit);
    if !confirm(&plan(&connection.url))? {
        eprintln!("Stopped: nothing was reviewed or sent.");
        return Ok(ExitCode::SUCCESS);
    }
    // The setup first, then whatever an earlier run did not send, then each
    // session as soon as it is reviewed.
    let setup = send_setup(home, &store, &archestra, &todo).await;
    if let Err(error) = &setup {
        eprintln!("The agent setup was not sent: {error}.");
    }
    let earlier = send_records(&store, &archestra, &connection.url).await?;
    let counts = review_all(&store, &archestra, &connection.url, todo, jobs).await?;

    let mut line = format!("Sent {} records", earlier + counts.sent);
    line += if setup.is_ok() {
        " and the agent setup."
    } else {
        "; the agent setup was not sent."
    };
    line += &format!(" Failed: {}", counts.failed);
    if let Some(why) = &counts.last_failure {
        line += &format!(" (the last: {why})");
    }
    if counts.unsent > 0 {
        line += &format!(". Not sent: {}; the next run sends them", counts.unsent);
    }
    eprintln!("{line}.");
    setup?;
    Ok(ExitCode::SUCCESS)
}

/// What `mine` is about to do, said before it starts.
fn plan(url: &str) -> String {
    format!(
        "Will review your Claude Code sessions and send their records and your agent setup (CLAUDE.md files and skills) to {url}.\nSkipped and never sent: sessions about health or medical data, personal data, personal or family life, personal or company finances, or internal company matters."
    )
}

/// Says the plan and asks whether to go on. Only a terminal can answer.
fn confirm(plan: &str) -> Result<bool> {
    if !io::stdin().is_terminal() {
        return fail("`archestra dreamer mine` asks before it starts; run it in a terminal");
    }
    let mut err = io::stderr();
    write!(err, "{plan}\nContinue? [y/N] ")?;
    err.flush()?;
    let mut answer = String::new();
    io::stdin().read_line(&mut answer)?;
    Ok(is_yes(&answer))
}

fn is_yes(answer: &str) -> bool {
    matches!(answer.trim().to_lowercase().as_str(), "y" | "yes")
}

/// The newest sessions that have a record or get one, at most `limit`, and
/// of those the ones with prompts to review. A session too short for a
/// record does not count.
fn pick(home: &Path, store: &Store, limit: usize) -> Vec<Todo> {
    let mut todo = Vec::new();
    let mut counted = 0;
    for (id, path) in mine::session_files(home) {
        if counted >= limit {
            break;
        }
        if !is_file_name(&id) {
            continue;
        }
        let before = store.mined(&id);
        if before.as_ref().is_some_and(Mined::is_private) {
            counted += 1;
            continue;
        }
        let Ok(bytes) = fs::read(&path) else {
            continue;
        };
        let session = ClaudeCode.read(&id, &bytes);
        if dreamer_core::parts(&session).is_empty() {
            continue;
        }
        counted += 1;
        let parts = to_review(&session, before.as_ref());
        if !parts.is_empty() {
            todo.push(Todo {
                id,
                session,
                parts,
                before,
            });
        }
    }
    todo
}

/// Reviews the sessions, `jobs` at the same time, keeps each one's record as
/// it ends and sends it to Archestra right away. A session that fails keeps
/// what it had; a record that cannot be sent waits for the next run.
async fn review_all(
    store: &Store,
    archestra: &Archestra,
    url: &str,
    todo: Vec<Todo>,
    jobs: usize,
) -> Result<Counts> {
    let mut progress = Progress::new(todo.len());
    let permits = Arc::new(Semaphore::new(jobs.max(1)));
    let mut running = JoinSet::new();
    for item in todo {
        let permits = Arc::clone(&permits);
        running.spawn(async move {
            let _permit = permits.acquire_owned().await;
            let before = item.before.as_ref().and_then(|mined| mined.record.clone());
            let reviewed = mine::review(&item.session, &item.parts, before, mine::ask_claude).await;
            (item, reviewed)
        });
    }
    let mut counts = Counts::default();
    while let Some(joined) = running.join_next().await {
        progress.step();
        let (item, reviewed) = match joined {
            Ok(done) => done,
            Err(error) => {
                counts.failed += 1;
                counts.last_failure = Some(error.to_string());
                continue;
            }
        };
        let mined = match reviewed {
            Reviewed::Record(record) => {
                let repo = git::remote(&item.session.cwd);
                Mined {
                    cwd: item.session.cwd.clone(),
                    reviewed: item.session.prompts,
                    body: Some(mine::body(&item.session, &record, repo)),
                    record: Some(record),
                    skipped: None,
                    sent_to: String::new(),
                }
            }
            // A private session is noted here only, so that it is not
            // reviewed again; it is never sent and never shown.
            Reviewed::Private(why) => Mined::private(item.session.prompts, why),
            Reviewed::Failed(failure) => {
                counts.failed += 1;
                counts.last_failure = Some(failure.to_string());
                continue;
            }
        };
        store.save_mined(&item.id, &mined)?;
        if let Some(body) = &mined.body {
            match archestra.send(&[body]).await {
                Ok(saved) => {
                    counts.sent += saved.created + saved.updated;
                    let sent = Mined {
                        sent_to: url.to_owned(),
                        ..mined
                    };
                    store.save_mined(&item.id, &sent)?;
                }
                Err(_) => counts.unsent += 1,
            }
        }
    }
    progress.finish();
    Ok(counts)
}

/// Sends the records that the Archestra at `url` does not have, `BATCH` at a
/// time, and notes each batch as sent. Returns how many Archestra took. A
/// private session has no record to send.
async fn send_records(store: &Store, archestra: &Archestra, url: &str) -> Result<u64> {
    let unsent: Vec<(String, Mined, RecordBody)> = store
        .all_mined()?
        .into_iter()
        .filter(|(_, mined)| mined.sent_to != url)
        .filter_map(|(id, mined)| {
            let body = mined.body.clone()?;
            Some((id, mined, body))
        })
        .collect();
    let mut sent = 0;
    for batch in unsent.chunks(BATCH) {
        let bodies: Vec<&RecordBody> = batch.iter().map(|(_, _, body)| body).collect();
        let saved = archestra.send(&bodies).await?;
        sent += saved.created + saved.updated;
        for (id, mined, _) in batch {
            let mined = Mined {
                sent_to: url.to_owned(),
                ..mined.clone()
            };
            store.save_mined(id, &mined)?;
        }
    }
    Ok(sent)
}

/// Sends the agent setup for the repos and folders of the sessions reviewed
/// before and of those about to be reviewed.
async fn send_setup(
    home: &Path,
    store: &Store,
    archestra: &Archestra,
    todo: &[Todo],
) -> Result<()> {
    let mut reviewed: Vec<(String, RecordBody)> = store
        .all_mined()?
        .into_iter()
        .filter_map(|(_, mined)| Some((mined.cwd, mined.body?)))
        .collect();
    reviewed.sort_by(|a, b| b.1.day.cmp(&a.1.day));
    let coming: Vec<(String, String)> = todo
        .iter()
        .map(|item| {
            let cwd = item.session.cwd.clone();
            let project = dreamer_core::project(&git::remote(&cwd));
            (cwd, project)
        })
        .collect();
    let sessions: Vec<(&str, &str)> = coming
        .iter()
        .map(|(cwd, project)| (cwd.as_str(), project.as_str()))
        .chain(
            reviewed
                .iter()
                .map(|(cwd, body)| (cwd.as_str(), body.project.as_str())),
        )
        .collect();
    let setup = setup::collect(home, &sessions);
    archestra.put_setup(&setup).await?;
    Ok(())
}

/// The sessions reviewed so far, on one line of a terminal.
struct Progress {
    done: usize,
    total: usize,
    shown: bool,
}

impl Progress {
    fn new(total: usize) -> Self {
        let progress = Self {
            done: 0,
            total,
            shown: total > 0 && io::stderr().is_terminal(),
        };
        progress.show();
        progress
    }

    fn step(&mut self) {
        self.done += 1;
        self.show();
    }

    fn show(&self) {
        if self.shown {
            let mut err = io::stderr();
            let _ = write!(err, "\rReviewing sessions: {}/{}", self.done, self.total);
            let _ = err.flush();
        }
    }

    fn finish(&self) {
        if self.shown {
            eprintln!();
        }
    }
}

#[cfg(test)]
mod tests {
    #[test]
    fn plan_says_where_records_go_and_which_sessions_are_skipped() {
        let plan = super::plan("https://a.example");
        assert!(plan.contains("to https://a.example."));
        assert!(plan.contains("Skipped and never sent: sessions about health or medical data"));
    }

    #[test]
    fn only_y_or_yes_goes_on() {
        for yes in ["y", "Y", "yes", " YES\n"] {
            assert!(super::is_yes(yes), "{yes:?}");
        }
        for no in ["", "\n", "n", "no", "yep", "y es"] {
            assert!(!super::is_yes(no), "{no:?}");
        }
    }

    use std::collections::BTreeMap;
    use std::sync::Mutex;

    use axum::extract::State as Shared;
    use axum::http::StatusCode;
    use axum::routing::{post, put};
    use axum::{Json, Router};
    use dreamer_core::{
        AgentSetup, PIPELINE_VERSION, Problem, Record, RuleFile, Skill, SkillScope, SkipReason,
        Task,
    };
    use serde_json::{Value, json};

    use super::*;

    /// The bodies an Archestra got.
    #[derive(Default)]
    struct Got {
        records: Vec<Value>,
        setups: Vec<Value>,
    }

    type Mock = Arc<Mutex<Got>>;

    async fn mock_archestra(dreamer_on: bool) -> (String, Mock) {
        let got = Mock::default();
        let list = move || async move {
            if dreamer_on {
                (StatusCode::OK, Json(json!({"data": [], "pagination": {}})))
            } else {
                (
                    StatusCode::NOT_FOUND,
                    Json(json!({"error": {"message": "Not Found"}})),
                )
            }
        };
        let records = |Shared(got): Shared<Mock>, Json(body): Json<Value>| async move {
            let created = body.as_array().unwrap().len();
            got.lock().unwrap().records.push(body);
            Json(json!({"created": created, "updated": 0}))
        };
        let setup = |Shared(got): Shared<Mock>, Json(body): Json<Value>| async move {
            got.lock().unwrap().setups.push(body);
            Json(json!({}))
        };
        let app = Router::new()
            .route("/api/dreamer/records", post(records).get(list))
            .route("/api/dreamer/setup", put(setup))
            .with_state(got.clone());
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
        let url = format!("http://{}", listener.local_addr().unwrap());
        tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
        (url, got)
    }

    /// A reviewed session with a made-up record.
    fn reviewed(id: &str) -> Mined {
        let session = Session {
            id: id.to_owned(),
            cwd: "/w/demo".into(),
            title: "Fix the build".into(),
            end: Some("2026-01-02T11:00:00Z".into()),
            prompts: 12,
            ..Session::default()
        };
        let record = Record {
            tasks: vec![Task {
                id: "t0".into(),
                did: "built the page".into(),
                skill: String::new(),
                steps: "ran the tests".into(),
            }],
            problems: vec![Problem {
                id: "p0".into(),
                what: "the login expired".into(),
                quote: "again?".into(),
                skill: "deploy".into(),
                needed: String::new(),
            }],
            ..Record::default()
        };
        Mined {
            cwd: session.cwd.clone(),
            reviewed: session.prompts,
            body: Some(mine::body(
                &session,
                &record,
                "git@example.com:org/demo.git".into(),
            )),
            record: Some(record),
            skipped: None,
            sent_to: String::new(),
        }
    }

    #[test]
    fn the_dreamer_is_on_where_the_config_file_of_the_device_says_so() {
        let home = tempfile::tempdir().unwrap();
        assert!(!enabled_in(home.path()));
        let config = crate::layout::device_config_path(home.path());
        fs::create_dir_all(config.parent().unwrap()).unwrap();
        for off in [
            "",
            "dreamer:\n  enabled: false\n",
            "rooms:\n  enabled: true\n",
        ] {
            fs::write(&config, off).unwrap();
            assert!(!enabled_in(home.path()), "{off:?}");
        }
        fs::write(
            &config,
            "rooms:\n  enabled: true\ndreamer:\n  enabled: true\n",
        )
        .unwrap();
        assert!(enabled_in(home.path()));
    }

    #[tokio::test]
    async fn connect_keeps_the_key_only_where_the_dreamer_is_on() {
        let home = tempfile::tempdir().unwrap();
        let (off, _) = mock_archestra(false).await;
        let refused = connect(home.path(), &off, "key").await.unwrap_err();
        assert!(
            refused
                .to_string()
                .contains("ARCHESTRA_DREAMER_ENABLED=true"),
            "{refused}"
        );
        assert_eq!(Store::new(home.path()).connection().unwrap(), None);

        let (on, _) = mock_archestra(true).await;
        connect(home.path(), &format!("{on}/"), "key")
            .await
            .unwrap();
        let kept = Store::new(home.path()).connection().unwrap().unwrap();
        assert_eq!((kept.url, kept.key), (on, "key".to_owned()));
    }

    #[tokio::test]
    async fn records_go_in_batches_of_200_each_once_and_never_a_private_one() {
        let home = tempfile::tempdir().unwrap();
        let store = Store::new(home.path());
        for n in 0..=BATCH {
            store
                .save_mined(&format!("s{n:03}"), &reviewed(&format!("s{n:03}")))
                .unwrap();
        }
        let private = Mined::private(4, SkipReason::Medical);
        store.save_mined("s999", &private).unwrap();
        let (url, got) = mock_archestra(true).await;
        let archestra = Archestra::new(&url, "key").unwrap();

        assert_eq!(send_records(&store, &archestra, &url).await.unwrap(), 201);
        assert_eq!(send_records(&store, &archestra, &url).await.unwrap(), 0);

        let got = got.lock().unwrap();
        let sizes: Vec<usize> = got
            .records
            .iter()
            .map(|b| b.as_array().unwrap().len())
            .collect();
        assert_eq!(sizes, [200, 1]);
        // The private session stays on this device only, and no body has a
        // field for it.
        let sessions: Vec<&Value> = got
            .records
            .iter()
            .flat_map(|b| b.as_array().unwrap())
            .collect();
        assert!(sessions.iter().all(|r| r["sessionId"] != "s999"));
        assert!(sessions.iter().all(|r| r.get("skipped").is_none()));
        assert_eq!(store.mined("s999"), Some(private));
        assert_eq!(
            got.records[0][0],
            json!({
                "sessionId": "s000",
                "repo": "git@example.com:org/demo.git",
                "project": "demo",
                "day": "2026-01-02",
                "title": "Fix the build",
                "promptsReviewed": 12,
                "minerVersion": PIPELINE_VERSION,
                "tasks": [{"id": "t0", "did": "built the page", "steps": "ran the tests"}],
                "problems": [{"id": "p0", "what": "the login expired", "quote": "again?",
                    "skill": "deploy"}],
            })
        );
    }

    #[tokio::test]
    async fn the_agent_setup_goes_in_camel_case() {
        let (url, got) = mock_archestra(true).await;
        let setup = AgentSetup {
            rule_files: vec![RuleFile {
                label: "demo: AGENTS.md (shared with the team)".into(),
                text: "Run the tests.".into(),
            }],
            skills: vec![Skill {
                name: "deploy".into(),
                scope: SkillScope::Repo("demo".into()),
                description: "Use when deploying.".into(),
                path: "~/code/demo/.claude/skills/deploy/SKILL.md".into(),
                text: "Steps.".into(),
            }],
            repo_roots: BTreeMap::from([("demo".into(), "~/code/demo".into())]),
        };

        Archestra::new(&url, "key")
            .unwrap()
            .put_setup(&setup)
            .await
            .unwrap();

        assert_eq!(
            got.lock().unwrap().setups,
            [json!({
                "ruleFiles": [{"label": "demo: AGENTS.md (shared with the team)",
                    "text": "Run the tests."}],
                "skills": [{"name": "deploy", "scope": {"repo": "demo"},
                    "description": "Use when deploying.",
                    "path": "~/code/demo/.claude/skills/deploy/SKILL.md", "text": "Steps."}],
                "repoRoots": {"demo": "~/code/demo"},
            })]
        );
    }
}
