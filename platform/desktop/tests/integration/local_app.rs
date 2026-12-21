//! `archestra nocturne serve`: the local app on a temp home, with the
//! scripted model of a build with `dev-commands` (no network, no spend).
//! The real program, over HTTP: the launch link signs in once, a run fills
//! the database, and Apply and Undo change `~/.claude/CLAUDE.md` with a
//! commit in the Nocturne history.

use std::io::{BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::process::{Child, Command, Stdio};
use std::time::{Duration, Instant};

use serde_json::{Value, json};

/// The server, ended when the test ends.
struct Served {
    child: Child,
    port: u16,
    launch: String,
    home: PathBuf,
    /// What it printed after the link.
    log: std::sync::mpsc::Receiver<String>,
}

impl Served {
    fn start(home: &Path) -> Self {
        let mut child = Command::new(env!("CARGO_BIN_EXE_archestra"))
            .args([
                "nocturne",
                "serve",
                "--no-open",
                "--fake-model",
                "--fake-seed",
            ])
            .env_clear()
            .env("ARCHESTRA_CLI_CREDENTIAL_STORE", "file")
            .env("HOME", home)
            .env("PATH", std::env::var_os("PATH").unwrap_or_default())
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .env("GIT_AUTHOR_NAME", "t")
            .env("GIT_AUTHOR_EMAIL", "t@example.com")
            .env("GIT_COMMITTER_NAME", "t")
            .env("GIT_COMMITTER_EMAIL", "t@example.com")
            .env("RUST_LOG", "warn")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped())
            .spawn()
            .expect("the program starts");
        let stdout = BufReader::new(child.stdout.take().expect("stdout"));
        let stderr = BufReader::new(child.stderr.take().expect("stderr"));
        let (send, log) = std::sync::mpsc::channel();
        let err_send = send.clone();
        std::thread::spawn(move || {
            for line in stderr.lines().map_while(Result::ok) {
                let _ = err_send.send(line);
            }
        });
        let (url_send, url) = std::sync::mpsc::channel();
        std::thread::spawn(move || {
            for line in stdout.lines().map_while(Result::ok) {
                if line.starts_with("http://127.0.0.1:") {
                    let _ = url_send.send(line.clone());
                }
                let _ = send.send(line);
            }
        });
        let url = url
            .recv_timeout(Duration::from_secs(60))
            .expect("the program prints its link");
        let rest = url.strip_prefix("http://127.0.0.1:").expect("a local link");
        let (port, query) = rest.split_once('/').expect("a path");
        let launch = query.strip_prefix("?launch=").expect("a launch token");
        Self {
            child,
            port: port.parse().expect("a port"),
            launch: launch.to_owned(),
            home: home.to_path_buf(),
            log,
        }
    }

    fn origin(&self) -> String {
        format!("http://127.0.0.1:{}", self.port)
    }

    /// Ends it as Ctrl-C would, and returns what it printed.
    fn stop(mut self) -> Vec<String> {
        // SAFETY: a plain signal to the child this test started.
        unsafe { libc::kill(self.child.id() as i32, libc::SIGTERM) };
        let status = self.child.wait().expect("the program ends");
        assert!(status.success(), "{status:?}");
        self.log.try_iter().collect()
    }
}

impl Drop for Served {
    fn drop(&mut self) {
        let _ = self.child.kill();
        let _ = self.child.wait();
    }
}

