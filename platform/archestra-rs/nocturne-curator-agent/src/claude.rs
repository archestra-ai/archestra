//! The Curator run by Claude Code (`claude -p`) on the person's subscription: Claude Code runs
//! the turns itself, and calls the agent's own tools, served over MCP on loopback
//! ([`crate::mcp`]). The tools are the ones nitpicker gets, host tools included, so the sink
//! judges a proposal the same either way; only the turns are Claude Code's, its compaction too.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::sync::Arc;
use std::time::{Duration, Instant};

use serde::Deserialize;
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use crate::ipc::{CuratorInput, CuratorOutput};
use crate::mcp::{MCP_PATH, McpTools, router};
use crate::relay::{StopReason, lock};
use crate::tools::FINISH_TOOL;
use crate::{CuratorError, Prepared, prepare};

/// The name the tools go by in Claude Code: `mcp__curator__<tool>`.
const SERVER_NAME: &str = "curator";
/// Claude Code's own tool that spawns a subagent, and the one kind of it the run defines.
const SUBAGENT_TOOL: &str = "Agent";
const SUBAGENT_NAME: &str = "curator-worker";
/// How long Claude Code may go on after `finish_curation` was taken (a last word, its result
/// line) before it is stopped: the outcome is final already.
const AFTER_FINISH: Duration = Duration::from_secs(120);

/// Sees each tool call of the run and its result as they happen, and the run's usage at its end:
/// for the run's trajectory and its token counts, which no relayed turn carries here.
pub trait CallObserver: Send + Sync {
    /// A call, before it runs. `id` is the one a host tool's answer is kept under.
    fn call(&self, id: &str, name: &str, arguments: &Value);
    /// The call's result, as the model reads it.
    fn result(&self, id: &str, name: &str, content: &str, is_error: bool);
    /// Claude Code ended: what it said it used and its last word, none when it said nothing,
    /// such as when it failed or was stopped.
    fn finished(&self, report: Option<&AgentReport>);
}

/// How a run of Claude Code ended, as its result line says.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct AgentReport {
    /// Its last answer, after its last tool call.
    pub last_word: String,
    /// Every prompt token, cache reads and writes included.
    pub input_tokens: u64,
    pub output_tokens: u64,
    pub cached_input_tokens: u64,
    pub cache_write_tokens: u64,
    /// Its model turns.
    pub turns: u64,
    pub duration_ms: u64,
}

/// The program that runs the turns, and where.
pub struct ClaudeAgent {
    /// The `claude` executable.
    pub program: PathBuf,
    /// A folder of the app's own: each run makes an empty folder in it to run in, so no
    /// project's `CLAUDE.md` or settings reach the agent.
    pub workdir: PathBuf,
    pub observer: Option<Arc<dyn CallObserver>>,
}

