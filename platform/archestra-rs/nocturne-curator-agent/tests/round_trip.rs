//! The real binary against an in-test relay: stdin config in, socket frames out, stdout result.

use std::io::{BufRead, BufReader, Write};
use std::os::unix::net::UnixListener;
use std::path::Path;
use std::process::{Command, Output, Stdio};
use std::thread;

use serde_json::{Value, json};

const TOKEN: &str = "run-token";

fn git(root: &Path, args: &[&str]) -> String {
    let output = Command::new("git")
        .arg("-C")
        .arg(root)
        .args([
            "-c",
            "user.name=t",
            "-c",
            "user.email=t@t",
            "-c",
            "commit.gpgsign=false",
        ])
        .args(args)
        .output()
        .unwrap();
    assert!(output.status.success(), "git {args:?}");
    String::from_utf8(output.stdout).unwrap().trim().to_owned()
}

/// Answers each connection with the next scripted reply and returns the requests it saw.
fn serve(listener: UnixListener, replies: Vec<Value>) -> thread::JoinHandle<Vec<Value>> {
    thread::spawn(move || {
        let mut seen = Vec::new();
        for reply in replies {
            let (stream, _) = listener.accept().unwrap();
            let mut line = String::new();
            BufReader::new(&stream).read_line(&mut line).unwrap();
            seen.push(serde_json::from_str(&line).unwrap());
            let mut stream = stream;
            writeln!(stream, "{reply}").unwrap();
        }
        seen
    })
}

fn run_agent(input: &Value) -> Output {
    let mut child = Command::new(env!("CARGO_BIN_EXE_nocturne-curator-agent"))
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .unwrap();
    child
        .stdin
        .take()
        .unwrap()
        .write_all(input.to_string().as_bytes())
        .unwrap();
    child.wait_with_output().unwrap()
}

fn input(socket: &Path, root: &Path, commit: &str) -> Value {
    json!({
        "socket_path": socket,
        "token": TOKEN,
        "canonical_repo": "github.com/acme/app",
        "commit_sha": commit,
        "repo_root": root,
        "corpus_stats": {"n": 4},
        "insights": [{"insight_id": "i-1", "summary": "tests need a db"}],
        "budgets": {"team_people": 2},
        "rejected_feedback": [],
        "dismissed_insight_keys": [],
        "merged_proposals": [],
        "system_prompt": "You curate.",
        "model": "test-model",
        "max_turns": 5,
        "timeout_secs": 30
    })
}

fn names<'a>(values: impl IntoIterator<Item = &'a Value>, key: &str) -> Vec<&'a str> {
    values
        .into_iter()
        .map(|value| value[key].as_str().unwrap())
        .collect()
}

