//! The decision client against a loopback endpoint, on the request and answer fixtures the
//! backend's decision tests read too.

mod support;

use std::path::Path;

use nocturne_core::NextIds;
use nocturne_core::decisions::{PieceTriage, Questions, TRIAGE_MAX_CHARS, TriageOutcome};
use nocturne_local::decision::{
    DecisionClient, DecisionFailure, DecisionProvider, DecisionSettings, DecisionSetupError,
};
use nocturne_local::llm::ApiKey;
use nocturne_local::triage::triage_piece;
use serde_json::{Value, json};
use support::{FakeDecisions, Reply};

fn fixture(name: &str) -> Value {
    let path = Path::new(env!("CARGO_MANIFEST_DIR"))
        .join("tests/fixtures/decisions")
        .join(name);
    serde_json::from_str(&std::fs::read_to_string(path).unwrap()).unwrap()
}

/// A fixture's questions, in its order.
fn questions_of(questions: &Value) -> Questions {
    serde_json::from_value(questions.clone()).unwrap()
}

fn client(provider: DecisionProvider, base_url: String) -> DecisionClient {
    keyed_client(provider, base_url, "k")
}

fn keyed_client(provider: DecisionProvider, base_url: String, key: &str) -> DecisionClient {
    DecisionClient::new(DecisionSettings {
        provider,
        model: "test-model".into(),
        key: ApiKey::parse(key).unwrap(),
        base_url: Some(base_url),
    })
    .unwrap()
}

/// A fixture error case's reply, as the provider sends it.
fn error_reply(case: &Value) -> Reply {
    let status = u16::try_from(case["status"].as_u64().unwrap()).unwrap();
    match case["text"].as_str() {
        Some(text) => Reply::Text(status, text.to_owned()),
        None => Reply::Json(status, case["body"].clone()),
    }
}

fn http_failure(case: &Value) -> DecisionFailure {
    DecisionFailure::Http {
        status: case["status"].as_u64().map(|s| u16::try_from(s).unwrap()),
        detail: case["detail"].as_str().map(str::to_owned),
    }
}

#[tokio::test]
async fn each_wire_is_asked_in_its_format_and_answers_typed_probabilities() {
    let wire = fixture("wire.json");
    let questions = questions_of(&wire["questions"]);
    let expected = &wire["expected"];
    let mut asked = 0;
    for case in wire["wires"].as_array().unwrap() {
        let provider = match case["provider"].as_str().unwrap() {
            "jev" => DecisionProvider::Jev,
            "openrouter" => DecisionProvider::OpenRouter,
            "openai" => DecisionProvider::OpenAi,
            // A wire the local app does not ask.
            _ => continue,
        };
        asked += 1;
        let server = FakeDecisions::start(Reply::Json(200, case["answer"].clone())).await;
        let base = format!("{}{}", server.origin, case["base"].as_str().unwrap());

        let answered = client(provider, base)
            .ask(&questions, &wire["state"])
            .await
            .unwrap();

        let requests = server.requests();
        assert_eq!(requests.len(), 1, "{provider:?}");
        assert_eq!(requests[0].path, case["path"].as_str().unwrap());
        assert_eq!(requests[0].authorization.as_deref(), Some("Bearer k"));
        assert_eq!(requests[0].body, case["request"], "{provider:?}");
        assert_eq!(
            answered.answers.noul("friction"),
            expected["friction"].as_f64()
        );
        let quality = answered.answers.score("quality").unwrap();
        let want: Vec<f64> = serde_json::from_value(expected["quality"].clone()).unwrap();
        assert_eq!(quality.len(), want.len());
        for (got, want) in quality.iter().zip(want) {
            assert!((got - want).abs() < 1e-9, "{provider:?}: {quality:?}");
        }
        assert_eq!(
            json!({
                "inputTokens": answered.usage.input_tokens,
                "outputTokens": answered.usage.output_tokens,
            }),
            expected["usage"]
        );
        assert_eq!(json!(answered.cost_usd), case["costUsd"], "{provider:?}");
    }
    assert_eq!(asked, 3);
}

#[tokio::test]
async fn a_malformed_answer_is_an_invalid_response() {
    let wire = fixture("wire.json");
    let questions = questions_of(&wire["questions"]);
    for case in wire["malformed"].as_array().unwrap() {
        let server =
            FakeDecisions::start(Reply::Json(200, json!({"answers": case["answers"]}))).await;
        let result = client(DecisionProvider::Jev, server.origin.clone())
            .ask(&questions, &wire["state"])
            .await;
        assert!(
            matches!(result, Err(DecisionFailure::InvalidResponse(_))),
            "{}: {result:?}",
            case["name"]
        );
    }
    let server = FakeDecisions::start(Reply::Text(200, "<html>".into())).await;
    let result = client(DecisionProvider::Jev, server.origin.clone())
        .ask(&questions, &wire["state"])
        .await;
    assert!(matches!(result, Err(DecisionFailure::InvalidResponse(_))));
}

