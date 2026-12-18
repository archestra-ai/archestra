//! The host end of the curator agent's Unix socket: model turns go to the meter's model, the host
//! tools `resolve_target`/`submit_proposal` go through `dreamer_core::sink` against the scope's
//! `BatchContext`. The same frames the backend serves.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use dreamer_core::CanonicalRepo;
use dreamer_core::checkout;
use dreamer_core::eligibility::TeamFloor;
use dreamer_core::fit::Edit;
use dreamer_core::sink::{
    self, BatchContext, ChangeKind, ContentHash, Destination, FrozenTarget, GroundingKind, OwnerId,
    PieceKey, ProposalDraft, Resolved, Routed, SinkLedger, TargetRef,
};
use dreamer_curator_agent::ipc::{
    self, BearerToken, ChatTurnReply, ChatTurnRequest, HostToolName, HostToolRequest,
    ResolveTargetArgs, ResolveTargetResult, SubmitProposalArgs, SubmitProposalResult, WireUsage,
};
use serde::Serialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};

use crate::artifacts::Artifacts;
use crate::llm::{ChatRequest, Llm, Metered, Stage};
use crate::local::Snapshot;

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

#[derive(Debug, Default, Serialize)]
pub struct ScopeLog {
    pub routed: Vec<Routed>,
    pub rejected: Vec<Turned>,
    pub abstained: Vec<Turned>,
    /// Frames the host could not serve; each ends the agent's run.
    pub failures: Vec<String>,
}

/// One scope's sink state across the agent's tool calls.
pub struct ScopeHost {
    ctx: BatchContext,
    floor: TeamFloor,
    ledger: SinkLedger,
    /// What `resolve_target` returned per target, which `submit` must match.
    resolved: BTreeMap<String, Resolved>,
    repo: Option<CanonicalRepo>,
    owner: OwnerId,
    snapshot: Option<Arc<Snapshot>>,
    /// Grounding values already looked up in the snapshot.
    looked_up: BTreeSet<String>,
    pub log: ScopeLog,
}

impl ScopeHost {
    pub fn new(
        ctx: BatchContext,
        floor: TeamFloor,
        owner: OwnerId,
        snapshot: Option<Arc<Snapshot>>,
    ) -> Self {
        Self {
            repo: ctx.checkout.as_ref().map(|c| c.repo.clone()),
            ctx,
            floor,
            ledger: SinkLedger::default(),
            resolved: BTreeMap::new(),
            owner,
            snapshot,
            looked_up: BTreeSet::new(),
            log: ScopeLog::default(),
        }
    }

    fn sink_target(&self, target: &ipc::TargetRef) -> Result<TargetRef, sink::Abstain> {
        let repo = || self.repo.clone().ok_or(sink::Abstain::NoCheckout);
        let owner = self.owner.clone();
        Ok(match target.clone() {
            ipc::TargetRef::RepoFile { rel_path } => TargetRef::RepoFile {
                repo: repo()?,
                rel_path,
            },
            ipc::TargetRef::RepoSkill { skill_path } => TargetRef::RepoSkill {
                repo: repo()?,
                skill_path,
            },
            ipc::TargetRef::PersonalSettings { path } => {
                TargetRef::PersonalSettings { owner, path }
            }
            ipc::TargetRef::PersonalSkill { name } => TargetRef::PersonalSkill { owner, name },
            ipc::TargetRef::PersonalRule => TargetRef::PersonalRule { owner },
        })
    }

    /// Freezes a repo file the first time a target names it: the snapshot is pinned, so a late
    /// freeze reads the same text an up-front one would. A file too large or not text is no
    /// base: the target abstains with why.
    fn freeze(&mut self, target: &TargetRef) -> Result<(), checkout::BaseUnreadable> {
        let (Some(snapshot), Some(checkout)) = (&self.snapshot, &self.ctx.checkout) else {
            return Ok(());
        };
        let Some(path) = checkout::base_path(checkout, target) else {
            return Ok(());
        };
        let destination = Destination::Repo {
            repo: checkout.repo.clone(),
            path: path.clone(),
        };
        if self.ctx.frozen.iter().any(|f| f.destination == destination) {
            return Ok(());
        }
        if let Some(text) = snapshot.base(&path).transpose()? {
            self.ctx.frozen.push(FrozenTarget {
                destination,
                hash: ContentHash::of_text(&text),
                text,
                protected: Vec::new(),
            });
        }
        Ok(())
    }

