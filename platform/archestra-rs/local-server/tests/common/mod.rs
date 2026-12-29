//! A local server over a synthetic home, called without a socket, and a signed-in client.

#![allow(dead_code)] // Each test file uses its own part.

use std::path::{Path, PathBuf};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::Router;
use axum::body::Body;
use axum::http::{Request, Response, StatusCode};
use http_body_util::BodyExt;
use local_server::{
    App, Applier, ClientPart, ClientSignIn, Clients, ConnectedClient, ConnectedClients,
    ModelAccess, Options, ProposalDetail,
};
use nocturne_local::fake::{self, FakeOptions};
use serde_json::{Value, json};
use tower::ServiceExt;

pub const PORT: u16 = 4000;
pub const HOST: &str = "127.0.0.1:4000";
pub const ORIGIN: &str = "http://127.0.0.1:4000";

/// Records what it was asked to write; fails each call when told to.
#[derive(Default)]
pub struct Recorder {
    pub calls: Mutex<Vec<String>>,
    pub fail: Mutex<Option<String>>,
}

impl Recorder {
    fn record(&self, what: &str, proposal: &ProposalDetail) -> Result<(), String> {
        self.calls
            .lock()
            .unwrap()
            .push(format!("{what} {}", proposal.proposal.target));
        match self.fail.lock().unwrap().clone() {
            Some(e) => Err(e),
            None => Ok(()),
        }
    }
}

impl Applier for Recorder {
    fn apply(&self, proposal: &ProposalDetail, checkout: Option<&Path>) -> Result<(), String> {
        match checkout {
            Some(checkout) => self.record(&format!("apply in {}", checkout.display()), proposal),
            None => self.record("apply", proposal),
        }
    }
    fn undo(&self, proposal: &ProposalDetail) -> Result<(), String> {
        self.record("undo", proposal)
    }
}

/// The agents the program says this computer connected; fails when told to.
#[derive(Default)]
pub struct Agents {
    pub fail: Mutex<Option<String>>,
}

impl Clients for Agents {
    fn connected(&self) -> Result<ConnectedClients, String> {
        if let Some(e) = self.fail.lock().unwrap().clone() {
            return Err(e);
        }
        Ok(ConnectedClients {
            app_signed_in: true,
            clients: vec![ConnectedClient {
                client_id: "claude-code".into(),
                name: "Claude Code".into(),
                last_connected_at: "2026-12-19T10:00:00Z".into(),
                device_names: vec![],
                last_seen_at: None,
                parts: vec![ClientPart {
                    part: "tools".into(),
                    label: "MCP tools".into(),
                    state: "done".into(),
                    detail: None,
                }],
                sign_in: Some(ClientSignIn {
                    state: "needed".into(),
                    at: None,
                    how_to: Some("Run /mcp in Claude Code.".into()),
                }),
            }],
        })
    }
}

pub struct Local {
    pub dir: tempfile::TempDir,
    pub home: PathBuf,
    pub data_dir: PathBuf,
    pub repo: PathBuf,
    pub sessions_dir: PathBuf,
    pub applier: Arc<Recorder>,
    pub agents: Arc<Agents>,
    pub app: App,
}

impl Local {
    /// A seeded home and a server over it, with the fake model taking `delay` a call.
    pub fn new(delay: Duration) -> Self {
        let dir = tempfile::tempdir().unwrap();
        let home = dir.path().canonicalize().unwrap().join("home");
        let seed = fake::seed(&home).unwrap();
        let data_dir = home.join(".archestra/local");
        let applier = Arc::new(Recorder::default());
        let agents = Arc::new(Agents::default());
        let app = app(
            &home,
            &data_dir,
            &applier,
            &agents,
            ModelAccess::fake(FakeOptions { delay }),
        );
        Self {
            dir,
            home,
            data_dir,
            repo: seed.repo,
            sessions_dir: seed.sessions_dir,
            applier,
            agents,
            app,
        }
    }

    /// Another server over the same files, as when the program starts again.
    pub fn restart(&self, model: ModelAccess) -> App {
        app(
            &self.home,
            &self.data_dir,
            &self.applier,
            &self.agents,
            model,
        )
    }

    pub async fn client(&self) -> Client {
        Client::sign_in(self.app.router(), &self.app.launch_token().unwrap()).await
    }

    /// Settings that make a run over the seeded sessions, saved.
    pub async fn configure(&self, client: &Client) -> Value {
        let (status, body) = client
            .put("/api/nocturne/settings", settings_body(self))
            .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        body
    }
}

