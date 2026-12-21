//! The host end of the curator agent's Unix socket: model turns go to the meter's model, the host
//! tools `resolve_target`/`submit_proposal` go through `nocturne_core::host_tools`. The same frames the backend serves.

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use nocturne_core::Audience;
use nocturne_core::decisions::{DecisionScore, UnansweredCall};
use nocturne_core::eligibility::TeamFloor;
use nocturne_core::fit::Edit;
use nocturne_core::host_tools::{
    BaseRead, Facts, Need, Receipt, ToolCall, ToolRequest, ToolResult, ToolScope, ToolStep, step,
};
use nocturne_core::sink::Routed;
use nocturne_curator_agent::claude::{AgentReport, CallObserver};
use nocturne_curator_agent::ipc::{
    self, BearerToken, ChatTurnReply, ChatTurnRequest, HostToolName, HostToolRequest, TurnPurpose,
    WireMessage, WireUsage,
};
use serde::Serialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};

use crate::artifacts::Artifacts;
use crate::llm::{ChatReply, ChatRequest, Llm, LlmError, Metered, Stage, Usage};
use crate::local::Snapshot;
use crate::store::types::NewTurn;
use crate::store::{Store, StoreError};

/// A frame larger than this is not read: a model turn with the whole history stays far below.
const MAX_FRAME: u64 = 64 << 20;

/// A draft the sink turned away, or a target it abstained on.
#[derive(Clone, Debug, Serialize)]
pub struct Turned {
    pub target: Value,
    /// The sink's machine code, such as `invalid_path` or `no_grounding`.
    pub code: String,
    pub reason: String,
    /// A rejected draft's insights and edits, so the report can show what was turned away.
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub insight_ids: Vec<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub edits: Vec<Edit>,
}

/// A routed proposal and its review score, when one was given.
#[derive(Clone, Debug, Serialize)]
pub struct Proposal {
    #[serde(flatten)]
    pub routed: Routed,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub decision_score: Option<DecisionScore>,
    /// Why the proposal has no score, for `decision_scores.json` only.
    #[serde(skip)]
    pub decision_failure: Option<UnansweredCall>,
}

#[derive(Debug, Default, Serialize)]
pub struct ScopeLog {
    pub routed: Vec<Proposal>,
    pub rejected: Vec<Turned>,
    pub abstained: Vec<Turned>,
    /// Frames the host could not serve; each ends the agent's run.
    pub failures: Vec<String>,
}

/// One scope's host tools: what the core decides, with the facts it asks for read here.
pub struct ScopeHost {
    /// The next call: the scope, the run's receipts and the facts found so far.
    request: ToolRequest,
    floor: TeamFloor,
    snapshot: Option<Arc<Snapshot>>,
    store: Option<Arc<dyn Store>>,
    pub log: ScopeLog,
}

impl ScopeHost {
    /// `earlier` are the receipts of the run's scopes before this one.
    pub fn new(
        scope: ToolScope,
        floor: TeamFloor,
        snapshot: Option<Arc<Snapshot>>,
        store: Option<Arc<dyn Store>>,
        earlier: Vec<Vec<Receipt>>,
    ) -> Self {
        let at = earlier.len();
        let mut run = earlier;
        run.push(Vec::new());
        Self {
            request: ToolRequest {
                scope,
                run,
                at,
                facts: Facts::default(),
                turn: 0,
                call_id: String::new(),
                call: ToolCall::ResolveTarget(ipc::ResolveTargetArgs {
                    target: ipc::TargetRef::PersonalRule,
                    citations: Vec::new(),
                }),
            },
            floor,
            snapshot,
            store,
            log: ScopeLog::default(),
        }
    }

    /// The scope's receipts so far, for the scopes after it.
    pub fn take_receipts(&mut self) -> Vec<Receipt> {
        self.request.run.pop().unwrap_or_default()
    }

