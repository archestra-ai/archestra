//! A whole local run over fixture sessions and a temp git repo, with a scripted model: no
//! network, no spend. The curator agent runs for real against the host relay.

use std::num::{NonZeroU32, NonZeroU64, NonZeroUsize};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

use nocturne_core::plan::piece_id;
use nocturne_curator_agent::ipc::{WireMessage, WireToolCall};
use nocturne_local::artifacts::{Artifacts, slug};
use nocturne_local::decision::{DecisionClient, DecisionProvider, DecisionSettings};
use nocturne_local::llm::ApiKey;
use nocturne_local::llm::{
    ChatReply, ChatRequest, Llm, LlmError, Metered, Stage, Usage, total_cost,
};
use nocturne_local::local::{OWNER, RepoRef, SessionQuery, today};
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

const PROMPTS: [&str; 2] = ["run the tests", "no, use strict mode, the mocks are flaky"];

/// What the person says in a session after its first review.
const LATER: &str = "now the linter";

/// A session in `cwd`, on `day`, of the person's `prompts` five minutes apart, each answered.
fn session_file(path: &Path, cwd: &Path, day: &str, prompts: &[&str]) {
    let line = |kind: &str, minute: usize, content: Value| {
        json!({
            "type": kind,
            "cwd": cwd,
            "timestamp": format!("{day}T10:{minute:02}:00Z"),
            "message": {"role": kind, "content": content},
        })
    };
    let lines: String = prompts
        .iter()
        .enumerate()
        .flat_map(|(n, prompt)| {
            let answer = json!([{"type": "text", "text": "Done."}]);
            [
                line("user", n * 5, json!(prompt)),
                line("assistant", n * 5 + 1, answer),
            ]
        })
        .map(|line| format!("{line}\n"))
        .collect();
    std::fs::write(path, lines).unwrap();
}

/// The fixture's two sessions, with `more` said at their end.
fn write_sessions(project: &Path, repo: &Path, more: &[&str]) {
    let prompts = [&PROMPTS[..], more].concat();
    for (session, days_ago) in SESSIONS.into_iter().zip(1..) {
        let path = project.join(format!("{session}.jsonl"));
        session_file(&path, repo, &today().minus(days_ago).to_string(), &prompts);
    }
}

