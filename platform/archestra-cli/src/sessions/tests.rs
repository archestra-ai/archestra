//! The upload against a mock Archestra that keeps what it gets as the
//! contract of `/api/session-uploads` says.

use std::collections::{BTreeMap, HashSet};
use std::fs;
use std::io::Read as _;
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::Bytes;
use axum::extract::{Path as UrlPath, Query, State};
use axum::http::{HeaderMap, StatusCode};
use axum::response::{IntoResponse, Response};
use axum::routing::{get, post, put};
use serde_json::{Value, json};

use super::scan::tests::transcript;
use super::scan::touch;
use super::upload::{self, Retry};
use super::*;
use crate::bridge::backoff::Backoff;
use crate::bridge::config::{Config, ControlPlaneConfig};
use crate::contexts::Contexts;

const FAST: Retry = Retry {
    backoff: Backoff {
        initial: Duration::from_millis(1),
        max: Duration::from_millis(2),
    },
    tries: 3,
};

/// A file the mock has: its size, its SHA-256 and its bytes.
type Stored = (u64, String, Vec<u8>);

/// What the mock Archestra has and got.
#[derive(Default)]
struct Mock {
    /// The device keys it takes.
    tokens: HashSet<String>,
    /// The sign-ins it approved.
    sign_ins: usize,
    /// The files of each session it has: path to (size, sha256, bytes).
    files: BTreeMap<String, BTreeMap<String, Stored>>,
    /// The files each session announced.
    announced: BTreeMap<String, Vec<Value>>,
    /// The session bodies it got.
    bodies: Vec<Value>,
    /// The rule files and skills it has: path to (sha256, the item).
    setup: BTreeMap<String, (String, Value)>,
    setup_calls: usize,
    /// Each call: the method, the path and the key.
    calls: Vec<(String, String, String)>,
    /// The next calls of a file fail with 503.
    failing_files: usize,
    /// At the first refused key: the bridge's config file written again
    /// with a new key, as when the bridge signs in again (its path and its
    /// text).
    reconnect: Option<(PathBuf, String)>,
}

type Shared = Arc<Mutex<Mock>>;

/// The personal rule file as the upload names it: from `~`, with the
/// separator of this system.
fn personal_rules() -> String {
    "~/.claude/CLAUDE.md".replace('/', std::path::MAIN_SEPARATOR_STR)
}

fn lock(mock: &Shared) -> std::sync::MutexGuard<'_, Mock> {
    mock.lock().unwrap_or_else(|poison| poison.into_inner())
}

/// The key of a call, when the mock takes it.
fn admitted(mock: &Shared, headers: &HeaderMap, method: &str, path: &str) -> bool {
    let token = headers
        .get("authorization")
        .and_then(|value| value.to_str().ok())
        .and_then(|value| value.strip_prefix("Bearer "))
        .unwrap_or_default()
        .to_owned();
    let mut mock = lock(mock);
    mock.calls
        .push((method.to_owned(), path.to_owned(), token.clone()));
    let admitted = mock.tokens.contains(&token);
    if !admitted && let Some((config, text)) = mock.reconnect.take() {
        fs::write(config, text).unwrap();
    }
    admitted
}

fn refused() -> Response {
    (
        StatusCode::UNAUTHORIZED,
        axum::Json(json!({"error": {"message": "Unknown token"}})),
    )
        .into_response()
}

async fn state(State(mock): State<Shared>, headers: HeaderMap) -> Response {
    if !admitted(&mock, &headers, "GET", "state") {
        return refused();
    }
    let mock = lock(&mock);
    let sessions: Vec<Value> = mock
        .files
        .iter()
        .map(|(id, files)| {
            let files: Vec<Value> = files
                .iter()
                .map(|(path, (size, sha256, _))| json!({"path": path, "size": size, "sha256": sha256}))
                .collect();
            json!({"clientId": "claude-code", "sessionId": id, "files": files})
        })
        .collect();
    let setup: Vec<Value> = mock
        .setup
        .iter()
        .map(|(path, (sha256, _))| json!({"path": path, "sha256": sha256}))
        .collect();
    axum::Json(json!({"sessions": sessions, "setup": setup})).into_response()
}

