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
    /// The device tokens it takes.
    tokens: HashSet<String>,
    /// The device tokens its exchanges give, in order; the last one stays.
    issue: std::collections::VecDeque<String>,
    /// The sign-in has the device of this computer linked: it gives device
    /// tokens.
    linked: bool,
    /// The links of the device to the sign-in.
    links: usize,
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
    mock.tokens.contains(&token)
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

/// The token endpoint of the sign-in: the refresh of its `connect` token,
/// and its exchange for a device token while the device is linked.
async fn oauth_token(State(mock): State<Shared>, body: String) -> Response {
    let fields: std::collections::HashMap<String, String> =
        reqwest::Url::parse(&format!("http://form/?{body}"))
            .unwrap()
            .query_pairs()
            .into_owned()
            .collect();
    let mut mock = lock(&mock);
    match fields.get("grant_type").map(String::as_str) {
        Some("refresh_token") => {
            axum::Json(json!({"access_token": "cli_at_connect", "expires_in": 900})).into_response()
        }
        Some("urn:ietf:params:oauth:grant-type:token-exchange") if mock.linked => {
            let token = if mock.issue.len() > 1 {
                mock.issue.pop_front()
            } else {
                mock.issue.front().cloned()
            }
            .unwrap_or_default();
            axum::Json(json!({"access_token": token, "expires_in": 900})).into_response()
        }
        _ => (
            StatusCode::BAD_REQUEST,
            axum::Json(json!({"error": "invalid_target"})),
        )
            .into_response(),
    }
}

/// The link of the device to the sign-in, with no approval.
async fn link_device(State(mock): State<Shared>) -> Response {
    let mut mock = lock(&mock);
    mock.links += 1;
    let token = format!("signed-{}", mock.links);
    mock.tokens.insert(token.clone());
    mock.issue = std::collections::VecDeque::from([token]);
    mock.linked = true;
    axum::Json(json!({ "tunnelId": "tunnel_t1" })).into_response()
}