#[test]
fn relays_model_turns_and_host_tools_and_prints_skipped() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("repo");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("README.md"), "run tests with make test-db\n").unwrap();
    git(&root, &["init", "-q"]);
    git(&root, &["add", "."]);
    git(&root, &["commit", "-q", "-m", "init"]);
    let commit = git(&root, &["rev-parse", "HEAD"]);
    let socket = dir.path().join("relay.sock");

    // Strict-mode models pad the selectors a kind does not use; the host gets the compact form.
    let resolve_args = json!({
        "target": {"kind": "repo_file", "rel_path": "AGENTS.md", "skill_path": "", "path": null, "name": " "},
        "citations": ["p1"]
    });
    let host_args =
        json!({"target": {"kind": "repo_file", "rel_path": "AGENTS.md"}, "citations": ["p1"]});
    let foreign_selector =
        json!({"target": {"kind": "personal_rule", "name": "deploy"}, "citations": ["p1"]});
    let resolved = json!({"status": "abstain", "reason": "no such target"});
    let relay = serve(
        UnixListener::bind(&socket).unwrap(),
        vec![
            json!({
                "content": "",
                "toolCalls": [
                    {"id": "call-1", "name": "read_file", "arguments": {"path": "README.md"}},
                    {"id": "call-2", "name": "resolve_target", "arguments": resolve_args},
                    {"id": "call-4", "name": "resolve_target", "arguments": foreign_selector},
                ],
                "usage": {"inputTokens": 10, "outputTokens": 5}
            }),
            json!({"result": resolved}),
            json!({
                "content": "",
                "toolCalls": [{"id": "call-3", "name": "finish_curation", "arguments": {
                    "skipped": [{"insight_id": "i-1", "category": "already_covered", "detail": "already in README"}]
                }}],
                "usage": {"inputTokens": 20, "outputTokens": 5}
            }),
        ],
    );

    let output = run_agent(&input(&socket, &root, &commit));
    let requests = relay.join().unwrap();
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let stdout: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(
        stdout,
        json!({"skipped": [{"insight_id": "i-1", "category": "already_covered", "detail": "already in README"}]})
    );

    let [first, host, second] = requests.as_slice() else {
        panic!("expected 3 frames, got {requests:#?}");
    };
    for frame in &requests {
        assert_eq!(frame["token"], TOKEN);
    }

    let mut tools = names(first["tools"].as_array().unwrap(), "name");
    tools.sort_unstable();
    assert_eq!(
        tools,
        [
            "curation_status",
            "finish_curation",
            "git_log",
            "git_show",
            "glob",
            "grep",
            "read_file",
            "resolve_target",
            "skip_insights",
            "spawn_subagent",
            "submit_proposal"
        ]
    );
    let first_messages = first["messages"].as_array().unwrap();
    assert_eq!(names(first_messages, "role"), ["system", "user"]);
    assert_eq!(first_messages[0]["content"], "You curate.");

    assert_eq!(
        host,
        &json!({
            "token": TOKEN,
            "hostTool": "resolve_target",
            "args": host_args,
            "lane": "main",
            "toolCallId": "call-2"
        })
    );

    // The provider's own record of a turn stays with the host.
    assert!(second.get("providerMeta").is_none());
    let second_messages = second["messages"].as_array().unwrap();
    assert_eq!(
        names(second_messages, "role"),
        ["system", "user", "assistant", "tool", "tool", "tool"]
    );
    assert_eq!(
        names(
            &second_messages[2]["toolCalls"].as_array().unwrap()[..],
            "id"
        ),
        ["call-1", "call-2", "call-4"]
    );
    // A target the model got wrong is its to fix: an error to it, nothing to the host.
    let refused = &second_messages[5];
    assert_eq!(refused["toolCallId"], "call-4");
    assert_eq!(refused["isError"], true);
    let read = &second_messages[3];
    assert_eq!(read["toolCallId"], "call-1");
    assert_eq!(read["isError"], false);
    assert!(
        read["content"]
            .as_str()
            .unwrap()
            .contains("run tests with make test-db")
    );
    let resolve = &second_messages[4];
    assert_eq!(resolve["toolCallId"], "call-2");
    assert_eq!(
        serde_json::from_str::<Value>(resolve["content"].as_str().unwrap()).unwrap(),
        resolved
    );
}

