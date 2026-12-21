//! Model calls through the person's own subscription: the `claude` (Claude Code) or `codex`
//! program on this computer answers each call, signed in as the person, so a run needs no key.
//!
//! Each call is one run of the program with no tool of its own and no saved session: a saved
//! session would land in `~/.claude/projects`, where the next run would mine it. The program's
//! own tool calling runs the tools itself, so a call with tools (a Curator turn) cannot use it:
//! the conversation and the tools go into the prompt instead, and a JSON schema makes the answer
//! name the calls, which the agent then runs as it runs any model's.

use std::path::{Path, PathBuf};
use std::process::Stdio;
use std::time::Duration;

use nocturne_curator_agent::ipc::{
    JsonObject, WireMessage, WireTool, WireToolCall, WireToolChoice,
};
use serde::{Deserialize, Serialize};
use serde_json::{Value, json};
use tokio::io::AsyncWriteExt;
use tokio::process::Command;

use crate::llm::{ChatReply, ChatRequest, ListedModel, LlmError, Usage};

/// A call ends here: a hung program would otherwise hold its stage forever.
const CALL_TIMEOUT: Duration = Duration::from_secs(900);

/// The model id that leaves the choice to the program: no `--model`/`-m`.
pub const PROGRAM_DEFAULT: &str = "default";

/// The program a subscription is reached through.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum Cli {
    Claude,
    Codex,
}

impl Cli {
    pub fn program_name(self) -> &'static str {
        match self {
            Self::Claude => "claude",
            Self::Codex => "codex",
        }
    }

    /// The models a step can run on: the program's own aliases.
    pub fn models(self) -> Vec<ListedModel> {
        let listed = |id: &str, name: &str| ListedModel {
            id: id.to_owned(),
            name: name.to_owned(),
        };
        match self {
            Self::Claude => vec![
                listed("sonnet", "Claude Sonnet"),
                listed("opus", "Claude Opus"),
                listed("haiku", "Claude Haiku"),
            ],
            Self::Codex => vec![listed(PROGRAM_DEFAULT, "Codex's default model")],
        }
    }

    /// The Miner's, Grouper's and Curator's models when Settings name none.
    pub fn default_models(self) -> [&'static str; 3] {
        match self {
            // The Curator is an agent of many turns: the strongest model keeps at it. A
            // subscription bills no call, so it costs only its limits.
            Self::Claude => ["sonnet", "sonnet", "opus"],
            Self::Codex => [PROGRAM_DEFAULT; 3],
        }
    }
}

/// A subscription's program, found on this computer.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Program {
    pub cli: Cli,
    pub path: PathBuf,
}

impl Program {
    /// `claude`, else `codex`: on `PATH`, or where their installers put them under `home` (an
    /// app opened from the Dock gets a short `PATH`).
    pub fn find(home: &Path) -> Option<Self> {
        let mut dirs: Vec<PathBuf> = std::env::var_os("PATH")
            .map(|path| std::env::split_paths(&path).collect())
            .unwrap_or_default();
        dirs.extend([
            home.join(".local/bin"),
            home.join(".claude/local"),
            home.join(".npm-global/bin"),
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
        ]);
        [Cli::Claude, Cli::Codex].into_iter().find_map(|cli| {
            dirs.iter()
                .map(|dir| dir.join(cli.program_name()))
                .find(|path| executable(path))
                .map(|path| Self { cli, path })
        })
    }
}

#[cfg(unix)]
fn executable(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;
    path.metadata()
        .is_ok_and(|m| m.is_file() && m.permissions().mode() & 0o111 != 0)
}

#[cfg(not(unix))]
fn executable(path: &Path) -> bool {
    path.is_file()
}

/// The model of a run on a subscription.
pub struct Subscription {
    program: Program,
    /// An empty folder the program runs in: no project's `CLAUDE.md` or rules reach a call.
    workdir: PathBuf,
}

impl Subscription {
    pub fn new(program: Program, workdir: PathBuf) -> Self {
        Self { program, workdir }
    }

