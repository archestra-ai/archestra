//! A whole local run over fixture sessions and a temp git repo, with a scripted model: no
//! network, no spend. The curator agent runs for real against the host relay.

use std::num::{NonZeroU64, NonZeroUsize};
use std::path::Path;
use std::process::Command;
use std::sync::{Arc, Mutex};

use dreamer_curator_agent::ipc::{WireMessage, WireToolCall};
use dreamer_local::llm::{ChatReply, ChatRequest, Llm, LlmError, Metered, Stage, Usage};
use dreamer_local::local::{SessionQuery, today};
use dreamer_local::pipeline::{self, Config, Models};
use dreamer_local::report;
use serde_json::{Value, json};

const SENTINEL: &str = "- Run the suite with `DEMO_STRICT_MODE=1`: it fails fast on flaky mocks.";

fn git(dir: &Path, args: &[&str]) {
    let status = Command::new("git")
        .arg("-C")
        .arg(dir)
        .args(["-c", "user.name=t", "-c", "user.email=t@example.com"])
        .args(args)
        .status()
        .unwrap();
    assert!(status.success(), "git {args:?}");
}

fn fixture_repo(dir: &Path) {
    std::fs::create_dir_all(dir.join("scripts")).unwrap();
    std::fs::write(dir.join("AGENTS.md"), "# Demo\n\n- Use pnpm.\n").unwrap();
    std::fs::write(dir.join("README.md"), "# Demo\n\nRun `pnpm test`.\n").unwrap();
    std::fs::write(
        dir.join("scripts/test.sh"),
        "#!/bin/sh\nDEMO_STRICT_MODE=${DEMO_STRICT_MODE:-0} pnpm test\n",
    )
    .unwrap();
    git(dir, &["init", "--quiet"]);
    git(
        dir,
        &[
            "remote",
            "add",
            "origin",
            "https://github.com/acme/demo.git",
        ],
    );
    git(dir, &["add", "."]);
    git(dir, &["commit", "--quiet", "-m", "init"]);
}

/// Two prompts five minutes apart, in `cwd`, on `day`.
fn session_file(path: &Path, cwd: &Path, day: &str) {
    let line = |kind: &str, time: &str, content: Value| {
        json!({
            "type": kind,
            "cwd": cwd,
            "timestamp": format!("{day}T{time}Z"),
            "message": {"role": kind, "content": content},
        })
        .to_string()
    };
    let lines = [
        line("user", "10:00:00", json!("run the tests")),
        line(
            "assistant",
            "10:01:00",
            json!([{"type": "text", "text": "They pass."}]),
        ),
        line(
            "user",
            "10:05:00",
            json!("no, use strict mode, the mocks are flaky"),
        ),
        line(
            "assistant",
            "10:06:00",
            json!([{"type": "text", "text": "Rerun strict."}]),
        ),
    ];
    std::fs::write(path, lines.join("\n") + "\n").unwrap();
}

fn reply(content: &str, tool_calls: Vec<WireToolCall>) -> ChatReply {
    ChatReply {
        content: content.to_owned(),
        tool_calls,
        usage: Usage {
            input_tokens: 100,
            output_tokens: 10,
            cached_input_tokens: 0,
            cost_usd: Some(0.001),
            byok: false,
        },
    }
}

fn call(id: &str, name: &str, arguments: Value) -> WireToolCall {
    let Value::Object(arguments) = arguments else {
        panic!("tool arguments are an object");
    };
    WireToolCall {
        id: id.to_owned(),
        name: name.to_owned(),
        arguments,
    }
}

/// Answers each stage from a script; the curator's turns go in order.
#[derive(Default)]
struct Scripted {
    curator_turns: Mutex<usize>,
}