async fn put_session(
    State(mock): State<Shared>,
    UrlPath((client, id)): UrlPath<(String, String)>,
    headers: HeaderMap,
    axum::Json(body): axum::Json<Value>,
) -> Response {
    if !admitted(&mock, &headers, "PUT", &format!("sessions/{client}/{id}")) {
        return refused();
    }
    let mut mock = lock(&mock);
    let announced = body["files"].as_array().cloned().unwrap_or_default();
    let have = mock.files.entry(id.clone()).or_default();
    let listed: HashSet<&str> = announced
        .iter()
        .filter_map(|file| file["path"].as_str())
        .collect();
    have.retain(|path, _| listed.contains(path.as_str()));
    let missing: Vec<&str> = announced
        .iter()
        .filter(|file| {
            let path = file["path"].as_str().unwrap_or_default();
            have.get(path).map(|(_, sha256, _)| sha256.as_str()) != file["sha256"].as_str()
        })
        .filter_map(|file| file["path"].as_str())
        .collect();
    let missing = json!({ "missing": missing });
    mock.announced.insert(id, announced);
    mock.bodies.push(body);
    axum::Json(missing).into_response()
}

#[derive(serde::Deserialize)]
struct FileQuery {
    path: String,
}

async fn put_file(
    State(mock): State<Shared>,
    UrlPath((client, id)): UrlPath<(String, String)>,
    Query(query): Query<FileQuery>,
    headers: HeaderMap,
    body: Bytes,
) -> Response {
    if !admitted(
        &mock,
        &headers,
        "PUT",
        &format!("files/{client}/{id}/{}", query.path),
    ) {
        return refused();
    }
    let mut mock = lock(&mock);
    if mock.failing_files > 0 {
        mock.failing_files -= 1;
        return StatusCode::SERVICE_UNAVAILABLE.into_response();
    }
    let announced = mock.announced.get(&id).and_then(|files| {
        files
            .iter()
            .find(|file| file["path"] == query.path.as_str())
            .cloned()
    });
    let Some(announced) = announced else {
        return StatusCode::NOT_FOUND.into_response();
    };
    let mut bytes = Vec::new();
    flate2::read::GzDecoder::new(&body[..])
        .read_to_end(&mut bytes)
        .unwrap();
    let sha256 = crate::program::sha256_hex(&bytes);
    let header = headers
        .get("x-archestra-sha256")
        .and_then(|value| value.to_str().ok());
    if Some(sha256.as_str()) != header || announced["sha256"] != sha256.as_str() {
        return StatusCode::UNPROCESSABLE_ENTITY.into_response();
    }
    let size = bytes.len() as u64;
    mock.files
        .entry(id)
        .or_default()
        .insert(query.path.clone(), (size, sha256.clone(), bytes));
    axum::Json(json!({"path": query.path, "size": size, "sha256": sha256})).into_response()
}

async fn put_setup(
    State(mock): State<Shared>,
    headers: HeaderMap,
    axum::Json(body): axum::Json<Value>,
) -> Response {
    if !admitted(&mock, &headers, "PUT", "setup") {
        return refused();
    }
    let mut mock = lock(&mock);
    mock.setup_calls += 1;
    let items = body["items"].as_array().cloned().unwrap_or_default();
    let missing: Vec<String> = items
        .iter()
        .filter(|item| {
            item.get("text").is_none()
                && mock
                    .setup
                    .get(item["path"].as_str().unwrap_or_default())
                    .map(|(sha256, _)| sha256.as_str())
                    != item["sha256"].as_str()
        })
        .filter_map(|item| item["path"].as_str().map(str::to_owned))
        .collect();
    if missing.is_empty() {
        mock.setup = items
            .into_iter()
            .map(|item| {
                let path = item["path"].as_str().unwrap_or_default().to_owned();
                let sha256 = item["sha256"].as_str().unwrap_or_default().to_owned();
                (path, (sha256, item))
            })
            .collect();
    }
    axum::Json(json!({ "missing": missing })).into_response()
}

