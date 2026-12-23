//! The Curator's host tools, `resolve_target` and `submit_proposal`: everything they decide, for
//! the hosted and the local Curator alike. [`step`] is pure: when it lacks a fact it answers with
//! what it [`Need`]s, the host adds that to the [`Facts`] and asks again, until the call is
//! [`ToolStep::Done`] with the answer and the [`Receipt`] to keep.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::checkout::{self, CheckoutIndex};
use crate::corpus::PieceKey;
use crate::eligibility::TeamFloor;
use crate::fit::{Edit, LineRange, Spent};
use crate::later_edit::{self, BlameCheck, CommitId, RangeBlame};
use crate::partition::InsightId;
use crate::policy::{PolicyDraft, PolicyRefusal, Replay};
use crate::sink::{
    self, Base, BatchContext, ChangeKind, ContentHash, Destination, FrozenTarget, Grounding,
    GroundingKind, HandoffBrief, IntentKey, LedgerTarget, OwnerId, ProposalDraft, Removal,
    RemovalReason, RepoPath, Resolved, ResolvedScope, Routed, SinkLedger, SkillReference,
    TargetRef,
};
use crate::{Audience, CanonicalRepo};

// ---------------------------------------------------------------------------------------------
// The tools as the agent calls them

/// Where a change would land. The host fills in the repo from the scope, and a personal
/// target's owner from the scope or from the one person the citations come from.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum AgentTarget {
    RepoFile {
        rel_path: String,
    },
    RepoSkill {
        skill_path: String,
    },
    PersonalSettings {
        path: String,
    },
    PersonalSkill {
        name: String,
    },
    PersonalRule,
    /// A handoff for the repository's team: no file.
    RepoHandoff,
    /// A handoff for one person alone: no file. The host fills in the owner like a personal
    /// target's.
    PersonalHandoff,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct ResolveTargetArgs {
    pub target: AgentTarget,
    pub citations: Vec<PieceKey>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum ResolveTargetResult {
    Resolved {
        destination: String,
        /// The target's text at the pinned commit; edits anchor on it. Empty for a new file;
        /// `None` for a personal file whose text the host has not got, so only appends fit. A
        /// receipt keeps none.
        #[serde(default)]
        base_text: Option<String>,
        base_hash: String,
        /// `T`: estimated tokens of `base_text`; `None` when the text is not known.
        base_tokens: Option<u32>,
        /// How many tokens the change may insert or rewrite; deletions cost nothing. `None`, as
        /// the growth below, is no limit: a file no agent loads, such as a script or a config.
        remaining_budget_tokens: Option<u32>,
        /// How many tokens the file may grow by, net; deletions in the same change free room.
        /// `None` beside a budget: it rests on the unknown size of an unread file.
        remaining_growth_tokens: Option<u32>,
        /// A personal file's only, when its person's program sent it: when the file last
        /// changed on their computer, as an ISO 8601 time. A hint that they may have changed it
        /// after the evidence, never a reason to reject.
        #[serde(default, skip_serializing_if = "Option::is_none")]
        #[cfg_attr(feature = "ts", ts(optional))]
        base_mtime: Option<String>,
    },
    /// A handoff target: a scope, with no file to edit.
    ResolvedScope {
        destination: String,
        budget_tokens: u32,
    },
    Abstain {
        reason: String,
    },
}

/// Replace `old` (unique in the base) with `new`; `old` empty appends `new`.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct EditPart {
    pub old: String,
    pub new: String,
}

