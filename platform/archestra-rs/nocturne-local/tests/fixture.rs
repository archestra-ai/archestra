//! A whole local run over fixture sessions and a temp git repo, with a scripted model: no
//! network, no spend. The curator agent runs for real against the host relay.

use std::num::{NonZeroU32, NonZeroU64, NonZeroUsize};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

use nocturne_core::{AgentScope, curator_agent_system_prompt};
use nocturne_curator_agent::ipc::{WireMessage, WireToolCall};
use nocturne_local::artifacts::{Artifacts, slug};
use nocturne_local::decision::{DecisionClient, DecisionProvider, DecisionSettings};
use nocturne_local::llm::ApiKey;
use nocturne_local::llm::{
    ChatReply, ChatRequest, Llm, LlmError, Metered, Stage, Usage, total_cost,
};
use nocturne_local::local::{RepoRef, SessionQuery, today};
use nocturne_local::pipeline::{self, Config, Hooks, Models, Steering};
use nocturne_local::report;
use nocturne_local::store::types::{
    ApplyState, LabelTarget, LabelValue, NewRun, OwnerFilter, Page, RunEnd, RunStatus,
};
use nocturne_local::store::{SqliteStore, Store};
use nocturne_local::writer::RunStore;
use serde_json::{Value, json};
use support::{FakeDecisions, Reply};

mod support;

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
    // Origin is a bare copy next to it: the run pins origin's default branch without a network.
    let origin = dir.with_extension("git");
    git(
        dir,
        &[
            "clone",
            "--quiet",
            "--bare",
            dir.to_str().unwrap(),
            origin.to_str().unwrap(),
        ],
    );
    git(
        dir,
        &[
            "config",
            &format!("url.{}.insteadOf", origin.display()),
            "https://github.com/acme/demo.git",
        ],
    );
}

/// Two prompts five minutes apart, in `cwd`, on `day`.
fn session_file(path: &Path, cwd: &Path, day: &str) {
    session_saying(
        path,
        cwd,
        day,
        ["run the tests", "no, use strict mode, the mocks are flaky"],
    );
}