    pub fn call(&mut self, call_id: &str, call: ToolCall) -> Result<ToolResult, StoreError> {
        // A run answers each call once, so the count of calls stands for the turn.
        self.request.turn += 1;
        call_id.clone_into(&mut self.request.call_id);
        self.request.call = call;
        let facts = &mut self.request.facts;
        // What could not be searched or read is tried again by the next call.
        facts.git.retain(|run| matches!(run.code, Some(0 | 1)));
        facts
            .bases
            .retain(|b| b.text.is_some() || b.unfit.is_some());
        (facts.pending_handoff, facts.proposed_before) = (None, None);
        let done = loop {
            match step(&self.request, self.floor) {
                ToolStep::Done(done) => break done,
                ToolStep::Need(need) => self.find(need)?,
            }
        };
        if let Some(code) = done.refused {
            let (target, insight_ids, edits) = match &self.request.call {
                ToolCall::ResolveTarget(args) => (json!(args.target), Vec::new(), Vec::new()),
                ToolCall::SubmitProposal(args) => (
                    json!(args.target),
                    args.insight_ids.iter().map(|i| i.0.clone()).collect(),
                    args.edits.iter().map(Edit::from).collect(),
                ),
            };
            let (log, reason) = match &done.result {
                ToolResult::Resolve(ipc::ResolveTargetResult::Abstain { reason }) => {
                    (&mut self.log.abstained, reason.clone())
                }
                ToolResult::Submit(ipc::SubmitProposalResult::Rejected { reason }) => {
                    (&mut self.log.rejected, reason.clone())
                }
                ToolResult::Resolve(_) | ToolResult::Submit(_) => {
                    unreachable!("only a refusal has a code")
                }
            };
            log.push(Turned {
                target,
                code,
                reason,
                insight_ids,
                edits,
            });
        }
        if let Some(receipt) = done.receipt {
            if let Some(routed) = receipt.routed() {
                self.log.routed.push(Proposal {
                    routed: routed.clone(),
                    decision_score: None,
                    decision_failure: None,
                });
            }
            self.request.run[self.request.at].push(receipt);
        }
        Ok(done.result)
    }

    fn find(&mut self, need: Need) -> Result<(), StoreError> {
        let facts = &mut self.request.facts;
        match need {
            Need::Bases(paths) => {
                let snapshot = self.snapshot.as_ref();
                facts.bases.extend(paths.into_iter().map(|path| {
                    let (text, unfit) = match snapshot.and_then(|s| s.base(&path)) {
                        Some(Ok(text)) => (Some(text), None),
                        Some(Err(unfit)) => (None, Some(unfit.to_string())),
                        None => (None, None),
                    };
                    BaseRead { path, text, unfit }
                }));
            }
            Need::Git(calls) => {
                let snapshot = self.snapshot.as_ref().expect("git needs a checkout");
                facts.git.extend(calls.into_iter().map(|c| snapshot.git(c)));
            }
            Need::PendingHandoff { intent_key } => {
                facts.pending_handoff = Some(match &self.store {
                    Some(store) => store.has_pending_handoff(&intent_key.0)?,
                    None => false,
                });
            }
            Need::ProposedBefore {
                audience,
                fingerprint,
            } => {
                let scope = match audience {
                    Audience::Team => "team",
                    Audience::Personal => "personal",
                };
                facts.proposed_before = Some(match &self.store {
                    Some(store) => store.has_fingerprint(scope, &fingerprint.0)?,
                    None => false,
                });
            }
        }
        Ok(())
    }
}

// ---------------------------------------------------------------------------------------------
// The socket

/// A scope's Curator turns and sink outcomes under `curator/<scope>/`, written as each comes;
/// with a store, each turn and host answer also goes to the scope's trajectory there.
pub struct TurnLog {
    artifacts: Artifacts,
    dir: String,
    turns: AtomicUsize,
    trajectory: Option<(Arc<dyn Store>, String)>,
}

impl TurnLog {
    pub fn new(artifacts: Artifacts, dir: String) -> Self {
        Self {
            artifacts,
            dir,
            turns: AtomicUsize::new(0),
            trajectory: None,
        }
    }

    /// The same log, also writing to the trajectory with this id in this store.
    pub fn storing(self, trajectory: Option<(Arc<dyn Store>, String)>) -> Self {
        Self { trajectory, ..self }
    }