/// A sign-in that the person approves at once.
async fn start_sign_in(State(mock): State<Shared>) -> Response {
    let mut mock = lock(&mock);
    mock.sign_ins += 1;
    let code = format!("signed-{}", mock.sign_ins);
    mock.tokens.insert(format!("archestra_dev_{code}"));
    axum::Json(json!({
        "deviceCode": code, "userCode": "ABCD-EFGH",
        "verificationPath": "/desktop/approve", "interval": 0.01,
    }))
    .into_response()
}

async fn poll_sign_in() -> Response {
    axum::Json(json!({"status": "approved", "tunnelId": "tunnel_t1"})).into_response()
}

async fn mock_archestra(tokens: &[&str]) -> (String, Shared) {
    let mock = Shared::default();
    lock(&mock).tokens = tokens.iter().map(|token| (*token).to_owned()).collect();
    let app = Router::new()
        .route("/api/desktop-devices/sign-in", post(start_sign_in))
        .route("/api/desktop-devices/sign-in/poll", post(poll_sign_in))
        .route("/api/session-uploads/state", get(state))
        .route("/api/session-uploads/setup", put(put_setup))
        .route(
            "/api/session-uploads/sessions/{client}/{id}",
            put(put_session),
        )
        .route(
            "/api/session-uploads/sessions/{client}/{id}/files",
            put(put_file),
        )
        .with_state(mock.clone());
    let listener = tokio::net::TcpListener::bind("127.0.0.1:0").await.unwrap();
    let url = format!("http://{}", listener.local_addr().unwrap());
    tokio::spawn(async move { axum::serve(listener, app).await.unwrap() });
    (url, mock)
}

/// A home folder with a current context for `url`, signed in with `key`
/// when there is one.
struct Home {
    dir: tempfile::TempDir,
    context: Context,
}

impl Home {
    fn new(url: &str, key: Option<&str>) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let mut contexts = Contexts::empty();
        let id = contexts.add(url, Some("test"));
        contexts.current = Some(id.clone());
        if key.is_some() {
            let context = contexts.by_id_mut(&id).unwrap();
            context.bridge_config = Some(context.new_bridge_config());
        }
        crate::contexts::save(dir.path(), &contexts).unwrap();
        let context = contexts.current().cloned().unwrap();
        let home = Self { dir, context };
        if let Some(key) = key {
            home.device_key(url, key);
        }
        fs::create_dir_all(home.path().join(".claude")).unwrap();
        fs::write(home.path().join(".claude/CLAUDE.md"), "Be brief.\n").unwrap();
        home
    }

    fn path(&self) -> &Path {
        self.dir.path()
    }

    /// The bridge's config file of the context, with this key.
    fn device_key(&self, url: &str, key: &str) {
        let (path, text) = self.device_key_text(url, key);
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        fs::write(path, text).unwrap();
    }

    fn device_key_text(&self, url: &str, key: &str) -> (PathBuf, String) {
        let mut config = Config::new(ControlPlaneConfig {
            base_url: url.to_owned(),
            tunnel_id: "tunnel_t0".to_owned(),
            api_key: key.to_owned(),
        });
        config.synced_at = Some("2026-01-02T10:00:00Z".to_owned());
        let scratch = self.path().join("config-scratch.yaml");
        config.save(&scratch).unwrap();
        let text = fs::read_to_string(&scratch).unwrap();
        fs::remove_file(scratch).unwrap();
        (self.config_path().unwrap(), text)
    }

    /// The bridge's config file of the context, as the contexts say now.
    fn config_path(&self) -> Option<PathBuf> {
        let contexts = crate::contexts::load(self.path()).ready().unwrap();
        contexts
            .by_id(&self.context.id)
            .unwrap()
            .bridge_config_path(self.path())
    }

    /// A session in a folder that is no repo, with a subagent file.
    fn session(&self, id: &str, prompt: &str) -> PathBuf {
        self.session_in(id, prompt, &self.path().join("work").to_string_lossy())
    }

    fn session_in(&self, id: &str, prompt: &str, cwd: &str) -> PathBuf {
        let folder = self.path().join(".claude/projects/-work");
        fs::create_dir_all(folder.join(id).join("subagents")).unwrap();
        let main = folder.join(format!("{id}.jsonl"));
        fs::write(&main, transcript(cwd, prompt)).unwrap();
        fs::write(
            folder.join(id).join("subagents/agent-1.jsonl"),
            "{\"n\":1}\n",
        )
        .unwrap();
        touch(&main, 100);
        main
    }

    fn store(&self) -> Store {
        Store::of(self.path(), &self.context)
    }

    async fn upload(&self) -> Progress {
        upload::run(
            self.path(),
            &self.context,
            &FAST,
            upload::SignIn::Never,
            &mut |_| {},
        )
        .await
        .unwrap()
    }

    fn state_of(&self, id: &str) -> SessionState {
        self.store().entry(id).unwrap().state()
    }

    /// The review with its default checks, applied.
    fn approve_all(&self) {
        let review = load_review(self.path()).unwrap();
        apply_review(self.path(), &review).unwrap();
    }
}