impl From<&EditPart> for Edit {
    fn from(part: &EditPart) -> Self {
        let text = part.new.clone();
        match part.old.is_empty() {
            true => Self::Append { text },
            false => Self::Replace {
                anchor: part.old.clone(),
                with: text,
            },
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct SubmitProposalArgs {
    pub insight_ids: Vec<InsightId>,
    pub change: ChangeKind,
    pub target: AgentTarget,
    pub edits: Vec<EditPart>,
    /// Only for a new skill; the host caps each file like the entry point.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub references: Vec<SkillReference>,
    /// Only for a repository: a setup's other files, or the guidance files a rule or a skill
    /// change takes text out of.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub additional_files: Vec<AgentFileEdits>,
    /// Why the text the edits take out may go.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub removals: Vec<Removal>,
    /// Required for a handoff, absent otherwise.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub handoff: Option<HandoffBrief>,
    pub citations: Vec<PieceKey>,
    pub grounding: Vec<Grounding>,
    pub rationale: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct AgentFileEdits {
    pub target: AgentTarget,
    pub edits: Vec<EditPart>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "status", rename_all = "snake_case", deny_unknown_fields)]
pub enum SubmitProposalResult {
    Accepted { proposal_ref: String },
    Rejected { reason: String },
}

// ---------------------------------------------------------------------------------------------
// What the host keeps and asks

/// A tool call as the host keeps it: a call made again gets the same answer, and the receipts of
/// a scope are its ledger.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(
    tag = "tool",
    rename_all = "snake_case",
    rename_all_fields = "camelCase"
)]
pub enum Receipt {
    ResolveTarget {
        turn: u32,
        call_id: String,
        /// The placed target's JSON, or that of why it has no place.
        target: String,
        /// Without the base's text, as `resolved`: it is read again from the pinned files.
        result: ResolveTargetResult,
        resolved: Option<Resolved>,
        #[serde(default)]
        #[cfg_attr(feature = "ts", ts(optional = nullable))]
        resolved_scope: Option<ResolvedScope>,
    },
    SubmitProposal {
        turn: u32,
        call_id: String,
        result: SubmitProposalResult,
        routed: Option<Routed>,
        /// This scope's own ledger after this receipt; `None` when it did not change.
        ledger: Option<SinkLedger>,
    },
}

impl Receipt {
    pub fn routed(&self) -> Option<&Routed> {
        match self {
            Self::ResolveTarget { .. } => None,
            Self::SubmitProposal { routed, .. } => routed.as_ref(),
        }
    }
}

/// A repository scope's checkout at its pinned commit.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct PinnedCheckout {
    pub commit: String,
    pub index: CheckoutIndex,
    /// The commits at the clone's shallow boundary, whose dates are not when a line changed;
    /// none for a full history, `None` when they could not be read.
    pub shallow: Option<Vec<CommitId>>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ToolScope {
    /// The scope's context as planned: [`step`] adds the checkout and what the facts say.
    pub context: BatchContext,
    /// `None` for a personal scope, or a repo the host could not check out.
    pub checkout: Option<PinnedCheckout>,
    /// The person of a personal scope.
    pub owner: Option<OwnerId>,
    /// When each person's own files last changed on their computer, by path.
    pub modified: BTreeMap<OwnerId, BTreeMap<String, String>>,
}

/// One tool call of the scope `scope`, whose receipts are `run[at]`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ToolRequest {
    pub scope: ToolScope,
    /// Every scope's receipts, in the run's order: a person's files take edits from several.
    pub run: Vec<Vec<Receipt>>,
    pub at: usize,
    pub facts: Facts,
    /// The ordinal of the model turn that made the call: a provider may reuse ids across turns.
    pub turn: u32,
    pub call_id: String,
    pub call: ToolCall,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ToolCall {
    ResolveTarget(ResolveTargetArgs),
    SubmitProposal(Box<SubmitProposalArgs>),
}

/// What the host found so far. `bases` and `git` hold for the whole scope; the others for one
/// call, as does a git run that failed.
#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Facts {
    pub bases: Vec<BaseRead>,
    pub git: Vec<GitRun>,
    pub pending_handoff: Option<bool>,
    pub proposed_before: Option<bool>,
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub replay: Option<Replay>,
}

/// A tracked file read as a base: its text, why it cannot be one, or neither when it could not
/// be read.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct BaseRead {
    pub path: RepoPath,
    pub text: Option<String>,
    pub unfit: Option<String>,
}

