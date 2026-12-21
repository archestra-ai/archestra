//! The JSON shapes of the NAPI functions that only the binding has: requests that bundle several
//! core values, outcomes that join a core `Result`, and the error body. Every other input and
//! output is a core type as it is. `wire.d.ts` declares those the backend names.

use nocturne_core::CanonicalRepo;
use nocturne_core::checkout::TrackedFile;
use nocturne_core::corpus::{Day, PieceFacts, PieceKey, Scope, ScopeStats, Window};
use nocturne_core::decisions::{Answers, CitedInsight, Questions};
use nocturne_core::eligibility::{Dismissal, EligibilityInput, RepoEvidence, TeamFloor, Workflow};
use nocturne_core::fit::{Applied, Edit, FitRejection, GrowthLimit};
use nocturne_core::later_edit::BlamePlan;
use nocturne_core::sink::{
    Abstain, BatchContext, Checkout, ProposalDraft, Rejected, Resolved, ResolvedScope, Routed,
    SinkLedger, TargetRef,
};
use nocturne_core::weight::{PieceFriction, Support, TokenBudget, Weight};
use serde::{Deserialize, Serialize};

/// What every failed call throws: an `Error` whose message is this JSON.
#[derive(Serialize)]
pub struct WireError {
    pub code: ErrorCode,
    pub message: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub enum ErrorCode {
    /// A bug or a panic in the binding.
    #[serde(rename = "ARCHESTRA_INTERNAL")]
    Internal,
    /// The input is not the JSON the function takes, or breaks one of its rules.
    #[serde(rename = "ARCHESTRA_NOCTURNE_INVALID_INPUT")]
    InvalidInput,
    /// The model's answer holds no JSON object: ask again.
    #[serde(rename = "ARCHESTRA_NOCTURNE_NO_JSON")]
    NoJson,
    #[serde(rename = "ARCHESTRA_NOCTURNE_UNKNOWN_CALL")]
    UnknownCall,
    #[serde(rename = "ARCHESTRA_NOCTURNE_NOT_FINISHED")]
    NotFinished,
    /// The lanes' outputs are not those of the plan, or the plan's input repeats an item.
    #[serde(rename = "ARCHESTRA_NOCTURNE_LANES")]
    Lanes,
    /// An insight or an entry is too large for one Grouper call on its own.
    #[serde(rename = "ARCHESTRA_NOCTURNE_LANE_TOO_LARGE")]
    LaneTooLarge,
}

/// `corpusEvaluate`'s input: the corpus of the window, queried per scope.
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct CorpusRequest {
    pub pieces: Vec<PieceFacts>,
    pub now: Day,
    /// Left out: the default window.
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub window: Window,
    pub queries: Vec<CorpusQuery>,
}

#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct CorpusQuery {
    pub scope: Scope,
    /// Left out: none.
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub citations: Vec<PieceKey>,
}

/// One per `CorpusQuery`, in order.
#[derive(Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct CorpusAnswer {
    pub stats: ScopeStats,
    pub support: Support,
    pub frictions: Vec<PieceFriction>,
}

/// `weigh`'s output: `w(I)` and its token budget `B`.
#[derive(Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct WeighAnswer {
    pub weight: Weight,
    pub budget_tokens: TokenBudget,
}

/// `eligibility`'s input. `team_people` is `Thresholds::team_people`: the hosted team floor.
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct EligibilityRequest {
    pub repo: RepoEvidence,
    pub workflow: Workflow,
    pub distinct_users: u32,
    pub distinct_days: u32,
    pub weight: Weight,
    pub dismissal: Dismissal,
    pub team_people: u32,
}

impl From<EligibilityRequest> for EligibilityInput {
    fn from(r: EligibilityRequest) -> Self {
        Self {
            repo: r.repo,
            workflow: r.workflow,
            distinct_users: r.distinct_users,
            distinct_days: r.distinct_days,
            weight: r.weight,
            dismissal: r.dismissal,
            team_floor: TeamFloor::hosted(r.team_people),
        }
    }
}

/// `sinkResolve`'s input. `team_people` is `Thresholds::team_people`: the hosted team floor.
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct SinkResolveRequest {
    pub target: TargetRef,
    pub citations: Vec<PieceKey>,
    pub ledger: SinkLedger,
    pub context: BatchContext,
    pub team_people: u32,
}

#[derive(Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum SinkResolveOutcome {
    /// A file target.
    Resolved(Box<Resolved>),
    /// A handoff target: a scope, no file.
    ResolvedScope(Box<ResolvedScope>),
    Abstain(Abstain),
}

/// `sinkSubmit`'s input; `receipt` is what `sinkResolve` returned for the draft's targets.
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct SinkSubmitRequest {
    pub draft: ProposalDraft,
    pub receipt: SinkReceipt,
    pub ledger: SinkLedger,
    pub context: BatchContext,
    pub team_people: u32,
}

/// The resolves a draft rests on: its file's, with those of a multi-file setup's other files in
/// draft order, or its handoff scope's, which leaves the ledger as it is.
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum SinkReceipt {
    File {
        resolved: Box<Resolved>,
        #[serde(default)]
        #[cfg_attr(test, ts(optional = nullable))]
        additional: Vec<Resolved>,
    },
    Scope(Box<ResolvedScope>),
}

#[derive(Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum SinkSubmitOutcome {
    Routed(Box<Routed>),
    Rejected(Rejected),
}

/// `sinkSubmit`'s output: the ledger holds the routed draft's edits, or is unchanged.
#[derive(Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct SinkSubmitAnswer {
    #[serde(flatten)]
    pub outcome: SinkSubmitOutcome,
    pub ledger: SinkLedger,
    /// A routed draft's lines to blame before the host keeps the ledger; absent when nothing
    /// needs it (`later_edit::plan`).
    #[serde(skip_serializing_if = "Option::is_none")]
    #[cfg_attr(test, ts(optional))]
    pub later_edit: Option<BlamePlan>,
}

/// `checkoutIndex`'s input: the `git ls-files -s` listing of the scope's checkout.
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct CheckoutIndexRequest {
    pub repo: CanonicalRepo,
    pub files: Vec<TrackedFile>,
}

/// `checkoutBasePath`'s input.
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct CheckoutBasePathRequest {
    pub checkout: Checkout,
    pub target: TargetRef,
}

/// `canonicalRepo`'s input: a raw git remote to parse, or a stored canonical value to check.
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum CanonicalRepoRequest {
    Remote(String),
    Canonical(String),
}

/// `applyEdits`'s input: a file as it is and a proposal's edits, with the growth their fit
/// allowed; `None` for edits fit before budgets were in tokens.
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ApplyEditsRequest {
    pub file: String,
    pub edits: Vec<Edit>,
    pub limit: Option<GrowthLimit>,
}

#[derive(Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ApplyEditsOutcome {
    Applied(Applied),
    Rejected(FitRejection),
}

/// `scoreAsk`'s input: a routed proposal and the insights it cites.
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ScoreAskRequest {
    pub routed: Routed,
    pub insights: Vec<CitedInsight>,
}

/// `parseDecisionAnswers`' outcome: the typed answers, or why the response is malformed.
#[derive(Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum AnswersOutcome {
    Answers(Answers),
    Malformed(String),
}

/// `parseDecisionAnswers`' input: the questions asked and the answers, keyed by name.
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct AnswersRequest {
    pub questions: Questions,
    #[cfg_attr(test, ts(type = "Record<string, unknown>"))]
    pub answers: serde_json::Map<String, serde_json::Value>,
}

#[cfg(test)]
mod ts_file;
