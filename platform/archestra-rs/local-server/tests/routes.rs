//! Every `/api/nocturne` route over a database a fake-model run filled, as the page calls them.
//!
//! Each route's answer is kept in `tests/fixtures/responses/<name>.json`, which
//! `platform/shared/nocturne-local-contract.test.ts` parses with the schema the pages read it
//! with. Ids, times and folders are made stable there; the test fails when an answer's shape
//! (its fields and their types) differs from the kept one. `ARCHESTRA_UPDATE_FIXTURES=1`
//! writes them again.

#![cfg(unix)]

mod common;

use std::collections::{BTreeMap, BTreeSet};
use std::path::Path;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use axum::http::StatusCode;
use common::{Local, request, send};
use local_server::ModelAccess;
use nocturne_local::fake::FakeOptions;
use nocturne_local::fake::{PERSONAL_LINE, REPO_LINE};
use nocturne_local::job::{INTERRUPTED, STOPPED};
use serde_json::{Value, json};

const UPDATE: &str = "ARCHESTRA_UPDATE_FIXTURES";

#[tokio::test]
async fn every_route_answers_from_a_fake_run() {
    let local = Local::new(Duration::ZERO);
    let client = local.client().await;
    let mut kept = Fixtures::new(&local);

    // Nothing to run with yet: no models, no key.
    let (status, body) = client.post("/api/nocturne/runs", json!({})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "{body}");

    let settings = local.configure(&client).await;
    assert_eq!(settings["hasKey"], true);
    assert_eq!(settings["modelSource"], "openrouter");
    assert!(settings.get("key").is_none());
    kept.add("settings", settings);

    let (status, started) = client
        .post("/api/nocturne/runs", json!({"sessions": 10}))
        .await;
    assert_eq!(status, StatusCode::OK, "{started}");
    assert_eq!(started["status"], "running");
    assert_eq!(started["sessionsLimit"], 10);
    kept.add("start-run", started.clone());
    let run_id = started["id"].as_str().unwrap().to_owned();
    let run = client.finished(&run_id).await;
    assert_eq!(run["status"], "done", "{run}");
    assert_eq!(run["stage"], "curator");
    assert_eq!(run["sessions"], 2);
    assert_eq!(run["sessionsMined"], 2);
    assert!(run["costUsd"].as_f64().unwrap() > 0.0);
    kept.add("run", run);
    kept.add("runs", client.ok("/api/nocturne/runs").await);
    kept.add("people", client.ok("/api/nocturne/people").await);
    let models = client.ok("/api/nocturne/models").await;
    assert_eq!(models[2]["id"], "example/miner-model", "{models}");
    kept.add("models", models);

    // Records: one per seeded session.
    let records = client
        .ok("/api/nocturne/records?limit=20&offset=0&owner=mine")
        .await;
    assert_eq!(records["pagination"]["total"], 2);
    let shared = client.ok("/api/nocturne/records?owner=shared").await;
    assert_eq!(shared["data"], json!([]));
    let record_id = records["data"][0]["id"].as_str().unwrap().to_owned();
    kept.add("records", records);
    let record = client
        .ok(&format!("/api/nocturne/records/{record_id}"))
        .await;
    assert_eq!(record["problems"].as_array().unwrap().len(), 2);
    kept.add("record", record);

    // Insights: the two the fake Grouper makes, each from both sessions.
    let insights = client
        .ok(&format!("/api/nocturne/insights?runId={run_id}"))
        .await;
    assert_eq!(insights.as_array().unwrap().len(), 2, "{insights}");
    // The one routed to the person's own setup: the same answer on every run.
    let insight_id = insights
        .as_array()
        .unwrap()
        .iter()
        .find(|i| i["what"] == "strict mode is set by hand")
        .unwrap_or_else(|| panic!("no personal insight in {insights}"))["id"]
        .as_str()
        .unwrap()
        .to_owned();
    assert_eq!(client.ok("/api/nocturne/insights").await, insights);
    kept.add("insights", insights);
    let insight = client
        .ok(&format!("/api/nocturne/insights/{insight_id}"))
        .await;
    assert_eq!(insight["entries"].as_array().unwrap().len(), 2);
    kept.add("insight", insight);

    // Proposals: the repository one to AGENTS.md, the personal one to CLAUDE.md.
    let proposals = client
        .ok(&format!("/api/nocturne/proposals?runId={run_id}"))
        .await;
    let by_scope = |scope: &str| {
        proposals
            .as_array()
            .unwrap()
            .iter()
            .find(|p| p["scope"] == scope)
            .unwrap_or_else(|| panic!("no {scope} proposal in {proposals}"))["id"]
            .as_str()
            .unwrap()
            .to_owned()
    };
    let (team, personal) = (by_scope("team"), by_scope("personal"));
    assert_eq!(proposals.as_array().unwrap().len(), 2, "{proposals}");
    let mine = client.ok("/api/nocturne/proposals?owner=mine").await;
    assert_eq!(mine.as_array().unwrap().len(), 1);
    kept.add("proposals", proposals.clone());
    let team_detail = client.ok(&format!("/api/nocturne/proposals/{team}")).await;
    // Written to the person's checkout of the repository.
    assert_eq!(team_detail["sink"], "archestra_cli");
    assert_eq!(team_detail["target"], "AGENTS.md");
    assert!(
        team_detail["body"]["edits"][0]["new"]
            .as_str()
            .unwrap()
            .contains(REPO_LINE)
    );
    kept.add("proposal-team", team_detail);
    let personal_detail = client
        .ok(&format!("/api/nocturne/proposals/{personal}"))
        .await;
    assert_eq!(personal_detail["sink"], "archestra_cli");
    assert!(
        personal_detail["body"]["edits"][0]["new"]
            .as_str()
            .unwrap()
            .contains(PERSONAL_LINE)
    );
    assert_eq!(personal_detail["insights"].as_array().unwrap().len(), 1);
    kept.add("proposal-personal", personal_detail);

    // Apply: the repository one to the checkout the settings name, the personal one to the
    // home folder, both through the program's Applier.
    let (status, body) = client
        .post(&format!("/api/nocturne/proposals/{team}/apply"), json!({}))
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    assert_eq!(body["state"], "done");
    let (status, body) = client
        .post(&format!("/api/nocturne/proposals/{team}/undo"), json!({}))
        .await;
    assert_eq!(status, StatusCode::OK, "{body}");
    let checkout = local.repo.canonicalize().unwrap();
    assert_eq!(
        local
            .applier
            .calls
            .lock()
            .unwrap()
            .drain(..)
            .collect::<Vec<_>>(),
        [
            format!("apply in {} AGENTS.md", checkout.display()),
            "undo AGENTS.md".to_owned()
        ]
    );
    let (status, applied) = client
        .post(
            &format!("/api/nocturne/proposals/{personal}/apply"),
            json!({}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{applied}");
    assert_eq!(applied["state"], "done");
    kept.add("apply", applied);
    let (status, _) = client
        .post(
            &format!("/api/nocturne/proposals/{personal}/apply"),
            json!({}),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT, "applied twice");
    let (status, undone) = client
        .post(
            &format!("/api/nocturne/proposals/{personal}/undo"),
            json!({}),
        )
        .await;
    assert_eq!(status, StatusCode::OK, "{undone}");
    kept.add("undo", undone);
    let after = client
        .ok(&format!("/api/nocturne/proposals/{personal}"))
        .await;
    assert_eq!(after["apply"], Value::Null);
    assert_eq!(
        *local.applier.calls.lock().unwrap(),
        ["apply ~/.claude/CLAUDE.md", "undo ~/.claude/CLAUDE.md"]
    );
    // A failed write is kept with its error, and forgetting it writes nothing.
    *local.applier.fail.lock().unwrap() = Some("the file changed".into());
    let (_, failed) = client
        .post(
            &format!("/api/nocturne/proposals/{personal}/apply"),
            json!({}),
        )
        .await;
    assert_eq!(failed["state"], "failed");
    assert_eq!(failed["error"], "the file changed");
    let (status, _) = client
        .post(
            &format!("/api/nocturne/proposals/{personal}/undo"),
            json!({}),
        )
        .await;
    assert_eq!(status, StatusCode::OK);
    assert_eq!(local.applier.calls.lock().unwrap().len(), 3);
    *local.applier.fail.lock().unwrap() = None;

    // Labels: bad takes the Sink away, with a reason or without one.
    let label = |label: &str, feedback: &str| json!({"targetType": "proposal", "targetId": personal, "label": label, "feedback": feedback});
    let (status, labeled) = client.put("/api/nocturne/labels", label("bad", " ")).await;
    assert_eq!(status, StatusCode::OK, "{labeled}");
    assert_eq!(labeled["feedback"], "");
    let (status, labeled) = client
        .put("/api/nocturne/labels", label("bad", "wrong file"))
        .await;
    assert_eq!(status, StatusCode::OK, "{labeled}");
    kept.add("label", labeled);
    let bad = client
        .ok(&format!("/api/nocturne/proposals/{personal}"))
        .await;
    assert_eq!(bad["sink"], Value::Null);
    assert_eq!(bad["label"]["feedback"], "wrong file");
    let (status, _) = client
        .post(
            &format!("/api/nocturne/proposals/{personal}/apply"),
            json!({}),
        )
        .await;
    assert_eq!(status, StatusCode::CONFLICT);
    let (status, deleted) = client
        .delete(&format!("/api/nocturne/labels/proposal/{personal}"))
        .await;
    assert_eq!(status, StatusCode::OK);
    kept.add("delete-label", deleted);
    let (status, _) = client
        .delete(&format!("/api/nocturne/labels/proposal/{personal}"))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    // Trajectories: one of the repository's scope, with its turns and host results.
    let trajectories = client
        .ok(&format!("/api/nocturne/runs/{run_id}/trajectories"))
        .await;
    assert_eq!(trajectories.as_array().unwrap().len(), 1, "{trajectories}");
    assert_eq!(
        trajectories[0]["scopeKey"],
        "repo:github.com/acme/nocturne-demo"
    );
    let trajectory_id = trajectories[0]["id"].as_str().unwrap().to_owned();
    kept.add("run-trajectories", trajectories);
    // What the run found, as the page shows it while a run goes: the problems of both
    // records, both insights, both proposals.
    let found = client
        .ok(&format!("/api/nocturne/runs/{run_id}/discoveries"))
        .await;
    assert_eq!(found["problems"].as_array().unwrap().len(), 4, "{found}");
    assert_eq!(found["insights"].as_array().unwrap().len(), 2, "{found}");
    assert_eq!(found["proposals"].as_array().unwrap().len(), 2, "{found}");
    assert!(
        found["insights"]
            .as_array()
            .unwrap()
            .iter()
            .all(|i| i["entries"].as_i64().unwrap() > 0),
        "{found}"
    );
    kept.add("run-discoveries", found);
    let (status, _) = client
        .get("/api/nocturne/runs/00000000-0000-0000-0000-000000000000/discoveries")
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let mut trajectory = client
        .ok(&format!("/api/nocturne/trajectories/{trajectory_id}"))
        .await;
    let turns = trajectory["turns"].as_array().unwrap();
    assert_eq!(turns.len(), 5, "{trajectory}");
    assert_eq!(turns[0]["output"]["kind"], "answered");
    assert!(
        turns
            .iter()
            .any(|t| !t["hostResults"].as_array().unwrap().is_empty())
    );
    // The turns for the second change are like those for the first.
    trajectory["turns"].as_array_mut().unwrap().drain(2..4);
    kept.add("trajectory", trajectory);

    // Deleting a record withdraws its session from later runs.
    let (status, deleted) = client
        .delete(&format!("/api/nocturne/records/{record_id}"))
        .await;
    assert_eq!(status, StatusCode::OK);
    kept.add("delete-record", deleted);
    let (status, _) = client
        .get(&format!("/api/nocturne/records/{record_id}"))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let (status, _) = client
        .delete(&format!("/api/nocturne/records/{record_id}"))
        .await;
    assert_eq!(status, StatusCode::NOT_FOUND);

    for path in [
        "/api/nocturne/runs/00000000-0000-4000-8000-000000000000",
        "/api/nocturne/insights/00000000-0000-4000-8000-000000000000",
        "/api/nocturne/proposals/00000000-0000-4000-8000-000000000000",
        "/api/nocturne/trajectories/00000000-0000-4000-8000-000000000000",
    ] {
        assert_eq!(client.get(path).await.0, StatusCode::NOT_FOUND, "{path}");
    }

    kept.finish();
}

#[tokio::test]
async fn a_stopped_run_keeps_its_rows_and_a_restart_fails_a_run_left_running() {
    let local = Local::new(Duration::from_millis(300));
    let client = local.client().await;
    local.configure(&client).await;

    let (_, first) = client.post("/api/nocturne/runs", json!(null)).await;
    let first = first["id"].as_str().unwrap().to_owned();
    let (status, body) = client.post("/api/nocturne/runs", json!({})).await;
    assert_eq!(status, StatusCode::CONFLICT, "one run at a time: {body}");
    // Wait for the Miner to finish, so the stop lands in a later stage.
    for _ in 0..100 {
        let run = client.ok(&format!("/api/nocturne/runs/{first}")).await;
        if run["stage"] != "miner" && run["stage"] != Value::Null {
            break;
        }
        tokio::time::sleep(Duration::from_millis(50)).await;
    }
    let (status, stopped) = client
        .post(&format!("/api/nocturne/runs/{first}/stop"), json!({}))
        .await;
    assert_eq!(status, StatusCode::OK, "{stopped}");
    assert_eq!(stopped["status"], "failed");
    assert_eq!(stopped["error"], STOPPED);
    tokio::time::sleep(Duration::from_millis(700)).await;
    let after = client.ok(&format!("/api/nocturne/runs/{first}")).await;
    assert_eq!(
        after["error"], STOPPED,
        "the task's own end does not overwrite the stop"
    );
    let records = client.ok("/api/nocturne/records").await;
    assert_eq!(
        records["pagination"]["total"], 2,
        "the Miner's records are kept"
    );

    // A run the program left running is failed when it starts again.
    let (status, second) = client
        .post("/api/nocturne/runs", json!({"sessions": 1}))
        .await;
    assert_eq!(status, StatusCode::OK, "{second}");
    let second = second["id"].as_str().unwrap().to_owned();
    let again = local.restart(ModelAccess::fake(FakeOptions::default()));
    let other = common::Client::sign_in(again.router(), &again.launch_token().unwrap()).await;
    let left = other.ok(&format!("/api/nocturne/runs/{second}")).await;
    assert_eq!(left["status"], "failed");
    assert_eq!(left["error"], INTERRUPTED);
}

#[tokio::test]
async fn the_key_is_written_for_its_owner_alone_and_never_sent_back() {
    use std::os::unix::fs::PermissionsExt;

    let local = Local::new(Duration::ZERO);
    let key_file = local.data_dir.join("nocturne/openrouter.key");
    let app = local.restart(ModelAccess::OpenRouter {
        key_file: key_file.clone(),
    });
    let client = common::Client::sign_in(app.router(), &app.launch_token().unwrap()).await;
    assert_eq!(client.ok("/api/nocturne/settings").await["hasKey"], false);

    let mut body = common::settings_body(&local);
    body["key"] = json!("sk-example-not-a-real-key");
    let (status, saved) = client.put("/api/nocturne/settings", body.clone()).await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    assert_eq!(saved["hasKey"], true);
    assert!(!saved.to_string().contains("sk-example"));
    let mode = std::fs::metadata(&key_file).unwrap().permissions().mode() & 0o777;
    assert_eq!(mode, 0o600);
    let db = std::fs::read(local.data_dir.join("nocturne.db")).unwrap();
    assert!(
        !db.windows(10).any(|w| w == b"sk-example"),
        "the key is in the database"
    );

    // Left out, the key stays; null removes it.
    body.as_object_mut().unwrap().remove("key");
    let (_, kept) = client.put("/api/nocturne/settings", body.clone()).await;
    assert_eq!(kept["hasKey"], true);
    body["key"] = Value::Null;
    let (_, removed) = client.put("/api/nocturne/settings", body.clone()).await;
    assert_eq!(removed["hasKey"], false);
    assert!(!key_file.exists());

    body["thresholds"]["teamPeople"] = json!(1);
    let (status, _) = client.put("/api/nocturne/settings", body).await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "a team is at least 2 people"
    );
}

#[tokio::test]
async fn an_api_path_with_no_route_is_404_and_logged() {
    let lines = Arc::new(Mutex::new(Vec::<u8>::new()));
    let writer = {
        let lines = Arc::clone(&lines);
        move || Log(Arc::clone(&lines))
    };
    let subscriber = tracing_subscriber::fmt()
        .with_writer(writer)
        .with_ansi(false)
        .finish();
    let _guard = tracing::subscriber::set_default(subscriber);

    let local = Local::new(Duration::ZERO);
    let client = local.client().await;
    let (status, body) = client.get("/api/nocturne/settings/repo-access").await;
    assert_eq!(status, StatusCode::NOT_FOUND, "{body}");
    assert_eq!(body["error"]["type"], "api_not_found_error");
    let (status, _) = client.post("/api/nope", json!({})).await;
    assert_eq!(status, StatusCode::NOT_FOUND);
    let log = String::from_utf8(lines.lock().unwrap().clone()).unwrap();
    assert!(
        log.contains("WARN") && log.contains("/api/nocturne/settings/repo-access"),
        "{log}"
    );
    assert!(log.contains("method=POST path=/api/nope"), "{log}");
}

struct Log(Arc<Mutex<Vec<u8>>>);

impl std::io::Write for Log {
    fn write(&mut self, buf: &[u8]) -> std::io::Result<usize> {
        self.0.lock().unwrap().extend_from_slice(buf);
        Ok(buf.len())
    }
    fn flush(&mut self) -> std::io::Result<()> {
        Ok(())
    }
}

// ---------------------------------------------------------------------------------------------
// The kept answers

struct Fixtures {
    dir: std::path::PathBuf,
    root: String,
    ids: BTreeMap<String, String>,
    days: BTreeMap<String, String>,
    written: BTreeSet<String>,
    update: bool,
}

impl Fixtures {
    fn new(local: &Local) -> Self {
        Self {
            dir: Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/responses"),
            root: local.home.to_str().unwrap().to_owned(),
            ids: BTreeMap::new(),
            days: BTreeMap::new(),
            written: BTreeSet::new(),
            update: std::env::var_os(UPDATE).is_some(),
        }
    }

    fn add(&mut self, name: &str, answer: Value) {
        let answer = self.stable(answer);
        let path = self.dir.join(format!("{name}.json"));
        self.written.insert(format!("{name}.json"));
        if self.update {
            std::fs::create_dir_all(&self.dir).unwrap();
            std::fs::write(&path, serde_json::to_string_pretty(&answer).unwrap() + "\n").unwrap();
            return;
        }
        let kept: Value = std::fs::read(&path)
            .ok()
            .and_then(|b| serde_json::from_slice(&b).ok())
            .unwrap_or_else(|| panic!("{} is missing: run with {UPDATE}=1", path.display()));
        assert_eq!(
            shape(&answer),
            shape(&kept),
            "the {name} answer changed shape: run with {UPDATE}=1, then the contract test in platform/shared"
        );
    }

    /// Every kept file is one this test writes.
    fn finish(self) {
        if self.update {
            return;
        }
        let on_disk: BTreeSet<String> = std::fs::read_dir(&self.dir)
            .unwrap()
            .map(|e| e.unwrap().file_name().into_string().unwrap())
            .collect();
        assert_eq!(
            on_disk, self.written,
            "kept answers no route gives: run with {UPDATE}=1"
        );
    }

    /// Ids, times, days and the temporary home made the same on every run.
    fn stable(&mut self, value: Value) -> Value {
        match value {
            Value::String(s) => Value::String(self.stable_text(s)),
            Value::Array(items) => {
                Value::Array(items.into_iter().map(|v| self.stable(v)).collect())
            }
            Value::Object(map) => {
                let stable = |(k, v)| (self.stable_text(k), self.stable(v));
                Value::Object(map.into_iter().map(stable).collect())
            }
            other => other,
        }
    }

    fn stable_text(&mut self, s: String) -> String {
        if is_uuid(&s) {
            let n = self.ids.len() + 1;
            return self
                .ids
                .entry(s)
                .or_insert_with(|| format!("00000000-0000-4000-8000-{n:012}"))
                .clone();
        }
        if s.len() == 24 && s.ends_with('Z') && s.as_bytes().get(10) == Some(&b'T') {
            return "2026-12-18T09:00:00.000Z".to_owned();
        }
        if s.len() == 10
            && s.as_bytes()[4] == b'-'
            && s.as_bytes()[7] == b'-'
            && s[..4].bytes().all(|b| b.is_ascii_digit())
        {
            let n = self.days.len() + 1;
            return self
                .days
                .entry(s)
                .or_insert_with(|| format!("2026-12-{:02}", 18 - n))
                .clone();
        }
        s.replace(&self.root, "/home/you")
    }
}

fn is_uuid(s: &str) -> bool {
    s.len() == 36
        && s.char_indices().all(|(i, c)| match i {
            8 | 13 | 18 | 23 => c == '-',
            _ => c.is_ascii_hexdigit(),
        })
}

/// An answer's fields and their types: what the pages depend on, not its values.
fn shape(value: &Value) -> Value {
    match value {
        Value::Null => json!("null"),
        Value::Bool(_) => json!("boolean"),
        Value::Number(_) => json!("number"),
        Value::String(_) => json!("string"),
        Value::Array(items) => {
            let kinds: BTreeSet<String> = items.iter().map(|v| shape(v).to_string()).collect();
            json!({"array of": kinds.into_iter().collect::<Vec<_>>()})
        }
        Value::Object(map) => {
            // Which id is a key is the run's, as a value is.
            let field = |k: &String| match is_uuid(k) {
                true => "an id".to_owned(),
                false => k.clone(),
            };
            Value::Object(map.iter().map(|(k, v)| (field(k), shape(v))).collect())
        }
    }
}

#[tokio::test]
async fn the_connected_agents_are_the_programs_in_the_platforms_shape() {
    let local = Local::new(Duration::ZERO);
    let router = local.app.router();
    let (status, _) = send(
        &router,
        request("GET", "/api/connected-clients", None, None),
    )
    .await;
    assert_eq!(status, StatusCode::UNAUTHORIZED);

    let client = local.client().await;
    let body = client.ok("/api/connected-clients").await;
    assert_eq!(
        body,
        json!({
            "appSignedIn": true,
            "clients": [{
                "clientId": "claude-code",
                "name": "Claude Code",
                "lastConnectedAt": "2026-12-19T10:00:00Z",
                "deviceNames": [],
                "lastSeenAt": null,
                "parts": [{"part": "tools", "label": "MCP tools", "state": "done"}],
                "signIn": {"state": "needed", "howTo": "Run /mcp in Claude Code."},
            }],
        })
    );

    *local.agents.fail.lock().unwrap() = Some("a receipt is not JSON".into());
    let (status, body) = client.get("/api/connected-clients").await;
    assert_eq!(status, StatusCode::INTERNAL_SERVER_ERROR, "{body}");
    assert_eq!(body["error"]["message"], "a receipt is not JSON");
}