/// Runs one scope's curation with Claude Code. `input.model` is a Claude Code model name, such as
/// `opus`; `input.max_turns` caps its turns and `input.timeout_secs` the whole run.
pub async fn run_with_claude(
    input: CuratorInput,
    agent: ClaudeAgent,
) -> Result<CuratorOutput, CuratorError> {
    let Prepared {
        link,
        result,
        tools,
        message,
        subagent_prompt,
        work_dir,
    } = prepare(&input)?;
    let token = random_hex().map_err(CuratorError::InvalidInput)?;
    let server = Arc::new(McpTools::new(
        tools,
        work_dir,
        Arc::clone(&link),
        &token,
        agent.observer.clone(),
    ));
    let finished = Arc::clone(&server.finished);
    let listener = tokio::net::TcpListener::bind(("127.0.0.1", 0))
        .await
        .map_err(|e| CuratorError::Agent(eyre::eyre!("cannot open the tools' port: {e}")))?;
    let address = listener
        .local_addr()
        .map_err(|e| CuratorError::Agent(eyre::eyre!("cannot read the tools' port: {e}")))?;
    let serving = AbortOnDrop(tokio::spawn(async move {
        let _ = axum::serve(listener, router(server)).await;
    }));

    let dir = RunDir::new(&agent.workdir, &token[..12]).map_err(|e| {
        CuratorError::Agent(eyre::eyre!(
            "cannot make the agent's folder in {}: {e}",
            agent.workdir.display()
        ))
    })?;
    let config = json!({
        "mcpServers": {
            SERVER_NAME: {
                "type": "http",
                "url": format!("http://{address}{MCP_PATH}"),
                "headers": {"Authorization": format!("Bearer {token}")},
            }
        }
    });
    let config_file = dir.write("mcp.json", &config.to_string())?;
    let prompt_file = dir.write(
        "system-prompt.md",
        &format!(
            "{} The work is done only once `mcp__{SERVER_NAME}__{FINISH_TOOL}` accepts your list; until then, keep calling tools.",
            with_tool_names(&input.system_prompt)
        ),
    )?;
    let agents = json!({
        SUBAGENT_NAME: {
            "description": "Works on a part of the curation, with all of its tools and rules.",
            "prompt": with_tool_names(&subagent_prompt),
        }
    });
    let agents_file = dir.write("agents.json", &agents.to_string())?;
    let mut command = Command::new(&agent.program);
    command.args(arguments(
        &input.model,
        &config_file,
        &prompt_file,
        &agents_file,
        input.max_turns.get(),
    ));

    let started = Instant::now();
    let limit = Duration::from_secs(input.timeout_secs.get());
    let ended = run(command, dir.path(), &message, limit, &finished).await;
    drop(serving);
    if let Some(stop) = link.stop_reason() {
        return Err(match stop {
            StopReason::Host(fatal) => CuratorError::Host(fatal),
            StopReason::FinishLoop(detail) => CuratorError::FinishLoop(detail),
        });
    }
    let report = match &ended {
        Ended::Exited(output) => parse_result(&output.stdout),
        _ => None,
    };
    if let Some(observer) = &agent.observer {
        let elapsed = u64::try_from(started.elapsed().as_millis()).unwrap_or(u64::MAX);
        observer.finished(report.as_ref().map(|r| r.summary(elapsed)).as_ref());
    }
    // An accepted finish is the outcome, however Claude Code ended after it.
    if let Some(output) = lock(&result).take() {
        return Ok(output);
    }
    match ended {
        Ended::TimedOut => Err(CuratorError::TimedOut(input.timeout_secs.get())),
        Ended::Failed(e) => Err(CuratorError::Agent(eyre::eyre!(e))),
        Ended::Exited(output) => match report {
            Some(report) if report.is_error => Err(CuratorError::Agent(eyre::eyre!(
                "Claude Code stopped ({}): {}",
                report.subtype.as_deref().unwrap_or("error"),
                report.result.as_deref().unwrap_or("no reason given")
            ))),
            Some(_) => Err(CuratorError::NoResult),
            None if !output.success => Err(CuratorError::Agent(eyre::eyre!(
                "Claude Code failed: {}",
                tail(&output.stderr)
            ))),
            None => Err(CuratorError::NoResult),
        },
    }
}

/// A prompt, and how the tools it names are named in Claude Code.
fn with_tool_names(prompt: &str) -> String {
    format!(
        "{prompt}\n\nThe tools these instructions name are yours as `mcp__{SERVER_NAME}__<name>`: \
         `resolve_target` is `mcp__{SERVER_NAME}__resolve_target`. `spawn_subagent` is \
         `{SUBAGENT_TOOL}` with the subagent type `{SUBAGENT_NAME}`."
    )
}

/// Claude Code's arguments: print mode with only the curator's tools, allowed without a prompt,
/// none of the person's settings, and no session saved, so a run never mines its own calls.
pub fn arguments(
    model: &str,
    mcp_config: &Path,
    system_prompt: &Path,
    agents: &Path,
    max_turns: usize,
) -> Vec<String> {
    let path = |p: &Path| p.display().to_string();
    vec![
        "-p".into(),
        "--output-format".into(),
        "json".into(),
        "--model".into(),
        model.into(),
        "--mcp-config".into(),
        path(mcp_config),
        "--strict-mcp-config".into(),
        // Its subagents are the one built-in tool: no shell, no file edits, no web.
        "--tools".into(),
        SUBAGENT_TOOL.into(),
        "--agents".into(),
        path(agents),
        "--allowedTools".into(),
        format!("mcp__{SERVER_NAME},{SUBAGENT_TOOL}"),
        // Whatever is not allowed above is refused, never asked about.
        "--permission-mode".into(),
        "dontAsk".into(),
        "--no-session-persistence".into(),
        "--setting-sources".into(),
        String::new(),
        "--disable-slash-commands".into(),
        "--system-prompt-file".into(),
        path(system_prompt),
        "--max-turns".into(),
        max_turns.to_string(),
    ]
}