#[test]
fn a_prompt_over_the_threshold_compacts_through_the_relay() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("repo");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("README.md"), "run tests with make test-db\n").unwrap();
    git(&root, &["init", "-q"]);
    git(&root, &["add", "."]);
    git(&root, &["commit", "-q", "-m", "init"]);
    let commit = git(&root, &["rev-parse", "HEAD"]);
    let socket = dir.path().join("relay.sock");
    let finish = json!({
        "content": "",
        "toolCalls": [{"id": "call-2", "name": "finish_curation", "arguments": {"skipped": [{"insight_id": "i-1", "category": "not_actionable", "detail": "vague"}]}}],
        "usage": {"inputTokens": 20, "outputTokens": 5}
    });
    let relay = serve(
        UnixListener::bind(&socket).unwrap(),
        vec![
            json!({
                "content": "",
                "toolCalls": [{"id": "call-1", "name": "read_file", "arguments": {"path": "README.md"}}],
                "usage": {"inputTokens": 300_000, "outputTokens": 5}
            }),
            json!({
                "content": "<summary>Read README.md: tests run with make test-db.</summary>",
                "toolCalls": [],
                "usage": {"inputTokens": 30, "outputTokens": 10}
            }),
            finish,
        ],
    );

    let output = run_agent(&input(&socket, &root, &commit));
    let requests = relay.join().unwrap();
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let [_, summarize, after] = requests.as_slice() else {
        panic!("expected 3 frames, got {requests:#?}");
    };
    // The summary call offers no tools; the turn after it starts from the summary alone.
    assert_eq!(summarize["tools"], json!([]));
    assert_eq!(
        names(&requests, "purpose"),
        ["agent", "compaction", "agent"]
    );
    // nitpicker decides the breakpoints: an agent turn marks its system and last message, a
    // summary nothing.
    assert_eq!(
        names(&requests, "cache"),
        ["system_and_last", "none", "system_and_last"]
    );
    let roles = names(after["messages"].as_array().unwrap(), "role");
    assert!(
        !roles.contains(&"assistant"),
        "roles after compaction: {roles:?}"
    );
}

#[test]
fn a_failed_compaction_continues_uncompacted() {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("repo");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("README.md"), "run tests with make test-db\n").unwrap();
    git(&root, &["init", "-q"]);
    git(&root, &["add", "."]);
    git(&root, &["commit", "-q", "-m", "init"]);
    let commit = git(&root, &["rev-parse", "HEAD"]);
    let socket = dir.path().join("relay.sock");
    let failed = json!({"error": "the model call failed"});
    let relay = serve(
        UnixListener::bind(&socket).unwrap(),
        vec![
            json!({
                "content": "",
                "toolCalls": [{"id": "call-1", "name": "read_file", "arguments": {"path": "README.md"}}],
                "usage": {"inputTokens": 300_000, "outputTokens": 5}
            }),
            // In-context summary, then the rendered-transcript retry: both fail.
            failed.clone(),
            failed,
            json!({
                "content": "",
                "toolCalls": [{"id": "call-2", "name": "finish_curation", "arguments": {"skipped": [{"insight_id": "i-1", "category": "not_actionable", "detail": "vague"}]}}],
                "usage": {"inputTokens": 20, "outputTokens": 5}
            }),
        ],
    );

    let output = run_agent(&input(&socket, &root, &commit));
    let requests = relay.join().unwrap();
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    assert_eq!(
        names(&requests, "purpose"),
        ["agent", "compaction", "compaction", "agent"]
    );
    let roles = names(requests[3]["messages"].as_array().unwrap(), "role");
    assert!(roles.contains(&"assistant"), "roles: {roles:?}");
}