    pub async fn chat(&self, request: ChatRequest) -> Result<ChatReply, LlmError> {
        let prompt = Prompt::of(request)?;
        std::fs::create_dir_all(&self.workdir)
            .map_err(|e| LlmError::Transport(format!("cannot make the program's folder: {e}")))?;
        match self.program.cli {
            Cli::Claude => self.claude(prompt).await,
            Cli::Codex => self.codex(prompt).await,
        }
    }

    async fn claude(&self, prompt: Prompt) -> Result<ChatReply, LlmError> {
        let system = tempfile::NamedTempFile::new_in(&self.workdir)
            .and_then(|mut f| {
                std::io::Write::write_all(&mut f, prompt.system.as_bytes()).map(|()| f)
            })
            .map_err(|e| LlmError::Transport(format!("cannot write the system prompt: {e}")))?;
        let mut command = Command::new(&self.program.path);
        command
            .args(["-p", "--output-format", "json", "--tools", ""])
            .args(["--strict-mcp-config", "--no-session-persistence"])
            .args(["--setting-sources", "", "--disable-slash-commands"])
            .arg("--system-prompt-file")
            .arg(system.path());
        if prompt.model != PROGRAM_DEFAULT {
            command.args(["--model", &prompt.model]);
        }
        if let Some(schema) = &prompt.schema {
            command.arg("--json-schema").arg(schema.to_string());
        }
        let output = run(command, &self.workdir, &prompt.user).await?;
        claude_reply(&output, prompt.schema.is_some())
    }

    async fn codex(&self, prompt: Prompt) -> Result<ChatReply, LlmError> {
        let dir = tempfile::tempdir_in(&self.workdir)
            .map_err(|e| LlmError::Transport(format!("cannot make the call's folder: {e}")))?;
        let answer = dir.path().join("answer.txt");
        let mut command = Command::new(&self.program.path);
        command
            .args(["exec", "--ephemeral", "--skip-git-repo-check", "--json"])
            .args([
                "--sandbox",
                "read-only",
                "--ignore-user-config",
                "--ignore-rules",
            ])
            .arg("-C")
            .arg(dir.path())
            .arg("-o")
            .arg(&answer);
        if prompt.model != PROGRAM_DEFAULT {
            command.args(["-m", &prompt.model]);
        }
        if let Some(schema) = &prompt.schema {
            let file = dir.path().join("schema.json");
            std::fs::write(&file, schema.to_string())
                .map_err(|e| LlmError::Transport(format!("cannot write the schema: {e}")))?;
            command.arg("--output-schema").arg(file);
        }
        command.arg("-");
        // Codex has no system prompt of its own to replace: the instructions lead the prompt.
        let text = format!(
            "{CODEX_PREFACE}\n\n<instructions>\n{}\n</instructions>\n\n{}",
            prompt.system, prompt.user
        );
        let output = run(command, dir.path(), &text).await?;
        let content = std::fs::read_to_string(&answer).unwrap_or_default();
        codex_reply(&output, content, prompt.schema.is_some())
    }
}

/// The program is an agent; here it only answers.
const CODEX_PREFACE: &str = "Answer from the text below alone: run no command and read no file. \
Follow the instructions, then reply as they ask.";

/// One call's prompt, as a program takes it.
struct Prompt {
    model: String,
    system: String,
    user: String,
    /// The turn schema of a call with tools; none for a plain answer.
    schema: Option<Value>,
}