    /// Indexes the draft's grounding values: a fact when it occurs in a tracked file, documented
    /// when it occurs in README, docs, skills or rule files (D41).
    fn index_grounding(&mut self, draft: &ProposalDraft) {
        let Some(snapshot) = self.snapshot.clone() else {
            return;
        };
        for checkout::Lookup { value, .. } in checkout::lookups(&draft.grounding) {
            if !self.looked_up.insert(value.clone()) {
                continue;
            }
            let (in_repo, in_docs) = snapshot.occurrences(&value);
            if in_repo && let Some(checkout) = &mut self.ctx.checkout {
                checkout.facts.insert(value.clone());
            }
            if in_docs {
                self.ctx.documented.insert(value);
            }
        }
    }

    pub fn resolve_target(&mut self, args: ResolveTargetArgs) -> ResolveTargetResult {
        let shown = json!(args.target);
        let abstain = |host: &mut Self, abstain: sink::Abstain| {
            let reason = abstain.to_string();
            host.log.abstained.push(Turned {
                target: shown.clone(),
                code: code_of(&abstain),
                reason: reason.clone(),
                insight_ids: Vec::new(),
                edits: Vec::new(),
            });
            ResolveTargetResult::Abstain { reason }
        };
        let target = match self.sink_target(&args.target) {
            Ok(target) => target,
            Err(a) => return abstain(self, a),
        };
        if let Err(unreadable) = self.freeze(&target) {
            let reason = unreadable.to_string();
            self.log.abstained.push(Turned {
                target: shown,
                code: reason.split(':').next().unwrap_or_default().to_owned(),
                reason: reason.clone(),
                insight_ids: Vec::new(),
                edits: Vec::new(),
            });
            return ResolveTargetResult::Abstain { reason };
        }
        let citations = piece_keys(&args.citations);
        match sink::resolve(&target, &citations, &self.ledger, &self.ctx, self.floor) {
            Ok(resolved) => {
                let result = ResolveTargetResult::Resolved {
                    destination: resolved.destination.to_string(),
                    base_text: resolved.base.text().to_owned(),
                    base_hash: match &resolved.base {
                        sink::Base::Existing { hash, .. } => hash.0.clone(),
                        sink::Base::New | sink::Base::Unread => String::new(),
                    },
                    remaining_budget_lines: resolved.remaining_budget.0,
                };
                self.resolved.insert(target_key(&target), resolved);
                result
            }
            Err(a) => abstain(self, a),
        }
    }

    pub fn submit_proposal(&mut self, args: SubmitProposalArgs) -> SubmitProposalResult {
        let shown = json!(args.target);
        let insight_ids: Vec<String> = args.insight_ids.iter().map(|i| i.0.clone()).collect();
        let edits: Vec<Edit> = args.edits.iter().cloned().map(edit_of).collect();
        let reject = |host: &mut Self, code: String, reason: String| {
            host.log.rejected.push(Turned {
                target: shown.clone(),
                code,
                reason: reason.clone(),
                insight_ids: insight_ids.clone(),
                edits: edits.clone(),
            });
            SubmitProposalResult::Rejected { reason }
        };
        let target = match self.sink_target(&args.target) {
            Ok(target) => target,
            Err(a) => return reject(self, code_of(&a), a.to_string()),
        };
        let draft = draft_of(args, target);
        let Some(resolved) = self.resolved.get(&target_key(&draft.target)).cloned() else {
            return reject(
                self,
                "not_resolved".into(),
                "call resolve_target for this target first".into(),
            );
        };
        self.index_grounding(&draft);
        match sink::submit(&draft, &resolved, &mut self.ledger, &self.ctx, self.floor) {
            Ok(routed) => {
                let proposal_ref = routed.fingerprint.0.chars().take(12).collect();
                self.log.routed.push(routed);
                SubmitProposalResult::Accepted { proposal_ref }
            }
            Err(rejected) => reject(self, code_of(&rejected), rejected.to_string()),
        }
    }
}