#[test]
fn finishing_without_an_outcome_for_every_insight_is_refused() {
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("relay.sock");
    let finish = |id: &str, skipped: Value| {
        json!({
            "content": "",
            "toolCalls": [{"id": id, "name": "finish_curation", "arguments": {"skipped": skipped}}],
            "usage": {"inputTokens": 20, "outputTokens": 5}
        })
    };
    let skip = json!([{"insight_id": "i-1", "category": "no_matching_sink", "detail": "a recurring task"}]);
    let relay = serve(
        UnixListener::bind(&socket).unwrap(),
        vec![finish("call-1", json!([])), finish("call-2", skip.clone())],
    );
    let mut personal = input(&socket, dir.path(), "abcdef0");
    personal.as_object_mut().unwrap().remove("repo_root");

    let output = run_agent(&personal);
    let requests = relay.join().unwrap();
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let refused = requests[1]["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["role"] == "tool")
        .unwrap();
    assert_eq!(refused["isError"], true);
    let printed: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(printed["skipped"], skip);
}

#[test]
fn an_incomplete_finish_on_the_last_turn_is_taken_without_the_entries_that_cannot_stand() {
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("relay.sock");
    let relay = serve(
        UnixListener::bind(&socket).unwrap(),
        vec![json!({
            "content": "",
            "toolCalls": [{"id": "call-1", "name": "finish_curation", "arguments": {"skipped": [
                {"insight_id": "i-unknown", "category": "not_actionable", "detail": "no such insight"}
            ]}}],
            "usage": {"inputTokens": 20, "outputTokens": 5}
        })],
    );
    let mut last = input(&socket, dir.path(), "abcdef0");
    let object = last.as_object_mut().unwrap();
    object.remove("repo_root");
    object.insert("max_turns".into(), json!(1));

    let output = run_agent(&last);
    relay.join().unwrap();
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let printed: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(printed["skipped"], json!([]));
}

/// The frames of a run whose summary fails as `failed_summary` answers each of its calls: one
/// over-threshold turn, the failed summary, another over-threshold turn, then the finish.
fn frames_after_a_failed_summary(failed_summary: Vec<Value>) -> Vec<String> {
    let dir = tempfile::tempdir().unwrap();
    let root = dir.path().join("repo");
    std::fs::create_dir(&root).unwrap();
    std::fs::write(root.join("README.md"), "run tests with make test-db\n").unwrap();
    git(&root, &["init", "-q"]);
    git(&root, &["add", "."]);
    git(&root, &["commit", "-q", "-m", "init"]);
    let commit = git(&root, &["rev-parse", "HEAD"]);
    let socket = dir.path().join("relay.sock");
    let read = |id: &str| {
        json!({
            "content": "",
            "toolCalls": [{"id": id, "name": "read_file", "arguments": {"path": "README.md"}}],
            "usage": {"inputTokens": 300_000, "outputTokens": 5}
        })
    };
    let mut replies = vec![read("call-1")];
    replies.extend(failed_summary);
    replies.extend([
        read("call-2"),
        json!({
            "content": "",
            "toolCalls": [{"id": "call-3", "name": "finish_curation", "arguments": {"skipped": [{"insight_id": "i-1", "category": "not_actionable", "detail": "vague"}]}}],
            "usage": {"inputTokens": 300_000, "outputTokens": 5}
        }),
    ]);
    let relay = serve(UnixListener::bind(&socket).unwrap(), replies);

    let output = run_agent(&input(&socket, &root, &commit));
    let requests = relay.join().unwrap();
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    names(&requests, "purpose")
        .into_iter()
        .map(str::to_owned)
        .collect()
}

#[test]
fn a_failed_compaction_holds_the_next_one_back_for_some_turns() {
    // The summary and nitpicker's retry of it from a transcript: both fail. Still over the
    // threshold on the next turn, but no summary is asked for.
    let failed = json!({"error": "the model call failed"});
    assert_eq!(
        frames_after_a_failed_summary(vec![failed.clone(), failed]),
        ["agent", "compaction", "compaction", "agent", "agent"]
    );
}

#[test]
fn a_summary_nitpicker_refuses_is_a_failed_one_too() {
    // Answered, but never with a `<summary>`: nitpicker corrects it twice, then tries a
    // transcript the same way.
    let untagged = json!({"content": "no tag here", "toolCalls": [], "usage": {"inputTokens": 30, "outputTokens": 10}});
    let frames = frames_after_a_failed_summary(vec![untagged; 6]);
    assert_eq!(frames.iter().filter(|f| *f == "compaction").count(), 6);
    assert_eq!(frames.last().map(String::as_str), Some("agent"));
    assert_eq!(frames.len(), 9);
}

#[test]
fn host_error_fails_the_run_without_stdout() {
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("relay.sock");
    let relay = serve(
        UnixListener::bind(&socket).unwrap(),
        vec![json!({"error": "provider unavailable"})],
    );
    let mut personal = input(&socket, dir.path(), "abcdef0");
    let object = personal.as_object_mut().unwrap();
    object.remove("repo_root");
    let output = run_agent(&personal);
    let requests = relay.join().unwrap();

    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
    let mut tools = names(requests[0]["tools"].as_array().unwrap(), "name");
    tools.sort_unstable();
    assert_eq!(
        tools,
        [
            "curation_status",
            "finish_curation",
            "resolve_target",
            "skip_insights",
            "spawn_subagent",
            "submit_proposal",
        ]
    );
}

#[test]
fn invalid_input_exits_2_without_contacting_the_relay() {
    let mut value = input(Path::new("/nonexistent.sock"), Path::new("/"), "abcdef0");
    value["proposals"] = json!([]);
    let output = run_agent(&value);
    assert_eq!(output.status.code(), Some(2));
    assert!(output.stdout.is_empty());
}

#[test]
fn a_personal_scope_with_evidence_gets_file_tools_and_a_virtual_root() {
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("relay.sock");
    let evidence = dir.path().join("evidence");
    std::fs::create_dir(&evidence).unwrap();
    let relay = serve(
        UnixListener::bind(&socket).unwrap(),
        vec![json!({"error": "provider unavailable"})],
    );
    let mut personal = input(&socket, dir.path(), "abcdef0");
    let object = personal.as_object_mut().unwrap();
    object.remove("repo_root");
    object.insert("evidence_dir".into(), json!(evidence));
    let output = run_agent(&personal);
    let requests = relay.join().unwrap();

    assert_eq!(output.status.code(), Some(1));
    let mut tools = names(requests[0]["tools"].as_array().unwrap(), "name");
    tools.sort_unstable();
    assert_eq!(
        tools,
        [
            "curation_status",
            "finish_curation",
            "glob",
            "grep",
            "read_file",
            "resolve_target",
            "skip_insights",
            "spawn_subagent",
            "submit_proposal"
        ]
    );
    let first = requests[0]["messages"]
        .as_array()
        .unwrap()
        .iter()
        .find(|m| m["role"] == "user")
        .unwrap()["content"]
        .as_str()
        .unwrap();
    let brief: Value = first
        .split("```json\n")
        .nth(1)
        .and_then(|rest| rest.split("\n```").next())
        .map(|json| serde_json::from_str(json).unwrap())
        .unwrap();
    assert_eq!(brief["evidence_root"], "/evidence");
    assert_eq!(brief["repo_checkout"], false);
}

#[test]
fn a_relative_or_missing_evidence_dir_is_invalid_input() {
    let dir = tempfile::tempdir().unwrap();
    for evidence in [json!("evidence"), json!(dir.path().join("missing"))] {
        let mut value = input(Path::new("/nonexistent.sock"), Path::new("/"), "abcdef0");
        let object = value.as_object_mut().unwrap();
        object.remove("repo_root");
        object.insert("evidence_dir".into(), evidence.clone());
        let output = run_agent(&value);
        assert_eq!(output.status.code(), Some(2), "{evidence}");
        assert!(output.stdout.is_empty());
    }
}

fn text(content: &str) -> Value {
    json!({
        "content": content,
        "toolCalls": [],
        "usage": {"inputTokens": 20, "outputTokens": 5}
    })
}

#[test]
fn a_turn_of_text_alone_goes_on_with_every_tool() {
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("relay.sock");
    let skip = json!([{"insight_id": "i-1", "category": "not_actionable", "detail": "vague"}]);
    let relay = serve(
        UnixListener::bind(&socket).unwrap(),
        vec![
            text("One insight is left."),
            json!({
                "content": "",
                "toolCalls": [{"id": "call-1", "name": "skip_insights", "arguments": {"skipped": skip}}],
                "usage": {"inputTokens": 20, "outputTokens": 5}
            }),
            json!({
                "content": "",
                "toolCalls": [{"id": "call-2", "name": "finish_curation", "arguments": {}}],
                "usage": {"inputTokens": 20, "outputTokens": 5}
            }),
        ],
    );
    let mut personal = input(&socket, dir.path(), "abcdef0");
    personal.as_object_mut().unwrap().remove("repo_root");

    let output = run_agent(&personal);
    let requests = relay.join().unwrap();
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let printed: Value = serde_json::from_slice(&output.stdout).unwrap();
    assert_eq!(printed["skipped"], skip);
    let [first, asked_again, _] = requests.as_slice() else {
        panic!("expected 3 frames, got {requests:#?}");
    };
    assert_eq!(asked_again["tools"], first["tools"]);
    assert_eq!(asked_again["toolChoice"], first["toolChoice"]);
    let messages = asked_again["messages"].as_array().unwrap();
    assert_eq!(
        names(messages, "role"),
        ["system", "user", "assistant", "user"]
    );
    assert_eq!(messages[2]["content"], "One insight is left.");
}

#[test]
fn an_agent_that_only_answers_in_text_stops() {
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("relay.sock");
    let relay = serve(
        UnixListener::bind(&socket).unwrap(),
        vec![text("Done."), text("Done."), text("Done.")],
    );
    let mut personal = input(&socket, dir.path(), "abcdef0");
    personal.as_object_mut().unwrap().remove("repo_root");

    let output = run_agent(&personal);
    assert_eq!(relay.join().unwrap().len(), 3);
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
}

#[test]
fn three_no_progress_finish_refusals_stop_before_a_fourth_model_call() {
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("relay.sock");
    let finish = |id: &str| {
        json!({
            "content": "",
            "toolCalls": [{"id": id, "name": "finish_curation", "arguments": {"skipped": []}}],
            "usage": {"inputTokens": 20, "outputTokens": 5}
        })
    };
    // Only 3 replies: if the agent attempted a 4th model call, the relay would block/fail.
    let relay = serve(
        UnixListener::bind(&socket).unwrap(),
        vec![finish("call-1"), finish("call-2"), finish("call-3")],
    );
    let mut personal = input(&socket, dir.path(), "abcdef0");
    personal.as_object_mut().unwrap().remove("repo_root");

    let output = run_agent(&personal);
    let requests = relay.join().unwrap();
    assert_eq!(requests.len(), 3);
    assert_eq!(output.status.code(), Some(1));
    assert!(output.stdout.is_empty());
    let stderr = String::from_utf8_lossy(&output.stderr);
    assert!(stderr.contains("finish_curation"), "{stderr}");
}

/// Answers each connection with `answer` until the agent's process ends, and returns the requests
/// it saw.
fn serve_by(
    listener: UnixListener,
    ended: std::sync::Arc<std::sync::atomic::AtomicBool>,
    mut answer: impl FnMut(&Value) -> Value + Send + 'static,
) -> thread::JoinHandle<Vec<Value>> {
    listener.set_nonblocking(true).unwrap();
    thread::spawn(move || {
        let mut seen = Vec::new();
        while !ended.load(std::sync::atomic::Ordering::SeqCst) {
            let Ok((mut stream, _)) = listener.accept() else {
                thread::sleep(std::time::Duration::from_millis(5));
                continue;
            };
            stream.set_nonblocking(false).unwrap();
            let mut line = String::new();
            BufReader::new(&stream).read_line(&mut line).unwrap();
            let request: Value = serde_json::from_str(&line).unwrap();
            writeln!(stream, "{}", answer(&request)).unwrap();
            seen.push(request);
        }
        seen
    })
}

/// Four insights, one decided by each turn, each turn `turn_takes` long, with a limit of 2 s.
fn decide_slowly(turn_takes: std::time::Duration) -> std::process::Output {
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("relay.sock");
    let mut turn = 0;
    let ended = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let relay = serve_by(
        UnixListener::bind(&socket).unwrap(),
        std::sync::Arc::clone(&ended),
        move |_| {
            std::thread::sleep(turn_takes);
            turn += 1;
            let (name, arguments) = match turn {
                1..=4 => (
                    "skip_insights",
                    json!({"skipped": [{"insight_id": format!("i-{turn}"), "category": "not_actionable", "detail": "d"}]}),
                ),
                _ => ("finish_curation", json!({})),
            };
            json!({"content": "", "toolCalls": [{"id": format!("c{turn}"), "name": name, "arguments": arguments}], "usage": {"inputTokens": 1, "outputTokens": 1}})
        },
    );
    let mut config = input(
        &socket,
        dir.path(),
        "0123456789abcdef0123456789abcdef01234567",
    );
    for key in ["repo_root", "canonical_repo", "commit_sha"] {
        config[key] = Value::Null;
    }
    config["insights"] = json!([1, 2, 3, 4].map(|n| json!({"insight_id": format!("i-{n}")})));
    config["max_turns"] = json!(10);
    config["timeout_secs"] = json!(2);
    let output = run_agent(&config);
    ended.store(true, std::sync::atomic::Ordering::SeqCst);
    // The relay cannot answer an agent that stopped itself.
    let relayed = relay.join();
    if output.status.success() {
        relayed.unwrap();
    }
    output
}

#[test]
fn the_limit_is_on_the_time_without_a_decision_not_on_the_whole_scope() {
    let working = decide_slowly(std::time::Duration::from_millis(700));
    assert!(
        working.status.success(),
        "{}",
        String::from_utf8_lossy(&working.stderr)
    );
    let stuck = decide_slowly(std::time::Duration::from_secs(4));
    assert_eq!(stuck.status.code(), Some(3));
}

#[test]
fn subagents_of_one_turn_work_in_lanes_of_their_own_with_the_same_tools() {
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("relay.sock");
    let calls = |calls: &[(&str, &str, Value)]| {
        let calls: Vec<Value> = calls
            .iter()
            .map(|(id, name, arguments)| json!({"id": id, "name": name, "arguments": arguments}))
            .collect();
        json!({"content": "", "toolCalls": calls, "usage": {"inputTokens": 1, "outputTokens": 1}})
    };
    let skip = |id: &str| json!({"skipped": [{"insight_id": id, "category": "not_actionable", "detail": "d"}]});
    // The subagents reuse the main agent's call id: a provider may.
    let resolve = json!({"target": {"kind": "personal_rule"}, "citations": ["p1"]});
    let mut turns = std::collections::HashMap::<String, usize>::new();
    let answer = move |request: &Value| {
        if request.get("hostTool").is_some() {
            return json!({"result": {"status": "abstain", "reason": "r"}});
        }
        let lane = request["lane"].as_str().unwrap().to_owned();
        let turn = turns.entry(lane.clone()).or_default();
        *turn += 1;
        match (lane.as_str(), *turn) {
            ("main", 1) => calls(&[
                ("c1", "spawn_subagent", json!({"task": "insight i-1"})),
                ("c2", "spawn_subagent", json!({"task": "insight i-2"})),
            ]),
            ("main", _) => calls(&[("c1", "finish_curation", json!({}))]),
            (_, 1) => calls(&[("c1", "resolve_target", resolve.clone())]),
            ("main.1", 2) => calls(&[("c2", "skip_insights", skip("i-1"))]),
            ("main.2", 2) => calls(&[("c2", "skip_insights", skip("i-2"))]),
            _ => calls(&[("c3", "finish", json!({"result": "done"}))]),
        }
    };
    let ended = std::sync::Arc::new(std::sync::atomic::AtomicBool::new(false));
    let relay = serve_by(
        UnixListener::bind(&socket).unwrap(),
        std::sync::Arc::clone(&ended),
        answer,
    );
    let mut config = input(
        &socket,
        dir.path(),
        "0123456789abcdef0123456789abcdef01234567",
    );
    config["repo_root"] = Value::Null;
    config["canonical_repo"] = Value::Null;
    config["commit_sha"] = Value::Null;
    config["insights"] = json!([{"insight_id": "i-1"}, {"insight_id": "i-2"}]);
    let output = run_agent(&config);
    ended.store(true, std::sync::atomic::Ordering::SeqCst);
    let seen = relay.join().unwrap();
    assert!(
        output.status.success(),
        "{}",
        String::from_utf8_lossy(&output.stderr)
    );

    let printed: Value = serde_json::from_slice(&output.stdout).unwrap();
    let mut skipped = names(printed["skipped"].as_array().unwrap(), "insight_id");
    skipped.sort_unstable();
    assert_eq!(skipped, ["i-1", "i-2"]);

    let turn = |lane: &str| {
        let mut of = seen
            .iter()
            .filter(|r| r["lane"] == lane && r.get("tools").is_some());
        of.next().unwrap()
    };
    for (lane, task) in [("main.1", "insight i-1"), ("main.2", "insight i-2")] {
        let first = turn(lane);
        let has = |name: &str| names(first["tools"].as_array().unwrap(), "name").contains(&name);
        assert!(has("submit_proposal") && has("skip_insights") && has("finish"));
        let asked = first["messages"].as_array().unwrap().last().unwrap();
        assert!(asked["content"].as_str().unwrap().contains(task));
    }
    let mut lanes: Vec<&str> = seen
        .iter()
        .filter(|r| r.get("hostTool").is_some())
        .map(|r| r["lane"].as_str().unwrap())
        .collect();
    lanes.sort_unstable();
    assert_eq!(lanes, ["main.1", "main.2"]);
}

#[test]
fn a_replacement_that_says_what_it_adds_reaches_the_host() {
    let dir = tempfile::tempdir().unwrap();
    let socket = dir.path().join("relay.sock");
    let plain = json!({
        "insight_ids": ["i-1"], "change": "rule", "target": {"kind": "personal_rule"},
        "edits": [{"old": "", "new": "- a rule"}], "citations": ["p1"],
        "grounding": [], "rationale": "why"
    });
    let mut justified = plain.clone();
    justified["beyond_open"] = json!("names the command");
    let submit = |id: &str, arguments: &Value| {
        json!({
            "content": "",
            "toolCalls": [{"id": id, "name": "submit_proposal", "arguments": arguments}],
            "usage": {"inputTokens": 20, "outputTokens": 5}
        })
    };
    let relay = serve(
        UnixListener::bind(&socket).unwrap(),
        vec![
            submit("call-1", &plain),
            submit("call-2", &justified),
            json!({"result": {"status": "accepted", "proposal_ref": "new"}}),
            json!({
                "content": "",
                "toolCalls": [{"id": "call-3", "name": "finish_curation", "arguments": {}}],
                "usage": {"inputTokens": 20, "outputTokens": 5}
            }),
        ],
    );
    let mut personal = input(&socket, dir.path(), "abcdef0");
    personal.as_object_mut().unwrap().remove("repo_root");
    personal["pending_proposals"] = json!([{
        "proposal_id": "old", "insight_ids": ["i-1"], "change": "rule", "target": "CLAUDE.md",
        "rationale_excerpt": "", "text_excerpt": "- an older rule"
    }]);

    let output = run_agent(&personal);
    let requests = relay.join().unwrap();
    assert!(
        output.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&output.stderr)
    );
    let sent: Vec<&Value> = (requests.iter())
        .filter(|r| r.get("hostTool").is_some())
        .collect();
    let [sent] = sent.as_slice() else {
        panic!("expected one submission at the host, got {sent:#?}");
    };
    assert_eq!(sent["toolCallId"], "call-2");
    assert_eq!(sent["args"]["edits"], plain["edits"]);
    assert!(sent["args"].get("beyond_open").is_none());
}