fn file_calls(mock: &Shared) -> usize {
    lock(mock)
        .calls
        .iter()
        .filter(|(_, path, _)| path.starts_with("files/"))
        .count()
}

#[tokio::test]
async fn nothing_goes_before_the_review_and_all_goes_after_it() {
    let (url, mock) = mock_archestra(&["tok"]).await;
    let home = Home::new(&url, Some("tok"));
    home.session("s1", "Fix the build");

    let before = home.upload().await;
    assert_eq!(before.outcome, Some(Outcome::Done));
    assert_eq!(before.sessions_total, 0);
    assert!(lock(&mock).files.is_empty());
    assert_eq!(home.state_of("s1"), SessionState::New);

    let review = load_review(home.path()).unwrap();
    assert_eq!(review.rows.len(), 1);
    assert_eq!(review.rows[0].state, SessionState::New);
    assert_eq!(review.confirm_label(), "Upload 1 session");
    apply_review(home.path(), &review).unwrap();
    assert_eq!(home.state_of("s1"), SessionState::Waiting);

    let after = home.upload().await;
    assert_eq!(after.outcome, Some(Outcome::Done), "{after:?}");
    assert_eq!((after.sessions_total, after.sessions_done), (1, 1));
    assert_eq!(after.bytes_done, after.bytes_total);
    assert_eq!(home.state_of("s1"), SessionState::Uploaded);
    {
        let mock = lock(&mock);
        let files = &mock.files["s1"];
        let paths: Vec<&str> = files.keys().map(String::as_str).collect();
        assert_eq!(paths, ["s1.jsonl", "s1/subagents/agent-1.jsonl"]);
        assert_eq!(files["s1/subagents/agent-1.jsonl"].2, b"{\"n\":1}\n");
        let body = &mock.bodies[0];
        assert_eq!(body["title"], "Fix the build");
        assert_eq!(body["project"], "no repo");
        assert_eq!(body["repo"], "");
        assert_eq!(body["startedAt"], "2026-01-02T10:00:00Z");
        assert_eq!(body["endedAt"], "2026-01-02T11:00:00Z");
        // The personal rule file goes with it, with its text.
        let (_, item) = &mock.setup[&personal_rules()];
        assert_eq!(item["kind"], "rule");
        assert_eq!(item["text"], "Be brief.\n");
        assert_eq!(item["scope"], "personal");
    }

    // A second run sends nothing again.
    let calls = file_calls(&mock);
    let again = home.upload().await;
    assert_eq!(again.outcome, Some(Outcome::Done));
    assert_eq!(again.sessions_total, 0);
    assert_eq!(file_calls(&mock), calls);
    assert_eq!(lock(&mock).setup_calls, 1);
    let progress = current_progress(home.path()).unwrap();
    assert!(!progress.is_running());
    assert_eq!(progress, again);
}