fn reply(content: &str, tool_calls: Vec<WireToolCall>) -> ChatReply {
    ChatReply {
        content: content.to_owned(),
        finish_reason: None,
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

/// Answers each stage from a script; the curator's turns go in order. Each call first
/// checks that what the earlier stages answered is already on disk.
struct Scripted {
    out: PathBuf,
    script: Vec<WireToolCall>,
    turn: Mutex<usize>,
    /// What each `resolve_target` call answered, as the agent passed it on.
    resolved: Arc<Mutex<Vec<Value>>>,
}

/// Where the run's one scope, the repository's, keeps its files.
fn scope_dir() -> String {
    format!("curator/{}", slug("repo:github.com/acme/demo"))
}

impl Scripted {
    fn new(out: &Path, script: Vec<WireToolCall>) -> Self {
        Self {
            out: out.to_path_buf(),
            script,
            turn: Mutex::new(0),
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
            Stage::Miner => {
                let WireMessage::User { content } = request.messages.last().unwrap() else {
                    panic!("the Miner is asked by a user message");
                };
                // What was said since is read alone, with the record so far.
                if content.contains(LATER) {
                    assert!(!content.contains(PROMPTS[0]), "{content}");
                    assert!(
                        content.contains("ran the suite without strict mode"),
                        "{content}"
                    );
                }
                reply(
                    r#"{"tasks": [], "problems": [{"id": "p0", "what": "ran the suite without strict mode", "quote": "use strict mode", "skill": "", "needed": "set DEMO_STRICT_MODE=1"}]}"#,
                    vec![],
                )
            }
            Stage::Grouper => {
                for piece in ["miner/0000.json", "miner/0001.json"] {
                    assert_eq!(self.written(piece)["outcome"], json!("record"));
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
                let mut turn = self.turn.lock().unwrap();
                *turn += 1;
                let scope = scope_dir();
                assert_eq!(self.written("insights.json")[0]["what"], json!(INSIGHT));
                let brief = &self.written(&format!("{scope}/input.json"))["insights"][0];
                // The brief indexes the insight; its entries are only in the evidence file.
                let id = insight_of(&self.written("insights.json"));
                assert_eq!(
                    brief["evidence_file"],
                    json!(format!("/evidence/{id}.md")),
                    "{brief}"
                );
                assert!(brief.get("evidence").is_none(), "{brief}");
                assert!(self.out.join(format!("{scope}/evidence/{id}.md")).is_file());
                if *turn > 1 {
                    let earlier = self.written(&format!("{scope}/turn-{:03}.json", *turn - 1));
                    assert!(earlier["reply"]["tool_calls"].is_array());
                }
                if let Some(WireMessage::Tool { name, content, .. }) = request.messages.last()
                    && name == "resolve_target"
                {
                    // The sink's answer to the earlier turn's host tool is kept before this turn.
                    assert!(self.written(&format!("{scope}/sink.json"))["abstained"].is_array());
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
                let next = self
                    .script
                    .get(*turn - 1)
                    .cloned()
                    .unwrap_or_else(|| call("done", "finish_curation", json!({"skipped": []})));
                // A script names the run's one insight `I001`: its id is the run's to give.
                let arguments = serde_json::to_string(&next.arguments).unwrap();
                let arguments = serde_json::from_str(&arguments.replace("I001", &id)).unwrap();
                reply("", vec![WireToolCall { arguments, ..next }])
            }
        };
        Ok(answer)
    }
}

const SESSIONS: [&str; 2] = ["sess-a", "sess-b"];

/// How the Curator's brief and evidence name the piece of a session.
fn piece(session: &str) -> String {
    piece_id(OWNER, session).0
}

/// The id the run gave its one insight, from its `insights.json` or its report.
fn insight_of(insights: &Value) -> String {
    insights[0]["id"].as_str().unwrap().to_owned()
}

fn resolve(id: &str, target: Value) -> WireToolCall {
    call(
        id,
        "resolve_target",
        json!({"target": target, "citations": SESSIONS.map(piece)}),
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
            "citations": SESSIONS.map(piece),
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
    write_sessions(&project, &repo, &[]);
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
    let scope = out.join(scope_dir());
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

/// What the repository's agent skips goes to no other scope, and its evidence files are named by
/// piece as its brief names them.
#[tokio::test(flavor = "multi_thread")]
async fn an_insight_the_agent_skips_is_counted_and_curated_nowhere_else() {
    let Fixture { tmp, config, .. } = fixture(NonZeroU32::new(1));
    let out = tmp.path().join("out");
    let skipped = json!({"skipped": [{
        "insight_id": "I001",
        "category": "no_matching_sink",
        "detail": "no repository file carries it",
    }]});
    let llm = Arc::new(Metered::new(Scripted::new(
        &out,
        vec![
            call("r1", "read_file", json!({"path": "/evidence/I001.md"})),
            call("r2", "finish_curation", skipped),
        ],
    )));
    let run = pipeline::run(&config, Arc::clone(&llm)).await.unwrap();
    let report = serde_json::to_value(&run).unwrap();
    let scopes = report["scopes"].as_array().unwrap();
    assert_eq!(scopes.len(), 1, "{scopes:?}");
    assert_eq!(scopes[0]["scope"], json!("repo:github.com/acme/demo"));
    assert_eq!(report["counts"]["insights_skipped_by_curator"], json!(1));
    let id = insight_of(&report["insights"]);
    let evidence = out.join(scope_dir()).join("evidence");
    // The index the system prompt points the agent at lists the scope's insights.
    let index = std::fs::read_to_string(evidence.join("INDEX.md")).unwrap();
    assert!(index.contains(&format!("## {id} | weight=")), "{index}");
    for session in SESSIONS {
        let file = evidence.join(format!("pieces/{}.md", piece(session)));
        assert!(file.is_file(), "{}", file.display());
    }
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
            "setup": {"type": "noul", "noul": 0.0},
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
        session_file(&path, &fixture.repo, &now.minus(3).to_string(), &prompts);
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
    let end = RunEnd {
        status: RunStatus::Done,
        error: None,
        ..RunEnd::failed("")
    };
    store.end_run(&run_id, &end).unwrap();
    (llm, result)
}

/// A decision model that answers every triage with `probabilities` (friction, chore, sensitive)
/// at a reported cost, and no score.
async fn triaging_all(probabilities: (f64, f64, f64)) -> FakeDecisions {
    FakeDecisions::start(triaged(probabilities)).await
}

fn triaged((friction, chore, sensitive): (f64, f64, f64)) -> Reply {
    Reply::Json(
        200,
        json!({"answers": {
            "friction": {"type": "noul", "noul": friction},
            "chore": {"type": "noul", "noul": chore},
            "setup": {"type": "noul", "noul": 0.0},
            "sensitive": {"type": "noul", "noul": sensitive},
        },
        "usage": {"input_tokens": 100, "output_tokens": 0, "cost": 0.01}}),
    )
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

/// The next run asks the Miner of nothing that did not change, and of what was appended to a
/// session only that, under the entry ids its record already gave.
#[tokio::test(flavor = "multi_thread")]
async fn a_later_run_reviews_only_what_was_said_since() {
    let fixture = fixture(None);
    let store: Arc<dyn Store> = Arc::new(SqliteStore::in_memory().unwrap());
    let out = |run: &str| fixture.tmp.path().join(run);
    let (_, first) = stored_run(&fixture.config, &store, &out("out-1")).await;
    first.unwrap();
    let ids = |store: &Arc<dyn Store>| -> Vec<String> {
        let mined = store.mined_pieces().unwrap();
        mined.into_values().map(|p| p.record_id).collect()
    };
    let before = ids(&store);

    let (llm, second) = stored_run(&fixture.config, &store, &out("out-2")).await;
    let counts = second.unwrap().counts;
    assert!(!llm.stats().contains_key(&Stage::Miner));
    assert_eq!((counts.records, counts.insights), (2, 1));

    let project = fixture.tmp.path().join("sessions/-demo");
    write_sessions(&project, &fixture.repo, &[LATER]);
    let (llm, third) = stored_run(&fixture.config, &store, &out("out-3")).await;
    third.unwrap();
    assert_eq!(llm.stats()[&Stage::Miner].calls, 2);
    assert_eq!(ids(&store), before);
}

#[tokio::test(flavor = "multi_thread")]
async fn records_deleted_while_a_run_mines_stay_deleted_and_reach_no_later_step() {
    let mut fixture = fixture(None);
    let store: Arc<dyn Store> = Arc::new(SqliteStore::in_memory().unwrap());
    let (_, first) = stored_run(&fixture.config, &store, &fixture.tmp.path().join("out-1")).await;
    first.unwrap();
    // One session goes on, the other is as it was.
    let project = fixture.tmp.path().join("sessions/-demo");
    let unchanged = project.join(format!("{}.jsonl", SESSIONS[1]));
    let before = std::fs::read(&unchanged).unwrap();
    write_sessions(&project, &fixture.repo, &[LATER]);
    std::fs::write(&unchanged, before).unwrap();
    // The person deletes the records of both once the run has read what is new.
    let deleting = Arc::clone(&store);
    let server = FakeDecisions::start_with(move |_| {
        for record in deleting.records(Page::new(None, None)).unwrap().data {
            deleting.delete_record(&record.id).unwrap();
        }
        triaged((1.0, 0.0, 0.0))
    })
    .await;
    fixture.config.decisions = Some(jev(&server));

    let (llm, second) =
        stored_run(&fixture.config, &store, &fixture.tmp.path().join("out-2")).await;

    assert_eq!(llm.stats()[&Stage::Miner].calls, 1);
    assert!(!llm.stats().contains_key(&Stage::Grouper));
    let counts = second.unwrap().counts;
    assert_eq!((counts.records, counts.insights), (0, 0));
    assert_eq!(stored_problems(&store), []);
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

    write_sessions(
        &fixture.tmp.path().join("sessions/-demo"),
        &fixture.repo,
        &[LATER],
    );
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

    write_sessions(
        &fixture.tmp.path().join("sessions/-demo"),
        &fixture.repo,
        &[LATER],
    );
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
        SESSIONS.iter().all(|s| withdrawn.contains(*s)),
        "{withdrawn:?}"
    );
}

/// The person's feedback reaches the next run's Curator: a proposal they said `bad` to comes
/// back with its reason and holds the same change on the same evidence back. An insight they
/// said `bad` to is curated no more.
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
        &std::fs::read_to_string(out.join(format!("{}/input.json", scope_dir()))).unwrap(),
    )
    .unwrap();
    assert_eq!(
        input["rejected_feedback"],
        json!([{"change": "rule", "target": "~/.claude/CLAUDE.md", "feedback": "already in my notes"}])
    );
    assert_eq!(input["dismissed_insight_keys"], json!([]), "{input}");
    // The repository scope's own proposals landed none: the applied one is the person's.
    assert_eq!(input["merged_proposals"], json!([]), "{input}");
    assert_eq!(second.counts.proposals_routed, 0, "{:?}", second.scopes);

    store
        .set_label(LabelTarget::Insight, &insight.id, LabelValue::Bad, "")
        .unwrap();
    let out = fixture.tmp.path().join("out-3");
    let (_, third) = stored_run(&fixture.config, &store, &out).await;
    let third = third.unwrap();
    assert_eq!((third.counts.insights, third.counts.scopes), (1, 0));
}