struct Output {
    stdout: String,
    stderr: String,
    success: bool,
}

enum Ended {
    Exited(Output),
    TimedOut,
    Failed(String),
}

/// Runs Claude Code to its end, its whole time limit at most, and at most [`AFTER_FINISH`] past
/// an accepted finish.
async fn run(
    mut command: Command,
    dir: &Path,
    prompt: &str,
    limit: Duration,
    finished: &tokio::sync::Notify,
) -> Ended {
    command
        .current_dir(dir)
        .env_remove("ANTHROPIC_API_KEY")
        .env_remove("ANTHROPIC_AUTH_TOKEN")
        .env_remove("OPENAI_API_KEY")
        // Set inside a Claude Code session: this run is not part of that session.
        .env_remove("CLAUDECODE")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        // A stopped run drops this future, and Claude Code with it.
        .kill_on_drop(true);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(e) => return Ended::Failed(format!("cannot start Claude Code: {e}")),
    };
    if let Some(mut stdin) = child.stdin.take()
        && let Err(e) = stdin.write_all(prompt.as_bytes()).await
    {
        return Ended::Failed(format!("cannot send Claude Code its brief: {e}"));
    }
    let deadline = tokio::time::Instant::now() + limit;
    let waiting = child.wait_with_output();
    tokio::pin!(waiting);
    let exited = tokio::select! {
        exited = &mut waiting => Some(exited),
        () = tokio::time::sleep_until(deadline) => None,
        () = finished.notified() => {
            let grace = (tokio::time::Instant::now() + AFTER_FINISH).min(deadline);
            tokio::time::timeout_at(grace, &mut waiting).await.ok()
        }
    };
    match exited {
        None => Ended::TimedOut,
        Some(Err(e)) => Ended::Failed(format!("Claude Code failed: {e}")),
        Some(Ok(output)) => Ended::Exited(Output {
            stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
            stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
            success: output.status.success(),
        }),
    }
}

/// Claude Code's result line (`--output-format json`).
#[derive(Deserialize, Debug)]
struct Report {
    #[serde(default)]
    is_error: bool,
    #[serde(default)]
    subtype: Option<String>,
    #[serde(default)]
    result: Option<String>,
    #[serde(default)]
    num_turns: u64,
    #[serde(default)]
    duration_ms: u64,
    #[serde(default)]
    usage: ReportUsage,
}

#[derive(Deserialize, Debug, Default)]
struct ReportUsage {
    #[serde(default)]
    input_tokens: u64,
    #[serde(default)]
    output_tokens: u64,
    #[serde(default)]
    cache_creation_input_tokens: u64,
    #[serde(default)]
    cache_read_input_tokens: u64,
}

impl Report {
    fn summary(&self, elapsed_ms: u64) -> AgentReport {
        let u = &self.usage;
        AgentReport {
            last_word: self.result.clone().unwrap_or_default(),
            input_tokens: u.input_tokens
                + u.cache_creation_input_tokens
                + u.cache_read_input_tokens,
            output_tokens: u.output_tokens,
            cached_input_tokens: u.cache_read_input_tokens,
            cache_write_tokens: u.cache_creation_input_tokens,
            turns: self.num_turns,
            duration_ms: match self.duration_ms {
                0 => elapsed_ms,
                ms => ms,
            },
        }
    }
}

