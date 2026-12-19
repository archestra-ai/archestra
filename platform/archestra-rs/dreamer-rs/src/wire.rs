//! The JSON shapes of the NAPI functions that only the binding has: requests that bundle several
//! core values, outcomes that join a core `Result`, and the error body. Every other input and
//! output is a core type as it is. `wire.d.ts` declares those the backend names.

use dreamer_core::CanonicalRepo;
use dreamer_core::checkout::TrackedFile;
use dreamer_core::corpus::{Day, PieceFacts, PieceKey, Scope, ScopeStats, Window};
use dreamer_core::eligibility::{Dismissal, EligibilityInput, RepoEvidence, TeamFloor, Workflow};
use dreamer_core::fit::{Applied, Edit, FitRejection};
use dreamer_core::lanes::{InsightFacts, LaneConfig, LanePlan, UnseenEntry};
use dreamer_core::partition::InsightId;
use dreamer_core::sink::{
    Abstain, BatchContext, Checkout, ProposalDraft, Rejected, Resolved, ResolvedScope, Routed,
    SinkLedger, TargetRef,
};
use dreamer_core::weight::{LineBudget, PieceFriction, Support, Weight};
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
    #[serde(rename = "ARCHESTRA_DREAMER_INVALID_INPUT")]
    InvalidInput,
    /// The model's answer holds no JSON object: ask again.
    #[serde(rename = "ARCHESTRA_DREAMER_NO_JSON")]
    NoJson,
    #[serde(rename = "ARCHESTRA_DREAMER_UNKNOWN_CALL")]
    UnknownCall,
    #[serde(rename = "ARCHESTRA_DREAMER_NOT_FINISHED")]
    NotFinished,
    #[serde(rename = "ARCHESTRA_DREAMER_LANES")]
    Lanes,
}

/// `lanesPlan`'s input.
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct LanesPlanRequest {
    pub entries: Vec<UnseenEntry>,
    pub insights: Vec<InsightFacts>,
    pub now: Day,
    /// Left out: the pipeline's own.
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub config: LaneConfig,
}

#[derive(Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum LanesPlanOutcome {
    Plan(LanePlan),
    /// A repository's insights exceed the budget and carry no vectors: those to embed.
    EmbeddingsRequired(Vec<InsightId>),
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

/// `weigh`'s output: `w(I)` and its line budget `B`.
#[derive(Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct WeighAnswer {
    pub weight: Weight,
    pub budget: LineBudget,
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

/// `applyEdits`'s input: a file as it is and a proposal's edits.
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ApplyEditsRequest {
    pub file: String,
    pub edits: Vec<Edit>,
}

#[derive(Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ApplyEditsOutcome {
    Applied(Applied),
    Rejected(FitRejection),
}

#[cfg(test)]
mod ts_file;
