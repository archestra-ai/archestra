//! A run the page starts asks the decision model its settings name, with the person's own
//! steering for their personal scope only, and none when no provider is chosen.

#![cfg(unix)]

mod common;
#[path = "../../nocturne-local/tests/support/mod.rs"]
mod support;

use std::time::Duration;

use axum::http::StatusCode;
use common::{Client, Local};
use serde_json::{Value, json};
use support::{FakeDecisions, Reply};

const STEERING: &str = "nocturne-steering-sentinel-7f3a";
const DECISION_KEY: &str = "dk-example-not-a-real-key";

/// Mines every piece (friction, nothing private) and scores every proposal.
async fn decision_model() -> FakeDecisions {
    FakeDecisions::start_with(|body| match body["state"]["transcript"].is_string() {
        true => Reply::Json(
            200,
            json!({"answers": {
                "friction": {"type": "noul", "noul": 0.8},
                "chore": {"type": "noul", "noul": 0.1},
                "setup": {"type": "noul", "noul": 0.0},
                "sensitive": {"type": "noul", "noul": 0.0},
            }, "usage": {"input_tokens": 100, "output_tokens": 0}}),
        ),
        false => Reply::Json(
            200,
            json!({"answers": {
                "actionable_quality": {
                    "type": "score",
                    "probabilities": {"0": 0.0, "1": 0.0, "2": 0.0, "3": 0.5, "4": 0.5},
                },
                "generic_platitude": {"type": "noul", "noul": 0.2},
                "umbrella_or_bundled": {"type": "noul", "noul": 0.0},
                "short_lived_or_trivial": {"type": "noul", "noul": 0.1},
                "rewrites_unrelated_user_text": {"type": "noul", "noul": 0.0},
            }, "usage": {"input_tokens": 50, "output_tokens": 0, "cost": 0.0}}),
        ),
    })
    .await
}

async fn run(client: &Client) -> (String, Value) {
    let (status, started) = client.post("/api/nocturne/runs", json!({})).await;
    assert_eq!(status, StatusCode::OK, "{started}");
    let id = started["id"].as_str().unwrap().to_owned();
    let run = client.finished(&id).await;
    assert_eq!(run["status"], "done", "{run}");
    (id, run)
}

/// Each of the run's proposals' detail.
async fn proposals(client: &Client, run_id: &str) -> Vec<Value> {
    let listed = client
        .ok(&format!("/api/nocturne/proposals?runId={run_id}"))
        .await;
    let mut details = Vec::new();
    for p in listed.as_array().unwrap() {
        let id = p["id"].as_str().unwrap();
        details.push(client.ok(&format!("/api/nocturne/proposals/{id}")).await);
    }
    assert!(!details.is_empty());
    details
}

/// Each of the run's curator scopes and the turns it sent its model, as one text.
async fn briefs(client: &Client, run_id: &str) -> Vec<(String, String)> {
    let listed = client
        .ok(&format!("/api/nocturne/runs/{run_id}/trajectories"))
        .await;
    let mut briefs = Vec::new();
    for t in listed.as_array().unwrap() {
        let id = t["id"].as_str().unwrap();
        let trajectory = client.ok(&format!("/api/nocturne/trajectories/{id}")).await;
        let scope = trajectory["scopeKey"].as_str().unwrap().to_owned();
        briefs.push((scope, trajectory["turns"].to_string()));
    }
    briefs
}