    /// A turn as `NocturneTrajectoryTurnSchema` keeps it: what it added after the agent's last
    /// answer, and what the model answered. A store that fails loses only the trajectory.
    fn store_turn(
        &self,
        purpose: TurnPurpose,
        messages: &[WireMessage],
        result: &Result<ChatReply, LlmError>,
    ) {
        if self.trajectory.is_none() {
            return;
        }
        let since = messages
            .iter()
            .rposition(|m| matches!(m, WireMessage::Assistant { .. }))
            .map_or(0, |i| i + 1);
        let input: Vec<Value> = messages[since..]
            .iter()
            .filter_map(|m| match m {
                WireMessage::User { content } => Some(json!({"role": "user", "content": content})),
                WireMessage::Tool {
                    tool_call_id,
                    name,
                    content,
                    is_error,
                } => Some(json!({
                    "role": "tool",
                    "toolCallId": tool_call_id,
                    "name": name,
                    "content": content,
                    "isError": is_error,
                })),
                WireMessage::System { .. } | WireMessage::Assistant { .. } => None,
            })
            .collect();
        let output = match result {
            Ok(reply) => json!({
                "kind": "answered",
                "content": reply.content,
                "toolCalls": reply.tool_calls.iter().map(|c| json!({
                    "id": c.id,
                    "name": c.name,
                    "arguments": c.arguments,
                })).collect::<Vec<_>>(),
                "usage": {
                    "inputTokens": reply.usage.input_tokens,
                    "outputTokens": reply.usage.output_tokens,
                },
            }),
            Err(_) => json!({"kind": "failed", "reason": "model_failed"}),
        };
        self.store_raw(purpose, input, output);
    }

    /// A turn in the trajectory's shape: what came in since the agent's last answer, and that
    /// answer.
    fn store_raw(&self, purpose: TurnPurpose, input: Vec<Value>, output: Value) {
        let Some((store, id)) = &self.trajectory else {
            return;
        };
        let turn = NewTurn {
            purpose: match purpose {
                TurnPurpose::Agent => "agent",
                TurnPurpose::Compaction => "compaction",
            }
            .to_owned(),
            input: (!input.is_empty()).then_some(Value::Array(input)),
            output,
        };
        if let Err(e) = store.add_turn(id, &turn) {
            eprintln!("\ncannot keep a curator turn: {e}");
        }
    }

    fn store_host_result(&self, call_id: &str, result: &Value) {
        let Some((store, id)) = &self.trajectory else {
            return;
        };
        if let Err(e) = store.add_host_result(id, call_id, result) {
            eprintln!("\ncannot keep a host tool's answer: {e}");
        }
    }

    fn turn(&self, turn: &Value) {
        let n = self.turns.fetch_add(1, Ordering::Relaxed) + 1;
        self.artifacts
            .write(&format!("{}/turn-{n:03}.json", self.dir), turn);
    }

    fn sink(&self, log: &ScopeLog) {
        self.artifacts
            .write(&format!("{}/sink.json", self.dir), log);
    }
}

/// Claude Code's calls of the Curator's tools, kept as relayed turns are: each call a turn of
/// the trajectory, the results since the last call its input, and Claude Code's last word the
/// final turn. Its usage is known only at its end, and metered then.
pub struct AgentCalls<L> {
    relay: Arc<Relay<L>>,
    /// Results the next turn brings in.
    results: Mutex<Vec<Value>>,
}

impl<L> AgentCalls<L> {
    pub fn new(relay: Arc<Relay<L>>) -> Self {
        Self {
            relay,
            results: Mutex::new(Vec::new()),
        }
    }

    fn take_results(&self) -> Vec<Value> {
        std::mem::take(&mut *self.results.lock().unwrap_or_else(|p| p.into_inner()))
    }
}

impl<L: Llm> CallObserver for AgentCalls<L> {
    fn call(&self, id: &str, name: &str, arguments: &Value) {
        let output = json!({
            "kind": "answered",
            "content": "",
            "toolCalls": [{"id": id, "name": name, "arguments": arguments}],
            "usage": {"inputTokens": 0, "outputTokens": 0},
        });
        self.relay
            .log
            .store_raw(TurnPurpose::Agent, self.take_results(), output);
        self.relay.llm.tick(Stage::Curator);
    }