fn edit_of(e: ipc::EditPart) -> Edit {
    match e.old.is_empty() {
        true => Edit::Append { text: e.new },
        false => Edit::Replace {
            anchor: e.old,
            with: e.new,
        },
    }
}

fn draft_of(args: SubmitProposalArgs, target: TargetRef) -> ProposalDraft {
    ProposalDraft {
        change: match args.change {
            ipc::Change::Rule => ChangeKind::Rule,
            ipc::Change::SkillEdit => ChangeKind::SkillEdit,
            ipc::Change::NewSkill => ChangeKind::NewSkill,
            ipc::Change::Setup => ChangeKind::Setup,
        },
        target,
        edits: args.edits.into_iter().map(edit_of).collect(),
        references: args
            .references
            .into_iter()
            .map(|r| sink::SkillReference {
                file: r.file,
                text: r.text,
            })
            .collect(),
        citations: piece_keys(&args.citations),
        grounding: args
            .grounding
            .into_iter()
            .map(|g| sink::Grounding {
                kind: match g.kind {
                    ipc::GroundingKind::Path => GroundingKind::Path,
                    ipc::GroundingKind::Command => GroundingKind::Command,
                    ipc::GroundingKind::Script => GroundingKind::Script,
                    ipc::GroundingKind::Env => GroundingKind::Env,
                    ipc::GroundingKind::Flag => GroundingKind::Flag,
                    ipc::GroundingKind::Skill => GroundingKind::Skill,
                    ipc::GroundingKind::Table => GroundingKind::Table,
                    ipc::GroundingKind::Route => GroundingKind::Route,
                },
                value: g.value,
            })
            .collect(),
        insight_ids: args
            .insight_ids
            .into_iter()
            .map(|i| sink::InsightId(i.0))
            .collect(),
        rationale: args.rationale,
    }
}

fn piece_keys(keys: &[ipc::PieceKey]) -> Vec<PieceKey> {
    keys.iter().map(|k| PieceKey(k.0.clone())).collect()
}

fn target_key(target: &TargetRef) -> String {
    json!(target).to_string()
}

/// The `code` tag the sink's errors serialize with.
fn code_of(error: &impl Serialize) -> String {
    serde_json::to_value(error)
        .ok()
        .and_then(|v| v.get("code").and_then(Value::as_str).map(str::to_owned))
        .unwrap_or_else(|| "unknown".into())
}

// ---------------------------------------------------------------------------------------------
// The socket

/// A scope's Curator turns and sink outcomes under `curator/<scope>/`, written as each comes.
pub struct TurnLog {
    artifacts: Artifacts,
    dir: String,
    turns: AtomicUsize,
}

impl TurnLog {
    pub fn new(artifacts: Artifacts, dir: String) -> Self {
        Self {
            artifacts,
            dir,
            turns: AtomicUsize::new(0),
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
    let invalid = || format!("invalid {:?} arguments", request.host_tool);
    let result = match request.host_tool {
        HostToolName::ResolveTarget => {
            let args = serde_json::from_value(request.args.clone()).map_err(|_| invalid())?;
            json!(lock(host).resolve_target(args))
        }
        HostToolName::SubmitProposal => {
            let args = serde_json::from_value(request.args.clone()).map_err(|_| invalid())?;
            json!(lock(host).submit_proposal(args))
        }
    };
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
                // The sink is pure, but grounding lookups run `git grep`: off the runtime.
                let host = Arc::clone(&self.host);
                let reply = tokio::task::spawn_blocking(move || host_tool(&host, frame))
                    .await
                    .map_err(|e| format!("the host tool panicked: {e}"))?;
                self.log.sink(&lock(&self.host).log);
                reply
            }
            false => self.model_turn(frame).await,
        }
    }

    async fn model_turn(&self, frame: Value) -> Result<Value, String> {
        let request: ChatTurnRequest =
            serde_json::from_value(frame).map_err(|_| "invalid model turn frame".to_owned())?;
        let tools: Vec<&str> = request.tools.iter().map(|t| t.name.as_str()).collect();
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
    use nitpicker_agent::llm::CacheBreakpoints;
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
}