/// A mock Archestra that takes `tokens`, and gives them, in order, to a
/// device it links: linked already when there are some.
async fn mock_archestra(tokens: &[&str]) -> (String, Shared) {
    let mock = Shared::default();
    {
        let mut mock = lock(&mock);
        mock.tokens = tokens.iter().map(|token| (*token).to_owned()).collect();
        mock.issue = tokens.iter().map(|token| (*token).to_owned()).collect();
        mock.linked = !tokens.is_empty();
    }
    let app = Router::new()
        .route("/api/auth/oauth2/token", post(oauth_token))
        .route("/api/desktop-devices/grant", post(link_device))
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

/// A home folder with a current context for `url`: with the sign-in of
/// `archestra login` and the device linked (the bridge's config file) when
/// `key` is there. The device tokens come from the mock.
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
        if key.is_some() {
            home.sign_in(url);
            home.linked(url);
        }
        fs::create_dir_all(home.path().join(".claude")).unwrap();
        fs::write(home.path().join(".claude/CLAUDE.md"), "Be brief.\n").unwrap();
        home
    }

    fn path(&self) -> &Path {
        self.dir.path()
    }

    /// The sign-in of `archestra login` to `url`.
    fn sign_in(&self, url: &str) {
        crate::grant::sign_in_for_tests(
            self.path(),
            &crate::connect::remote::origin_of(url),
            "ada@example.com",
        );
    }

    /// The bridge's config file of the context: the device's link, with no
    /// key.
    fn linked(&self, url: &str) {
        let mut config = Config::new(ControlPlaneConfig {
            base_url: url.to_owned(),
            tunnel_id: "tunnel_t0".to_owned(),
            api_key: String::new(),
        });
        config.synced_at = Some("2026-01-02T10:00:00Z".to_owned());
        let path = self.config_path().unwrap();
        fs::create_dir_all(path.parent().unwrap()).unwrap();
        config.save(&path).unwrap();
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
            false,
            &mut |_| {},
        )
        .await
        .unwrap()
    }

    fn state_of(&self, id: &str) -> SessionState {
        self.store().entry(id).unwrap().state()
    }

    fn signed_in(&self) -> bool {
        api::Api::new(self.path(), &self.context).is_ok_and(|api| api.is_signed_in())
    }

    fn skip_list(&self, text: &str) {
        skip::write_text(self.path(), text).unwrap();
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
async fn every_new_session_goes_and_a_second_upload_sends_nothing() {
    let (url, mock) = mock_archestra(&["tok"]).await;
    let home = Home::new(&url, Some("tok"));
    home.session("s1", "Fix the build");
    assert_eq!(home.store().entry("s1"), None);

    let count = pending(home.path())
        .unwrap()
        .count(home.path(), &SkipList::default());
    assert_eq!((count.to_upload, count.projects, count.skipped), (1, 1, 0));
    assert_eq!(
        count_line(&count, "Acme"),
        "Upload 1 new Claude Code session from all projects to Acme."
    );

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

    // A second run sends nothing again, and nothing is new.
    let calls = file_calls(&mock);
    let again = home.upload().await;
    assert_eq!(again.outcome, Some(Outcome::Done));
    assert_eq!(again.sessions_total, 0);
    assert_eq!(file_calls(&mock), calls);
    assert_eq!(lock(&mock).setup_calls, 1);
    assert!(pending(home.path()).unwrap().sessions.is_empty());
    let progress = current_progress(home.path()).unwrap();
    assert!(!progress.is_running());
    assert_eq!(progress, again);
}

#[tokio::test]
async fn a_session_that_grew_goes_again_with_its_changed_files_only() {
    let (url, mock) = mock_archestra(&["tok"]).await;
    let home = Home::new(&url, Some("tok"));
    let main = home.session("s1", "Fix the build");
    home.upload().await;
    assert_eq!(home.state_of("s1"), SessionState::Uploaded);

    // More messages in the main file.
    let mut text = fs::read_to_string(&main).unwrap();
    text.push_str(&transcript("/w", "And the tests"));
    fs::write(&main, text).unwrap();
    touch(&main, 10);
    assert_eq!(pending(home.path()).unwrap().sessions.len(), 1);
    let calls = file_calls(&mock);
    let progress = home.upload().await;
    assert_eq!(progress.sessions_done, 1);
    assert_eq!(file_calls(&mock), calls + 1);
    assert_eq!(home.state_of("s1"), SessionState::Uploaded);

    // A new file of the session is a change too.
    let folder = main.parent().unwrap().join("s1/tool-results");
    fs::create_dir_all(&folder).unwrap();
    fs::write(folder.join("r.txt"), "result").unwrap();
    assert_eq!(home.upload().await.sessions_done, 1);
    assert!(lock(&mock).files["s1"].contains_key("s1/tool-results/r.txt"));
}

#[tokio::test]
async fn the_skip_list_keeps_its_sessions_out_of_every_upload() {
    let (url, mock) = mock_archestra(&["tok"]).await;
    let home = Home::new(&url, Some("tok"));
    let work = home.path().join("work");
    home.session("keep", "Keep this");
    home.session("private", "Private things");
    home.session_in(
        "taxes",
        "My taxes",
        &home.path().join("personal/2026").to_string_lossy(),
    );
    home.skip_list(
        "skip:\n  - session: private   # a token\n  - folder: ~/personal/**   # personal\n",
    );
    let count = pending(home.path())
        .unwrap()
        .count(home.path(), &SkipList::read(home.path()).unwrap());
    assert_eq!((count.to_upload, count.skipped), (1, 2));

    home.upload().await;
    home.upload().await;
    {
        let mock = lock(&mock);
        assert!(mock.files.contains_key("keep"));
        assert!(!mock.files.contains_key("private"));
        assert!(!mock.files.contains_key("taxes"));
        assert!(
            mock.calls
                .iter()
                .all(|(_, path, _)| !path.contains("private") && !path.contains("taxes"))
        );
    }
    assert_eq!(home.state_of("private"), SessionState::New);

    // A project of the list leaves out every session of the project; the
    // sessions here have no repo.
    home.session_in("later", "Later", &work.to_string_lossy());
    home.skip_list("skip:\n  - project: no repo\n");
    assert_eq!(home.upload().await.sessions_total, 0);

    // Taken off the list, the sessions go with the next upload.
    home.skip_list("skip:\n");
    assert_eq!(home.upload().await.sessions_done, 3);
}

#[tokio::test]
async fn a_skip_list_that_is_not_valid_sends_nothing() {
    let (url, mock) = mock_archestra(&["tok"]).await;
    let home = Home::new(&url, Some("tok"));
    home.session("s1", "Fix the build");
    fs::create_dir_all(home.path().join(".archestra")).unwrap();
    fs::write(skip::path(home.path()), "skip:\n  - repo: sales\n").unwrap();
    let error = upload::run(
        home.path(),
        &home.context,
        &FAST,
        upload::SignIn::Never,
        false,
        &mut |_| {},
    )
    .await
    .unwrap_err();
    assert!(
        error.to_string().starts_with("Line 2 is not a project"),
        "{error}"
    );
    assert!(lock(&mock).calls.is_empty());
}

#[tokio::test]
async fn what_an_older_review_left_out_moves_to_the_skip_list_once() {
    let (url, mock) = mock_archestra(&["tok"]).await;
    let home = Home::new(&url, Some("tok"));
    home.session("keep", "Keep this");
    home.session("skip", "Private things");
    // The files of an older program: a session left out, and a project.
    pending(home.path()).unwrap();
    let store = home.store();
    let mut text = fs::read_to_string(home.store_path().join("items/skip.json")).unwrap();
    text = text.replacen('{', r#"{"decision":{"decision":"excluded"},"#, 1);
    fs::write(home.store_path().join("items/skip.json"), text).unwrap();
    store
        .save_state(&store::StoreState {
            // The older review named sessions with no folder by "".
            excluded_projects: vec!["sales".to_owned(), String::new(), "~/notes".to_owned()],
            ..store::StoreState::default()
        })
        .unwrap();
    // A scan that saves the session again before the move keeps what the
    // review decided.
    home.session("skip", "Private things, and more");
    super::scan::scan(home.path(), &store).unwrap();
    assert!(store.entry("skip").unwrap().was_left_out());

    home.upload().await;
    assert!(lock(&mock).files.contains_key("keep"));
    assert!(!lock(&mock).files.contains_key("skip"));
    let list = skip::read_text(home.path()).unwrap();
    assert_eq!(
        list,
        "skip:\n  - project: sales  # left out in an earlier review\n  - folder: ~/notes  # left out in an earlier review\n  - session: skip  # left out in an earlier review\n"
    );
    // Once: the person may take the lines away.
    home.skip_list("skip:\n");
    home.upload().await;
    assert!(lock(&mock).files.contains_key("skip"));
    assert_eq!(skip::read_text(home.path()).unwrap(), "skip:\n");
}

#[tokio::test]
async fn a_rule_file_or_skill_an_older_review_left_out_never_goes() {
    let (url, mock) = mock_archestra(&["tok"]).await;
    let home = Home::new(&url, Some("tok"));
    home.session("s1", "Fix the build");
    let store = home.store();
    store
        .save_state(&store::StoreState {
            excluded_items: vec![personal_rules()],
            ..store::StoreState::default()
        })
        .unwrap();
    home.upload().await;
    assert!(lock(&mock).files.contains_key("s1"));
    assert!(lock(&mock).setup.is_empty());
}

/// A device token that Archestra refuses (it ended early) is renewed once
/// from the sign-in. A computer whose sign-in gives no token it takes does
/// not start the upload, and nothing counts as sent.
#[tokio::test]
async fn a_refused_token_is_renewed_once() {
    let (url, mock) = mock_archestra(&["new"]).await;
    lock(&mock).issue = ["old", "new"].map(str::to_owned).into();
    let home = Home::new(&url, Some("new"));
    home.session("s1", "Fix the build");
    let progress = home.upload().await;
    assert_eq!(progress.outcome, Some(Outcome::Done));
    let tokens: Vec<String> = lock(&mock)
        .calls
        .iter()
        .map(|call| call.2.clone())
        .collect();
    assert_eq!(tokens[..2], ["old", "new"]);
    assert!(lock(&mock).files.contains_key("s1"));

    // Archestra takes no token of this sign-in any more, and the upload
    // links nothing by itself: it does not start.
    lock(&mock).tokens.clear();
    home.session("s2", "Another one");
    let stopped = home.upload().await;
    assert_eq!(stopped.outcome, Some(Outcome::Stopped));
    assert!(stopped.last_error.unwrap().contains("did not accept"));
    assert_eq!(home.state_of("s2"), SessionState::New);
}

/// A computer signed in with `archestra login` whose device is not linked
/// yet: an upload that may sign in links it with no approval, and the
/// bridge stays off until the person starts it. With no sign-in at all, an
/// upload that may not sign in does not start.
#[tokio::test]
async fn a_signed_in_computer_links_its_device_for_the_upload_and_keeps_the_bridge_off() {
    let (url, mock) = mock_archestra(&[]).await;
    let home = Home::new(&url, None);
    home.session("s1", "Fix the build");
    assert!(!home.signed_in());

    let error = upload::run(
        home.path(),
        &home.context,
        &FAST,
        upload::SignIn::Never,
        false,
        &mut |_| {},
    )
    .await
    .unwrap_err();
    assert!(
        matches!(error, UploadError::Api(ApiError::NotSignedIn(_))),
        "{error}"
    );
    assert!(current_progress(home.path()).is_none());

    home.sign_in(&url);
    assert!(home.signed_in());
    let progress = upload::run(
        home.path(),
        &home.context,
        &FAST,
        upload::SignIn::Allowed {
            open_browser: false,
        },
        false,
        &mut |_| {},
    )
    .await
    .unwrap();
    assert_eq!(progress.outcome, Some(Outcome::Done), "{progress:?}");
    assert_eq!(lock(&mock).links, 1);
    assert!(lock(&mock).files.contains_key("s1"));
    // The link is the bridge's, with no key, and the bridge stays off.
    let config_path = home.config_path().unwrap();
    let config = Config::load(&config_path).unwrap().unwrap();
    assert_eq!(config.control_plane.tunnel_id, "tunnel_t1");
    assert!(config.control_plane.api_key.is_empty());
    assert!(!crate::bridge::is_on(&config_path));
}

/// Another computer of the person was linked since: an upload that may sign
/// in links this device again, with no approval, and keeps the rest of the
/// bridge's config file and the bridge on.
#[tokio::test]
async fn a_device_that_another_computer_replaced_is_linked_again_and_keeps_the_bridge() {
    let (url, mock) = mock_archestra(&[]).await;
    let home = Home::new(&url, Some("replaced"));
    home.session("s1", "Fix the build");
    let progress = upload::run(
        home.path(),
        &home.context,
        &FAST,
        upload::SignIn::Allowed {
            open_browser: false,
        },
        false,
        &mut |_| {},
    )
    .await
    .unwrap();
    assert_eq!(progress.outcome, Some(Outcome::Done), "{progress:?}");
    assert_eq!(lock(&mock).links, 1);
    let config_path = home.config_path().unwrap();
    let config = Config::load(&config_path).unwrap().unwrap();
    assert_eq!(config.control_plane.tunnel_id, "tunnel_t1");
    assert_eq!(config.synced_at.as_deref(), Some("2026-01-02T10:00:00Z"));
    assert!(crate::bridge::is_on(&config_path));
}

#[tokio::test]
async fn a_network_failure_leaves_the_session_for_the_next_upload() {
    let (url, mock) = mock_archestra(&["tok"]).await;
    let home = Home::new(&url, Some("tok"));
    home.session("s1", "Fix the build");

    // One failure: tried again in the same upload.
    lock(&mock).failing_files = 1;
    assert_eq!(home.upload().await.outcome, Some(Outcome::Done));
    assert_eq!(home.state_of("s1"), SessionState::Uploaded);

    // More failures than tries: the upload stops with the session not sent.
    home.session("s2", "Another one");
    lock(&mock).failing_files = 10;
    let stopped = home.upload().await;
    assert_eq!(stopped.outcome, Some(Outcome::Stopped));
    assert_eq!(stopped.sessions_done, 0);
    assert!(stopped.line().starts_with("The last upload stopped"));
    assert_eq!(home.state_of("s2"), SessionState::New);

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
    home.upload().await;
    lock(&mock).files.clear();
    // Archestra has nothing now: the session is new again, and goes.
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

#[tokio::test]
async fn a_left_out_session_stays_out_when_it_changes_and_an_upload_keeps_its_time() {
    let (url, mock) = mock_archestra(&["tok"]).await;
    let home = Home::new(&url, Some("tok"));
    home.session("s1", "Fix the build");
    home.session("s2", "Talk about the contract");
    home.session("s3", "Plan my holiday");
    home.skip_list("skip:\n  - session: s3\n");
    leave_out(
        home.path(),
        &home.store(),
        &["s2".to_owned()],
        Some("customer contract terms"),
        false,
    )
    .unwrap();

    // The skip list and the mark both keep a session out.
    let progress = home.upload().await;
    assert_eq!(progress.sessions_done, 1, "{progress:?}");
    assert!(lock(&mock).files.contains_key("s1"));
    assert!(!lock(&mock).files.contains_key("s2"));
    assert!(!lock(&mock).files.contains_key("s3"));
    let sent = home.store().entry("s1").unwrap();
    assert!(sent.uploaded_at.is_some());
    let kept = home.store().entry("s2").unwrap().left_out.unwrap();
    assert_eq!(kept.why, "customer contract terms");

    // A changed session that was left out stays out.
    let main = home.session("s2", "Talk about the contract, and more");
    touch(&main, 200);
    home.upload().await;
    assert!(!lock(&mock).files.contains_key("s2"));

    // Taken back, it goes with the next upload.
    leave_out(home.path(), &home.store(), &["s2".to_owned()], None, true).unwrap();
    home.upload().await;
    assert!(lock(&mock).files.contains_key("s2"));

    // An id this computer does not have, or no reason, is refused.
    assert!(
        leave_out(
            home.path(),
            &home.store(),
            &["nope".to_owned()],
            Some("x"),
            false
        )
        .is_err()
    );
    assert!(leave_out(home.path(), &home.store(), &["s1".to_owned()], None, false).is_err());
}

#[test]
fn the_periodic_upload_runs_once_in_12_hours_and_only_when_on() {
    let home = Home::new("http://127.0.0.1:9", Some("tok"));
    let now = std::time::SystemTime::now();
    assert!(!take_periodic(home.path(), now), "off at first");
    set_periodic(home.path(), true, true).unwrap();
    assert!(take_periodic(home.path(), now));
    assert!(!take_periodic(
        home.path(),
        now + Duration::from_secs(11 * 60 * 60)
    ));
    assert!(take_periodic(
        home.path(),
        now + Duration::from_secs(12 * 60 * 60)
    ));
    // "Ask before each upload" keeps when it last ran; turned off and on
    // again, it runs at once.
    set_periodic(home.path(), true, false).unwrap();
    assert!(!take_periodic(
        home.path(),
        now + Duration::from_secs(13 * 60 * 60)
    ));
    set_periodic(home.path(), false, false).unwrap();
    set_periodic(home.path(), true, false).unwrap();
    assert!(take_periodic(
        home.path(),
        now + Duration::from_secs(13 * 60 * 60)
    ));
    assert_eq!(tray_line(home.path()).unwrap().periodic, Some(false));
}

#[test]
fn a_checked_session_counts_for_the_menu_until_it_changes() {
    let home = Home::new("http://127.0.0.1:9", Some("tok"));
    home.session("s1", "Fix the build");
    home.session("s2", "Talk about the contract");
    home.session("s3", "Plan the release");
    leave_out(
        home.path(),
        &home.store(),
        &["s2".to_owned()],
        Some("customer contract terms"),
        false,
    )
    .unwrap();
    checked(home.path(), &home.store(), &["s1".to_owned()]).unwrap();
    refresh_waiting(home.path()).unwrap();
    let line = tray_line(home.path()).unwrap();
    assert_eq!(
        (line.waiting, line.checked, line.uploaded, line.left_out),
        (2, 1, 0, 1)
    );

    // A changed session waits for a new check.
    let main = home.session("s1", "Fix the build, and more");
    touch(&main, 200);
    refresh_waiting(home.path()).unwrap();
    assert_eq!(tray_line(home.path()).unwrap().checked, 0);

    assert!(checked(home.path(), &home.store(), &["nope".to_owned()]).is_err());
}