/// The last line of stdout that is a result: Claude Code may print other lines first.
fn parse_result(stdout: &str) -> Option<Report> {
    stdout.lines().rev().find_map(|line| {
        let value: Value = serde_json::from_str(line.trim()).ok()?;
        (value.get("type").and_then(Value::as_str) == Some("result"))
            .then(|| serde_json::from_value(value).ok())
            .flatten()
    })
}

fn tail(text: &str) -> String {
    let text = text.trim();
    let mut start = text.len().saturating_sub(600);
    while !text.is_char_boundary(start) {
        start += 1;
    }
    text[start..].to_owned()
}

fn random_hex() -> Result<String, String> {
    let mut bytes = [0u8; 24];
    getrandom::fill(&mut bytes).map_err(|e| format!("no randomness for the tools' token: {e}"))?;
    Ok(bytes.iter().map(|b| format!("{b:02x}")).collect())
}

/// The run's own empty folder, removed at its end: Claude Code runs in it, and its MCP config
/// (which holds the token) and system prompt are written there, readable by the person only.
struct RunDir(PathBuf);

impl RunDir {
    fn new(parent: &Path, name: &str) -> std::io::Result<Self> {
        let dir = parent.join(format!("curator-{name}"));
        std::fs::create_dir_all(&dir)?;
        Ok(Self(dir))
    }

    fn path(&self) -> &Path {
        &self.0
    }

    fn write(&self, name: &str, text: &str) -> Result<PathBuf, CuratorError> {
        let path = self.0.join(name);
        let written = {
            let mut options = std::fs::OpenOptions::new();
            options.write(true).create(true).truncate(true);
            #[cfg(unix)]
            std::os::unix::fs::OpenOptionsExt::mode(&mut options, 0o600);
            options
                .open(&path)
                .and_then(|mut f| std::io::Write::write_all(&mut f, text.as_bytes()))
        };
        written.map_err(|e| {
            CuratorError::Agent(eyre::eyre!("cannot write {}: {e}", path.display()))
        })?;
        Ok(path)
    }
}

impl Drop for RunDir {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

struct AbortOnDrop(tokio::task::JoinHandle<()>);

impl Drop for AbortOnDrop {
    fn drop(&mut self) {
        self.0.abort();
    }
}

#[cfg(test)]
mod tests {
    use std::sync::Mutex;

    use super::*;
    use crate::ipc::InsightId;

    #[derive(Default)]
    struct Recorded {
        calls: Mutex<Vec<String>>,
        results: Mutex<Vec<(String, bool)>>,
        report: Mutex<Option<Option<AgentReport>>>,
    }

    impl CallObserver for Recorded {
        fn call(&self, _id: &str, name: &str, _arguments: &Value) {
            self.calls.lock().unwrap().push(name.to_owned());
        }

        fn result(&self, _id: &str, name: &str, _content: &str, is_error: bool) {
            self.results
                .lock()
                .unwrap()
                .push((name.to_owned(), is_error));
        }

        fn finished(&self, report: Option<&AgentReport>) {
            *self.report.lock().unwrap() = Some(report.cloned());
        }
    }

    fn input() -> CuratorInput {
        serde_json::from_value(json!({
            "socket_path": "/run/relay.sock",
            "token": "t",
            "canonical_repo": null,
            "commit_sha": null,
            "corpus_stats": {},
            "insights": [{"insight_id": "i-1", "title": "flaky test", "pieces": ["p1"]}],
            "budgets": {},
            "rejected_feedback": [],
            "dismissed_insight_keys": [],
            "merged_proposals": [],
            "system_prompt": "curate",
            "model": "opus",
            "max_turns": 5,
            "timeout_secs": 60,
        }))
        .unwrap()
    }

