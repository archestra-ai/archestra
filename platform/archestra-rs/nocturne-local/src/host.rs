//! The host end of the curator agent's Unix socket: model turns go to the meter's model, the host
//! tools `resolve_target`/`submit_proposal` go through `nocturne_core::sink` against the scope's
//! `BatchContext`. The same frames the backend serves.

use std::collections::{BTreeMap, BTreeSet};
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};

use nocturne_core::CanonicalRepo;
use nocturne_core::checkout;
use nocturne_core::eligibility::TeamFloor;
use nocturne_core::fit::{Edit, LineRange};
use nocturne_core::later_edit::{self, BlameCheck, RangeBlame};
use nocturne_core::sink::{
    self, BatchContext, ChangeKind, ContentHash, Destination, FrozenTarget, GroundingKind,
    IntentKey, OwnerId, PersonalPath, PieceKey, ProposalDraft, RepoPath, Resolved, Routed,
    SinkLedger, TargetRef,
};
use nocturne_curator_agent::claude::{AgentReport, CallObserver};
use nocturne_curator_agent::ipc::{
    self, BearerToken, ChatTurnReply, ChatTurnRequest, HostToolName, HostToolRequest,
    ResolveTargetArgs, ResolveTargetResult, SubmitProposalArgs, SubmitProposalResult, TurnPurpose,
    WireMessage, WireUsage,
};
use serde::Serialize;
use serde_json::{Value, json};
use tokio::io::{AsyncBufReadExt, AsyncReadExt, AsyncWriteExt, BufReader};
use tokio::net::{UnixListener, UnixStream};

use crate::artifacts::Artifacts;
use crate::llm::{ChatReply, ChatRequest, Llm, LlmError, Metered, Stage, Usage};
use crate::local::Snapshot;
use crate::store::Store;
use crate::store::types::NewTurn;
use nocturne_core::decisions::{DecisionScore, UnansweredCall};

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

/// What `resolve_target` answered for one target.
#[derive(Clone)]
enum Receipt {
    File(Box<Resolved>),
    Scope(Box<sink::ResolvedScope>),
}

/// One scope's sink state across the agent's tool calls.
pub struct ScopeHost {
    ctx: BatchContext,
    floor: TeamFloor,
    ledger: SinkLedger,
    /// What `resolve_target` returned per target, which `submit` must match.
    resolved: BTreeMap<String, Receipt>,
    repo: Option<CanonicalRepo>,
    owner: OwnerId,
    snapshot: Option<Arc<Snapshot>>,
    /// Grounding values already looked up in the snapshot.
    looked_up: BTreeSet<String>,
    /// Blame's answer per range of a file at the pinned commit; `None` when it had none.
    blamed: BTreeMap<(RepoPath, LineRange), Option<String>>,
    /// When each of the person's own files last changed, read with its pinned text.
    modified: BTreeMap<PersonalPath, String>,
    /// The issues earlier scopes of the run handed off: a person's handoff has one issue key
    /// whichever repository scope routes it.
    handed_off: BTreeSet<IntentKey>,
    pub log: ScopeLog,
}