/// A call as the page makes it: its own Origin on a change, the session
/// token once signed in.
async fn call(
    served: &Served,
    method: reqwest::Method,
    path: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> (u16, Value) {
    let client = reqwest::Client::new();
    let mut request = client
        .request(method.clone(), format!("{}{path}", served.origin()))
        .header("Origin", served.origin());
    if let Some(token) = token {
        request = request.header("Authorization", format!("Bearer {token}"));
    }
    if let Some(body) = body {
        request = request
            .header("Content-Type", "application/json")
            .body(body.to_string());
    }
    let response = request.send().await.expect("the server answers");
    let status = response.status().as_u16();
    assert!(
        response.headers().get("set-cookie").is_none()
            && response
                .headers()
                .get("access-control-allow-origin")
                .is_none(),
        "{method} {path}: no cookie and no CORS header"
    );
    let text = response.text().await.unwrap_or_default();
    (status, serde_json::from_str(&text).unwrap_or(Value::Null))
}

fn git_log(home: &Path) -> String {
    let output = Command::new("git")
        .arg("-C")
        .arg(home.join(".archestra/nocturne/history"))
        .args(["log", "--format=%s"])
        .output()
        .expect("git runs");
    String::from_utf8_lossy(&output.stdout).into_owned()
}

#[tokio::test(flavor = "multi_thread")]
async fn serve_signs_in_once_runs_and_applies_and_undoes_its_proposals() {
    let dir = tempfile::tempdir().expect("temp home");
    let home = dir.path().canonicalize().expect("a real path");
    let served = Served::start(&home);
    let info: Value = serde_json::from_slice(
        &std::fs::read(home.join(".archestra/local/server.json")).expect("server.json"),
    )
    .expect("JSON");
    assert_eq!(info["port"], served.port);
    {
        use std::os::unix::fs::PermissionsExt;
        let mode = std::fs::metadata(home.join(".archestra/local/server.json"))
            .unwrap()
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600, "server.json is the owner's alone");
    }

    // The launch link signs one tab in, once.
    let (status, _) = call(
        &served,
        reqwest::Method::GET,
        "/api/nocturne/runs",
        None,
        None,
    )
    .await;
    assert_eq!(status, 401);
    let body = json!({ "launch": served.launch });
    let (status, session) = call(
        &served,
        reqwest::Method::POST,
        "/api/local/session",
        None,
        Some(body.clone()),
    )
    .await;
    assert_eq!(status, 200, "{session}");
    let token = session["token"]
        .as_str()
        .expect("a session token")
        .to_owned();
    let (status, _) = call(
        &served,
        reqwest::Method::POST,
        "/api/local/session",
        None,
        Some(body),
    )
    .await;
    assert!(
        status >= 400,
        "a second use of the link is refused: {status}"
    );
    let token = Some(token.as_str());

    // Settings that make a run over the seeded home; then the run.
    let repo = home.join("code/nocturne-demo");
    let settings = json!({
        "minerModel": "example/miner-model",
        "grouperModel": "example/grouper-model",
        "curatorModel": "example/curator-model",
        "repos": [repo],
        "windowDays": 30,
        "sessionsDir": null,
        "thresholds": {"minPrompts": 1, "minMinutes": 1, "insightSessions": 2},
        "key": "example-key",
    });
    let (status, saved) = call(
        &served,
        reqwest::Method::PUT,
        "/api/nocturne/settings",
        token,
        Some(settings),
    )
    .await;
    assert_eq!(status, 200, "{saved}");
    assert!(saved.get("key").is_none(), "the key is never sent back");
    assert_eq!(saved["hasKey"], true);
    {
        use std::os::unix::fs::PermissionsExt;
        let key_file = home.join(".archestra/local/nocturne/openrouter.key");
        let mode = std::fs::metadata(&key_file)
            .expect("the key is saved in its file")
            .permissions()
            .mode();
        assert_eq!(mode & 0o777, 0o600, "the key file is its owner's alone");
    }
    let (status, run) = call(
        &served,
        reqwest::Method::POST,
        "/api/nocturne/runs",
        token,
        Some(json!({ "sessions": 10 })),
    )
    .await;
    assert_eq!(status, 200, "{run}");
    let id = run["id"].as_str().expect("a run id").to_owned();
    let deadline = Instant::now() + Duration::from_secs(120);
    let run = loop {
        let (_, run) = call(
            &served,
            reqwest::Method::GET,
            &format!("/api/nocturne/runs/{id}"),
            token,
            None,
        )
        .await;
        if run["status"] != "running" {
            break run;
        }
        assert!(Instant::now() < deadline, "the run did not end: {run}");
        tokio::time::sleep(Duration::from_millis(200)).await;
    };
    assert_eq!(run["status"], "done", "{run}");

    // The proposals, and the personal one applied and undone.
    let (status, proposals) = call(
        &served,
        reqwest::Method::GET,
        "/api/nocturne/proposals",
        token,
        None,
    )
    .await;
    assert_eq!(status, 200, "{proposals}");
    let items = proposals.as_array().expect("the proposals");
    let personal = items
        .iter()
        .find(|p| p["scope"] == "personal")
        .unwrap_or_else(|| panic!("a personal proposal: {proposals}"));
    let repository = items
        .iter()
        .find(|p| p["scope"] == "team")
        .unwrap_or_else(|| panic!("a repository proposal: {proposals}"));
    let personal_id = personal["id"].as_str().unwrap().to_owned();
    let claude = home.join(".claude/CLAUDE.md");
    let before = std::fs::read_to_string(&claude).expect("the seeded CLAUDE.md");

    let (status, applied) = call(
        &served,
        reqwest::Method::POST,
        &format!("/api/nocturne/proposals/{personal_id}/apply"),
        token,
        None,
    )
    .await;
    assert_eq!(status, 200, "{applied}");
    assert_eq!(applied["state"], "done", "{applied}");
    let after = std::fs::read_to_string(&claude).unwrap();
    assert!(after.contains("DEMO_STRICT_MODE=1"), "{after}");
    assert!(git_log(&served.home).contains("rule to ~/.claude/CLAUDE.md"));

    // A repository's proposal goes to the person's checkout of it, uncommitted.
    let agents = repo.join(repository["target"].as_str().unwrap());
    let agents_before = std::fs::read_to_string(&agents).unwrap_or_default();
    let repository_id = repository["id"].as_str().unwrap();
    let (status, applied) = call(
        &served,
        reqwest::Method::POST,
        &format!("/api/nocturne/proposals/{repository_id}/apply"),
        token,
        None,
    )
    .await;
    assert_eq!(status, 200, "{applied}");
    assert_eq!(applied["state"], "done", "{applied}");
    assert_ne!(std::fs::read_to_string(&agents).unwrap(), agents_before);
    let (status, undone) = call(
        &served,
        reqwest::Method::POST,
        &format!("/api/nocturne/proposals/{repository_id}/undo"),
        token,
        None,
    )
    .await;
    assert_eq!(status, 200, "{undone}");
    assert_eq!(
        std::fs::read_to_string(&agents).unwrap_or_default(),
        agents_before
    );

    let (status, undone) = call(
        &served,
        reqwest::Method::POST,
        &format!("/api/nocturne/proposals/{personal_id}/undo"),
        token,
        None,
    )
    .await;
    assert_eq!(status, 200, "{undone}");
    assert_eq!(std::fs::read_to_string(&claude).unwrap(), before);
    assert!(git_log(&served.home).contains("Undo rule to ~/.claude/CLAUDE.md"));

    let log = served.stop();
    assert!(
        !log.iter().any(|line| line.contains("no /api route")),
        "the server got a call it has no route for: {log:#?}"
    );
    assert!(
        !home.join(".archestra/local/server.json").exists(),
        "server.json goes with the server"
    );
}