    /// A stand-in for `claude`: a shell script that reads its MCP config, runs `body` with
    /// `call '<json-rpc>'` at hand, and prints `result` as its result line.
    fn fake_claude(dir: &Path, body: &str, result: &str) -> PathBuf {
        let script = format!(
            r#"#!/bin/sh
while [ $# -gt 0 ]; do
  case "$1" in --mcp-config) cfg="$2"; shift;; esac
  shift
done
cat > /dev/null
url=$(grep -o '"url":"[^"]*"' "$cfg" | cut -d'"' -f4)
auth=$(grep -o '"Authorization":"[^"]*"' "$cfg" | cut -d'"' -f4)
call() {{ curl -s -X POST "$url" -H "Authorization: $auth" -H 'content-type: application/json' -d "$1"; echo; }}
{body}
echo '{result}'
"#
        );
        let path = dir.join("claude");
        std::fs::write(&path, script).unwrap();
        #[cfg(unix)]
        std::fs::set_permissions(&path, std::os::unix::fs::PermissionsExt::from_mode(0o755))
            .unwrap();
        path
    }

    fn agent(dir: &Path, program: PathBuf, observer: &Arc<Recorded>) -> ClaudeAgent {
        ClaudeAgent {
            program,
            workdir: dir.join("work"),
            observer: Some(Arc::clone(observer) as Arc<dyn CallObserver>),
        }
    }