impl Llm for Scripted {
    async fn chat(&self, stage: Stage, request: ChatRequest) -> Result<ChatReply, LlmError> {
        let answer = match stage {
            Stage::Miner => reply(
                r#"{"tasks": [], "problems": [{"id": "p0", "what": "ran the suite without strict mode", "quote": "use strict mode", "skill": "", "needed": "set DEMO_STRICT_MODE=1"}]}"#,
                vec![],
            ),
            Stage::Grouper => reply(
                r#"{"into": [], "new": [{"what": "tests need strict mode", "ids": ["s0:p0", "s1:p0"]}]}"#,
                vec![],
            ),
            Stage::Curator => {
                let mut turn = self.curator_turns.lock().unwrap();
                *turn += 1;
                // The scope brief carries the piece keys the agent cites.
                assert!(matches!(request.messages[0], WireMessage::System { .. }));
                let cites = json!(["sess-a", "sess-b"]);
                match *turn {
                    1 => reply(
                        "",
                        vec![call(
                            "c1",
                            "resolve_target",
                            json!({
                                "target": {"kind": "repo_file", "rel_path": "/Users/someone/code/demo/AGENTS.md"},
                                "citations": cites,
                            }),
                        )],
                    ),
                    2 => reply(
                        "",
                        vec![call(
                            "c2",
                            "resolve_target",
                            json!({
                                "target": {"kind": "repo_file", "rel_path": "AGENTS.md"},
                                "citations": cites,
                            }),
                        )],
                    ),
                    // One person is not enough for the repository: their own setup takes it.
                    3 => reply(
                        "",
                        vec![call(
                            "c3",
                            "resolve_target",
                            json!({
                                "target": {"kind": "personal_rule"},
                                "citations": cites,
                            }),
                        )],
                    ),
                    4 => reply(
                        "",
                        vec![call(
                            "c4",
                            "submit_proposal",
                            json!({
                                "insight_ids": ["I001"],
                                "change": "rule",
                                "target": {"kind": "personal_rule"},
                                "edits": [{"old": "", "new": format!("{SENTINEL}\n")}],
                                "citations": cites,
                                "grounding": [{"kind": "env", "value": "DEMO_STRICT_MODE"}],
                                "rationale": "Both sessions reran the suite in strict mode by hand.",
                            }),
                        )],
                    ),
                    _ => reply(
                        "",
                        vec![call("c5", "finish_curation", json!({"skipped": []}))],
                    ),
                }
            }
        };
        Ok(answer)
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_local_run_routes_one_persons_rule_to_their_own_setup_and_abstains_on_a_host_path() {
    let tmp = tempfile::tempdir().unwrap();
    let repo = tmp.path().join("demo");
    std::fs::create_dir_all(&repo).unwrap();
    fixture_repo(&repo);
    let repo = repo.canonicalize().unwrap();
    let project = tmp.path().join("sessions/-demo");
    std::fs::create_dir_all(&project).unwrap();
    let now = today();
    session_file(
        &project.join("sess-a.jsonl"),
        &repo,
        &now.minus(1).to_string(),
    );
    session_file(
        &project.join("sess-b.jsonl"),
        &repo,
        &now.minus(2).to_string(),
    );
    // A home of its own with only a personal rule file: the run reads no real personal setup.
    let home = tmp.path().join("home");
    std::fs::create_dir_all(home.join(".claude")).unwrap();
    std::fs::write(home.join(".claude/CLAUDE.md"), "# Notes\n").unwrap();

    let config = Config {
        sessions: SessionQuery {
            dir: tmp.path().join("sessions"),
            project: Some("demo".into()),
            limit: None,
            window_days: 90,
        },
        repos: vec![repo.clone()],
        home,
        models: Models {
            miner: "m".into(),
            grouper: "g".into(),
            curator: "c".into(),
        },
        jobs: NonZeroUsize::new(2).unwrap(),
        curator_max_turns: NonZeroUsize::new(10).unwrap(),
        curator_timeout_secs: NonZeroU64::new(60).unwrap(),
    };
    let llm = Arc::new(Metered::new(Scripted::default()));
    let run = pipeline::run(&config, Arc::clone(&llm)).await.unwrap();
    let out = tmp.path().join("out");
    let (json_path, md_path) = report::write(&out, &config.models, &llm.stats(), &run, 10).unwrap();

    let report: Value = serde_json::from_str(&std::fs::read_to_string(json_path).unwrap()).unwrap();
    let counts = &report["counts"];
    let expect = [
        ("session_files", 2),
        ("pieces", 2),
        ("records", 2),
        ("entries", 2),
        ("lanes", 1),
        ("grouper_calls", 1),
        ("grouper_waves", 1),
        ("insights", 1),
        ("scopes", 1),
        ("scope_failures", 0),
        ("resolve_abstained", 2),
        ("proposals_routed", 1),
        ("proposals_rejected", 0),
    ];
    for (name, n) in expect {
        assert_eq!(counts[name], json!(n), "{name} in {counts}");
    }
    assert_eq!(report["stages"]["miner"]["calls"], json!(2));
    assert_eq!(report["stages"]["curator"]["calls"], json!(5));

    let scope = &report["scopes"][0];
    assert_eq!(scope["scope"], json!("repo:github.com/acme/demo"));
    assert_eq!(scope["abstained"][0]["code"], json!("invalid_path"));
    assert_eq!(scope["abstained"][1]["code"], json!("too_few_people"));
    let routed = &scope["routed"][0];
    assert_eq!(routed["audience"], json!("personal"));
    assert_eq!(routed["destination"]["kind"], json!("personal"));

    let markdown = std::fs::read_to_string(md_path).unwrap();
    assert!(markdown.lines().any(|l| l == format!("+{SENTINEL}")));
    // The source checkout is only read.
    let status = Command::new("git")
        .arg("-C")
        .arg(&repo)
        .args(["status", "--porcelain"])
        .output()
        .unwrap();
    assert!(status.stdout.is_empty());
}