#[tokio::test(flavor = "multi_thread")]
async fn a_page_started_run_asks_the_decision_model_of_its_settings_and_none_without_one() {
    let local = Local::new(Duration::ZERO);
    let client = local.client().await;
    let server = decision_model().await;

    let mut body = common::settings_body(&local);
    body["decisions"] = json!({"provider": "jev", "model": null, "baseUrl": server.origin});
    body["decisionKey"] = json!(DECISION_KEY);
    body["personalInstructions"] = json!(format!("  {STEERING}  "));
    let (status, saved) = client.put("/api/nocturne/settings", body.clone()).await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    assert_eq!(saved["hasDecisionKey"], true);
    assert_eq!(saved["decisions"]["provider"], "jev");
    assert_eq!(saved["personalInstructions"], STEERING);
    assert!(!saved.to_string().contains(DECISION_KEY));
    let db = std::fs::read(local.data_dir.join("nocturne.db")).unwrap();
    assert!(
        !db.windows(DECISION_KEY.len())
            .any(|w| w == DECISION_KEY.as_bytes()),
        "the decision key is in the database"
    );

    let (run_id, _) = run(&client).await;
    let asked = server.requests();
    let triaged = asked
        .iter()
        .filter(|r| r.body["state"]["transcript"].is_string());
    assert!(triaged.count() > 0, "no triage call");
    assert!(
        asked
            .iter()
            .any(|r| !r.body["state"]["transcript"].is_string()),
        "no score call"
    );
    let bearer = format!("Bearer {DECISION_KEY}");
    assert!(
        asked
            .iter()
            .all(|r| r.authorization.as_deref() == Some(bearer.as_str()))
    );
    let records = client.ok("/api/nocturne/records?owner=mine").await;
    for r in records["data"].as_array().unwrap() {
        let id = r["id"].as_str().unwrap();
        let record = client.ok(&format!("/api/nocturne/records/{id}")).await;
        assert_eq!(record["triage"]["outcome"]["kind"], "mine", "{record}");
    }
    for p in proposals(&client, &run_id).await {
        assert!(p["body"]["decision_score"].is_object(), "unscored: {p}");
    }
    let told = briefs(&client, &run_id).await;
    assert_eq!(told.len(), 1);
    assert!(told[0].0.starts_with("repo:"), "{}", told[0].0);
    assert!(!told[0].1.contains(STEERING));

    // A page that does not know the fields keeps them.
    for field in ["decisions", "decisionKey", "personalInstructions"] {
        body.as_object_mut().unwrap().remove(field);
    }
    let (_, kept) = client.put("/api/nocturne/settings", body.clone()).await;
    assert_eq!(kept["decisions"]["baseUrl"], server.origin.as_str());
    assert_eq!(kept["hasDecisionKey"], true);
    assert_eq!(kept["personalInstructions"], STEERING);

    // No provider: no decision call, nothing triaged or scored. The same insights bring the
    // same changes, and none is proposed twice.
    body["decisions"] = Value::Null;
    let (_, off) = client.put("/api/nocturne/settings", body).await;
    assert_eq!(off["decisions"], Value::Null);
    let before = server.requests().len();
    let (run_id, _) = run(&client).await;
    assert_eq!(server.requests().len(), before);
    let again = client
        .ok(&format!("/api/nocturne/proposals?runId={run_id}"))
        .await;
    assert_eq!(again, json!([]));
}

/// With no checkout of the repository the insights go to the person's scope, which their own
/// steering is for.
#[tokio::test(flavor = "multi_thread")]
async fn a_run_without_a_checkout_curates_the_persons_scope_with_their_steering() {
    let local = Local::new(Duration::ZERO);
    let client = local.client().await;
    let mut body = common::settings_body(&local);
    body["repos"] = json!([]);
    body["personalInstructions"] = json!(STEERING);
    let (status, saved) = client.put("/api/nocturne/settings", body).await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    let (run_id, _) = run(&client).await;
    for p in proposals(&client, &run_id).await {
        assert!(p["body"].get("decision_score").is_none(), "scored: {p}");
    }
    let told = briefs(&client, &run_id).await;
    assert_eq!(told.len(), 1);
    assert!(told[0].0.starts_with("personal:"), "{}", told[0].0);
    assert!(told[0].1.contains(STEERING));
}

#[tokio::test]
async fn a_decision_provider_without_its_model_key_or_a_plain_endpoint_does_not_run() {
    let local = Local::new(Duration::ZERO);
    let client = local.client().await;
    let mut body = common::settings_body(&local);

    body["decisions"] = json!({"provider": "openai", "model": null, "baseUrl": null});
    let (status, _) = client.put("/api/nocturne/settings", body.clone()).await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "openai has no default model"
    );
    body["decisions"] =
        json!({"provider": "jev", "model": null, "baseUrl": "https://u:p@example.com/x"});
    let (status, _) = client.put("/api/nocturne/settings", body.clone()).await;
    assert_eq!(
        status,
        StatusCode::BAD_REQUEST,
        "credentials in the endpoint"
    );
    body["personalInstructions"] = json!("x".repeat(4_001));
    body["decisions"] = Value::Null;
    let (status, _) = client.put("/api/nocturne/settings", body.clone()).await;
    assert_eq!(status, StatusCode::BAD_REQUEST, "steering past the limit");

    // A provider with no key saved: the run is refused, not run without decisions.
    body["personalInstructions"] = Value::Null;
    body["decisions"] = json!({"provider": "jev", "model": null, "baseUrl": null});
    let (status, saved) = client.put("/api/nocturne/settings", body).await;
    assert_eq!(status, StatusCode::OK, "{saved}");
    assert_eq!(saved["hasDecisionKey"], false);
    let (status, _) = client.post("/api/nocturne/runs", json!({})).await;
    assert_eq!(status, StatusCode::BAD_REQUEST);
    assert_eq!(client.ok("/api/nocturne/runs").await, json!([]));
}