    fn result(&self, id: &str, name: &str, content: &str, is_error: bool) {
        self.relay.log.turn(&json!({
            "tool_call": {"id": id, "name": name},
            "result": content,
            "is_error": is_error,
        }));
        self.results
            .lock()
            .unwrap_or_else(|p| p.into_inner())
            .push(json!({
                "role": "tool",
                "toolCallId": id,
                "name": name,
                "content": content,
                "isError": is_error,
            }));
    }

    fn finished(&self, report: Option<&AgentReport>) {
        let output = match report {
            Some(report) => json!({
                "kind": "answered",
                "content": report.last_word,
                "toolCalls": [],
                "usage": {
                    "inputTokens": report.input_tokens,
                    "outputTokens": report.output_tokens,
                },
            }),
            None => json!({"kind": "failed", "reason": "model_failed"}),
        };
        self.relay
            .log
            .store_raw(TurnPurpose::Agent, self.take_results(), output);
        let usage = report.map(|r| Usage {
            input_tokens: r.input_tokens,
            output_tokens: r.output_tokens,
            cached_input_tokens: r.cached_input_tokens,
            cache_write_tokens: r.cache_write_tokens,
            // A subscription bills no call.
            cost_usd: None,
        });
        let (turns, ms) = report.map_or((1, 0), |r| (r.turns.max(1), r.duration_ms));
        self.relay
            .llm
            .record(Stage::Curator, turns, ms, usage.as_ref());
    }
}

/// Serves the agent's frames until the task is dropped: one request and one reply per
/// connection, every frame checked against the run's token.
pub struct Relay<L> {
    pub llm: Arc<Metered<L>>,
    pub model: String,
    pub token: BearerToken,
    pub host: Arc<Mutex<ScopeHost>>,
    pub log: TurnLog,
}

fn lock(host: &Mutex<ScopeHost>) -> MutexGuard<'_, ScopeHost> {
    host.lock().unwrap_or_else(|p| p.into_inner())
}

fn host_tool(host: &Mutex<ScopeHost>, frame: Value) -> Result<Value, String> {
    let request: HostToolRequest<Value> =
        serde_json::from_value(frame).map_err(|_| "invalid host tool frame".to_owned())?;
    let call = match request.host_tool {
        HostToolName::ResolveTarget => {
            serde_json::from_value(request.args).map(ToolCall::ResolveTarget)
        }
        HostToolName::SubmitProposal => {
            serde_json::from_value(request.args).map(ToolCall::SubmitProposal)
        }
    }
    .map_err(|_| format!("invalid {:?} arguments", request.host_tool))?;
    let result = lock(host)
        .call(&request.tool_call_id, call)
        .map_err(|e| format!("the host tool failed: {e}"))?;
    Ok(json!({ "result": result }))
}

/// The model call of an agent's turn frame.
fn turn_request(model: &str, request: ChatTurnRequest) -> ChatRequest {
    ChatRequest {
        model: model.to_owned(),
        messages: request.messages,
        tools: request.tools,
        tool_choice: request.tool_choice,
        cache: request.cache,
    }
}

impl<L: Llm> Relay<L> {
    pub async fn serve(self: Arc<Self>, listener: UnixListener) {
        loop {
            let Ok((stream, _)) = listener.accept().await else {
                continue;
            };
            let relay = Arc::clone(&self);
            tokio::spawn(async move { relay.connection(stream).await });
        }
    }

    async fn connection(&self, stream: UnixStream) {
        let (read_half, mut write_half) = stream.into_split();
        let mut line = String::new();
        let read = BufReader::new(read_half.take(MAX_FRAME))
            .read_line(&mut line)
            .await;
        let reply = match read {
            Ok(0) | Err(_) => return,
            Ok(_) => self.reply(&line).await,
        };
        let reply = reply.unwrap_or_else(|error| {
            lock(&self.host).log.failures.push(error.clone());
            json!(ipc::ErrorReply { error })
        });
        let mut frame = reply.to_string();
        frame.push('\n');
        let _ = write_half.write_all(frame.as_bytes()).await;
        let _ = write_half.flush().await;
    }