/// `session_file` with the person's own two prompts.
fn session_saying(path: &Path, cwd: &Path, day: &str, prompts: [&str; 2]) {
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
        line("user", "10:00:00", json!(prompts[0])),
        line(
            "assistant",
            "10:01:00",
            json!([{"type": "text", "text": "They pass."}]),
        ),
        line("user", "10:05:00", json!(prompts[1])),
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
        truncated: false,
        content: content.to_owned(),
        tool_calls,
        usage: Usage {
            input_tokens: 100,
            output_tokens: 10,
            cached_input_tokens: 0,
            cache_write_tokens: 0,
            cost_usd: Some(0.001),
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

/// What the Grouper names the insight: markup, so the HTML report has something to escape.
const INSIGHT: &str = "tests need <b>strict</b> mode & \"flags\"";

/// Answers each stage from a script; each curator scope's turns go in order. Each call first
/// checks that what the earlier stages answered is already on disk.
struct Scripted {
    out: PathBuf,
    repo: Vec<WireToolCall>,
    personal: Vec<WireToolCall>,
    turns: Mutex<(usize, usize)>,
    group_replies: Mutex<std::collections::VecDeque<ChatReply>>,
    /// What each `resolve_target` call answered, as the agent passed it on.
    resolved: Arc<Mutex<Vec<Value>>>,
}

/// The scope a curator turn is for, told by its system prompt.
#[derive(Clone, Copy, PartialEq, Eq, Debug)]
enum Curating {
    Repo,
    Personal,
}

impl Curating {
    fn dir(self) -> String {
        match self {
            Self::Repo => format!("curator/{}", slug("repo:github.com/acme/demo")),
            Self::Personal => format!("curator/{}", slug("personal")),
        }
    }
}

impl Scripted {
    fn new(out: &Path, repo: Vec<WireToolCall>) -> Self {
        Self::scoped(out, repo, Vec::new())
    }

    fn scoped(out: &Path, repo: Vec<WireToolCall>, personal: Vec<WireToolCall>) -> Self {
        Self {
            out: out.to_path_buf(),
            repo,
            personal,
            turns: Mutex::new((0, 0)),
            group_replies: Mutex::default(),
            resolved: Arc::default(),
        }
    }

    fn written(&self, rel: &str) -> Value {
        let path = self.out.join(rel);
        let text = std::fs::read_to_string(&path)
            .unwrap_or_else(|e| panic!("{} is not written yet: {e}", path.display()));
        serde_json::from_str(&text).unwrap()
    }
}

impl Llm for Scripted {
    async fn chat(&self, stage: Stage, request: ChatRequest) -> Result<ChatReply, LlmError> {
        let answer = match stage {
            Stage::Miner => reply(
                r#"{"tasks": [], "problems": [{"id": "p0", "what": "ran the suite without strict mode", "quote": "use strict mode", "skill": "", "needed": "set DEMO_STRICT_MODE=1"}]}"#,
                vec![],
            ),
            Stage::Grouper => {
                if let Some(reply) = self.group_replies.lock().unwrap().pop_front() {
                    return Ok(reply);
                }
                for piece in ["miner/0000.json", "miner/0001.json"] {
                    // A checkpoint can supply the piece after a failed run.
                    if self.out.join(piece).exists() {
                        assert_eq!(self.written(piece)["outcome"], json!("record"));
                    }
                }
                reply(
                    &json!({"into": [], "new": [{
                        "kind": "problem",
                        "what": INSIGHT,
                        "description": "The suite passes without strict mode; strict mode finds the flaky mocks.",
                        "quotes": ["sess-a:p0"],
                        "ids": ["sess-a:p0", "sess-b:p0"],
                    }]})
                    .to_string(),
                    vec![],
                )
            }
            Stage::Curator => {
                let WireMessage::System { content } = &request.messages[0] else {
                    panic!("a curator turn starts with its system prompt");
                };
                let curating = match content == &curator_agent_system_prompt(AgentScope::Personal) {
                    true => Curating::Personal,
                    false => Curating::Repo,
                };
                let mut turns = self.turns.lock().unwrap();
                let (turn, script) = match curating {
                    Curating::Repo => (&mut turns.0, &self.repo),
                    Curating::Personal => (&mut turns.1, &self.personal),
                };
                *turn += 1;
                let scope = curating.dir();
                assert_eq!(self.written("insights.json")[0]["what"], json!(INSIGHT));
                let brief = &self.written(&format!("{scope}/input.json"))["insights"][0];
                // The brief indexes the insight; its entries are only in the evidence file.
                assert_eq!(
                    brief["evidence_file"],
                    json!("/evidence/I001.md"),
                    "{brief}"
                );
                assert!(brief.get("evidence").is_none(), "{brief}");
                assert!(self.out.join(format!("{scope}/evidence/I001.md")).is_file());
                if *turn > 1 {
                    let earlier = self.written(&format!("{scope}/turn-{:03}.json", *turn - 1));
                    assert!(earlier["reply"]["tool_calls"].is_array());
                    // The sink's answer to the earlier turn's host tool is kept before this turn.
                    if curating == Curating::Repo {
                        assert!(
                            self.written(&format!("{scope}/sink.json"))["abstained"].is_array()
                        );
                    }
                }
                if let Some(WireMessage::Tool { name, content, .. }) = request.messages.last()
                    && name == "resolve_target"
                {
                    self.resolved
                        .lock()
                        .unwrap()
                        .push(serde_json::from_str(content).unwrap_or(Value::Null));
                }
                // Every file tool call of the earlier turn found its file.
                if let Some(WireMessage::Tool {
                    name,
                    is_error,
                    content,
                    ..
                }) = request.messages.last()
                    && name == "read_file"
                {
                    assert!(!is_error, "{content}");
                }
                let next = script
                    .get(*turn - 1)
                    .cloned()
                    .unwrap_or_else(|| {
                        let skipped=if let Some(WireMessage::Tool{content,..})=request.messages.last()
                            && serde_json::from_str::<Value>(content).is_ok_and(|v|v["status"]=="rejected"||v["status"]=="abstain"){
                            json!([{"insight_id":"I001","category":"not_actionable","detail":"no further grounded change"}])
                        }else{json!([])};
                        call("done","finish_curation",json!({"skipped": skipped}))
                    });
                reply("", vec![next])
            }
        };
        Ok(answer)
    }
}

const CITES: [&str; 2] = ["sess-a", "sess-b"];

fn resolve(id: &str, target: Value) -> WireToolCall {
    call(
        id,
        "resolve_target",
        json!({"target": target, "citations": CITES}),
    )
}

fn submit(id: &str, change: &str, target: Value) -> WireToolCall {
    call(
        id,
        "submit_proposal",
        json!({
            "insight_ids": ["I001"],
            "change": change,
            "target": target,
            "edits": [{"old": "", "new": format!("{SENTINEL}\n")}],
            "citations": CITES,
            "grounding": [{"kind": "env", "value": "DEMO_STRICT_MODE"}],
            "rationale": "Both sessions reran the suite in strict mode by hand.",
        }),
    )
}

/// When the fixture's `~/.claude/CLAUDE.md` last changed.
fn claude_md_changed() -> std::time::SystemTime {
    std::time::SystemTime::UNIX_EPOCH + std::time::Duration::from_millis(1_766_138_645_123)
}

struct Fixture {
    tmp: tempfile::TempDir,
    repo: PathBuf,
    config: Config,
}

/// One person's two sessions in a repo, and a home with only a personal rule file: the run reads
/// no real personal setup.
fn fixture(min_people: Option<NonZeroU32>) -> Fixture {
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
    let home = tmp.path().join("home");
    std::fs::create_dir_all(home.join(".claude")).unwrap();
    std::fs::write(home.join(".claude/CLAUDE.md"), "# Notes\n").unwrap();
    std::fs::File::options()
        .write(true)
        .open(home.join(".claude/CLAUDE.md"))
        .unwrap()
        .set_modified(claude_md_changed())
        .unwrap();
    let config = Config {
        sessions: SessionQuery {
            dir: tmp.path().join("sessions"),
            project: Some("demo".into()),
            limit: None,
            window_days: 90,
        },
        repos: vec![repo.clone()],
        detect_repos: None,
        repo_ref: RepoRef::OriginDefault,
        home,
        models: Models {
            miner: "m".into(),
            grouper: "g".into(),
            curator: "c".into(),
        },
        jobs: NonZeroUsize::new(2).unwrap(),
        curator_max_turns: NonZeroUsize::new(10).unwrap(),
        curator_timeout_secs: NonZeroU64::new(60).unwrap(),
        curator_context_window: None,
        curator_agent: None,
        min_people,
        artifacts: Artifacts::create(&tmp.path().join("out")).unwrap(),
        decisions: None,
        steering: Steering::default(),
    };
    Fixture { tmp, repo, config }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_local_run_routes_one_persons_rule_to_their_own_setup_and_abstains_on_a_host_path() {
    let Fixture { tmp, repo, config } = fixture(None);
    let out = tmp.path().join("out");
    let scripted = Scripted::new(
        &out,
        vec![
            resolve(
                "c1",
                json!({"kind": "repo_file", "rel_path": "/Users/someone/code/demo/AGENTS.md"}),
            ),
            resolve("c2", json!({"kind": "repo_file", "rel_path": "AGENTS.md"})),
            // One person is not enough for the repository: their own setup takes it.
            resolve("c3", json!({"kind": "personal_rule"})),
            submit("c4", "rule", json!({"kind": "personal_rule"})),
        ],
    );
    let resolved = Arc::clone(&scripted.resolved);
    let llm = Arc::new(Metered::new(scripted));
    let run = pipeline::run(&config, Arc::clone(&llm)).await.unwrap();
    let written = report::write(&out, &config.models, &llm.stats(), &run, 10).unwrap();
    let (json_path, md_path) = (written.json, written.markdown);

    let report: Value = serde_json::from_str(&std::fs::read_to_string(json_path).unwrap()).unwrap();
    let counts = &report["counts"];
    let expect = [
        ("session_files", 2),
        ("pieces", 2),
        ("records", 2),
        ("entries", 2),
        ("lanes", 1),
        ("grouper_calls", 1),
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
    assert_eq!(counts["insights_problem"], json!(1));
    assert_eq!(report["stages"]["miner"]["calls"], json!(2));
    let insight = &report["insights"][0];
    assert_eq!(insight["kind"], json!("problem"));
    assert_eq!(
        (&insight["sessions"], &insight["pieces"]),
        (&json!(2), &json!(2))
    );
    // The checkout is read at origin's default branch, here the same commit as the local head.
    let pinned = &report["repos"][0];
    let head = Command::new("git")
        .arg("-C")
        .arg(&repo)
        .args(["rev-parse", "HEAD"])
        .output()
        .unwrap();
    assert_eq!(
        pinned["commit"],
        json!(String::from_utf8_lossy(&head.stdout).trim())
    );
    assert!(
        pinned["ref"].as_str().unwrap().starts_with("origin/"),
        "{pinned}"
    );
    assert_eq!(report["stages"]["curator"]["calls"], json!(5));

    let scope = &report["scopes"][0];
    assert_eq!(scope["scope"], json!("repo:github.com/acme/demo"));
    assert_eq!(scope["abstained"][0]["code"], json!("invalid_path"));
    assert_eq!(scope["abstained"][1]["code"], json!("too_few_people"));
    let routed = &scope["routed"][0];
    assert_eq!(routed["audience"], json!("personal"));
    assert_eq!(routed["destination"]["kind"], json!("personal"));
    // The personal file's resolve says when it last changed, read with its text.
    let resolved = resolved.lock().unwrap().clone();
    let personal = resolved
        .iter()
        .find(|r| {
            r["destination"]
                .as_str()
                .is_some_and(|d| d.starts_with("personal:"))
        })
        .unwrap_or_else(|| panic!("{resolved:?}"));
    assert_eq!(
        personal["base_mtime"],
        json!(nocturne_local::local::utc_iso(claude_md_changed()))
    );

    let markdown = std::fs::read_to_string(md_path).unwrap();
    assert!(markdown.lines().any(|l| l == format!("+{SENTINEL}")));
    // Without a decision model nothing is triaged or scored.
    assert!(report.get("decisions").is_none());
    assert!(!out.join("triage.json").exists());
    assert!(!out.join("decision_scores.json").exists());
    assert!(routed.get("decision_score").is_none(), "{routed}");
    // The source checkout is only read.
    let status = Command::new("git")
        .arg("-C")
        .arg(&repo)
        .args(["status", "--porcelain"])
        .output()
        .unwrap();
    assert!(status.stdout.is_empty());

    // Every stage's answers stay on disk next to the report.
    let scope = out.join(format!("curator/{}", slug("repo:github.com/acme/demo")));
    for turn in 1..=5 {
        assert!(scope.join(format!("turn-{turn:03}.json")).is_file());
    }
    let outcome: Value =
        serde_json::from_str(&std::fs::read_to_string(scope.join("outcome.json")).unwrap())
            .unwrap();
    assert_eq!(outcome["routed"][0]["audience"], json!("personal"));
    assert_eq!(std::fs::read_dir(out.join("grouper")).unwrap().count(), 1);
    let html = std::fs::read_to_string(written.html).unwrap();
    assert!(html.starts_with("<!DOCTYPE html>"));
    assert!(html.contains("tests need &lt;b&gt;strict&lt;/b&gt; mode &amp;"));
    assert!(!html.contains("<b>strict</b>"));
}

/// D56: a solo replay with `--min-people 1` may change the repository; without it (above) the
/// same evidence abstains as too few people.
#[tokio::test(flavor = "multi_thread")]
async fn min_people_one_lets_a_solo_replay_route_to_the_repository() {
    let Fixture { tmp, config, .. } = fixture(NonZeroU32::new(1));
    let out = tmp.path().join("out");
    let target = json!({"kind": "repo_file", "rel_path": "AGENTS.md"});
    let llm = Arc::new(Metered::new(Scripted::new(
        &out,
        vec![resolve("c1", target.clone()), submit("c2", "rule", target)],
    )));
    let run = pipeline::run(&config, Arc::clone(&llm)).await.unwrap();
    let report = serde_json::to_value(&run).unwrap();
    let scope = &report["scopes"][0];
    assert_eq!(scope["abstained"], json!([]), "{scope}");
    let routed = &scope["routed"][0];
    assert_eq!(routed["audience"], json!("team"), "{scope}");
    assert_eq!(routed["destination"]["kind"], json!("repo"));
}

/// D66: with `--min-people 1` the repository scope runs first, and what it could place nowhere
/// goes on to the person's own setup, which reads the insight's evidence and routes a rule.
#[tokio::test(flavor = "multi_thread")]
async fn min_people_one_sends_what_the_repository_could_not_place_to_the_personal_scope() {
    let Fixture { tmp, config, .. } = fixture(NonZeroU32::new(1));
    let out = tmp.path().join("out");
    let skipped = json!({"skipped": [{
        "insight_id": "I001",
        "category": "no_matching_sink",
        "detail": "no repository file carries it",
    }]});
    let llm = Arc::new(Metered::new(Scripted::scoped(
        &out,
        vec![call("r1", "finish_curation", skipped)],
        vec![
            call("p1", "read_file", json!({"path": "/evidence/I001.md"})),
            resolve("p2", json!({"kind": "personal_rule"})),
            submit("p3", "rule", json!({"kind": "personal_rule"})),
        ],
    )));
    let run = pipeline::run(&config, Arc::clone(&llm)).await.unwrap();
    let report = serde_json::to_value(&run).unwrap();
    let scopes = report["scopes"].as_array().unwrap();
    let names: Vec<&Value> = scopes.iter().map(|s| &s["scope"]).collect();
    assert_eq!(
        names,
        [&json!("repo:github.com/acme/demo"), &json!("personal")]
    );
    assert_eq!(
        scopes[0]["skipped"][0]["category"],
        json!("no_matching_sink")
    );
    let personal = &scopes[1];
    assert_eq!(personal["carried"], json!(["I001"]));
    assert_eq!(personal["insights"], json!(["I001"]));
    assert_eq!(personal["failure"], Value::Null, "{personal}");
    assert_eq!(
        personal["routed"][0]["audience"],
        json!("personal"),
        "{personal}"
    );
    assert!(report["leftover_rule"].is_string());
    // Skipped by the repository and routed by the person's own setup: not a skip.
    assert_eq!(report["counts"]["insights_skipped_by_curator"], json!(0));
    let evidence = out.join(format!("curator/{}/evidence", slug("personal")));
    assert!(evidence.join("I001.md").is_file());
    for piece in ["sess-a", "sess-b"] {
        assert!(
            evidence.join(format!("pieces/{piece}.md")).is_file(),
            "{piece}"
        );
    }
}

/// What the repository scope found already covered is not curated again for the person.
#[tokio::test(flavor = "multi_thread")]
async fn min_people_one_does_not_carry_what_the_repository_already_covers() {
    let Fixture { tmp, config, .. } = fixture(NonZeroU32::new(1));
    let out = tmp.path().join("out");
    let covered = json!({"skipped": [{
        "insight_id": "I001",
        "category": "already_covered",
        "detail": "AGENTS.md states it",
    }]});
    let llm = Arc::new(Metered::new(Scripted::new(
        &out,
        vec![call("r1", "finish_curation", covered)],
    )));
    let run = pipeline::run(&config, Arc::clone(&llm)).await.unwrap();
    let report = serde_json::to_value(&run).unwrap();
    let scopes = report["scopes"].as_array().unwrap();
    assert_eq!(scopes.len(), 1, "{scopes:?}");
    assert_eq!(scopes[0]["scope"], json!("repo:github.com/acme/demo"));
    assert_eq!(report["counts"]["insights_skipped_by_curator"], json!(1));
}

/// Probabilities a fake decision model answers to the triage questions, by what the person said.
fn triage_answer(transcript: &str) -> Value {
    let (friction, chore, sensitive) = match transcript {
        t if t.contains("my bank account") => (0.9, 0.0, 0.9),
        t if t.contains("thanks, that is all") => (0.05, 0.05, 0.0),
        _ => (0.8, 0.1, 0.0),
    };
    json!({
        "model": "jev-1.16.0",
        "answers": {
            "friction": {"type": "noul", "noul": friction},
            "chore": {"type": "noul", "noul": chore},
            "sensitive": {"type": "noul", "noul": sensitive},
        },
        "usage": {"input_tokens": 100, "output_tokens": 0},
    })
}

/// Two more sessions than `fixture`'s, older so they are read after its two: one private, one
/// with nothing to learn from.
fn add_triaged_sessions(fixture: &Fixture) {
    let project = fixture.tmp.path().join("sessions/-demo");
    let now = today();
    let older = std::time::SystemTime::now() - std::time::Duration::from_secs(3600);
    for (name, prompts) in [
        (
            "sess-c",
            ["my bank account number is in the env file", "fix it"],
        ),
        ("sess-d", ["print the version", "thanks, that is all"]),
    ] {
        let path = project.join(format!("{name}.jsonl"));
        session_saying(&path, &fixture.repo, &now.minus(3).to_string(), prompts);
        std::fs::File::options()
            .write(true)
            .open(&path)
            .unwrap()
            .set_modified(older)
            .unwrap();
    }
}

fn jev(server: &FakeDecisions) -> Arc<DecisionClient> {
    Arc::new(
        DecisionClient::new(DecisionSettings {
            provider: DecisionProvider::Jev,
            model: "jev-1.16.0".into(),
            key: ApiKey::parse("k").unwrap(),
            base_url: Some(server.origin.clone()),
        })
        .unwrap(),
    )
}

/// The question names of each request the fake decision model got, in order.
fn asked(server: &FakeDecisions) -> Vec<Vec<String>> {
    server
        .requests()
        .iter()
        .map(|r| {
            r.body["questions"]
                .as_object()
                .unwrap()
                .keys()
                .cloned()
                .collect()
        })
        .collect()
}

/// The review-score answer of a fake decision model: quality 0.875, the worst flag 0.2.
fn score_answer() -> Value {
    json!({
        "answers": {
            "actionable_quality": {
                "type": "score",
                "probabilities": {"0": 0.0, "1": 0.0, "2": 0.0, "3": 0.5, "4": 0.5},
            },
            "generic_platitude": {"type": "noul", "noul": 0.2},
            "umbrella_or_bundled": {"type": "noul", "noul": 0.0},
            "short_lived_or_trivial": {"type": "noul", "noul": 0.1},
            "rewrites_unrelated_user_text": {"type": "noul", "noul": 0.0},
        },
        "usage": {"input_tokens": 50, "output_tokens": 0, "cost": 0.0},
    })
}

/// A fake decision model that triages by what the person said, and scores with `score`.
async fn decision_model(score: Reply) -> FakeDecisions {
    FakeDecisions::start_with(move |body| match body["state"]["transcript"].as_str() {
        Some(transcript) => Reply::Json(200, triage_answer(transcript)),
        None => score.clone(),
    })
    .await
}

#[tokio::test(flavor = "multi_thread")]
async fn triage_skips_a_private_piece_and_keeps_an_empty_record_for_one_with_no_signal() {
    let mut fixture = fixture(None);
    add_triaged_sessions(&fixture);
    let server = decision_model(Reply::Json(200, score_answer())).await;

    fixture.config.decisions = Some(jev(&server));
    let Fixture { tmp, config, .. } = fixture;
    let out = tmp.path().join("out");
    let db = tmp.path().join("nocturne.db");
    let store: Arc<dyn Store> = Arc::new(SqliteStore::open(&db).unwrap());
    let run_id = store
        .start_run(NewRun {
            pipeline_version: "test".into(),
            sessions_limit: None,
        })
        .unwrap()
        .id;
    let llm = Arc::new(Metered::new(Scripted::new(
        &out,
        vec![
            resolve("c1", json!({"kind": "personal_rule"})),
            submit("c2", "rule", json!({"kind": "personal_rule"})),
        ],
    )));
    let hooks = Hooks {
        store: Some(RunStore { store, run_id }),
        ..Hooks::default()
    };
    let run = pipeline::run_with(&config, Arc::clone(&llm), hooks)
        .await
        .unwrap();

    let report = serde_json::to_value(&run).unwrap();
    let counts = &report["counts"];
    assert_eq!(counts["pieces"], json!(4), "{counts}");
    assert_eq!(counts["triaged_private"], json!(1), "{counts}");
    assert_eq!(counts["skipped_private"], json!(1), "{counts}");
    assert_eq!(counts["triaged_low_signal"], json!(1), "{counts}");
    assert_eq!(counts["records"], json!(3), "{counts}");
    assert_eq!(counts["pieces_too_short"], json!(0), "{counts}");
    // Only the two pieces with friction reach the Miner; each piece is asked about once.
    assert_eq!(llm.stats()[&Stage::Miner].calls, 2);
    let triage_calls = asked(&server)
        .iter()
        .filter(|q| q.contains(&"friction".to_owned()))
        .count();
    assert_eq!(triage_calls, 4);

    // Kept for every piece but the private one, whose words are nowhere in the run's folder.
    let kept: Value =
        serde_json::from_str(&std::fs::read_to_string(out.join("triage.json")).unwrap()).unwrap();
    let mut outcomes: Vec<(String, String)> = kept
        .as_array()
        .unwrap()
        .iter()
        .map(|t| {
            (
                t["piece"].as_str().unwrap().to_owned(),
                t["triage"]["outcome"]["kind"].as_str().unwrap().to_owned(),
            )
        })
        .collect();
    outcomes.sort();
    let pieces: Vec<&str> = outcomes.iter().map(|(p, _)| p.as_str()).collect();
    assert!(
        pieces.iter().all(|p| !p.starts_with("sess-c")),
        "{pieces:?}"
    );
    let kinds: Vec<&str> = outcomes.iter().map(|(_, k)| k.as_str()).collect();
    assert_eq!(kinds, ["mine", "mine", "low_signal"], "{outcomes:?}");
    let mut folders = vec![out.clone()];
    while let Some(dir) = folders.pop() {
        for entry in std::fs::read_dir(dir).unwrap().flatten() {
            let path = entry.path();
            match path.is_dir() {
                true => folders.push(path),
                false => assert!(
                    !std::fs::read_to_string(&path)
                        .unwrap_or_default()
                        .contains("my bank account"),
                    "{}",
                    path.display()
                ),
            }
        }
    }

    // Stored with the records: the low-signal piece's record is empty, the private one has none.
    let conn = rusqlite::Connection::open(&db).unwrap();
    let mut rows = conn
        .prepare("SELECT session_id, problems, triage FROM nocturne_records ORDER BY session_id")
        .unwrap();
    let stored: Vec<(String, String, Option<String>)> = rows
        .query_map([], |r| Ok((r.get(0)?, r.get(1)?, r.get(2)?)))
        .unwrap()
        .collect::<Result<_, _>>()
        .unwrap();
    assert_eq!(stored.len(), 3, "{stored:?}");
    for (session, problems, triage) in &stored {
        let triage: Value = serde_json::from_str(triage.as_deref().unwrap()).unwrap();
        let low = session.starts_with("sess-d");
        assert_eq!(
            triage["outcome"]["kind"] == json!("low_signal"),
            low,
            "{session}"
        );
        assert_eq!(problems == "[]", low, "{session}: {problems}");
        assert_eq!(triage["renderVersion"], json!(nocturne_core::MINER_VERSION));
    }

    // The routed proposal is scored once, and keeps its score in the report and the store.
    let scored = asked(&server)
        .iter()
        .filter(|q| q.contains(&"actionable_quality".to_owned()))
        .count();
    assert_eq!(scored, 1);
    let routed = &report["scopes"][0]["routed"][0];
    let score = &routed["decision_score"];
    let weight = routed["weight"].as_f64().unwrap();
    let review = score["review_score"].as_f64().unwrap();
    assert!((review - weight * 0.875 * 0.8).abs() < 1e-9, "{score}");
    assert_eq!(score["cost"]["costUsd"], json!(0.0));
    assert_eq!(report["decisions"]["proposals_scored"], json!(1));
    let body: String = conn
        .query_row("SELECT body FROM nocturne_proposals", [], |r| r.get(0))
        .unwrap();
    let body: Value = serde_json::from_str(&body).unwrap();
    assert_eq!(&body["decision_score"], score);
    let kept: Value =
        serde_json::from_str(&std::fs::read_to_string(out.join("decision_scores.json")).unwrap())
            .unwrap();
    assert_eq!(&kept[0]["decision_score"], score);
}

#[tokio::test(flavor = "multi_thread")]
async fn a_proposal_whose_score_call_fails_is_kept_unscored() {
    let mut fixture = fixture(None);
    let rejected = serde_json::from_str::<Value>(
        &std::fs::read_to_string(
            Path::new(env!("CARGO_MANIFEST_DIR")).join("tests/fixtures/decisions/wire.json"),
        )
        .unwrap(),
    )
    .unwrap()["errors"][0]
        .clone();
    let server = decision_model(Reply::Json(400, rejected["body"].clone())).await;
    fixture.config.decisions = Some(jev(&server));
    let Fixture { tmp, config, .. } = fixture;
    let out = tmp.path().join("out");
    let llm = Arc::new(Metered::new(Scripted::new(
        &out,
        vec![
            resolve("c1", json!({"kind": "personal_rule"})),
            submit("c2", "rule", json!({"kind": "personal_rule"})),
        ],
    )));
    let run = pipeline::run(&config, Arc::clone(&llm)).await.unwrap();
    let report = serde_json::to_value(&run).unwrap();
    let routed = &report["scopes"][0]["routed"];
    assert_eq!(routed.as_array().unwrap().len(), 1, "{routed}");
    assert!(routed[0].get("decision_score").is_none(), "{routed}");
    assert_eq!(report["decisions"]["proposals_unscored"], json!(1));
    let kept: Value =
        serde_json::from_str(&std::fs::read_to_string(out.join("decision_scores.json")).unwrap())
            .unwrap();
    assert_eq!(kept[0]["decision_score"], Value::Null);
    assert_eq!(
        kept[0]["decision_failure"],
        json!({"reason": "http", "status": 400, "detail": rejected["detail"]})
    );
    let written = report::write(&out, &config.models, &llm.stats(), &run, 10).unwrap();
    let markdown = std::fs::read_to_string(written.markdown).unwrap();
    assert!(markdown.lines().any(|l| l == format!("+{SENTINEL}")));
}

/// Runs `config` once against `store`, writing to `out`; the run is ended either way.
async fn stored_run(
    config: &Config,
    store: &Arc<dyn Store>,
    out: &Path,
) -> (
    Arc<Metered<Scripted>>,
    Result<pipeline::RunResult, pipeline::RunError>,
) {
    let config = Config {
        artifacts: Artifacts::create(out).unwrap(),
        ..config.clone()
    };
    let run_id = store
        .start_run(NewRun {
            pipeline_version: "test".into(),
            sessions_limit: None,
        })
        .unwrap()
        .id;
    let llm = Arc::new(Metered::new(Scripted::new(
        out,
        vec![
            resolve("c1", json!({"kind": "personal_rule"})),
            submit("c2", "rule", json!({"kind": "personal_rule"})),
        ],
    )));
    let hooks = Hooks {
        store: Some(RunStore {
            store: Arc::clone(store),
            run_id: run_id.clone(),
        }),
        ..Hooks::default()
    };
    let result = pipeline::run_with(&config, Arc::clone(&llm), hooks).await;
    let end = nocturne_local::job::run_end(&result, &llm.stats(), None);
    store.end_run(&run_id, &end).unwrap();
    (llm, result)
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_curator_does_not_publish_or_consume_unseen_evidence() {
    let f = fixture(None);
    let store: Arc<dyn Store> = Arc::new(SqliteStore::in_memory().unwrap());
    let id = store
        .start_run(NewRun {
            pipeline_version: "test".into(),
            sessions_limit: None,
        })
        .unwrap()
        .id;
    let hooks = Hooks {
        store: Some(RunStore {
            store: store.clone(),
            run_id: id.clone(),
        }),
        ..Hooks::default()
    };
    // Resolving a file does not complete the insight. Finish then stalls.
    let llm = Arc::new(Metered::new(Scripted::new(
        f.config.artifacts.root(),
        vec![resolve("r1", json!({"kind":"personal_rule"}))],
    )));
    let result = pipeline::run_with(&f.config, llm.clone(), hooks).await;
    let end = nocturne_local::job::run_end(&result, &llm.stats(), None);
    store.end_run(&id, &end).unwrap();
    assert_eq!(end.status, RunStatus::Failed);
    assert_eq!(llm.stats()[&Stage::Curator].calls, 4);
    assert!(store.insights(None, OwnerFilter::All).unwrap().is_empty());
    let (retried, result) = stored_run(&f.config, &store, &f.tmp.path().join("retry")).await;
    let run = result.unwrap();
    assert_eq!(run.counts.scope_failures, 0);
    assert_eq!(run.insights.len(), 1);
    assert!(!retried.stats().contains_key(&Stage::Miner));
    assert_eq!(retried.stats()[&Stage::Grouper].calls, 1);
}

#[tokio::test(flavor = "multi_thread")]
async fn unchanged_sessions_reuse_evidence_and_still_run_the_curator() {
    let fixture = fixture(None);
    let store: Arc<dyn Store> = Arc::new(SqliteStore::in_memory().unwrap());
    let (_, first) = stored_run(&fixture.config, &store, &fixture.tmp.path().join("first")).await;
    first.unwrap();
    let original = store.insights(None, OwnerFilter::All).unwrap();
    assert_eq!(original.len(), 1);
    let (llm, second) =
        stored_run(&fixture.config, &store, &fixture.tmp.path().join("second")).await;
    let second = second.unwrap();
    assert_eq!(second.counts.proposals_routed, 0);
    assert!(
        second
            .scopes
            .iter()
            .flat_map(|s| &s.log.rejected)
            .any(|r| r.code == "duplicate_proposal")
    );
    let stats = llm.stats();
    assert!(!stats.contains_key(&Stage::Miner));
    assert!(!stats.contains_key(&Stage::Grouper));
    assert!(stats[&Stage::Curator].calls > 0);
    let active = store.insights(None, OwnerFilter::All).unwrap();
    assert_eq!(active.len(), 1);
    assert_eq!(original[0].id, active[0].id);
    for run in store.runs().unwrap() {
        assert_eq!(
            store.insights(Some(&run.id), OwnerFilter::All).unwrap()[0].id,
            original[0].id
        );
    }
}

fn append_prompt(fixture: &Fixture, id: &str, age: u32) {
    use std::io::Write;
    let mut file = std::fs::OpenOptions::new()
        .append(true)
        .open(
            fixture
                .tmp
                .path()
                .join(format!("sessions/-demo/{id}.jsonl")),
        )
        .unwrap();
    writeln!(
        file,
        "{}",
        json!({"type":"user","cwd":fixture.repo,
        "timestamp":format!("{}T10:11:00Z",today().minus(age)),
        "message":{"role":"user","content":"Please rerun with strict mode."}})
    )
    .unwrap();
}

#[tokio::test(flavor = "multi_thread")]
async fn appended_events_review_only_the_changed_piece_and_preserve_the_observation() {
    let fixture = fixture(None);
    let store: Arc<dyn Store> = Arc::new(SqliteStore::in_memory().unwrap());
    let (_, first) = stored_run(&fixture.config, &store, &fixture.tmp.path().join("first")).await;
    first.unwrap();
    let original = store.insights(None, OwnerFilter::All).unwrap()[0]
        .id
        .clone();
    append_prompt(&fixture, "sess-a", 1);
    let (llm, second) =
        stored_run(&fixture.config, &store, &fixture.tmp.path().join("second")).await;
    second.unwrap();
    assert_eq!(llm.stats()[&Stage::Miner].calls, 1);
    assert!(!llm.stats().contains_key(&Stage::Grouper));
    let reviews = store.reviews(&["sess-a"]).unwrap();
    let review = &reviews["sess-a"];
    assert_eq!(review.checkpoint.as_ref().unwrap().events, 5);
    assert_eq!(review.record.problems[0].id, "p0");
    assert_eq!(store.insight(&original).unwrap().unwrap().entries.len(), 2);
    let (llm, third) = stored_run(&fixture.config, &store, &fixture.tmp.path().join("third")).await;
    third.unwrap();
    assert!(!llm.stats().contains_key(&Stage::Miner));
}

#[tokio::test(flavor = "multi_thread")]
async fn a_truncated_json_and_a_non_json_answer_exhaust_the_same_grouper_retry() {
    let fixture = fixture(None);
    let scripted = Scripted::new(fixture.config.artifacts.root(), vec![]);
    let case = replay_case();
    let reason = case["cut"]["message"].as_str().unwrap();
    let mut cut = reply(case["cut"]["first"].as_str().unwrap(), vec![]);
    cut.truncated = true;
    scripted
        .group_replies
        .lock()
        .unwrap()
        .extend([cut, reply(case["cut"]["second"].as_str().unwrap(), vec![])]);
    let llm = Arc::new(Metered::new(scripted));
    let result = pipeline::run(&fixture.config, llm.clone()).await;
    assert!(
        matches!(result,Err(pipeline::RunError::Grouper(ref message)) if message.contains(reason))
    );
    assert_eq!(llm.stats()[&Stage::Grouper].calls, 2);
    assert!(!llm.stats().contains_key(&Stage::Curator));
}

/// A decision model that answers every triage with `probabilities` (friction, chore, sensitive)
/// at a reported cost, and no score.
async fn triaging_all(probabilities: (f64, f64, f64)) -> FakeDecisions {
    let (friction, chore, sensitive) = probabilities;
    FakeDecisions::start(Reply::Json(
        200,
        json!({"answers": {
            "friction": {"type": "noul", "noul": friction},
            "chore": {"type": "noul", "noul": chore},
            "sensitive": {"type": "noul", "noul": sensitive},
        },
        "usage": {"input_tokens": 100, "output_tokens": 0, "cost": 0.01}}),
    ))
    .await
}

struct FailingMiner(Scripted);
impl Llm for FailingMiner {
    async fn chat(&self, stage: Stage, request: ChatRequest) -> Result<ChatReply, LlmError> {
        if stage == Stage::Miner {
            return Err(LlmError::Transport("provider offline".into()));
        }
        self.0.chat(stage, request).await
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_failed_review_retains_its_record_and_reuses_its_paid_triage() {
    let mut f = fixture(None);
    let store: Arc<dyn Store> = Arc::new(SqliteStore::in_memory().unwrap());
    stored_run(&f.config, &store, &f.tmp.path().join("one"))
        .await
        .1
        .unwrap();
    let server = triaging_all((0.95, 0.0, 0.0)).await;
    f.config.decisions = Some(jev(&server));
    // Changing the configured decision model does not invalidate a completed review.
    let (llm, same) = stored_run(&f.config, &store, &f.tmp.path().join("same")).await;
    same.unwrap();
    assert!(!llm.stats().contains_key(&Stage::Miner));
    assert!(server.requests().is_empty());
    append_prompt(&f, "sess-a", 1);
    let out = f.tmp.path().join("two");
    f.config.artifacts = Artifacts::create(&out).unwrap();
    let id = store
        .start_run(NewRun {
            pipeline_version: "test".into(),
            sessions_limit: None,
        })
        .unwrap()
        .id;
    let hooks = Hooks {
        store: Some(RunStore {
            store: store.clone(),
            run_id: id.clone(),
        }),
        ..Hooks::default()
    };
    let scripted = Scripted::new(
        &out,
        vec![call(
            "finish",
            "finish_curation",
            json!({"skipped":[{"insight_id":"I001","category":"not_actionable","detail":"no change"}]}),
        )],
    );
    let llm = Arc::new(Metered::new(FailingMiner(scripted)));
    let result = pipeline::run_with(&f.config, llm.clone(), hooks)
        .await
        .unwrap();
    assert_eq!(result.counts.miner_failures, 1);
    assert_eq!(result.counts.sessions_succeeded, 1);
    assert_eq!(result.counts.records, 2);
    assert_eq!(result.insights[0].pieces, 2);
    assert_eq!(result.counts.scope_failures, 0);
    assert_eq!(
        store.reviews(&["sess-a"]).unwrap()["sess-a"]
            .checkpoint
            .as_ref()
            .unwrap()
            .events,
        4
    );
    assert_eq!(store.pending_triage(&["sess-a"]).unwrap().len(), 1);
    store
        .end_run(
            &id,
            &RunEnd {
                status: RunStatus::Done,
                error: None,
                ..RunEnd::failed("")
            },
        )
        .unwrap();
    assert_eq!(server.requests().len(), 1);
    let (llm, retried) = stored_run(&f.config, &store, &f.tmp.path().join("three")).await;
    retried.unwrap();
    assert_eq!(llm.stats()[&Stage::Miner].calls, 1);
    assert_eq!(server.requests().len(), 1);
    assert!(store.pending_triage(&["sess-a"]).unwrap().is_empty());
    assert_eq!(
        store.reviews(&["sess-a"]).unwrap()["sess-a"]
            .checkpoint
            .as_ref()
            .unwrap()
            .events,
        5
    );
}

/// Each stored record's session and how many problems it holds.
fn stored_problems(store: &Arc<dyn Store>) -> Vec<(String, usize)> {
    let mut stored: Vec<(String, usize)> = store
        .records(Page::new(None, None))
        .unwrap()
        .data
        .iter()
        .map(|r| {
            let record = store.record(&r.id).unwrap().unwrap();
            (r.session_id.clone(), record.problems.len())
        })
        .collect();
    stored.sort();
    stored
}

#[tokio::test(flavor = "multi_thread")]
async fn a_low_signal_triage_does_not_empty_a_record_an_earlier_run_mined() {
    let mut fixture = fixture(None);
    let store: Arc<dyn Store> = Arc::new(SqliteStore::in_memory().unwrap());
    let (_, first) = stored_run(&fixture.config, &store, &fixture.tmp.path().join("out-1")).await;
    first.unwrap();
    let mined = stored_problems(&store);
    assert_eq!(mined.len(), 2, "{mined:?}");
    assert!(mined.iter().all(|(_, problems)| *problems > 0), "{mined:?}");

    append_prompt(&fixture, "sess-a", 1);
    append_prompt(&fixture, "sess-b", 2);
    let server = triaging_all((0.0, 0.0, 0.0)).await;
    fixture.config.decisions = Some(jev(&server));
    let out = fixture.tmp.path().join("out-2");
    let (llm, second) = stored_run(&fixture.config, &store, &out).await;
    let run = second.unwrap();

    assert_eq!(run.counts.triaged_low_signal, 0);
    assert_eq!(llm.stats()[&Stage::Miner].calls, 2);
    assert_eq!(stored_problems(&store), mined);

    // The report's total counts the triage calls' cost along with the stages'.
    let decided = run.decisions.as_ref().unwrap().spend.cost_usd;
    assert!(decided > 0.0);
    let written = report::write(&out, &fixture.config.models, &llm.stats(), &run, 10).unwrap();
    let report: Value = serde_json::from_slice(&std::fs::read(written.json).unwrap()).unwrap();
    let total = report["total_cost_usd"].as_f64().unwrap();
    assert!(
        (total - (total_cost(&llm.stats()) + decided)).abs() < 1e-12,
        "{total}"
    );
}

#[tokio::test(flavor = "multi_thread")]
async fn a_private_triage_removes_the_record_and_quotes_an_earlier_run_kept() {
    let mut fixture = fixture(None);
    let store: Arc<dyn Store> = Arc::new(SqliteStore::in_memory().unwrap());
    let (_, first) = stored_run(&fixture.config, &store, &fixture.tmp.path().join("out-1")).await;
    first.unwrap();
    let insights = store.insights(None, OwnerFilter::All).unwrap();
    assert_eq!(insights.len(), 1);
    assert!(
        !store
            .insight(&insights[0].id)
            .unwrap()
            .unwrap()
            .quotes
            .is_empty()
    );

    append_prompt(&fixture, "sess-a", 1);
    append_prompt(&fixture, "sess-b", 2);
    let server = triaging_all((0.9, 0.0, 0.9)).await;
    fixture.config.decisions = Some(jev(&server));
    let (llm, second) =
        stored_run(&fixture.config, &store, &fixture.tmp.path().join("out-2")).await;
    let counts = second.unwrap().counts;

    assert_eq!(counts.triaged_private, 2);
    assert!(!llm.stats().contains_key(&Stage::Miner));
    assert!(stored_problems(&store).is_empty());
    assert!(store.insight(&insights[0].id).unwrap().is_none());
    let withdrawn = store.withdrawn_pieces().unwrap();
    assert!(
        CITES.iter().all(|s| withdrawn.contains(*s)),
        "{withdrawn:?}"
    );
}

/// The person's feedback reaches the next run's Curator: a proposal they said `bad` to comes
/// back with its reason. Dismissing the whole insight removes it before the next call.
#[tokio::test(flavor = "multi_thread")]
async fn a_bad_label_is_fed_back_and_holds_the_same_change_back_on_the_next_run() {
    let fixture = fixture(None);
    let store: Arc<dyn Store> = Arc::new(SqliteStore::in_memory().unwrap());
    let (_, first) = stored_run(&fixture.config, &store, &fixture.tmp.path().join("out-1")).await;
    assert_eq!(first.unwrap().counts.proposals_routed, 1);
    let [proposal] = store
        .proposals(None, OwnerFilter::All)
        .unwrap()
        .try_into()
        .unwrap();
    let [insight] = store
        .insights(None, OwnerFilter::All)
        .unwrap()
        .try_into()
        .unwrap();
    store
        .set_label(
            LabelTarget::Proposal,
            &proposal.id,
            LabelValue::Bad,
            "already in my notes",
        )
        .unwrap();
    store
        .set_apply(&proposal.id, ApplyState::Done, None)
        .unwrap();

    let out = fixture.tmp.path().join("out-2");
    let (_, second) = stored_run(&fixture.config, &store, &out).await;
    let second = second.unwrap();
    let input: Value = serde_json::from_str(
        &std::fs::read_to_string(out.join(format!("{}/input.json", Curating::Repo.dir()))).unwrap(),
    )
    .unwrap();
    assert_eq!(
        input["rejected_feedback"],
        json!([{"change":"rule","target":"~/.claude/CLAUDE.md","feedback":"already in my notes"}])
    );
    assert_eq!(input["dismissed_insight_keys"], json!([]), "{input}");
    // The repository scope's own proposals landed none: the applied one is the person's.
    assert_eq!(input["merged_proposals"], json!([]), "{input}");
    assert_eq!(second.counts.proposals_routed, 0, "{:?}", second.scopes);
    store
        .set_label(LabelTarget::Insight, &insight.id, LabelValue::Bad, "")
        .unwrap();
    let (llm, third) = stored_run(&fixture.config, &store, &fixture.tmp.path().join("out-3")).await;
    assert_eq!(third.unwrap().counts.scopes, 0);
    assert!(!llm.stats().contains_key(&Stage::Curator));
}

// Same transcripts, provider replies, git files and oracle as nocturne-job.test.ts.
// Only piece ids and local insight handles are host-specific.
fn replay_case() -> Value {
    serde_json::from_str(include_str!(
        "../../nocturne-core/tests/fixtures/one-pipeline.json"
    ))
    .unwrap()
}

struct Replay {
    case: Value,
    retry_miner: std::sync::atomic::AtomicBool,
    retry_group: std::sync::atomic::AtomicBool,
    statuses: Arc<Mutex<Vec<String>>>,
}
impl Llm for Replay {
    async fn chat(&self, stage: Stage, request: ChatRequest) -> Result<ChatReply, LlmError> {
        use std::sync::atomic::Ordering::Relaxed;
        let case = &self.case;
        match stage {
            Stage::Miner if self.retry_miner.swap(false, Relaxed) => Ok(reply("no object", vec![])),
            Stage::Grouper if self.retry_group.swap(false, Relaxed) => {
                Ok(reply("no object", vec![]))
            }
            Stage::Miner => Ok(reply(&case["miner"].to_string(), vec![])),
            Stage::Grouper => {
                let mut insight = case["insight"].clone();
                insight["ids"] = json!(["sess-a:p0", "sess-b:p0"]);
                insight["quotes"] = json!(["sess-a:p0"]);
                Ok(reply(
                    &json!({"into":[],"new":[insight]}).to_string(),
                    vec![],
                ))
            }
            Stage::Curator => {
                let mut statuses = self.statuses.lock().unwrap();
                if let Some(WireMessage::Tool { content, .. }) = request.messages.last() {
                    let answer: Value = serde_json::from_str(content).unwrap();
                    statuses.push(answer["status"].as_str().unwrap().to_owned());
                }
                let index = statuses.len();
                let next = match index {
                    0 => resolve("t1", case["target"].clone()),
                    1 | 2 => {
                        let grounding = if index == 1 {
                            json!([{"kind":"env","value":"MISSING_ENVIRONMENT_VARIABLE"}])
                        } else {
                            case["grounding"].clone()
                        };
                        call(
                            &format!("t{}", index + 1),
                            "submit_proposal",
                            json!({
                                "insight_ids":["I001"],"citations":CITES,"target":case["target"],"change":case["change"],
                                "edits":case["edits"],"rationale":case["rationale"],"grounding":grounding
                            }),
                        )
                    }
                    _ => {
                        let skipped = if statuses.iter().any(|s| s == "accepted") {
                            json!([])
                        } else {
                            json!([{"insight_id":"I001","category":"not_actionable","detail":"no grounded change"}])
                        };
                        call("done", "finish_curation", json!({"skipped":skipped}))
                    }
                };
                Ok(reply("", vec![next]))
            }
        }
    }
}

#[tokio::test(flavor = "multi_thread")]
async fn shared_nocturne_replay_through_sqlite_and_the_real_curator() {
    let case = replay_case();
    let f = fixture(None);
    for (name, text) in case["files"].as_object().unwrap() {
        assert_eq!(
            std::fs::read_to_string(f.repo.join(name)).unwrap(),
            text.as_str().unwrap()
        );
    }
    let skill = f.config.home.join(".claude/skills/deploy/SKILL.md");
    std::fs::create_dir_all(skill.parent().unwrap()).unwrap();
    std::fs::write(&skill, case["skill"].as_str().unwrap()).unwrap();
    std::fs::File::options()
        .write(true)
        .open(skill)
        .unwrap()
        .set_modified(claude_md_changed())
        .unwrap();
    let store: Arc<dyn Store> = Arc::new(SqliteStore::in_memory().unwrap());
    let mut snapshots = Vec::new();
    for attempt in case["attempts"].as_array().unwrap() {
        for (n, s) in case["sessions"].as_array().unwrap().iter().enumerate() {
            let id = s["id"].as_str().unwrap();
            let day = today().minus(s["days"].as_u64().unwrap() as u32);
            let count = if n == 0 {
                attempt["prompts"].as_u64().unwrap() as usize
            } else {
                2
            };
            let lines=case["prompts"].as_array().unwrap().iter().take(count).enumerate().map(|(k,text)|
                json!({"type":"user","cwd":f.repo,"timestamp":format!("{day}T10:{:02}:00Z",5*k),"message":{"role":"user","content":text}}).to_string()
            ).collect::<Vec<_>>().join("\n");
            std::fs::write(
                f.tmp.path().join(format!("sessions/-demo/{id}.jsonl")),
                lines + "\n",
            )
            .unwrap();
        }
        let out = f.tmp.path().join(attempt["type"].as_str().unwrap());
        let config = Config {
            artifacts: Artifacts::create(&out).unwrap(),
            ..f.config.clone()
        };
        let id = store
            .start_run(NewRun {
                pipeline_version: "test".into(),
                sessions_limit: None,
            })
            .unwrap()
            .id;
        let hooks = Hooks {
            store: Some(RunStore {
                store: store.clone(),
                run_id: id.clone(),
            }),
            ..Hooks::default()
        };
        let statuses = Arc::new(Mutex::new(Vec::new()));
        let llm = Arc::new(Metered::new(Replay {
            case: case.clone(),
            retry_miner: (attempt["type"] == "initial").into(),
            retry_group: true.into(),
            statuses: statuses.clone(),
        }));
        let result = pipeline::run_with(&config, llm.clone(), hooks).await;
        let end = nocturne_local::job::run_end(&result, &llm.stats(), None);
        store.end_run(&id, &end).unwrap();
        let result = result.unwrap();
        assert_eq!(result.counts.scope_failures, 0, "{:?}", result.scopes);
        let stats = llm.stats();
        let calls = [Stage::Miner, Stage::Grouper, Stage::Curator]
            .map(|s| stats.get(&s).map_or(0, |v| v.calls));
        let brief: Value = serde_json::from_slice(
            &std::fs::read(out.join(Curating::Repo.dir()).join("input.json")).unwrap(),
        )
        .unwrap();
        let insights = brief["insights"]
            .as_array()
            .unwrap()
            .iter()
            .map(|item| {
                let mut i = item.clone();
                i.as_object_mut().unwrap().remove("insight_id");
                i.as_object_mut().unwrap().remove("evidence_file");
                i
            })
            .collect::<Vec<_>>();
        snapshots.push(json!({"status":end.status,"repo":result.repos[0].repo,"calls":calls,"insights":insights,"outcomes":*statuses.lock().unwrap(),"accepted":result.counts.proposals_routed}));
    }
    assert_eq!(json!(snapshots), case["expected"]);
}

struct SplitReplay(Value);
impl Llm for SplitReplay {
    async fn chat(&self, stage: Stage, request: ChatRequest) -> Result<ChatReply, LlmError> {
        let case = &self.0;
        let split = &case["split"];
        match stage {
            Stage::Miner => {
                let problems = (0..split["per_session"].as_u64().unwrap())
                    .map(|n| {
                        let mut p = case["miner"]["problems"][0].clone();
                        p["id"] = json!("");
                        p["what"] = json!(format!("strict mode {n}"));
                        p
                    })
                    .collect::<Vec<_>>();
                Ok(reply(
                    &json!({"tasks":[],"problems":problems}).to_string(),
                    vec![],
                ))
            }
            Stage::Grouper => {
                let WireMessage::User { content } = &request.messages[1] else {
                    panic!("missing Grouper prompt");
                };
                if content.contains("- C1 [new]") {
                    return Ok(reply(&split["answer"].to_string(), vec![]));
                }
                let ids = content
                    .lines()
                    .filter_map(|s| s.strip_prefix("- ")?.split_once(" | ").map(|(k, _)| k))
                    .filter(|id| id.contains(":p"))
                    .collect::<Vec<_>>();
                let mut i = case["insight"].clone();
                i["ids"] = json!(ids);
                i["quotes"] = json!([ids[0]]);
                Ok(reply(&json!({"new":[i]}).to_string(), vec![]))
            }
            Stage::Curator => Ok(reply(
                "",
                vec![call(
                    "done",
                    "finish_curation",
                    json!({"skipped":[{"insight_id":"I001","category":"not_actionable","detail":"no grounded change"}]}),
                )],
            )),
        }
    }
}
#[tokio::test(flavor = "multi_thread")]
async fn shared_nocturne_replay_consolidates_both_lanes_before_the_curator() {
    let case = replay_case();
    let f = fixture(None);
    for s in case["split"]["sessions"].as_array().unwrap() {
        let day = today().minus(s["days"].as_u64().unwrap() as u32);
        let path = f.tmp.path().join(format!(
            "sessions/-demo/{}.jsonl",
            s["id"].as_str().unwrap()
        ));
        let lines=case["prompts"].as_array().unwrap().iter().take(2).enumerate().map(|(k,text)|
            json!({"type":"user","cwd":f.repo,"timestamp":format!("{day}T10:{:02}:00Z",5*k),"message":{"role":"user","content":text}}).to_string()
        ).collect::<Vec<_>>().join("\n");
        std::fs::write(path, lines + "\n").unwrap();
    }
    let model = Arc::new(Metered::new(SplitReplay(case.clone())));
    let run = pipeline::run(&f.config, model.clone()).await.unwrap();
    let stats = model.stats();
    let calls = [Stage::Miner, Stage::Grouper, Stage::Curator]
        .map(|s| stats.get(&s).map_or(0, |v| v.calls));
    assert_eq!(json!(calls), case["split"]["calls"]);
    assert_eq!(run.insights.len(), 1);
    assert_eq!(run.insights[0].sessions, 4);
    assert_eq!(run.insights[0].pieces, 4);
    assert_eq!(
        run.insights[0].description,
        case["split"]["answer"]["merges"][0]["description"]
    );
    assert_eq!(run.counts.scope_failures, 0);
}