/// A local git command in the checkout, within its bounds.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct GitCall {
    pub args: Vec<String>,
    pub timeout_ms: u32,
    pub max_bytes: u32,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct GitRun {
    pub args: Vec<String>,
    /// `None` when it could not run, or ran past a bound.
    pub code: Option<i32>,
    pub stdout: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ToolStep {
    Need(Need),
    Done(Box<Done>),
}

/// The facts a call waits for.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum Need {
    /// Each file's `BaseRead`.
    Bases(Vec<RepoPath>),
    /// Each command's `GitRun`.
    Git(Vec<GitCall>),
    /// `pending_handoff`: whether an earlier run's handoff of this issue to this person is
    /// still pending.
    PendingHandoff { intent_key: IntentKey },
    /// `proposed_before`: whether an earlier run proposed exactly this change.
    ProposedBefore {
        audience: Audience,
        fingerprint: sink::Fingerprint,
    },
    /// `replay`: how the draft's traces go on the policy as it is and with the draft's rules.
    Replay(PolicyDraft),
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Done {
    pub result: ToolResult,
    /// To keep with the scope's; `None` when the call was answered before.
    pub receipt: Option<Receipt>,
    /// The machine code of an abstention or a rejection.
    pub refused: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(untagged)]
pub enum ToolResult {
    Resolve(ResolveTargetResult),
    Submit(SubmitProposalResult),
}

// ---------------------------------------------------------------------------------------------
// The decisions

/// Answers the call from the facts so far, or says which one is missing.
pub fn step(request: &ToolRequest, floor: TeamFloor) -> ToolStep {
    let tools = Tools { request, floor };
    let done = match &request.call {
        ToolCall::ResolveTarget(args) => tools.resolve_target(args),
        ToolCall::SubmitProposal(args) => tools.submit_proposal(args),
    };
    match done {
        Ok(done) => ToolStep::Done(Box::new(done)),
        Err(need) => ToolStep::Need(need),
    }
}

/// Why a call gets no yes: the code, and the words the agent reads.
#[derive(Clone)]
struct Refusal {
    code: String,
    reason: String,
}

impl Refusal {
    fn new(code: &str, reason: &str) -> Self {
        Self {
            code: code.to_owned(),
            reason: reason.to_owned(),
        }
    }

    /// A reason that starts with its code: `<code>: <words>`.
    fn coded(reason: &str) -> Self {
        Self::new(reason.split(':').next().unwrap_or_default(), reason)
    }

    /// A sink error as the agent reads it: its code, then its details as JSON.
    fn of(error: &impl Serialize) -> Self {
        // Serde writes the `code` tag first; the details keep the order of their fields.
        let json = serde_json::to_string(error).unwrap_or_default();
        let tagged = json.strip_prefix(r#"{"code":""#).unwrap_or(&json);
        let (code, details) = tagged.split_once('"').unwrap_or((tagged, ""));
        match details.strip_prefix(',') {
            Some(details) => Self::new(code, &format!("{code}: {{{details}")),
            None => Self::new(code, code),
        }
    }
}

/// What ends a call early.
enum Stop {
    Need(Need),
    Refused(Refusal),
}

impl From<Need> for Stop {
    fn from(need: Need) -> Self {
        Self::Need(need)
    }
}

impl From<Refusal> for Stop {
    fn from(refusal: Refusal) -> Self {
        Self::Refused(refusal)
    }
}

fn refused(code: &str, reason: &str) -> Stop {
    Stop::Refused(Refusal::new(code, reason))
}

/// The last resolve of a target, its base's text read again.
enum Found {
    File(Resolved),
    Scope(ResolvedScope),
}

const NO_CHECKOUT: &str = "no_checkout: this scope has no repository";
const NO_OWNER: &str = "foreign_evidence: a personal target cites one person's evidence only";
const BASE_CHANGED: &str = "base_changed: the target's file no longer has the text it was resolved with; call resolve_target again";

struct Tools<'a> {
    request: &'a ToolRequest,
    floor: TeamFloor,
}

/// A base's text as the agent reads it: none for a file whose text is not known.
fn known_text(base: &Base) -> Option<String> {
    (!matches!(base, Base::Unread)).then(|| base.text().to_owned())
}

impl Tools<'_> {
    fn receipts(&self) -> &[Receipt] {
        self.request
            .run
            .get(self.request.at)
            .map_or(&[], Vec::as_slice)
    }

    fn resolve_target(&self, args: &ResolveTargetArgs) -> Result<Done, Need> {
        let target = self.place(&args.target, &args.citations);
        // Read before a kept answer is given again: that one shows the base's text.
        let unfit = match &target {
            Ok(target) => self.freeze(std::slice::from_ref(target))?,
            Err(_) => None,
        };
        let kept = self.receipts().iter().find_map(|r| match r {
            Receipt::ResolveTarget {
                turn,
                call_id,
                result,
                resolved,
                ..
            } if self.is_call(*turn, call_id) => Some((result, resolved)),
            _ => None,
        });
        if let Some((result, resolved)) = kept {
            return Ok(Done {
                result: ToolResult::Resolve(self.answer_again(result, resolved.as_ref())),
                receipt: None,
                refused: None,
            });
        }

        let found = target
            .clone()
            .and_then(|target| match unfit {
                Some(reason) => Err(Refusal::coded(&reason)),
                None => Ok(target),
            })
            .and_then(|target| self.resolve(&target, &args.citations));
        let (result, refused) = match &found {
            Ok(Found::File(resolved)) => (self.answer(resolved), None),
            Ok(Found::Scope(scope)) => (
                ResolveTargetResult::ResolvedScope {
                    destination: scope.destination.to_string(),
                    budget_tokens: scope.budget_tokens.0,
                },
                None,
            ),
            Err(refusal) => (
                ResolveTargetResult::Abstain {
                    reason: refusal.reason.clone(),
                },
                Some(refusal.code.clone()),
            ),
        };
        let mut kept = result.clone();
        if let ResolveTargetResult::Resolved { base_text, .. } = &mut kept {
            *base_text = None;
        }
        let (resolved, resolved_scope) = match found {
            Ok(Found::File(mut resolved)) => {
                if let Base::Existing { text, .. } = &mut resolved.base {
                    text.clear();
                }
                (Some(resolved), None)
            }
            Ok(Found::Scope(scope)) => (None, Some(scope)),
            Err(_) => (None, None),
        };
        Ok(Done {
            receipt: Some(Receipt::ResolveTarget {
                turn: self.request.turn,
                call_id: self.request.call_id.clone(),
                target: match &target {
                    Ok(target) => json(target),
                    Err(refusal) => json(&refusal.reason),
                },
                result: kept,
                resolved,
                resolved_scope,
            }),
            result: ToolResult::Resolve(result),
            refused,
        })
    }

    fn resolve(&self, target: &TargetRef, citations: &[PieceKey]) -> Result<Found, Refusal> {
        let context = self.context(&Searched::default());
        match target {
            TargetRef::RepoHandoff { .. } | TargetRef::PersonalHandoff { .. } => {
                sink::resolve_scope(target, citations, &context, self.floor).map(Found::Scope)
            }
            TargetRef::RepoFile { .. }
            | TargetRef::RepoSkill { .. }
            | TargetRef::PersonalSettings { .. }
            | TargetRef::PersonalSkill { .. }
            | TargetRef::PersonalRule { .. } => {
                sink::resolve(target, citations, &self.ledger(), &context, self.floor)
                    .map(Found::File)
            }
        }
        .map_err(|abstain| Refusal::of(&abstain))
    }

    fn answer(&self, resolved: &Resolved) -> ResolveTargetResult {
        let (base_hash, base_mtime) = match (&resolved.base, &resolved.destination) {
            (Base::Existing { hash, .. }, Destination::Personal { owner, path }) => {
                let modified = self.request.scope.modified.get(owner);
                let at = modified.and_then(|files| files.get(path.as_str()));
                (hash.0.clone(), at.cloned())
            }
            (Base::Existing { hash, .. }, _) => (hash.0.clone(), None),
            (Base::New | Base::Unread, _) => (String::new(), None),
        };
        ResolveTargetResult::Resolved {
            destination: resolved.destination.to_string(),
            base_text: known_text(&resolved.base),
            base_hash,
            base_tokens: resolved.base_tokens,
            remaining_budget_tokens: resolved.remaining_budget_tokens,
            remaining_growth_tokens: resolved.remaining_growth_tokens,
            base_mtime,
        }
    }

    /// A kept resolve answer with its base's text.
    fn answer_again(
        &self,
        kept: &ResolveTargetResult,
        resolved: Option<&Resolved>,
    ) -> ResolveTargetResult {
        let mut result = kept.clone();
        if let ResolveTargetResult::Resolved { base_text, .. } = &mut result
            && let Some(resolved) = resolved
        {
            match self.with_text(resolved) {
                Ok(resolved) => *base_text = known_text(&resolved.base),
                Err(Refusal { reason, .. }) => return ResolveTargetResult::Abstain { reason },
            }
        }
        result
    }

    fn submit_proposal(&self, args: &SubmitProposalArgs) -> Result<Done, Need> {
        let kept = self.receipts().iter().find_map(|r| match r {
            Receipt::SubmitProposal {
                turn,
                call_id,
                result,
                ..
            } if self.is_call(*turn, call_id) => Some(result),
            _ => None,
        });
        if let Some(result) = kept {
            return Ok(Done {
                result: ToolResult::Submit(result.clone()),
                receipt: None,
                refused: None,
            });
        }
        let (result, routed, ledger, refused) = match self.route(args) {
            Ok((routed, ledger)) => (
                SubmitProposalResult::Accepted {
                    proposal_ref: routed.fingerprint.0.chars().take(12).collect(),
                },
                Some(routed),
                Some(ledger),
                None,
            ),
            Err(Stop::Refused(Refusal { code, reason })) => (
                SubmitProposalResult::Rejected { reason },
                None,
                None,
                Some(code),
            ),
            Err(Stop::Need(need)) => return Err(need),
        };
        Ok(Done {
            result: ToolResult::Submit(result.clone()),
            receipt: Some(Receipt::SubmitProposal {
                turn: self.request.turn,
                call_id: self.request.call_id.clone(),
                result,
                routed,
                ledger,
            }),
            refused,
        })
    }

    /// The draft routed by the sink, with the scope's own ledger that now holds its edits.
    fn route(&self, args: &SubmitProposalArgs) -> Result<(Routed, SinkLedger), Stop> {
        let mut targets = vec![self.place(&args.target, &args.citations)?];
        for file in &args.additional_files {
            targets.push(self.place(&file.target, &args.citations)?);
        }
        // A resumed run may reach a submission before it names the targets again. What a removal
        // says stands elsewhere is read there.
        let stated = args.removals.iter().filter_map(|r| match &r.because {
            RemovalReason::Stated { file, .. } => {
                let checkout = self.request.scope.checkout.as_ref()?;
                Some(TargetRef::RepoFile {
                    repo: checkout.index.checkout.repo.clone(),
                    rel_path: file.clone(),
                })
            }
            RemovalReason::Dead { .. } => None,
        });
        let read: Vec<TargetRef> = targets.iter().cloned().chain(stated).collect();
        self.freeze(&read)?;
        let primary = self.last_resolve(&targets[0])?.ok_or_else(|| {
            Refusal::new("not_resolved", "call resolve_target for this target first")
        })?;
        let mut additional = Vec::new();
        if matches!(primary, Found::File(_)) {
            for target in &targets[1..] {
                match self.last_resolve(target)? {
                    Some(Found::File(resolved)) => additional.push(resolved),
                    Some(Found::Scope(_)) | None => {
                        return Err(refused(
                            "not_resolved",
                            "call resolve_target for every additional file first, then submit",
                        ));
                    }
                }
            }
        }
        let mut targets = targets.into_iter();
        let draft = ProposalDraft {
            change: args.change,
            target: targets.next().expect("the draft's own target is first"),
            edits: args.edits.iter().map(Edit::from).collect(),
            references: args.references.clone(),
            additional_files: args
                .additional_files
                .iter()
                .zip(targets)
                .map(|(file, target)| sink::FileEdits {
                    target,
                    edits: file.edits.iter().map(Edit::from).collect(),
                })
                .collect(),
            removals: args.removals.clone(),
            handoff: args.handoff.clone(),
            citations: args.citations.clone(),
            grounding: args.grounding.clone(),
            insight_ids: args.insight_ids.clone(),
            rationale: args.rationale.clone(),
        };
        let context = self.context(&self.search(&draft)?);

        let before = self.ledger();
        let mut after = before.clone();
        let mut routed = match &primary {
            Found::File(resolved) => sink::submit(
                &draft,
                resolved,
                &additional,
                &mut after,
                &context,
                self.floor,
            ),
            Found::Scope(scope) => sink::submit_handoff(&draft, scope, &context, self.floor),
        }
        .map_err(|rejected| Refusal::of(&rejected))?;
        self.check_later_edits(&routed, &context)?;
        self.check_repeats(&routed)?;
        // Last: a replay takes seconds, and may ask a model.
        if let Some(policy) = args.handoff.as_ref().and_then(|h| h.policy.as_ref()) {
            let refusal = |e: PolicyRefusal| refused(e.code(), &e.to_string());
            policy.check().map_err(refusal)?;
            let facts = &self.request.facts;
            let replay = (facts.replay.as_ref()).ok_or_else(|| Need::Replay(policy.clone()))?;
            let repository = replay.judge().map_err(refusal)?.map(str::to_owned);
            if let Some(kept) = routed.handoff.as_mut().and_then(|h| h.policy.as_mut()) {
                kept.repository = repository;
            }
        }

        let destinations = std::iter::once(&routed.destination)
            .chain(routed.additional_files.iter().map(|f| &f.destination));
        let own = own_ledger_after(
            &scope_ledger(self.receipts()),
            &before,
            &after,
            destinations,
        );
        Ok((routed, own))
    }

    /// Refuses a change this run or an earlier one already proposed. A handoff takes no ledger
    /// room, so only its issue keeps the same problem from going to the same owner twice; a
    /// person's issue is theirs in every repository, though its fingerprint is not.
    fn check_repeats(&self, routed: &Routed) -> Result<(), Stop> {
        let facts = &self.request.facts;
        let run = &self.request.run;
        let in_run = || run.iter().flatten().filter_map(Receipt::routed);
        if routed.change == ChangeKind::Handoff {
            if in_run()
                .any(|r| r.change == ChangeKind::Handoff && r.intent_key == routed.intent_key)
            {
                return Err(refused(
                    "duplicate_handoff",
                    "this run already handed this problem off to the same owner: hand off a different problem or owner, or nothing",
                ));
            }
            if routed.audience == Audience::Personal
                && facts.pending_handoff.ok_or_else(|| Need::PendingHandoff {
                    intent_key: routed.intent_key.clone(),
                })?
            {
                return Err(refused(
                    "pending_handoff",
                    "this person's handoff of this problem is still pending: hand off a different problem, or nothing",
                ));
            }
        }
        if in_run().any(|r| r.fingerprint == routed.fingerprint)
            || facts.proposed_before.ok_or_else(|| Need::ProposedBefore {
                audience: routed.audience,
                fingerprint: routed.fingerprint.clone(),
            })?
        {
            return Err(refused(
                "proposed_before",
                "exactly this change was proposed before: propose something else or nothing",
            ));
        }
        Ok(())
    }

    /// Refuses a draft that rewrites lines a commit edited after the newest failure it cites.
    fn check_later_edits(&self, routed: &Routed, context: &BatchContext) -> Result<(), Stop> {
        // Without the shallow boundary, a boundary commit's date would pass as known.
        let Some((checkout, Some(shallow))) = self
            .request
            .scope
            .checkout
            .as_ref()
            .map(|c| (c, &c.shallow))
        else {
            return Ok(());
        };
        // Edits the fit accepted always locate their anchors; were one not to, its lines would
        // be unknown, which blames nothing.
        let Ok(Some(plan)) = later_edit::plan(routed, context) else {
            return Ok(());
        };
        let ranges: Vec<_> = plan
            .files
            .iter()
            .flat_map(|file| file.ranges.iter().map(move |range| (&file.path, range)))
            .collect();
        let calls = ranges
            .iter()
            .map(|(path, range)| blame_call(&checkout.commit, path, range));
        let blames = self
            .git(calls.collect())?
            .into_iter()
            .zip(&ranges)
            .map(|(run, (path, _))| RangeBlame {
                path: (*path).clone(),
                porcelain: (run.code == Some(0)).then(|| run.stdout.clone()),
            })
            .collect();
        later_edit::check(&BlameCheck {
            evidence_day: plan.evidence_day,
            shallow: shallow.clone(),
            blames,
        })
        .map_err(|rejected| Refusal::of(&rejected).into())
    }

    /// Looks each grounding value up in the checkout as a whole token: a fact when a tracked
    /// file that states facts has it, documented when a README, doc, skill or rule file has it
    /// (D41). A repository that could not be searched refuses the draft: a value not known
    /// absent could pass as new.
    ///
    /// What a removal says is gone is looked up outside prose, which only claims it exists.
    fn search(&self, draft: &ProposalDraft) -> Result<Searched, Stop> {
        let mut searched = Searched::default();
        let Some(PinnedCheckout { index, .. }) = &self.request.scope.checkout else {
            return Ok(searched);
        };
        let grep = |pattern: &str, pathspecs: Vec<String>| GitCall {
            args: ["grep", "-q", "-E", "-I", "-e", pattern, "--"]
                .map(str::to_owned)
                .into_iter()
                .chain(pathspecs)
                .collect(),
            timeout_ms: 60_000,
            max_bytes: 64 << 20,
        };
        let found = |run: &GitRun, value: &str| match run.code {
            Some(0) => Ok(true),
            Some(1) => Ok(false),
            _ => Err(Refusal::coded(&format!(
                "grounding_lookup_failed: the repository could not be searched for {}; submit again or drop it",
                json(&value)
            ))),
        };
        let lookups = checkout::lookups(&draft.grounding);
        let not_facts: Vec<String> = index
            .not_facts
            .iter()
            .map(|glob| format!(":(exclude,glob){glob}"))
            .collect();
        let calls = lookups.iter().map(|l| grep(&l.pattern, not_facts.clone()));
        let mut facts = Vec::new();
        for (run, lookup) in self.git(calls.collect())?.into_iter().zip(&lookups) {
            if found(run, &lookup.value)? {
                facts.push(lookup);
            }
        }
        // Doc paths go literally, a `[id].mdx` is no glob, and in chunks that fit argv.
        let docs: Vec<Vec<String>> = index
            .docs
            .chunks(500)
            .map(|docs| {
                let literal = docs.iter().map(|d| format!(":(literal){}", d.as_str()));
                literal.collect()
            })
            .collect();
        searched.facts = facts.iter().map(|l| l.value.clone()).collect();
        // The first chunk that has a value settles it.
        for docs in docs {
            let calls = facts.iter().map(|l| grep(&l.pattern, docs.clone()));
            let runs = self.git(calls.collect())?;
            let mut open = Vec::new();
            for (run, lookup) in runs.into_iter().zip(facts) {
                match found(run, &lookup.value)? {
                    true => {
                        searched.documented.insert(lookup.value.clone());
                    }
                    false => open.push(lookup),
                }
            }
            facts = open;
        }
        let dead: Vec<Grounding> = draft
            .removals
            .iter()
            .filter_map(|r| match &r.because {
                RemovalReason::Dead { names } => Some(Grounding {
                    kind: GroundingKind::Command,
                    value: names.clone(),
                }),
                RemovalReason::Stated { .. } => None,
            })
            .collect();
        let dead = checkout::lookups(&dead);
        let code = [
            ":(exclude,icase,glob)**/*.md",
            ":(exclude,icase,glob)**/*.mdx",
        ];
        let calls = dead
            .iter()
            .map(|l| grep(&l.pattern, code.map(str::to_owned).to_vec()));
        for (run, lookup) in self.git(calls.collect())?.into_iter().zip(&dead) {
            if found(run, &lookup.value)? {
                searched.mentioned.insert(lookup.value.clone());
            }
        }
        // A path git ignores is there once something is built.
        let ignored = dead.iter().map(|l| GitCall {
            args: ["check-ignore", "-q", "--no-index", "--", &l.value]
                .map(str::to_owned)
                .to_vec(),
            timeout_ms: 20_000,
            max_bytes: 1 << 20,
        });
        for (run, lookup) in self.git(ignored.collect())?.into_iter().zip(&dead) {
            if found(run, &lookup.value)? {
                searched.mentioned.insert(lookup.value.clone());
            }
        }
        Ok(searched)
    }

    /// The runs of `calls`, in order; needs those the facts lack.
    fn git(&self, calls: Vec<GitCall>) -> Result<Vec<&GitRun>, Need> {
        let known = &self.request.facts.git;
        let run_of = |call: &GitCall| known.iter().find(|run| run.args == call.args);
        if calls.iter().all(|call| run_of(call).is_some()) {
            return Ok(calls.iter().filter_map(run_of).collect());
        }
        Err(Need::Git(
            calls.into_iter().filter(|c| run_of(c).is_none()).collect(),
        ))
    }

    fn is_call(&self, turn: u32, call_id: &str) -> bool {
        turn == self.request.turn && call_id == self.request.call_id
    }

    /// The agent's target, placed by the scope: its repository, or its person's home (in a
    /// repository scope, the one person the citations come from).
    fn place(&self, target: &AgentTarget, citations: &[PieceKey]) -> Result<TargetRef, Refusal> {
        let scope = &self.request.scope;
        let repo = || -> Result<CanonicalRepo, Refusal> {
            let checkout = scope.checkout.as_ref();
            checkout
                .map(|c| c.index.checkout.repo.clone())
                .ok_or_else(|| Refusal::coded(NO_CHECKOUT))
        };
        let owner = || -> Result<OwnerId, Refusal> {
            if let Some(owner) = &scope.owner {
                return Ok(owner.clone());
            }
            let cited: BTreeSet<&OwnerId> = citations
                .iter()
                .filter_map(|piece| scope.context.citations.get(piece))
                .map(|piece| &piece.owner)
                .collect();
            match cited.into_iter().collect::<Vec<_>>().as_slice() {
                [owner] => Ok((*owner).clone()),
                _ => Err(Refusal::coded(NO_OWNER)),
            }
        };
        Ok(match target.clone() {
            AgentTarget::RepoFile { rel_path } => TargetRef::RepoFile {
                repo: repo()?,
                rel_path,
            },
            AgentTarget::RepoSkill { skill_path } => TargetRef::RepoSkill {
                repo: repo()?,
                skill_path,
            },
            AgentTarget::PersonalSettings { path } => TargetRef::PersonalSettings {
                owner: owner()?,
                path,
            },
            AgentTarget::PersonalSkill { name } => TargetRef::PersonalSkill {
                owner: owner()?,
                name,
            },
            AgentTarget::PersonalRule => TargetRef::PersonalRule { owner: owner()? },
            AgentTarget::RepoHandoff => TargetRef::RepoHandoff { repo: repo()? },
            AgentTarget::PersonalHandoff => TargetRef::PersonalHandoff { owner: owner()? },
        })
    }

    /// Needs the repository files `targets` are edited from: the checkout is pinned, so one read
    /// late has the text an early one would. Why the first of them cannot be a base, if so.
    fn freeze(&self, targets: &[TargetRef]) -> Result<Option<String>, Need> {
        let Some(checkout) = &self.request.scope.checkout else {
            return Ok(None);
        };
        let paths: BTreeSet<RepoPath> = targets
            .iter()
            .filter_map(|target| checkout::base_path(&checkout.index.checkout, target))
            .collect();
        let read = |path: &RepoPath| self.request.facts.bases.iter().find(|b| &b.path == path);
        let missing: Vec<RepoPath> = paths
            .iter()
            .filter(|path| read(path).is_none())
            .cloned()
            .collect();
        match missing.is_empty() {
            true => Ok(paths.iter().filter_map(read).find_map(|b| b.unfit.clone())),
            false => Err(Need::Bases(missing)),
        }
    }

    /// The pinned context with the checkout and what the facts add to it.
    fn context(&self, searched: &Searched) -> BatchContext {
        let scope = &self.request.scope;
        let mut context = scope.context.clone();
        if let Some(PinnedCheckout { index, .. }) = &scope.checkout {
            let mut checkout = index.checkout.clone();
            checkout.facts.extend(searched.facts.iter().cloned());
            context
                .documented
                .extend(searched.documented.iter().cloned());
            context.mentioned.extend(searched.mentioned.iter().cloned());
            context
                .frozen
                .extend(self.request.facts.bases.iter().filter_map(|base| {
                    let text = base.text.clone()?;
                    Some(FrozenTarget {
                        destination: Destination::Repo {
                            repo: checkout.repo.clone(),
                            path: base.path.clone(),
                        },
                        hash: ContentHash::of_text(&text),
                        text,
                        protected: Vec::new(),
                    })
                }));
            context.checkout = Some(checkout);
        }
        context
    }

    fn last_resolve(&self, target: &TargetRef) -> Result<Option<Found>, Refusal> {
        for receipt in self.receipts().iter().rev() {
            let Receipt::ResolveTarget {
                target: kept,
                resolved,
                resolved_scope,
                ..
            } = receipt
            else {
                continue;
            };
            if serde_json::from_str::<TargetRef>(kept).ok().as_ref() != Some(target) {
                continue;
            }
            if let Some(scope) = resolved_scope {
                return Ok(Some(Found::Scope(scope.clone())));
            }
            if let Some(resolved) = resolved {
                return self.with_text(resolved).map(|r| Some(Found::File(r)));
            }
        }
        Ok(None)
    }

    /// A kept resolve with its base's text, when its file still has it.
    fn with_text(&self, kept: &Resolved) -> Result<Resolved, Refusal> {
        let mut resolved = kept.clone();
        if let Base::Existing { text, hash } = &mut resolved.base {
            let frozen = self.context(&Searched::default()).frozen;
            let found = frozen
                .into_iter()
                .find(|f| f.destination == kept.destination && f.hash == *hash);
            *text = found.ok_or_else(|| Refusal::coded(BASE_CHANGED))?.text;
        }
        Ok(resolved)
    }

    /// The run's scopes' ledgers together. Each scope keeps only its own, so a replay adds
    /// exactly what its receipts accepted.
    fn ledger(&self) -> SinkLedger {
        merged(self.request.run.iter().map(|scope| scope_ledger(scope)))
    }
}