impl Prompt {
    fn of(request: ChatRequest) -> Result<Self, LlmError> {
        let mut messages = request.messages.into_iter().peekable();
        let system = match messages.next_if(|m| matches!(m, WireMessage::System { .. })) {
            Some(WireMessage::System { content }) => content,
            _ => String::new(),
        };
        let rest: Vec<WireMessage> = messages.collect();
        if rest.is_empty() {
            return Err(LlmError::Unsupported(
                "a conversation without a message".into(),
            ));
        }
        let user = match (&rest[..], request.tools.is_empty()) {
            ([WireMessage::User { content }], true) => content.clone(),
            _ => render(&rest, &request.tools, request.tool_choice.as_ref()),
        };
        let names: Vec<&str> = request.tools.iter().map(|t| t.name.as_str()).collect();
        Ok(Self {
            model: request.model,
            system,
            user,
            schema: (!names.is_empty()).then(|| turn_schema(&names)),
        })
    }
}

/// The conversation and the tools as one prompt: the answer is the next assistant turn.
fn render(messages: &[WireMessage], tools: &[WireTool], choice: Option<&WireToolChoice>) -> String {
    let mut out = String::new();
    if !tools.is_empty() {
        out.push_str(TOOLS_PREFACE);
        for tool in tools {
            out.push_str(&format!(
                "\n<tool name=\"{}\">\n{}\nArguments (JSON Schema): {}\n</tool>\n",
                tool.name, tool.description, tool.parameters
            ));
        }
        out.push_str(match choice {
            Some(WireToolChoice::Required) => "\nThis turn must name at least one call.\n",
            Some(WireToolChoice::None) => "\nThis turn names no call.\n",
            Some(WireToolChoice::Tools { .. }) => "\nThis turn names only the tools listed.\n",
            Some(WireToolChoice::Auto) | None => "",
        });
        out.push('\n');
    }
    out.push_str("The conversation so far, oldest first. Answer with the next assistant turn.\n");
    for message in messages {
        match message {
            WireMessage::System { content } => {
                out.push_str(&format!("\n<note>\n{content}\n</note>\n"));
            }
            WireMessage::User { content } => {
                out.push_str(&format!("\n<user>\n{content}\n</user>\n"));
            }
            WireMessage::Assistant {
                content,
                tool_calls,
            } => {
                out.push_str(&format!("\n<assistant>\n{content}\n"));
                for call in tool_calls {
                    out.push_str(&format!(
                        "<call id=\"{}\" name=\"{}\">{}</call>\n",
                        call.id,
                        call.name,
                        Value::Object(call.arguments.clone())
                    ));
                }
                out.push_str("</assistant>\n");
            }
            WireMessage::Tool {
                tool_call_id,
                name,
                content,
                is_error,
            } => {
                out.push_str(&format!(
                    "\n<result id=\"{tool_call_id}\" name=\"{name}\" error=\"{is_error}\">\n{content}\n</result>\n"
                ));
            }
        }
    }
    out
}

/// Says how to call a tool in this format, and that the work goes on until it is done: a model
/// told it "cannot call" tools, or that a turn without calls "ends the conversation", stopped
/// early and called its tools gone.
const TOOLS_PREFACE: &str = "You have the tools below, and you call them in this conversation: list \
each call of this turn in `tool_calls`, its arguments one JSON object written as a string. Every \
call runs, and its result is in the next turn, as a <result> with the call's id. A result that is \
an error or a refusal says why: fix the call and call again. The tools stay available every turn. \
Keep calling them until your instructions say the work is done, and end that way they say. A turn \
with no call is your final answer: send one only when nothing is left to do. Put what you say in \
`content`.\n";

/// The answer of a turn with tools. Strict for Codex: every field required, nothing else; the
/// arguments are a string because a strict schema has no free-form object.
fn turn_schema(names: &[&str]) -> Value {
    json!({
        "type": "object",
        "additionalProperties": false,
        "required": ["content", "tool_calls"],
        "properties": {
            "content": { "type": "string" },
            "tool_calls": {
                "type": "array",
                "items": {
                    "type": "object",
                    "additionalProperties": false,
                    "required": ["name", "arguments"],
                    "properties": {
                        "name": { "type": "string", "enum": names },
                        "arguments": {
                            "type": "string",
                            "description": "The call's arguments: one JSON object, as text."
                        }
                    }
                }
            }
        }
    })
}

