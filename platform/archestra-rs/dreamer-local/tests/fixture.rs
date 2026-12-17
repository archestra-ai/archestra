//! A whole local run over fixture sessions and a temp git repo, with a scripted model: no
//! network, no spend. The curator agent runs for real against the host relay.

use std::num::{NonZeroU32, NonZeroU64, NonZeroUsize};
use std::path::{Path, PathBuf};
use std::process::Command;
use std::sync::{Arc, Mutex};

use dreamer_curator_agent::ipc::{WireMessage, WireToolCall};
use dreamer_local::artifacts::{Artifacts, slug};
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

/// Answers each stage from a script; the curator's turns go in order. Each call first checks
/// that what the earlier stages answered is already on disk.
struct Scripted {
    out: PathBuf,
    curator: Vec<WireToolCall>,
    curator_turns: Mutex<usize>,
}

impl Scripted {
    fn new(out: &Path, curator: Vec<WireToolCall>) -> Self {
        Self {
            out: out.to_path_buf(),
            curator,
            curator_turns: Mutex::new(0),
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
                for piece in ["miner/0000.json", "miner/0001.json"] {
                    assert_eq!(self.written(piece)["outcome"], json!("record"));
                }
                reply(
                    &json!({"into": [], "new": [{"what": INSIGHT, "ids": ["s0:p0", "s1:p0"]}]})
                        .to_string(),
                    vec![],
                )
            }
            Stage::Curator => {
                let mut turn = self.curator_turns.lock().unwrap();
                *turn += 1;
                assert!(matches!(request.messages[0], WireMessage::System { .. }));
                let scope = format!("curator/{}", slug("repo:github.com/acme/demo"));
                assert_eq!(self.written("insights.json")[0]["what"], json!(INSIGHT));
                assert!(self.written(&format!("{scope}/input.json"))["insights"].is_array());
                if *turn > 1 {
                    let earlier = self.written(&format!("{scope}/turn-{:03}.json", *turn - 1));
                    assert!(earlier["reply"]["tool_calls"].is_array());
                    // The sink's answer to the earlier turn's host tool is kept before this turn.
                    assert!(self.written(&format!("{scope}/sink.json"))["abstained"].is_array());
                }
                let next = self
                    .curator
                    .get(*turn - 1)
                    .cloned()
                    .unwrap_or_else(|| call("done", "finish_curation", json!({"skipped": []})));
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
        curator_context_window: None,
        min_people,
        artifacts: Artifacts::create(&tmp.path().join("out")).unwrap(),
    };
    Fixture { tmp, repo, config }
}

#[tokio::test(flavor = "multi_thread")]
async fn a_local_run_routes_one_persons_rule_to_their_own_setup_and_abstains_on_a_host_path() {
    let Fixture { tmp, repo, config } = fixture(None);
    let out = tmp.path().join("out");
    let llm = Arc::new(Metered::new(Scripted::new(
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
    )));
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