#[tokio::test]
async fn an_endpoint_that_keeps_failing_is_asked_no_more() {
    let wire = fixture("wire.json");
    let questions = questions_of(&wire["questions"]);
    let server = FakeDecisions::start(Reply::Json(503, json!({"error": "down"}))).await;
    let client = client(DecisionProvider::Jev, server.origin.clone());
    for _ in 0..5 {
        let result = client.ask(&questions, &wire["state"]).await;
        assert_eq!(
            result,
            Err(DecisionFailure::Http {
                status: Some(503),
                detail: None,
            })
        );
    }
    let result = client.ask(&questions, &wire["state"]).await;
    assert_eq!(result, Err(DecisionFailure::CircuitOpen));
    assert_eq!(server.requests().len(), 5);
}

#[tokio::test]
async fn a_failed_status_keeps_the_providers_message_sanitized() {
    let wire = fixture("wire.json");
    let questions = questions_of(&wire["questions"]);
    for case in wire["errors"].as_array().unwrap() {
        let server = FakeDecisions::start(error_reply(case)).await;
        let key = case["key"].as_str().unwrap_or("k");
        let result = keyed_client(DecisionProvider::OpenRouter, server.origin.clone(), key)
            .ask(&questions, &wire["state"])
            .await;
        assert_eq!(result, Err(http_failure(case)), "{}", case["name"]);
    }
}

#[test]
fn an_endpoint_with_credentials_in_its_url_is_refused() {
    let result = DecisionClient::new(DecisionSettings {
        provider: DecisionProvider::Jev,
        model: "m".into(),
        key: ApiKey::parse("k").unwrap(),
        base_url: Some("http://user:pass@127.0.0.1:1/".into()),
    });
    assert!(matches!(result, Err(DecisionSetupError::InvalidUrl)));
}

fn triage_answer(friction: f64) -> Value {
    json!({"answers": {
        "friction": {"type": "noul", "noul": friction},
        "chore": {"type": "noul", "noul": 0.0},
        "setup": {"type": "noul", "noul": 0.0},
        "sensitive": {"type": "noul", "noul": 0.0},
    }})
}

#[tokio::test]
async fn a_text_past_the_triage_limit_is_mined_unasked() {
    let server = FakeDecisions::start(Reply::Json(200, triage_answer(0.0))).await;
    let jev = client(DecisionProvider::Jev, server.origin.clone());
    let at_limit = "ł".repeat(TRIAGE_MAX_CHARS);

    let past = triage_piece(&jev, &format!("{at_limit}x"), Some(NextIds::default())).await;
    let PieceTriage::Mine { triage, .. } = past else {
        panic!("{past:?}");
    };
    assert_eq!(triage.outcome, TriageOutcome::Oversized);
    assert!(server.requests().is_empty());

    let at = triage_piece(&jev, &at_limit, Some(NextIds::default())).await;
    assert!(matches!(at, PieceTriage::Settled { .. }), "{at:?}");
    assert_eq!(server.requests().len(), 1);
}

#[tokio::test]
async fn a_failed_or_malformed_triage_mines() {
    let rejected = &fixture("wire.json")["errors"][0];
    // As the cloud's `NocturneTriageSchema` reads it: a failure's status and detail beside its
    // reason, absent when there are none.
    for (reply, outcome) in [
        (
            error_reply(rejected),
            json!({
                "kind": "unanswered",
                "reason": "http",
                "status": rejected["status"],
                "detail": rejected["detail"],
            }),
        ),
        (
            Reply::Json(
                200,
                json!({"answers": {"friction": {"type": "noul", "noul": 0.0}}}),
            ),
            json!({"kind": "unanswered", "reason": "invalid_response"}),
        ),
    ] {
        let server = FakeDecisions::start(reply).await;
        let jev = client(DecisionProvider::Jev, server.origin.clone());
        let triaged = triage_piece(&jev, "user: hi", Some(NextIds::default())).await;
        let PieceTriage::Mine { triage, .. } = &triaged else {
            panic!("{triaged:?}");
        };
        assert_eq!(serde_json::to_value(&triage.outcome).unwrap(), outcome);
        assert_eq!(triage.probabilities, None);
    }
    // A record kept before failures carried a status still reads.
    let older = json!({"kind": "unanswered", "reason": "http"});
    let read: TriageOutcome = serde_json::from_value(older.clone()).unwrap();
    assert_eq!(serde_json::to_value(read).unwrap(), older);
}