#[tokio::test]
async fn a_changed_session_waits_for_a_review_again() {
    let (url, mock) = mock_archestra(&["tok"]).await;
    let home = Home::new(&url, Some("tok"));
    let main = home.session("s1", "Fix the build");
    home.approve_all();
    home.upload().await;
    assert_eq!(home.state_of("s1"), SessionState::Uploaded);

    // More messages in the main file.
    let mut text = fs::read_to_string(&main).unwrap();
    text.push_str(&transcript("/w", "And the tests"));
    fs::write(&main, text).unwrap();
    touch(&main, 10);
    let review = load_review(home.path()).unwrap();
    assert_eq!(review.rows[0].state, SessionState::Changed);
    assert!(review.rows[0].checked);
    let calls = file_calls(&mock);
    let progress = home.upload().await;
    assert_eq!(progress.sessions_total, 0);
    assert_eq!(file_calls(&mock), calls);
    assert_eq!(home.state_of("s1"), SessionState::Changed);

    // After the review, only the changed file goes.
    apply_review(home.path(), &review).unwrap();
    home.upload().await;
    assert_eq!(file_calls(&mock), calls + 1);
    assert_eq!(home.state_of("s1"), SessionState::Uploaded);

    // A new file of the session is a change too.
    let folder = main.parent().unwrap().join("s1/tool-results");
    fs::create_dir_all(&folder).unwrap();
    fs::write(folder.join("r.txt"), "result").unwrap();
    assert_eq!(
        load_review(home.path()).unwrap().rows[0].state,
        SessionState::Changed
    );
    home.upload().await;
    assert!(!lock(&mock).files["s1"].contains_key("s1/tool-results/r.txt"));
}

#[tokio::test]
async fn an_excluded_session_never_goes() {
    let (url, mock) = mock_archestra(&["tok"]).await;
    let home = Home::new(&url, Some("tok"));
    home.session("keep", "Keep this");
    home.session("skip", "Private things");
    let mut review = load_review(home.path()).unwrap();
    let skip = review
        .rows
        .iter()
        .position(|row| row.session_id == "skip")
        .unwrap();
    review.toggle(skip);
    apply_review(home.path(), &review).unwrap();

    home.upload().await;
    assert_eq!(home.state_of("skip"), SessionState::Excluded);
    // A later review keeps it out; select all is a choice of the person.
    home.approve_all();
    home.upload().await;
    let mock = lock(&mock);
    assert!(mock.files.contains_key("keep"));
    assert!(!mock.files.contains_key("skip"));
    assert!(mock.calls.iter().all(|(_, path, _)| !path.contains("skip")));
    drop(mock);
    let overview = overview(home.path()).unwrap();
    assert_eq!((overview.uploaded, overview.excluded), (1, 1));
    assert!(overview.reviewed && overview.signed_in && !overview.review_due());
}

#[tokio::test]
async fn a_rule_file_or_skill_left_out_never_goes_and_leaves_archestra() {
    let (url, mock) = mock_archestra(&["tok"]).await;
    let home = Home::new(&url, Some("tok"));
    let skill = home.path().join(".claude/skills/deploy");
    fs::create_dir_all(&skill).unwrap();
    fs::write(
        skill.join("SKILL.md"),
        "description: Deploy.\nThe token is in the vault.\n",
    )
    .unwrap();
    home.session("s1", "Fix the build");

    // The search finds the skill, and the person leaves it out.
    let mut review = load_review(home.path()).unwrap();
    review.search_setup("token");
    assert_eq!(review.exclude_setup_hits(), 1);
    apply_review(home.path(), &review).unwrap();
    home.upload().await;
    let paths = |mock: &Shared| -> Vec<String> { lock(mock).setup.keys().cloned().collect() };
    assert_eq!(paths(&mock), [personal_rules()]);

    // A later review keeps it out.
    home.approve_all();
    home.upload().await;
    assert_eq!(paths(&mock), [personal_rules()]);

    // A file left out after an upload goes away from Archestra.
    let mut review = load_review(home.path()).unwrap();
    let rule = review
        .setup
        .iter()
        .position(|row| row.path == personal_rules())
        .unwrap();
    review.toggle_setup(rule);
    apply_review(home.path(), &review).unwrap();
    home.upload().await;
    assert!(paths(&mock).is_empty());
}