impl ScopeHost {
    pub fn new(
        ctx: BatchContext,
        floor: TeamFloor,
        owner: OwnerId,
        snapshot: Option<Arc<Snapshot>>,
        modified: BTreeMap<PersonalPath, String>,
        handed_off: BTreeSet<IntentKey>,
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
            blamed: BTreeMap::new(),
            modified,
            handed_off,
            log: ScopeLog::default(),
        }
    }

    /// When an existing personal base last changed on the person's computer: a hint, never a
    /// reason to turn a draft away.
    fn base_mtime(&self, resolved: &Resolved) -> Option<String> {
        match (&resolved.destination, &resolved.base) {
            (Destination::Personal { path, .. }, sink::Base::Existing { .. }) => {
                self.modified.get(path).cloned()
            }
            _ => None,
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
            ipc::TargetRef::RepoHandoff => TargetRef::RepoHandoff { repo: repo()? },
            ipc::TargetRef::PersonalHandoff => TargetRef::PersonalHandoff { owner },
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
        let abstain = |host: &mut Self, code: String, reason: String| {
            host.log.abstained.push(Turned {
                target: shown.clone(),
                code,
                reason: reason.clone(),
                insight_ids: Vec::new(),
                edits: Vec::new(),
            });
            ResolveTargetResult::Abstain { reason }
        };
        let target = match self.sink_target(&args.target) {
            Ok(target) => target,
            Err(a) => return abstain(self, code_of(&a), a.to_string()),
        };
        if let Err(unreadable) = self.freeze(&target) {
            let reason = unreadable.to_string();
            let code = reason.split(':').next().unwrap_or_default().to_owned();
            return abstain(self, code, reason);
        }
        let citations = piece_keys(&args.citations);
        let resolved = match &target {
            TargetRef::RepoHandoff { .. } | TargetRef::PersonalHandoff { .. } => {
                sink::resolve_scope(&target, &citations, &self.ctx, self.floor)
                    .map(|r| Receipt::Scope(Box::new(r)))
            }
            TargetRef::RepoFile { .. }
            | TargetRef::RepoSkill { .. }
            | TargetRef::PersonalSettings { .. }
            | TargetRef::PersonalSkill { .. }
            | TargetRef::PersonalRule { .. } => {
                sink::resolve(&target, &citations, &self.ledger, &self.ctx, self.floor)
                    .map(|r| Receipt::File(Box::new(r)))
            }
        };
        match resolved {
            Ok(receipt) => {
                let result = match &receipt {
                    Receipt::File(resolved) => ResolveTargetResult::Resolved {
                        destination: resolved.destination.to_string(),
                        base_state: match resolved.base.state() {
                            sink::BaseState::Existing => ipc::BaseState::Existing,
                            sink::BaseState::New => ipc::BaseState::New,
                            sink::BaseState::Unread => ipc::BaseState::Unread,
                        },
                        base_text: match &resolved.base {
                            sink::Base::Existing { text, .. } => Some(text.clone()),
                            sink::Base::New => Some(String::new()),
                            sink::Base::Unread => None,
                        },
                        base_hash: match &resolved.base {
                            sink::Base::Existing { hash, .. } => Some(hash.0.clone()),
                            sink::Base::New | sink::Base::Unread => None,
                        },
                        base_tokens: resolved.base_tokens,
                        context_cap_tokens: resolved.context_cap_tokens,
                        remaining_budget_tokens: resolved.remaining_budget_tokens,
                        remaining_growth_tokens: resolved.remaining_growth_tokens,
                        protected: protected_lines(resolved.protection.as_ref()),
                        base_mtime: self.base_mtime(resolved),
                    },
                    Receipt::Scope(resolved) => ResolveTargetResult::ResolvedScope {
                        destination: resolved.destination.to_string(),
                        budget_tokens: resolved.budget_tokens.0,
                    },
                };
                self.resolved.insert(target_key(&target), receipt);
                result
            }
            Err(a) => abstain(self, code_of(&a), a.to_string()),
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
        let targets = self.sink_target(&args.target).and_then(|primary| {
            let additional = args
                .additional_files
                .iter()
                .map(|f| self.sink_target(&f.target))
                .collect::<Result<Vec<_>, _>>()?;
            Ok((primary, additional))
        });
        let (primary, additional) = match targets {
            Ok(targets) => targets,
            Err(a) => return reject(self, code_of(&a), a.to_string()),
        };
        let receipts: Option<Vec<Receipt>> = std::iter::once(&primary)
            .chain(&additional)
            .map(|t| self.resolved.get(&target_key(t)).cloned())
            .collect();
        let Some(receipts) = receipts else {
            return reject(
                self,
                "not_resolved".into(),
                "call resolve_target for every target first, each additional file too".into(),
            );
        };
        let draft = draft_of(args, primary, additional);
        self.index_grounding(&draft);
        let additional: Vec<Resolved> = receipts[1..]
            .iter()
            .filter_map(|r| match r {
                Receipt::File(resolved) => Some(resolved.as_ref().clone()),
                Receipt::Scope(_) => None,
            })
            .collect();
        // Into a scratch ledger: the scope's own takes the edits only once every check passed.
        let mut ledger = self.ledger.clone();
        let routed = match &receipts[0] {
            Receipt::File(resolved) => sink::submit(
                &draft,
                resolved,
                &additional,
                &mut ledger,
                &self.ctx,
                self.floor,
            ),
            Receipt::Scope(resolved) => {
                sink::submit_handoff(&draft, resolved, &self.ctx, self.floor)
            }
        };
        // A handoff takes no ledger room, so only its issue keeps a run from handing the same
        // problem to the same owner twice, in this scope or an earlier one; as the hosted
        // Curator does.
        let repeated = |r: &sink::Routed| {
            r.change == ChangeKind::Handoff
                && (self.handed_off.contains(&r.intent_key)
                    || self.log.routed.iter().any(|p| {
                        p.routed.change == ChangeKind::Handoff
                            && p.routed.intent_key == r.intent_key
                    }))
        };
        match routed {
            Ok(routed) if repeated(&routed) => reject(
                self,
                "duplicate_handoff".into(),
                "this run already handed this problem off to the same owner".into(),
            ),
            Ok(routed) => match self.later_edit(&routed) {
                Err(rejected) => reject(self, code_of(&rejected), rejected.to_string()),
                Ok(()) => {
                    self.ledger = ledger;
                    let proposal_ref = routed.fingerprint.0.chars().take(12).collect();
                    self.log.routed.push(Proposal {
                        routed,
                        decision_score: None,
                        decision_failure: None,
                    });
                    SubmitProposalResult::Accepted { proposal_ref }
                }
            },
            Err(rejected) => reject(self, code_of(&rejected), rejected.to_string()),
        }
    }

    /// Whether a commit edited lines the routed draft rewrites after the newest failure it
    /// cites; blamed at the pinned commit, each range once per scope.
    fn later_edit(&mut self, routed: &Routed) -> Result<(), sink::Rejected> {
        // Without the shallow boundary, a boundary commit's date would pass as known.
        let Some((snapshot, Some(shallow))) = self.snapshot.as_ref().map(|s| (s, &s.shallow))
        else {
            return Ok(());
        };
        // Edits the fit accepted always locate their anchors; were one not to, its lines would be
        // unknown, which blames nothing.
        let Ok(Some(plan)) = later_edit::plan(routed, &self.ctx) else {
            return Ok(());
        };
        let mut blames = Vec::new();
        for file in plan.files {
            for range in file.ranges {
                let porcelain = self
                    .blamed
                    .entry((file.path.clone(), range))
                    .or_insert_with(|| snapshot.blame(&file.path, range))
                    .clone();
                blames.push(RangeBlame {
                    path: file.path.clone(),
                    porcelain,
                });
            }
        }
        later_edit::check(&BlameCheck {
            evidence_day: plan.evidence_day,
            shallow: shallow.clone(),
            blames,
        })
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

/// `additional` are the sink targets of `args.additional_files`, in order.
fn draft_of(
    args: SubmitProposalArgs,
    target: TargetRef,
    additional: Vec<TargetRef>,
) -> ProposalDraft {
    ProposalDraft {
        change: match args.change {
            ipc::Change::Rule => ChangeKind::Rule,
            ipc::Change::SkillEdit => ChangeKind::SkillEdit,
            ipc::Change::NewSkill => ChangeKind::NewSkill,
            ipc::Change::Setup => ChangeKind::Setup,
            ipc::Change::Handoff => ChangeKind::Handoff,
        },
        target,
        edits: args.edits.into_iter().map(edit_of).collect(),
        additional_files: args
            .additional_files
            .into_iter()
            .zip(additional)
            .map(|(f, target)| sink::FileEdits {
                target,
                edits: f.edits.into_iter().map(edit_of).collect(),
            })
            .collect(),
        handoff: args.handoff.map(|h| sink::HandoffBrief {
            title: h.title,
            owner: match h.owner {
                ipc::HandoffOwner::CodingAgent => sink::HandoffOwner::CodingAgent,
                ipc::HandoffOwner::Human => sink::HandoffOwner::Human,
            },
            problem: h.problem,
            recommended_action: h.recommended_action,
            done_condition: h.done_condition,
        }),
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
                    ipc::GroundingKind::Evidence => GroundingKind::Evidence,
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
                let call_id = frame
                    .get("toolCallId")
                    .and_then(Value::as_str)
                    .map(str::to_owned);
                // The sink is pure, but grounding lookups run `git grep`: off the runtime.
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

/// The protected lines the agent is shown: `None` while they are not known.
fn protected_lines(protection: Option<&sink::Protection>) -> Option<ipc::ProtectedLines> {
    match protection? {
        sink::Protection::Known { ranges, lines, .. } => Some(ipc::ProtectedLines {
            ranges: ranges
                .iter()
                .map(|r| ipc::ProtectedRange {
                    start: r.start,
                    end: r.end,
                })
                .collect(),
            lines: *lines,
        }),
        sink::Protection::Unknown { .. } => None,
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

    /// Two pieces of the person's, behind one insight: what a personal handoff rests on.
    fn personal_ctx() -> BatchContext {
        let piece = |day: &str| {
            json!({
                "owner": crate::local::OWNER,
                "day": day,
                "repo": "",
                "friction": {"tool_errors": 2, "user_interruptions": 1},
                "evidence": "reran the suite by hand with DEMO_STRICT_MODE set",
            })
        };
        serde_json::from_value(json!({
            "org": "local",
            "run_day": "2026-12-03",
            "citations": {"sess-a": piece("2026-12-01"), "sess-b": piece("2026-12-02")},
            "insights": {"I001": ["sess-a", "sess-b"]},
            "insight_problems": {"I001": ["sess-a", "sess-b"]},
            "corpus": {"eligible_pieces": 2, "uploaders": 1},
            "weight": nocturne_core::weight::WeightConfig::default(),
            "batch_budget_tokens": 4000,
            "checkout": null,
        }))
        .unwrap()
    }

    /// A scope's host that hands the person the same issue off.
    fn hand_off(handed_off: BTreeSet<IntentKey>) -> (SubmitProposalResult, ScopeHost) {
        let mut host = ScopeHost::new(
            personal_ctx(),
            TeamFloor::local(std::num::NonZeroU32::MIN),
            OwnerId(crate::local::OWNER.to_owned()),
            None,
            BTreeMap::new(),
            handed_off,
        );
        let resolved = host.resolve_target(
            serde_json::from_value(json!({
                "target": {"kind": "personal_handoff"},
                "citations": ["sess-a", "sess-b"],
            }))
            .unwrap(),
        );
        assert!(
            matches!(resolved, ResolveTargetResult::ResolvedScope { .. }),
            "{resolved:?}"
        );
        let submitted = host.submit_proposal(
            serde_json::from_value(json!({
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
            }))
            .unwrap(),
        );
        (submitted, host)
    }

    #[test]
    fn a_handoff_an_earlier_scope_of_the_run_accepted_is_a_duplicate() {
        let (first, host) = hand_off(BTreeSet::new());
        assert!(
            matches!(first, SubmitProposalResult::Accepted { .. }),
            "{first:?}"
        );
        let accepted = BTreeSet::from([host.log.routed[0].routed.intent_key.clone()]);
        let (again, host) = hand_off(accepted);
        assert!(
            matches!(&again, SubmitProposalResult::Rejected { .. }),
            "{again:?}"
        );
        assert!(host.log.routed.is_empty());
        let codes: Vec<&str> = host.log.rejected.iter().map(|t| t.code.as_str()).collect();
        assert_eq!(codes, ["duplicate_handoff"]);
    }
}