#[derive(Deserialize)]
struct Turn {
    #[serde(default)]
    content: String,
    #[serde(default)]
    tool_calls: Vec<TurnCall>,
}

#[derive(Deserialize)]
struct TurnCall {
    name: String,
    /// A string by the schema; an object when a model wrote one anyway.
    arguments: Value,
}

impl Turn {
    /// An answer that names calls; plain text when it is not a turn at all.
    fn read(answer: Option<Value>, text: &str) -> Self {
        let parsed = answer
            .or_else(|| serde_json::from_str(text.trim()).ok())
            .and_then(|v| serde_json::from_value::<Turn>(v).ok());
        parsed.unwrap_or_else(|| Turn {
            content: text.to_owned(),
            tool_calls: Vec::new(),
        })
    }

    fn calls(self) -> (String, Vec<WireToolCall>) {
        let calls = self
            .tool_calls
            .into_iter()
            .map(|call| WireToolCall {
                id: format!("call_{}", uuid::Uuid::new_v4().simple()),
                name: call.name,
                arguments: arguments(call.arguments),
            })
            .collect();
        (self.content, calls)
    }
}

/// Malformed arguments become none: the tool then says what it misses, and the agent asks again.
fn arguments(value: Value) -> JsonObject {
    match value {
        Value::Object(map) => map,
        Value::String(text) => serde_json::from_str(&text).unwrap_or_default(),
        _ => JsonObject::new(),
    }
}

/// What a program printed and how it ended.
struct Output {
    stdout: String,
    stderr: String,
    success: bool,
}

/// Runs `command` in `dir` with `input` on stdin. Subscription credentials only: an API key in
/// the environment would bill the call to the key instead.
async fn run(mut command: Command, dir: &Path, input: &str) -> Result<Output, LlmError> {
    command
        .current_dir(dir)
        .env_remove("ANTHROPIC_API_KEY")
        .env_remove("ANTHROPIC_AUTH_TOKEN")
        .env_remove("OPENAI_API_KEY")
        // Set inside a Claude Code session: the call is not part of that session.
        .env_remove("CLAUDECODE")
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        // A stopped run drops the call, and the program with it.
        .kill_on_drop(true);
    let mut child = command
        .spawn()
        .map_err(|e| LlmError::Transport(format!("cannot start the model program: {e}")))?;
    if let Some(mut stdin) = child.stdin.take() {
        stdin
            .write_all(input.as_bytes())
            .await
            .map_err(|e| LlmError::Transport(format!("cannot send the prompt: {e}")))?;
    }
    let output = tokio::time::timeout(CALL_TIMEOUT, child.wait_with_output())
        .await
        .map_err(|_| LlmError::TimedOut(CALL_TIMEOUT))?
        .map_err(|e| LlmError::Transport(format!("the model program failed: {e}")))?;
    Ok(Output {
        stdout: String::from_utf8_lossy(&output.stdout).into_owned(),
        stderr: String::from_utf8_lossy(&output.stderr).into_owned(),
        success: output.status.success(),
    })
}

/// The last lines of what a program said, for an error.
fn tail(text: &str) -> String {
    let text = text.trim();
    let start = text.len().saturating_sub(600);
    let start = (start..text.len())
        .find(|i| text.is_char_boundary(*i))
        .unwrap_or(text.len());
    text[start..].to_owned()
}

#[derive(Deserialize)]
struct ClaudeResult {
    stop_reason: Option<String>,
    finish_reason: Option<String>,
    #[serde(default)]
    is_error: bool,
    #[serde(default)]
    result: Option<String>,
    #[serde(default)]
    structured_output: Option<Value>,
    #[serde(default)]
    usage: ClaudeUsage,
}

#[derive(Default, Deserialize)]
struct ClaudeUsage {
    #[serde(default)]
    input_tokens: u64,
    #[serde(default)]
    output_tokens: u64,
    #[serde(default)]
    cache_creation_input_tokens: u64,
    #[serde(default)]
    cache_read_input_tokens: u64,
}