    async fn reply(&self, line: &str) -> Result<Value, String> {
        let frame: Value = serde_json::from_str(line).map_err(|_| "malformed frame".to_owned())?;
        let token = frame
            .get("token")
            .cloned()
            .and_then(|t| serde_json::from_value::<BearerToken>(t).ok());
        if token.as_ref() != Some(&self.token) {
            return Err("unauthorized".into());
        }
        match frame.get("hostTool").is_some() {
            true => {
                let call_id = frame
                    .get("toolCallId")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                // The core is pure, but the facts it asks for take `git`: off the runtime.
                let host = Arc::clone(&self.host);
                let reply = tokio::task::spawn_blocking(move || host_tool(&host, frame))
                    .await
                    .map_err(|e| format!("the host tool panicked: {e}"))?;
                self.log.sink(&lock(&self.host).log);
                if let (Some(call_id), Ok(reply)) = (&call_id, &reply) {
                    self.log.store_host_result(call_id, &reply["result"]);
                }
                reply
            }
            false => self.model_turn(frame).await,
        }
    }

    async fn model_turn(&self, frame: Value) -> Result<Value, String> {
        let request: ChatTurnRequest =
            serde_json::from_value(frame).map_err(|_| "invalid model turn frame".to_owned())?;
        let tools: Vec<&str> = request.tools.iter().map(|t| t.name.as_str()).collect();
        let (purpose, messages) = (request.purpose, request.messages.clone());
        let mut turn = json!({
            "messages": request.messages,
            "tools": tools,
            "tool_choice": request.tool_choice,
        });
        let result = self
            .llm
            .chat(Stage::Curator, turn_request(&self.model, request))
            .await;
        turn["reply"] = match &result {
            Ok(reply) => json!({
                "content": reply.content,
                "tool_calls": reply.tool_calls,
                "usage": reply.usage,
            }),
            Err(e) => json!({ "error": e.to_string() }),
        };
        self.log.turn(&turn);
        self.log.store_turn(purpose, &messages, &result);
        let reply = result.map_err(|e| format!("the model call failed: {e}"))?;
        let reply = ChatTurnReply {
            content: reply.content,
            tool_calls: reply.tool_calls,
            usage: WireUsage {
                input_tokens: reply.usage.input_tokens,
                output_tokens: reply.usage.output_tokens,
                cached_input_tokens: reply.usage.cached_input_tokens,
            },
        };
        serde_json::to_value(reply).map_err(|e| e.to_string())
    }
}

#[cfg(test)]
mod tests {
    use std::collections::BTreeMap;

    use nitpicker_agent::llm::CacheBreakpoints;
    use nocturne_core::sink::OwnerId;
    use serde_json::json;

    use super::*;
    use crate::llm::completion;

    /// A turn frame as the agent sends it over the socket.
    fn frame(purpose: &str, cache: &str) -> ChatTurnRequest {
        serde_json::from_value(json!({
            "token": "t",
            "purpose": purpose,
            "cache": cache,
            "messages": [
                {"role": "system", "content": "curate"},
                {"role": "user", "content": "brief"},
            ],
            "tools": [],
        }))
        .unwrap()
    }

    #[test]
    fn a_turn_takes_the_breakpoints_its_frame_names_on_anthropic_alone() {
        let model = "anthropic/claude-sonnet-4.5";
        let agent = completion(turn_request(model, frame("agent", "system_and_last"))).unwrap();
        assert_eq!(agent.cache_breakpoints, CacheBreakpoints::SystemAndLast);
        assert_eq!(agent.additional_params, None);
        let summary = completion(turn_request(model, frame("compaction", "none"))).unwrap();
        assert_eq!(summary.cache_breakpoints, CacheBreakpoints::None);
        assert_eq!(summary.additional_params, None);
        // The frame decides, not the purpose.
        let unmarked = completion(turn_request(model, frame("agent", "none"))).unwrap();
        assert_eq!(unmarked.cache_breakpoints, CacheBreakpoints::None);
        let other = completion(turn_request(
            "openai/gpt-5-mini",
            frame("agent", "system_and_last"),
        ))
        .unwrap();
        assert_eq!(other.cache_breakpoints, CacheBreakpoints::None);
    }

