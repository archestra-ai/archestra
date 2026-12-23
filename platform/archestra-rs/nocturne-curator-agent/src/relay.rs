//! The only way out of this process: frames over the host's Unix socket, for model turns
//! ([`RelayClient`]) and host tools ([`HostLink::call_host_tool`]).

use std::collections::{HashMap, VecDeque};
use std::path::PathBuf;
use std::pin::Pin;
use std::sync::atomic::{AtomicBool, AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use nitpicker_agent::llm::{
    Completion, CompletionResponse, FinishReason, LLMClientDyn, TokenUsage,
};
use rig_core::completion::message::{
    AssistantContent, ToolCall, ToolChoice, ToolFunction, ToolName, ToolResultContent, UserContent,
};
use rig_core::completion::{Message, ToolDefinition};
use serde::de::DeserializeOwned;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use tokio::io::{AsyncBufReadExt, AsyncWriteExt, BufReader};
use tokio::net::UnixStream;
use tokio::sync::Notify;

use crate::ipc::{
    AgentLane, BearerToken, ChatTurnReply, ChatTurnRequest, ErrorReply, HostToolName,
    HostToolReply, HostToolRequest, JsonObject, TurnPurpose, WireMessage, WireTool, WireToolCall,
    WireToolChoice,
};
use crate::tools::{FINISH_TOOL, STATUS_TOOL};

/// Attempts to end (a refused `finish_curation`, a turn of text alone) with no insight newly
/// accounted for since the first of them, before the run stops.
pub const FINISH_LOOP_MAX_STRIKES: usize = 3;

#[derive(Debug, thiserror::Error)]
pub enum RelayError {
    #[error("cannot reach the relay socket: {0}")]
    Connect(#[source] std::io::Error),
    #[error("relay socket I/O failed: {0}")]
    Io(#[source] std::io::Error),
    #[error("the relay closed the connection without a reply")]
    NoReply,
    #[error("cannot encode the request: {0}")]
    Encode(#[source] serde_json::Error),
    #[error("the relay sent a malformed reply: {0}")]
    Decode(#[source] serde_json::Error),
    #[error("the host failed the request: {0}")]
    Host(String),
    #[error("cannot relay the conversation: {0}")]
    Unsupported(String),
    /// Another agent's identical call at the same moment took this one's id.
    #[error("the call to {0} was not made; make it again")]
    Taken(String),
}

/// Why the agent stopped before finishing cleanly.
#[derive(Clone, Debug, PartialEq, Eq)]
pub enum StopReason {
    Host(String),
    FinishLoop(String),
}

/// State shared by the model client and the host tools of one run.
///
/// Shared through `Arc` because nitpicker owns the client and the tools separately; the mutexes
/// guard short synchronous sections and are never held across an await.
pub struct HostLink {
    socket_path: PathBuf,
    token: BearerToken,
    /// Ids of the tool calls of each lane's latest model turn, by (tool, arguments): nitpicker hands
    /// a tool its arguments but not the call id, which the host keys its receipts on.
    pending_calls: Mutex<HashMap<(String, String), VecDeque<PendingCall>>>,
    /// A fatal stop set by a tool (host failure or finish-loop guard). Tool errors go back to the
    /// model, so the next model turn is where the run stops before calling the host again.
    stop: Mutex<Option<StopReason>>,
    /// The main agent's turns the model answered: nitpicker makes one model call per turn.
    agent_turns: AtomicUsize,
    /// Set by tools when at least one new insight was accounted for since the last agent turn.
    progress_made: AtomicBool,
    /// Attempts to end since an insight was last accounted for.
    finish_strikes: AtomicUsize,
    /// Wakes [`Self::stalled`] when an insight is accounted for.
    progress: Notify,
}

struct PendingCall {
    lane: AgentLane,
    id: String,
}

/// Agent turns a failed summary holds the next one back, doubling with each failure.
const COMPACTION_BACKOFF_TURNS: usize = 4;
const MAX_COMPACTION_BACKOFF_SHIFT: u32 = 4;

/// nitpicker asks for a summary before every turn while the history stays over its threshold, so
/// a summary that keeps failing would be paid for on every turn. After a failure the next one goes
/// only some agent turns later.
///
/// A summary failed when the agent turn after it still carries the conversation: compaction
/// replaces it with user messages alone. That also covers answers the relay passed on but
/// nitpicker refused (no `<summary>`). It reads the frames alone, so a restarted agent that the
/// host answers from its store holds back the same summaries.
#[derive(Default)]
struct CompactionBackoff {
    /// The agent turn of the last failure; `None` once a summary succeeded.
    failed_at: Option<usize>,
    failures: u32,
    /// The agent turn a summary was last asked for at, until the next agent turn tells how it went.
    attempted_at: Option<usize>,
}

impl CompactionBackoff {
    fn holds(&self, agent_turns: usize) -> bool {
        match self.failed_at {
            // nitpicker's own retry of an attempt (from a rendered transcript) still goes.
            Some(at) if agent_turns > at => {
                let shift = self
                    .failures
                    .saturating_sub(1)
                    .min(MAX_COMPACTION_BACKOFF_SHIFT);
                agent_turns < at + (COMPACTION_BACKOFF_TURNS << shift)
            }
            _ => false,
        }
    }

    /// The agent turn after a summary was asked for: `compacted` when its history holds no answer.
    fn settle(&mut self, compacted: bool) {
        let Some(at) = self.attempted_at.take() else {
            return;
        };
        match compacted {
            true => *self = Self::default(),
            false => {
                self.failures += 1;
                self.failed_at = Some(at);
            }
        }
    }
}

pub(crate) fn lock<T>(mutex: &Mutex<T>) -> MutexGuard<'_, T> {
    mutex
        .lock()
        .unwrap_or_else(|poisoned| poisoned.into_inner())
}

fn call_key(name: &str, arguments: &JsonObject) -> (String, String) {
    (
        name.to_owned(),
        Value::Object(arguments.clone()).to_string(),
    )
}

impl HostLink {
    pub fn new(socket_path: PathBuf, token: BearerToken) -> Self {
        Self {
            socket_path,
            token,
            pending_calls: Mutex::new(HashMap::new()),
            stop: Mutex::new(None),
            agent_turns: AtomicUsize::new(0),
            progress_made: AtomicBool::new(false),
            finish_strikes: AtomicUsize::new(0),
            progress: Notify::new(),
        }
    }

    /// Record that at least one new insight was accounted for (accepted or newly skipped).
    pub fn record_progress(&self) {
        self.progress_made.store(true, Ordering::SeqCst);
        self.finish_strikes.store(0, Ordering::SeqCst);
        self.progress.notify_one();
    }

    /// Ends once no insight was accounted for during `limit`. A scope takes as long as its
    /// insights need, so its age says nothing about whether the agent is stuck.
    pub(crate) async fn stalled(&self, limit: Duration) {
        while tokio::time::timeout(limit, self.progress.notified())
            .await
            .is_ok()
        {}
    }

    /// Observe whether `finish_curation` ran on the turn that just completed.
    /// Returns `Some(message)` and sets `StopReason::FinishLoop` once `FINISH_LOOP_MAX_STRIKES`
    /// consecutive `finish_curation` attempts make zero progress (including identical calls blocked
    /// by nitpicker before reaching `FinishTool`).
    pub(crate) fn observe_finish_turn(&self, had_finish_result: bool) -> Option<String> {
        let made_progress = self.progress_made.swap(false, Ordering::SeqCst);
        if made_progress {
            self.finish_strikes.store(0, Ordering::SeqCst);
            return None;
        }
        match had_finish_result {
            true => self.strike(),
            false => None,
        }
    }

    /// Count one attempt to end that accounted for no new insight; `Some` when it is one too many.
    fn strike(&self) -> Option<String> {
        let strikes = self.finish_strikes.fetch_add(1, Ordering::SeqCst) + 1;
        if strikes >= FINISH_LOOP_MAX_STRIKES {
            let msg = format!(
                "the agent tried to end {strikes} times without accounting for any new insight"
            );
            self.set_finish_loop(msg.clone());
            return Some(msg);
        }
        None
    }

    /// The agent turns the model has answered so far.
    pub fn agent_turns(&self) -> usize {
        self.agent_turns.load(Ordering::SeqCst)
    }

    pub fn stop_reason(&self) -> Option<StopReason> {
        lock(&self.stop).clone()
    }

    pub fn set_fatal(&self, message: String) {
        lock(&self.stop).get_or_insert(StopReason::Host(message));
    }

    pub fn set_finish_loop(&self, message: String) {
        lock(&self.stop).get_or_insert(StopReason::FinishLoop(message));
    }

    /// An agent program that makes its own model calls shows only its tool calls: each is a turn.
    #[cfg_attr(not(feature = "claude"), allow(dead_code))]
    pub(crate) fn count_turn(&self) {
        self.agent_turns.fetch_add(1, Ordering::SeqCst);
    }

    /// A host tool's call an agent program made itself, which no relayed turn named: its id for
    /// [`Self::call_host_tool`] to find.
    #[cfg_attr(not(feature = "claude"), allow(dead_code))]
    pub(crate) fn expect_call(&self, name: &str, arguments: &JsonObject, id: String) {
        lock(&self.pending_calls)
            .entry(call_key(name, arguments))
            .or_default()
            .push_back(PendingCall {
                lane: AgentLane::main(),
                id,
            });
    }

    /// Drops a call's id that no host exchange took, such as one whose arguments were bad, so a
    /// later identical call is not kept under it.
    #[cfg_attr(not(feature = "claude"), allow(dead_code))]
    pub(crate) fn forget_call(&self, name: &str, arguments: &JsonObject, id: &str) {
        let mut pending = lock(&self.pending_calls);
        let key = call_key(name, arguments);
        if let Some(ids) = pending.get_mut(&key) {
            ids.retain(|pending| pending.id != id);
            if ids.is_empty() {
                pending.remove(&key);
            }
        }
    }

    fn take_call(&self, name: &str, arguments: &JsonObject) -> Option<PendingCall> {
        lock(&self.pending_calls)
            .get_mut(&call_key(name, arguments))
            .and_then(VecDeque::pop_front)
    }

    async fn exchange<Req: Serialize, Resp: DeserializeOwned>(
        &self,
        request: &Req,
    ) -> Result<Resp, RelayError> {
        let mut frame = serde_json::to_vec(request).map_err(RelayError::Encode)?;
        frame.push(b'\n');
        let stream = UnixStream::connect(&self.socket_path)
            .await
            .map_err(RelayError::Connect)?;
        let (read_half, mut write_half) = stream.into_split();
        write_half.write_all(&frame).await.map_err(RelayError::Io)?;
        write_half.flush().await.map_err(RelayError::Io)?;
        let mut line = String::new();
        let read = BufReader::new(read_half)
            .read_line(&mut line)
            .await
            .map_err(RelayError::Io)?;
        if read == 0 {
            return Err(RelayError::NoReply);
        }
        let reply: Value = serde_json::from_str(&line).map_err(RelayError::Decode)?;
        if let Ok(ErrorReply { error }) = ErrorReply::deserialize(&reply) {
            return Err(RelayError::Host(error));
        }
        serde_json::from_value(reply).map_err(RelayError::Decode)
    }

    /// Runs one host tool for the model's call. `None` id: the call was not in the latest turn.
    pub async fn call_host_tool<A: Serialize, R: DeserializeOwned>(
        &self,
        host_tool: HostToolName,
        tool_name: &str,
        raw_arguments: &JsonObject,
        args: A,
    ) -> Result<R, RelayError> {
        let call = self
            .take_call(tool_name, raw_arguments)
            .ok_or_else(|| RelayError::Taken(tool_name.to_owned()))?;
        let request = HostToolRequest {
            token: self.token.clone(),
            host_tool,
            args,
            lane: call.lane,
            tool_call_id: call.id,
        };
        let reply: HostToolReply<R> = self.exchange(&request).await?;
        Ok(reply.result)
    }
}

/// nitpicker's model client, served by the host's `nocturneChatTurn` through the socket.
/// One for each agent: a subagent's is forked from the one that spawned it.
pub struct RelayClient {
    link: Arc<HostLink>,
    lane: AgentLane,
    /// Agent turns of the lane the model answered.
    turns: AtomicUsize,
    /// Subagents its agent spawned. nitpicker forks a turn's in the order the model asked for
    /// them, so an agent started again gives each the same lane.
    spawned: AtomicUsize,
    compaction: Mutex<CompactionBackoff>,
}

impl RelayClient {
    pub fn new(link: Arc<HostLink>) -> Self {
        Self::on(link, AgentLane::main())
    }

    fn on(link: Arc<HostLink>, lane: AgentLane) -> Self {
        Self {
            link,
            lane,
            turns: AtomicUsize::new(0),
            spawned: AtomicUsize::new(0),
            compaction: Mutex::new(CompactionBackoff::default()),
        }
    }
}

impl LLMClientDyn for RelayClient {
    fn completion(
        &self,
        completion: Completion,
    ) -> Pin<Box<dyn Future<Output = eyre::Result<CompletionResponse>> + Send + '_>> {
        Box::pin(self.turn(completion))
    }

    fn fork_for_agent(&self) -> Option<Arc<dyn LLMClientDyn>> {
        let nth = self.spawned.fetch_add(1, Ordering::SeqCst) + 1;
        Some(Arc::new(Self::on(
            Arc::clone(&self.link),
            self.lane.child(nth),
        )))
    }
}

impl RelayClient {
    async fn turn(&self, completion: Completion) -> eyre::Result<CompletionResponse> {
        // Every agent turn offers the agent's tools (at least its finish tool); nitpicker's
        // summarizer is the only caller that offers none.
        let purpose = match completion.tools.is_empty() {
            true => TurnPurpose::Compaction,
            false => TurnPurpose::Agent,
        };
        // Only the main agent ends the curation: a subagent ends with its own report.
        if purpose == TurnPurpose::Agent && self.lane.is_main() {
            let had_finish_result = match &completion.prompt {
                Message::User { content } => content.iter().any(|part| {
                    matches!(
                        part,
                        UserContent::ToolResult(res) if res.name.as_str() == FINISH_TOOL
                    )
                }),
                _ => false,
            };
            if let Some(detail) = self.link.observe_finish_turn(had_finish_result) {
                eyre::bail!("stopping after finish loop: {detail}");
            }
        }
        if let Some(stop) = self.link.stop_reason() {
            match stop {
                StopReason::Host(fatal) => eyre::bail!("stopping after a host failure: {fatal}"),
                StopReason::FinishLoop(detail) => {
                    eyre::bail!("stopping after finish loop: {detail}")
                }
            }
        }
        let mut request = ChatTurnRequest {
            token: self.link.token.clone(),
            lane: self.lane.clone(),
            purpose,
            cache: completion.cache_breakpoints,
            messages: wire_messages(&completion)?,
            tools: completion.tools.iter().map(wire_tool).collect(),
            tool_choice: completion.tool_choice.as_ref().map(wire_tool_choice),
        };
        // A summary makes no tool calls, and the agent turn's calls may still be pending.
        if purpose == TurnPurpose::Compaction {
            {
                let turns = self.turns.load(Ordering::SeqCst);
                let mut backoff = lock(&self.compaction);
                if backoff.holds(turns) {
                    eyre::bail!("the summary is held back after a failed one");
                }
                backoff.attempted_at = Some(turns);
            }
            let reply: ChatTurnReply = self.link.exchange(&request).await?;
            return Ok(completion_response(reply)?);
        }
        let compacted = !completion
            .history
            .iter()
            .any(|message| matches!(message, Message::Assistant { .. }));
        lock(&self.compaction).settle(compacted);
        // The agent ends with its finish tool, so text alone ends nothing. nitpicker would offer
        // only that tool from then on, however much work is left, and a model made to call a tool
        // when it means to stop may never end its answer. So the agent is told to go on here, with
        // all its tools; nitpicker sees one turn. A turn with a tool choice is nitpicker's last. A subagent has
        // only its task to end, so nitpicker may ask it for its report.
        let reply = loop {
            let reply: ChatTurnReply = self.link.exchange(&request).await?;
            let may_end = request.tool_choice.is_some() || !self.lane.is_main();
            if !reply.tool_calls.is_empty() || may_end {
                break reply;
            }
            if let Some(detail) = self.link.strike() {
                eyre::bail!("stopping after finish loop: {detail}");
            }
            request.messages.extend([
                WireMessage::Assistant {
                    content: reply.content,
                    tool_calls: Vec::new(),
                },
                WireMessage::User {
                    content: go_on_prompt(),
                },
            ]);
        };
        let response = completion_response(reply)?;
        self.turns.fetch_add(1, Ordering::SeqCst);
        if self.lane.is_main() {
            self.link.agent_turns.fetch_add(1, Ordering::SeqCst);
        }
        let mut pending = lock(&self.link.pending_calls);
        for calls in pending.values_mut() {
            calls.retain(|call| call.lane != self.lane);
        }
        pending.retain(|_, calls| !calls.is_empty());
        for call in response.tool_calls().unwrap_or_default() {
            pending
                .entry(call_key(
                    call.function.name.as_str(),
                    &call.function.arguments,
                ))
                .or_default()
                .push_back(PendingCall {
                    lane: self.lane.clone(),
                    id: call.id.wire().into_owned(),
                });
        }
        Ok(response)
    }
}

fn go_on_prompt() -> String {
    format!(
        "Nobody reads a report here, and the curation is not over: it ends only with {FINISH_TOOL}, once every insight has an accepted proposal or a skip. Go on with the insights that have neither: {STATUS_TOOL} lists them."
    )
}

fn completion_response(reply: ChatTurnReply) -> Result<CompletionResponse, RelayError> {
    let mut choice = Vec::with_capacity(reply.tool_calls.len() + 1);
    if !reply.content.is_empty() {
        choice.push(AssistantContent::text(reply.content));
    }
    let has_calls = !reply.tool_calls.is_empty();
    for call in reply.tool_calls {
        let name = ToolName::new(call.name)
            .map_err(|_| RelayError::Unsupported("a tool call without a name".into()))?;
        choice.push(AssistantContent::ToolCall(ToolCall::from_wire(
            call.id,
            ToolFunction::new(name, Value::Object(call.arguments)),
        )));
    }
    Ok(CompletionResponse {
        choice,
        origin: None,
        finish_reason: match has_calls {
            true => FinishReason::ToolUse,
            false => FinishReason::Stop,
        },
        usage: TokenUsage {
            input_tokens: reply.usage.input_tokens,
            output_tokens: reply.usage.output_tokens,
            total_tokens: reply.usage.input_tokens + reply.usage.output_tokens,
            cached_input_tokens: reply.usage.cached_input_tokens,
            cache_creation_input_tokens: 0,
        },
        selected_model: None,
    })
}

fn wire_tool(definition: &ToolDefinition) -> WireTool {
    WireTool {
        name: definition.name.as_str().to_owned(),
        description: definition.description.clone(),
        parameters: definition.parameters.clone(),
    }
}

fn wire_tool_choice(choice: &ToolChoice) -> WireToolChoice {
    match choice {
        ToolChoice::Auto => WireToolChoice::Auto,
        ToolChoice::None => WireToolChoice::None,
        ToolChoice::Required => WireToolChoice::Required,
        ToolChoice::Specific { function_names } => WireToolChoice::Tools {
            names: function_names
                .iter()
                .map(|name| name.as_str().to_owned())
                .collect(),
        },
    }
}

fn wire_messages(completion: &Completion) -> Result<Vec<WireMessage>, RelayError> {
    let mut messages = Vec::with_capacity(completion.history.len() + 2);
    if let Some(preamble) = &completion.preamble {
        messages.push(WireMessage::System {
            content: preamble.clone(),
        });
    }
    for message in completion
        .history
        .iter()
        .chain(std::iter::once(&completion.prompt))
    {
        push_wire_message(&mut messages, message)?;
    }
    Ok(messages)
}

fn push_wire_message(out: &mut Vec<WireMessage>, message: &Message) -> Result<(), RelayError> {
    match message {
        Message::System { content } => out.push(WireMessage::System {
            content: content.clone(),
        }),
        Message::User { content } => {
            for part in content {
                match part {
                    UserContent::Text(text) => out.push(WireMessage::User {
                        content: text.text().to_owned(),
                    }),
                    UserContent::ToolResult(result) => out.push(WireMessage::Tool {
                        tool_call_id: result.call.wire().into_owned(),
                        name: result.name.as_str().to_owned(),
                        content: tool_result_text(&result.content)?,
                        is_error: result.is_error,
                    }),
                    _ => {
                        return Err(RelayError::Unsupported(
                            "user content other than text or tool results".into(),
                        ));
                    }
                }
            }
        }
        Message::Assistant(assistant) => {
            let mut text = Vec::new();
            let mut tool_calls = Vec::new();
            for block in &assistant.content {
                match block {
                    AssistantContent::Text(part) => text.push(part.text().to_owned()),
                    AssistantContent::ToolCall(call) => tool_calls.push(WireToolCall {
                        id: call.id.wire().into_owned(),
                        name: call.function.name.as_str().to_owned(),
                        arguments: call.function.arguments.clone(),
                    }),
                    // Reasoning and provider-only items stay with the host, which keeps each turn's.
                    _ => {}
                }
            }
            out.push(WireMessage::Assistant {
                content: text.join("\n"),
                tool_calls,
            });
        }
    }
    Ok(())
}

fn tool_result_text(content: &[ToolResultContent]) -> Result<String, RelayError> {
    let mut parts = Vec::with_capacity(content.len());
    for item in content {
        match item {
            ToolResultContent::Text(text) => parts.push(text.text().to_owned()),
            ToolResultContent::Json { value } => parts.push(value.to_string()),
            ToolResultContent::Image(_) => {
                return Err(RelayError::Unsupported("an image tool result".into()));
            }
        }
    }
    Ok(parts.join("\n"))
}