fn claude_reply(output: &Output, turn: bool) -> Result<ChatReply, LlmError> {
    // The result is the last line; a warning may come before it.
    let parsed = output
        .stdout
        .lines()
        .rev()
        .find_map(|line| serde_json::from_str::<ClaudeResult>(line.trim()).ok());
    let Some(result) = parsed else {
        let said = if output.stderr.trim().is_empty() {
            &output.stdout
        } else {
            &output.stderr
        };
        return Err(LlmError::Transport(format!("claude: {}", tail(said))));
    };
    let text = result.result.unwrap_or_default();
    if result.is_error || !output.success {
        return Err(LlmError::Transport(format!("claude: {}", tail(&text))));
    }
    let u = result.usage;
    let usage = Usage {
        // Every prompt token, cache reads and writes included.
        input_tokens: u.input_tokens + u.cache_creation_input_tokens + u.cache_read_input_tokens,
        output_tokens: u.output_tokens,
        cached_input_tokens: u.cache_read_input_tokens,
        cache_write_tokens: u.cache_creation_input_tokens,
        // A subscription is not billed per call.
        cost_usd: None,
    };
    let (content, tool_calls) = match turn {
        true => Turn::read(result.structured_output, &text).calls(),
        false => (text, Vec::new()),
    };
    Ok(ChatReply {
        truncated: result.stop_reason.as_deref() == Some("max_tokens")
            || result.finish_reason.as_deref() == Some("length"),
        content,
        tool_calls,
        usage,
    })
}

/// Codex prints one JSON event a line; the usage is on each `turn.completed`.
fn codex_reply(output: &Output, answer: String, turn: bool) -> Result<ChatReply, LlmError> {
    let mut usage = Usage::default();
    let mut said = None;
    let mut last_message = None;
    let mut truncated = false;
    for line in output.stdout.lines() {
        let Ok(event) = serde_json::from_str::<Value>(line) else {
            continue;
        };
        if matches!(
            event["type"].as_str(),
            Some("turn.completed" | "turn.incomplete" | "response.incomplete")
        ) {
            truncated = event["finish_reason"] == "length"
                || event["incomplete_details"]["reason"] == "max_output_tokens"
                || event["response"]["incomplete_details"]["reason"] == "max_output_tokens";
        }
        let n = |key: &str| event["usage"][key].as_u64().unwrap_or(0);
        match event["type"].as_str() {
            Some("turn.completed") => {
                usage.input_tokens += n("input_tokens");
                usage.cached_input_tokens += n("cached_input_tokens");
                usage.output_tokens += n("output_tokens");
            }
            Some("turn.failed") => {
                said = event["error"]["message"].as_str().map(str::to_owned);
            }
            Some("error") => said = event["message"].as_str().map(str::to_owned),
            Some("item.completed") if event["item"]["type"] == "agent_message" => {
                last_message = event["item"]["text"].as_str().map(str::to_owned);
            }
            _ => {}
        }
    }
    if let Some(message) = said {
        return Err(LlmError::Transport(format!("codex: {}", tail(&message))));
    }
    let text = match answer.trim().is_empty() {
        true => last_message.unwrap_or_default(),
        false => answer,
    };
    if !output.success && text.is_empty() {
        return Err(LlmError::Transport(format!(
            "codex: {}",
            tail(&output.stderr)
        )));
    }
    let (content, tool_calls) = match turn {
        true => Turn::read(None, &text).calls(),
        false => (text, Vec::new()),
    };
    Ok(ChatReply {
        truncated,
        content,
        tool_calls,
        usage,
    })
}

#[cfg(test)]
mod tests {
    use nitpicker_agent::llm::CacheBreakpoints;

    use super::*;

    fn request(messages: Vec<WireMessage>, tools: Vec<WireTool>) -> ChatRequest {
        ChatRequest {
            model: "sonnet".to_owned(),
            messages,
            tools,
            tool_choice: None,
            cache: CacheBreakpoints::None,
        }
    }