    /// Two pieces of the person's, behind one insight: what a personal handoff rests on.
    fn personal_scope() -> ToolScope {
        let piece = |day: &str| {
            json!({
                "owner": crate::local::OWNER,
                "day": day,
                "repo": "",
                "friction": {"tool_errors": 2, "user_interruptions": 1},
                "evidence": "reran the suite by hand with DEMO_STRICT_MODE set",
            })
        };
        let context = serde_json::from_value(json!({
            "org": "local",
            "run_day": "2026-12-03",
            "citations": {"sess-a": piece("2026-12-01"), "sess-b": piece("2026-12-02")},
            "insights": {"I001": ["sess-a", "sess-b"]},
            "insight_problems": {"I001": ["sess-a", "sess-b"]},
            "corpus": {"eligible_pieces": 2, "uploaders": 1},
            "skill_pieces": {},
            "weight": nocturne_core::weight::WeightConfig::default(),
            "batch_budget_tokens": 4000,
            "checkout": null,
        }))
        .unwrap();
        ToolScope {
            context,
            checkout: None,
            owner: Some(OwnerId(crate::local::OWNER.to_owned())),
            modified: BTreeMap::new(),
        }
    }

    /// A scope that hands the person the same issue off, after the `earlier` ones.
    fn hand_off(earlier: Vec<Vec<Receipt>>) -> (Value, ScopeHost) {
        let mut host = ScopeHost::new(
            personal_scope(),
            TeamFloor::local(std::num::NonZeroU32::MIN),
            None,
            None,
            earlier,
        );
        let mut call = |tool: &str, args: Value| {
            let call = serde_json::from_value(json!({ tool: args })).unwrap();
            json!(host.call("c", call).unwrap())
        };
        let resolved = call(
            "resolve_target",
            json!({"target": {"kind": "personal_handoff"}, "citations": ["sess-a", "sess-b"]}),
        );
        assert_eq!(resolved["status"], "resolved_scope");
        let submitted = call(
            "submit_proposal",
            json!({
                "insight_ids": ["I001"],
                "change": "handoff",
                "target": {"kind": "personal_handoff"},
                "edits": [],
                "handoff": {
                    "title": "Make strict mode the default",
                    "owner": "human",
                    "problem": "The suite passes without strict mode and is rerun by hand.",
                    "recommended_action": "Set DEMO_STRICT_MODE in the shell profile.",
                    "done_condition": "A plain test run fails on flaky mocks.",
                },
                "citations": ["sess-a", "sess-b"],
                "grounding": [{"kind": "env", "value": "DEMO_STRICT_MODE"}],
                "rationale": "The person set the flag by hand on every rerun.",
            }),
        );
        (submitted, host)
    }

    #[test]
    fn a_handoff_an_earlier_scope_of_the_run_accepted_is_a_duplicate() {
        let (first, mut host) = hand_off(Vec::new());
        assert_eq!(first["status"], "accepted");
        let (again, host) = hand_off(vec![host.take_receipts()]);
        assert_eq!(again["status"], "rejected");
        assert!(host.log.routed.is_empty());
        let codes: Vec<&str> = host.log.rejected.iter().map(|t| t.code.as_str()).collect();
        assert_eq!(codes, ["duplicate_handoff"]);
    }

    /// The answer kept for a replay says the same: the text is not known, not empty.
    #[test]
    fn a_file_of_the_person_that_was_not_read_is_unknown_not_empty() {
        let mut scope = personal_scope();
        let setup = json!({
            "rule": "~/.claude/CLAUDE.md",
            "settings": [],
            "skills": {},
            "skill_root": "~/.claude/skills",
            "repo_skills": [],
        });
        let personal = BTreeMap::from([(crate::local::OWNER, setup)]);
        scope.context.personal = serde_json::from_value(json!(personal)).unwrap();
        let floor = TeamFloor::local(std::num::NonZeroU32::MIN);
        let mut host = ScopeHost::new(scope, floor, None, None, Vec::new());
        let args = json!({"target": {"kind": "personal_rule"}, "citations": ["sess-a", "sess-b"]});
        let call: ToolCall = serde_json::from_value(json!({ "resolve_target": args })).unwrap();
        for _ in 0..2 {
            let resolved = json!(host.call("c", call.clone()).unwrap());
            assert_eq!(resolved["status"], "resolved");
            for unknown in ["base_text", "base_tokens", "remaining_growth_tokens"] {
                assert_eq!(resolved[unknown], Value::Null);
            }
            host.request.turn = 0;
        }
    }
}