/// Blames lines of a file at `commit`, for `later_edit::check` to read.
pub fn blame_call(commit: &str, path: &RepoPath, range: &LineRange) -> GitCall {
    GitCall {
        // `--root`: a root commit is no boundary; the shallow list says which are.
        args: [
            "blame",
            "--line-porcelain",
            "--root",
            "-L",
            &range.to_string(),
            commit,
            "--",
            path.as_str(),
        ]
        .map(str::to_owned)
        .to_vec(),
        timeout_ms: 20_000,
        // A blamed range of a base no larger than a base may be prints far less.
        max_bytes: 8 << 20,
    }
}

/// The grounding values of a draft the repository has, and what its removals call dead that it
/// still mentions.
#[derive(Default)]
struct Searched {
    facts: BTreeSet<String>,
    documented: BTreeSet<String>,
    mentioned: BTreeSet<String>,
}

/// A scope's own ledger: the one its last accepted submission left.
fn scope_ledger(receipts: &[Receipt]) -> SinkLedger {
    let last = receipts.iter().rev().find_map(|r| match r {
        Receipt::SubmitProposal { ledger, .. } => ledger.clone(),
        Receipt::ResolveTarget { .. } => None,
    });
    last.unwrap_or_default()
}

/// Several ledgers as one: each destination's edits of all of them.
fn merged(ledgers: impl IntoIterator<Item = SinkLedger>) -> SinkLedger {
    let mut targets: Vec<LedgerTarget> = Vec::new();
    for target in ledgers.into_iter().flat_map(|ledger| ledger.targets) {
        match targets
            .iter_mut()
            .find(|t| t.destination == target.destination)
        {
            Some(seen) => {
                seen.accepted.extend(target.accepted);
                seen.spent = Spent {
                    changed_chars: seen.spent.changed_chars + target.spent.changed_chars,
                    grown_chars: seen.spent.grown_chars + target.spent.grown_chars,
                };
            }
            None => targets.push(target),
        }
    }
    SinkLedger { targets }
}

/// The scope's own ledger after the sink accepted one proposal's edits of `destinations` on the
/// run's ledger `before`, which it left as `after`.
fn own_ledger_after<'a>(
    own: &SinkLedger,
    before: &SinkLedger,
    after: &SinkLedger,
    destinations: impl Iterator<Item = &'a Destination>,
) -> SinkLedger {
    let of = |ledger: &SinkLedger, destination: &Destination| {
        let mut targets = ledger.targets.iter();
        targets.find(|t| &t.destination == destination).cloned()
    };
    let added = destinations.filter_map(|destination| {
        let mut now = of(after, destination)?;
        if let Some(was) = of(before, destination) {
            now.accepted.drain(..was.accepted.len());
            // Raw characters, which add up exactly.
            now.spent = Spent {
                changed_chars: now
                    .spent
                    .changed_chars
                    .saturating_sub(was.spent.changed_chars),
                grown_chars: now.spent.grown_chars.saturating_sub(was.spent.grown_chars),
            };
        }
        Some(now)
    });
    let added = SinkLedger {
        targets: added.collect(),
    };
    merged([own.clone(), added])
}

fn json(value: &impl Serialize) -> String {
    serde_json::to_string(value).unwrap_or_default()
}