    fn read_file() -> WireTool {
        WireTool {
            name: "read_file".to_owned(),
            description: "Read a file of the repo.".to_owned(),
            parameters: json!({"type": "object", "properties": {"path": {"type": "string"}}}),
        }
    }

    #[test]
    fn a_one_shot_prompt_goes_as_it_is() {
        let prompt = Prompt::of(request(
            vec![
                WireMessage::System {
                    content: "Mine.".to_owned(),
                },
                WireMessage::User {
                    content: "The session.".to_owned(),
                },
            ],
            Vec::new(),
        ))
        .unwrap();
        assert_eq!(prompt.system, "Mine.");
        assert_eq!(prompt.user, "The session.");
        assert!(prompt.schema.is_none());
    }

    #[test]
    fn a_turn_with_tools_carries_the_conversation_and_asks_for_calls() {
        let mut arguments = JsonObject::new();
        arguments.insert("path".to_owned(), json!("AGENTS.md"));
        let prompt = Prompt::of(request(
            vec![
                WireMessage::System {
                    content: "Curate.".to_owned(),
                },
                WireMessage::User {
                    content: "The brief.".to_owned(),
                },
                WireMessage::Assistant {
                    content: "Reading.".to_owned(),
                    tool_calls: vec![WireToolCall {
                        id: "c1".to_owned(),
                        name: "read_file".to_owned(),
                        arguments,
                    }],
                },
                WireMessage::Tool {
                    tool_call_id: "c1".to_owned(),
                    name: "read_file".to_owned(),
                    content: "# Rules".to_owned(),
                    is_error: false,
                },
            ],
            vec![read_file()],
        ))
        .unwrap();
        assert_eq!(prompt.system, "Curate.");
        for part in [
            "<tool name=\"read_file\">",
            "<user>\nThe brief.\n</user>",
            "<call id=\"c1\" name=\"read_file\">{\"path\":\"AGENTS.md\"}</call>",
            "<result id=\"c1\" name=\"read_file\" error=\"false\">\n# Rules\n</result>",
        ] {
            assert!(prompt.user.contains(part), "{part} in {}", prompt.user);
        }
        let schema = prompt.schema.unwrap();
        assert_eq!(
            schema["properties"]["tool_calls"]["items"]["properties"]["name"]["enum"],
            json!(["read_file"])
        );
    }

    #[test]
    fn claude_names_calls_in_its_structured_output() {
        let output = Output {
            stdout: json!({
                "type": "result",
                "is_error": false,
                "result": "",
                "structured_output": {
                    "content": "Reading it.",
                    "tool_calls": [{"name": "read_file", "arguments": "{\"path\":\"AGENTS.md\"}"}]
                },
                "usage": {"input_tokens": 3, "output_tokens": 7, "cache_creation_input_tokens": 10, "cache_read_input_tokens": 20}
            })
            .to_string(),
            stderr: String::new(),
            success: true,
        };
        let reply = claude_reply(&output, true).unwrap();
        assert_eq!(reply.content, "Reading it.");
        assert_eq!(reply.tool_calls.len(), 1);
        assert_eq!(reply.tool_calls[0].name, "read_file");
        assert_eq!(reply.tool_calls[0].arguments["path"], "AGENTS.md");
        assert_eq!(reply.usage.input_tokens, 33);
        assert_eq!(reply.usage.cached_input_tokens, 20);
        assert_eq!(reply.usage.cost_usd, None);
    }

    #[test]
    fn cli_limits_reach_the_grouper_even_when_the_payload_parses() {
        let mut output = Output {
            stdout: json!({"result":"{}","stop_reason":"max_tokens"}).to_string(),
            stderr: String::new(),
            success: true,
        };
        let reply = claude_reply(&output, false).unwrap();
        assert_eq!(reply.content, "{}");
        assert!(reply.truncated);
        output.stdout = json!({"type":"turn.completed","finish_reason":"length"}).to_string();
        assert!(codex_reply(&output, "{}".into(), false).unwrap().truncated);
        output.stdout = json!({"type":"turn.completed"}).to_string();
        assert!(!codex_reply(&output, "{}".into(), false).unwrap().truncated);
    }