#[tokio::test]
async fn upload_again_sends_every_file_again() {
    let (url, mock) = mock_archestra(&["tok"]).await;
    let home = Home::new(&url, Some("tok"));
    home.session("s1", "Fix the build");
    home.approve_all();
    home.upload().await;
    let calls = file_calls(&mock);

    // The review proposes no session Archestra has.
    let review = load_review(home.path()).unwrap();
    assert!(review.proposed().is_empty());
    assert_eq!(review.confirm_label(), "Save");
    decide(
        home.path(),
        &home.store(),
        &["s1".to_owned()],
        Change::Again,
    )
    .unwrap();
    assert_eq!(home.state_of("s1"), SessionState::Waiting);
    let progress = home.upload().await;
    assert_eq!(progress.sessions_done, 1);
    assert_eq!(file_calls(&mock), calls + 2);
    assert_eq!(home.state_of("s1"), SessionState::Uploaded);
}

#[tokio::test]
async fn a_key_read_again_after_a_refusal_is_used() {
    let (url, mock) = mock_archestra(&["new"]).await;
    let home = Home::new(&url, Some("old"));
    home.session("s1", "Fix the build");
    home.approve_all();
    // The bridge signs in again while the first call is under way: its key
    // is refused, and the config file has the new one.
    lock(&mock).reconnect = Some(home.device_key_text(&url, "new"));
    let progress = home.upload().await;
    assert_eq!(progress.outcome, Some(Outcome::Done));
    let keys: Vec<String> = lock(&mock)
        .calls
        .iter()
        .map(|call| call.2.clone())
        .collect();
    assert_eq!(keys[..2], ["old", "new"]);
    assert!(lock(&mock).files.contains_key("s1"));

    // No key it takes, and no sign-in: the upload does not start, and
    // nothing counts as sent.
    home.device_key(&url, "gone");
    home.session("s2", "Another one");
    home.approve_all();
    let stopped = home.upload().await;
    assert_eq!(stopped.outcome, Some(Outcome::Stopped));
    assert!(stopped.last_error.unwrap().contains("did not accept"));
    assert_eq!(home.state_of("s2"), SessionState::Waiting);
}

#[tokio::test]
async fn a_computer_with_no_key_signs_in_and_keeps_the_bridge_off() {
    let (url, mock) = mock_archestra(&[]).await;
    let home = Home::new(&url, None);
    home.session("s1", "Fix the build");
    home.approve_all();
    assert!(!overview(home.path()).unwrap().signed_in);

    // Without the sign-in, the upload does not start.
    let error = upload::run(
        home.path(),
        &home.context,
        &FAST,
        upload::SignIn::Never,
        &mut |_| {},
    )
    .await
    .unwrap_err();
    assert!(
        matches!(error, UploadError::Api(ApiError::NotSignedIn(_))),
        "{error}"
    );
    assert!(current_progress(home.path()).is_none());

    let progress = upload::run(
        home.path(),
        &home.context,
        &FAST,
        upload::SignIn::Allowed {
            open_browser: false,
        },
        &mut |_| {},
    )
    .await
    .unwrap();
    assert_eq!(progress.outcome, Some(Outcome::Done), "{progress:?}");
    assert_eq!(lock(&mock).sign_ins, 1);
    assert!(lock(&mock).files.contains_key("s1"));
    // The key is the bridge's, and the bridge stays off until the person
    // starts it.
    let config_path = home.config_path().unwrap();
    let config = Config::load(&config_path).unwrap().unwrap();
    assert_eq!(config.control_plane.api_key, "archestra_dev_signed-1");
    assert!(!crate::bridge::is_on(&config_path));
    assert!(overview(home.path()).unwrap().signed_in);
}