    const FINISH_EMPTY: &str = r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"finish_curation","arguments":{"skipped":[]}}}"#;
    const FINISH_ALL: &str = r#"{"jsonrpc":"2.0","id":2,"method":"tools/call","params":{"name":"finish_curation","arguments":{"skipped":[{"insight_id":"i-1","category":"not_actionable","detail":"no fix"}]}}}"#;
    const RESULT: &str = r#"{"type":"result","subtype":"success","is_error":false,"num_turns":3,"duration_ms":1200,"result":"Done.","usage":{"input_tokens":5,"cache_read_input_tokens":100,"cache_creation_input_tokens":20,"output_tokens":7}}"#;

    #[tokio::test]
    async fn the_outcome_is_the_finish_the_tools_accepted() {
        let tmp = tempfile::tempdir().unwrap();
        let seen = tmp.path().join("seen.txt");
        let body = format!(
            "call '{FINISH_EMPTY}' >> {seen}\ncall '{FINISH_ALL}' >> {seen}",
            seen = seen.display()
        );
        let program = fake_claude(tmp.path(), &body, RESULT);
        let observer = Arc::new(Recorded::default());
        let output = run_with_claude(input(), agent(tmp.path(), program, &observer))
            .await
            .unwrap();
        assert_eq!(output.skipped.len(), 1);
        assert_eq!(output.skipped[0].insight_id, InsightId("i-1".into()));
        // The first finish left i-1 out, and was refused with why, for the model to fix.
        let seen = std::fs::read_to_string(seen).unwrap();
        let first: Value = serde_json::from_str(seen.lines().next().unwrap()).unwrap();
        assert_eq!(first["result"]["isError"], true, "{seen}");
        assert!(seen.contains("1 remaining"), "{seen}");
        assert_eq!(
            *observer.results.lock().unwrap(),
            [
                (FINISH_TOOL.to_owned(), true),
                (FINISH_TOOL.to_owned(), false)
            ]
        );
        let report = observer.report.lock().unwrap().clone().flatten().unwrap();
        assert_eq!(report.last_word, "Done.");
        assert_eq!(report.input_tokens, 125);
        assert_eq!(report.cached_input_tokens, 100);
        assert_eq!(report.cache_write_tokens, 20);
        assert_eq!(report.turns, 3);
        // The run's folder, with the token in its MCP config, is gone.
        assert_eq!(
            std::fs::read_dir(tmp.path().join("work")).unwrap().count(),
            0
        );
    }

    #[tokio::test]
    async fn ending_without_a_finish_is_no_result() {
        let tmp = tempfile::tempdir().unwrap();
        let program = fake_claude(tmp.path(), ":", RESULT);
        let observer = Arc::new(Recorded::default());
        let error = run_with_claude(input(), agent(tmp.path(), program, &observer))
            .await
            .unwrap_err();
        assert!(matches!(error, CuratorError::NoResult), "{error}");
    }

    #[tokio::test]
    async fn an_error_result_says_why_claude_stopped() {
        let tmp = tempfile::tempdir().unwrap();
        let result =
            r#"{"type":"result","subtype":"error_max_turns","is_error":true,"num_turns":5}"#;
        let program = fake_claude(tmp.path(), ":", result);
        let observer = Arc::new(Recorded::default());
        let error = run_with_claude(input(), agent(tmp.path(), program, &observer))
            .await
            .unwrap_err();
        assert!(error.to_string().contains("error_max_turns"), "{error}");
    }

    #[tokio::test]
    async fn a_host_tool_reaches_the_host_under_the_id_of_its_call() {
        use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
        let tmp = tempfile::tempdir().unwrap();
        let socket = tmp.path().join("relay.sock");
        let listener = tokio::net::UnixListener::bind(&socket).unwrap();
        // The host: takes one frame, and refuses it.
        let host = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let (read, mut write) = stream.into_split();
            let mut line = String::new();
            BufReader::new(read).read_line(&mut line).await.unwrap();
            write
                .write_all(b"{\"error\":\"no such target\"}\n")
                .await
                .unwrap();
            serde_json::from_str::<Value>(&line).unwrap()
        });
        let resolve = r#"{"jsonrpc":"2.0","id":1,"method":"tools/call","params":{"name":"resolve_target","arguments":{"target":{"kind":"personal_rule"},"citations":["p1"]}}}"#;
        let program = fake_claude(tmp.path(), &format!("call '{resolve}'"), RESULT);
        let mut input = input();
        input.socket_path = socket;
        let observer = Arc::new(Recorded::default());
        let error = run_with_claude(input, agent(tmp.path(), program, &observer))
            .await
            .unwrap_err();
        let frame = host.await.unwrap();
        assert_eq!(frame["hostTool"], "resolve_target", "{frame}");
        assert_eq!(frame["toolCallId"], "mcp_1", "{frame}");
        assert_eq!(frame["token"], "t", "{frame}");
        // A host that fails ends the run, as it does under nitpicker.
        assert!(matches!(error, CuratorError::Host(_)), "{error}");
    }

    /// Real Claude Code on the subscription it is logged in with: `NOCTURNE_CLAUDE` names the
    /// program. `cargo test -p nocturne-curator-agent --features claude -- --ignored real_claude`
    #[tokio::test]
    #[ignore = "runs the real claude, on a subscription"]
    async fn real_claude_calls_the_tools_and_finishes() {
        let program = PathBuf::from(std::env::var("NOCTURNE_CLAUDE").unwrap());
        let tmp = tempfile::tempdir().unwrap();
        let mut input = input();
        input.model = "haiku".into();
        input.system_prompt = "You close curations. Skip every insight of the input as \
             not_actionable with a one-line detail, through finish_curation."
            .into();
        let observer = Arc::new(Recorded::default());
        let output = run_with_claude(input, agent(tmp.path(), program, &observer))
            .await
            .unwrap();
        assert_eq!(output.skipped[0].insight_id, InsightId("i-1".into()));
        assert!(
            observer
                .calls
                .lock()
                .unwrap()
                .contains(&FINISH_TOOL.to_owned())
        );
        let report = observer.report.lock().unwrap().clone().flatten().unwrap();
        assert!(report.output_tokens > 0, "{report:?}");
    }

    #[test]
    fn claude_gets_only_the_curator_tools_and_none_of_the_persons_settings() {
        let args = arguments(
            "opus",
            Path::new("/m.json"),
            Path::new("/p.md"),
            Path::new("/a.json"),
            200,
        );
        let after = |flag: &str| {
            let i = args.iter().position(|a| a == flag).unwrap();
            args[i + 1].as_str()
        };
        assert_eq!(after("--model"), "opus");
        assert_eq!(after("--tools"), "Agent");
        assert_eq!(after("--agents"), "/a.json");
        assert_eq!(after("--allowedTools"), "mcp__curator,Agent");
        assert_eq!(after("--permission-mode"), "dontAsk");
        assert_eq!(after("--setting-sources"), "");
        assert_eq!(after("--max-turns"), "200");
        for flag in [
            "-p",
            "--strict-mcp-config",
            "--no-session-persistence",
            "--disable-slash-commands",
        ] {
            assert!(args.iter().any(|a| a == flag), "{flag}");
        }
    }
}