    #[test]
    fn a_claude_error_fails_the_call() {
        let output = Output {
            stdout: json!({"is_error": true, "result": "Usage limit reached"}).to_string(),
            stderr: String::new(),
            success: false,
        };
        let error = claude_reply(&output, false).unwrap_err().to_string();
        assert!(error.contains("Usage limit reached"), "{error}");
    }

    #[test]
    fn codex_sums_the_usage_and_reads_the_answer_file() {
        let stdout = [
            json!({"type": "turn.started"}),
            json!({"type": "item.completed", "item": {"type": "agent_message", "text": "ignored"}}),
            json!({"type": "turn.completed", "usage": {"input_tokens": 100, "cached_input_tokens": 40, "output_tokens": 5}}),
        ]
        .map(|v| v.to_string())
        .join("\n");
        let output = Output {
            stdout,
            stderr: String::new(),
            success: true,
        };
        let reply = codex_reply(
            &output,
            "{\"content\":\"\",\"tool_calls\":[{\"name\":\"finish\",\"arguments\":\"{}\"}]}"
                .to_owned(),
            true,
        )
        .unwrap();
        assert_eq!(reply.tool_calls[0].name, "finish");
        assert_eq!(reply.usage.input_tokens, 100);
        assert_eq!(reply.usage.cached_input_tokens, 40);
    }

    #[test]
    fn malformed_arguments_become_none() {
        assert!(arguments(json!("not json")).is_empty());
        assert_eq!(arguments(json!({"a": 1}))["a"], 1);
    }

    /// A stand-in for `claude`: it refuses a call that would save a session or keep its own
    /// tools, answers a turn with tools by naming `finish`, and anything else in plain text.
    #[cfg(unix)]
    const FAKE_CLAUDE: &str = r#"#!/bin/sh
cat > /dev/null
case "$*" in *--no-session-persistence*) ;; *) echo '{"is_error":true,"result":"would save a session"}'; exit 1;; esac
case "$*" in *"--tools  "*) ;; *) echo '{"is_error":true,"result":"has its own tools"}'; exit 1;; esac
case "$*" in
  *--json-schema*) echo '{"is_error":false,"result":"","structured_output":{"content":"done","tool_calls":[{"name":"finish","arguments":"{\"ok\":true}"}]},"usage":{"input_tokens":5,"output_tokens":2}}';;
  *) echo '{"is_error":false,"result":"plain answer","usage":{"input_tokens":5,"output_tokens":2}}';;
esac
"#;

    #[cfg(unix)]
    #[tokio::test]
    async fn a_call_runs_the_program_without_saving_a_session() {
        use std::os::unix::fs::PermissionsExt;
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("claude");
        std::fs::write(&path, FAKE_CLAUDE).unwrap();
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).unwrap();
        let model = Subscription::new(
            Program {
                cli: Cli::Claude,
                path,
            },
            dir.path().join("work"),
        );
        let user = |content: &str| WireMessage::User {
            content: content.to_owned(),
        };

        let plain = model
            .chat(request(vec![user("Mine.")], Vec::new()))
            .await
            .unwrap();
        assert_eq!(plain.content, "plain answer");
        assert!(plain.tool_calls.is_empty());

        let finish = WireTool {
            name: "finish".to_owned(),
            description: "End.".to_owned(),
            parameters: json!({"type": "object"}),
        };
        let turn = model
            .chat(request(vec![user("Curate.")], vec![finish]))
            .await
            .unwrap();
        assert_eq!(turn.content, "done");
        assert_eq!(turn.tool_calls[0].name, "finish");
        assert_eq!(turn.tool_calls[0].arguments["ok"], true);
        assert_eq!(turn.usage.output_tokens, 2);
    }
}