fn app(
    home: &Path,
    data_dir: &Path,
    applier: &Arc<Recorder>,
    agents: &Arc<Agents>,
    model: ModelAccess,
) -> App {
    let applier: Arc<dyn Applier> = applier.clone();
    let clients: Arc<dyn Clients> = agents.clone();
    App::new(
        Options {
            data_dir: data_dir.to_owned(),
            home: home.to_owned(),
            model,
            applier,
            clients,
            sessions: None,
        },
        PORT,
    )
    .unwrap()
}

pub fn settings_body(local: &Local) -> Value {
    json!({
        "minerModel": "example/miner-model",
        "grouperModel": "example/grouper-model",
        "curatorModel": "example/curator-model",
        "repos": [local.repo],
        "windowDays": 30,
        "sessionsDir": local.sessions_dir,
        "thresholds": {"minPrompts": 1, "minMinutes": 1, "insightSessions": 2},
        "key": "example-key",
    })
}

/// A request as the page sends it: its own Host and, for a change, its own Origin.
pub fn request(
    method: &str,
    path: &str,
    token: Option<&str>,
    body: Option<Value>,
) -> Request<Body> {
    let mut builder = Request::builder()
        .method(method)
        .uri(path)
        .header("host", HOST);
    if method != "GET" {
        builder = builder.header("origin", ORIGIN);
    }
    if let Some(token) = token {
        builder = builder.header("authorization", format!("Bearer {token}"));
    }
    match body {
        Some(body) => builder
            .header("content-type", "application/json")
            .body(Body::from(body.to_string()))
            .unwrap(),
        None => builder.body(Body::empty()).unwrap(),
    }
}

/// Sends `request`; every answer is checked for what no answer may carry.
pub async fn send(router: &Router, request: Request<Body>) -> (StatusCode, Value) {
    let response: Response<Body> = router.clone().oneshot(request).await.unwrap();
    let headers = response.headers();
    assert!(headers.get("set-cookie").is_none(), "a cookie was set");
    assert!(
        !headers
            .keys()
            .any(|k| k.as_str().starts_with("access-control-")),
        "a CORS header was sent: {headers:?}"
    );
    assert_eq!(headers.get("x-content-type-options").unwrap(), "nosniff");
    assert_eq!(headers.get("referrer-policy").unwrap(), "no-referrer");
    let status = response.status();
    let bytes = response.into_body().collect().await.unwrap().to_bytes();
    let body = serde_json::from_slice(&bytes)
        .unwrap_or_else(|_| Value::String(String::from_utf8_lossy(&bytes).into_owned()));
    (status, body)
}

pub struct Client {
    pub router: Router,
    pub token: String,
}

impl Client {
    pub async fn sign_in(router: Router, launch: &str) -> Self {
        let (status, body) = send(
            &router,
            request(
                "POST",
                "/api/local/session",
                None,
                Some(json!({"launch": launch})),
            ),
        )
        .await;
        assert_eq!(status, StatusCode::OK, "{body}");
        let token = body["token"].as_str().unwrap().to_owned();
        Self { router, token }
    }

    pub async fn call(&self, method: &str, path: &str, body: Option<Value>) -> (StatusCode, Value) {
        send(&self.router, request(method, path, Some(&self.token), body)).await
    }

    pub async fn get(&self, path: &str) -> (StatusCode, Value) {
        self.call("GET", path, None).await
    }

    pub async fn ok(&self, path: &str) -> Value {
        let (status, body) = self.get(path).await;
        assert_eq!(status, StatusCode::OK, "GET {path}: {body}");
        body
    }

    pub async fn post(&self, path: &str, body: Value) -> (StatusCode, Value) {
        self.call("POST", path, Some(body)).await
    }

    pub async fn put(&self, path: &str, body: Value) -> (StatusCode, Value) {
        self.call("PUT", path, Some(body)).await
    }

    pub async fn delete(&self, path: &str) -> (StatusCode, Value) {
        self.call("DELETE", path, None).await
    }

    /// The run `id` once it is no longer running.
    pub async fn finished(&self, id: &str) -> Value {
        for _ in 0..600 {
            let run = self.ok(&format!("/api/nocturne/runs/{id}")).await;
            if run["status"] != "running" {
                return run;
            }
            tokio::time::sleep(Duration::from_millis(100)).await;
        }
        panic!("run {id} still running after a minute");
    }
}