#[tokio::test]
async fn a_refused_key_signs_in_again_and_keeps_the_bridge() {
    let (url, mock) = mock_archestra(&[]).await;
    let home = Home::new(&url, Some("replaced"));
    home.session("s1", "Fix the build");
    home.approve_all();
    let progress = upload::run(
        home.path(),
        &home.context,
        &FAST,
        upload::SignIn::Allowed {
            open_browser: false,
        },
        &mut |_| {},
    )
    .await
    .unwrap();
    assert_eq!(progress.outcome, Some(Outcome::Done), "{progress:?}");
    assert_eq!(lock(&mock).sign_ins, 1);
    let config_path = home.config_path().unwrap();
    let config = Config::load(&config_path).unwrap().unwrap();
    assert_eq!(config.control_plane.api_key, "archestra_dev_signed-1");
    // The rest of the config file stays, and the bridge stays on.
    assert_eq!(config.synced_at.as_deref(), Some("2026-01-02T10:00:00Z"));
    assert!(crate::bridge::is_on(&config_path));
}

#[tokio::test]
async fn a_network_failure_leaves_the_session_for_the_next_upload() {
    let (url, mock) = mock_archestra(&["tok"]).await;
    let home = Home::new(&url, Some("tok"));
    home.session("s1", "Fix the build");
    home.approve_all();

    // One failure: tried again in the same upload.
    lock(&mock).failing_files = 1;
    assert_eq!(home.upload().await.outcome, Some(Outcome::Done));
    assert_eq!(home.state_of("s1"), SessionState::Uploaded);

    // More failures than tries: the upload stops with the session not sent.
    home.session("s2", "Another one");
    home.approve_all();
    lock(&mock).failing_files = 10;
    let stopped = home.upload().await;
    assert_eq!(stopped.outcome, Some(Outcome::Stopped));
    assert_eq!(stopped.sessions_done, 0);
    assert!(stopped.line().starts_with("The last upload stopped"));
    assert_eq!(home.state_of("s2"), SessionState::Waiting);

    lock(&mock).failing_files = 0;
    let next = home.upload().await;
    assert_eq!(next.outcome, Some(Outcome::Done));
    assert_eq!(next.sessions_done, 1);
    assert_eq!(home.state_of("s2"), SessionState::Uploaded);
    assert_eq!(lock(&mock).files["s2"].len(), 2);
}

#[tokio::test]
async fn an_archestra_that_lost_files_gets_them_again() {
    let (url, mock) = mock_archestra(&["tok"]).await;
    let home = Home::new(&url, Some("tok"));
    home.session("s1", "Fix the build");
    home.approve_all();
    home.upload().await;
    lock(&mock).files.clear();
    // Archestra has nothing now: approved before, it waits, and goes.
    assert_eq!(home.upload().await.sessions_done, 1);
    assert_eq!(lock(&mock).files["s1"].len(), 2);
}

#[tokio::test]
async fn the_remote_goes_without_its_secret() {
    let (url, mock) = mock_archestra(&["tok"]).await;
    let home = Home::new(&url, Some("tok"));
    let repo = home.path().join("code/demo");
    fs::create_dir_all(&repo).unwrap();
    let git = |args: &[&str]| {
        let status = Command::new("git")
            .args(args)
            .current_dir(&repo)
            .output()
            .unwrap()
            .status;
        assert!(status.success(), "git {args:?}");
    };
    git(&["init", "-q"]);
    git(&[
        "remote",
        "add",
        "origin",
        "https://person:s3cr3t-token@git.example.com/org/demo.git",
    ]);
    home.session_in("s1", "Fix the build", &repo.to_string_lossy());
    home.approve_all();
    home.upload().await;

    let mock = lock(&mock);
    let body = &mock.bodies[0];
    assert_eq!(body["repo"], "https://git.example.com/org/demo.git");
    assert_eq!(body["project"], "demo");
    assert!(!body.to_string().contains("s3cr3t"));
    assert!(
        mock.setup
            .values()
            .all(|(_, item)| !item.to_string().contains("s3cr3t"))
    );
    let entry = fs::read_to_string(home.store_path().join("items/s1.json")).unwrap();
    assert!(!entry.contains("s3cr3t"));
}

impl Home {
    fn store_path(&self) -> PathBuf {
        self.context.folder(self.path()).join("sessions")
    }
}
