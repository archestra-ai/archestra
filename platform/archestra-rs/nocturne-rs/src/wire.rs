//! The JSON shapes of the NAPI functions that only the binding has: requests that bundle several
//! core values, outcomes that join a core `Result`, and the error body. Every other input and
//! output is a core type as it is. `wire.d.ts` declares those the backend names.

use nocturne_core::CanonicalRepo;
use nocturne_core::checkout::TrackedFile;
use nocturne_core::corpus::{Day, PieceFacts, PieceKey, Scope, ScopeStats, Window};
use nocturne_core::decisions::{Answers, CitedInsight, Questions};
use nocturne_core::eligibility::{Dismissal, EligibilityInput, RepoEvidence, TeamFloor, Workflow};
use nocturne_core::fit::{Applied, Edit, FitRejection, GrowthLimit};
use nocturne_core::lanes::{Embeddings, ItemVector, LanesInput};
use nocturne_core::later_edit::BlamePlan;
use nocturne_core::partition::PoolId;
use nocturne_core::protect::{Admission, Readmit};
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

/// `lanesPlan`'s input: the core's `LanesInput`, and which pass this is. The final pass's
/// vectors travel beside the JSON in one `Float32Array`: as JSON numbers, a run's vectors outgrow
/// the longest string V8 can build.
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct LanesRequest {
    #[serde(flatten)]
    pub input: LanesInput,
    /// Left out: the first pass.
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub embeddings: PackedEmbeddings,
}

#[derive(Debug, Default, PartialEq, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum PackedEmbeddings {
    #[default]
    Pending,
    /// The items with a vector, in the order their values are packed end to end. An item left
    /// out has none; with no embedding model, the list is empty.
    Final(Vec<PackedVector>),
}

/// One item's vector in the packed values: the next `len` of them.
#[derive(Debug, PartialEq, Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct PackedVector {
    pub id: PoolId,
    pub len: u32,
}

impl PackedEmbeddings {
    /// The core's `Embeddings` of these items over `values`, which they must cover exactly.
    pub fn unpack(self, values: &[f32]) -> Result<Embeddings, WireError> {
        let items = match self {
            Self::Pending if values.is_empty() => return Ok(Embeddings::Pending),
            Self::Pending => {
                return Err(WireError::invalid_input(
                    "vectors given on the first lane planning pass".into(),
                ));
            }
            Self::Final(items) => items,
        };
        let packed = items
            .iter()
            .try_fold(0usize, |sum, item| sum.checked_add(item.len as usize));
        if packed != Some(values.len()) {
            return Err(WireError::invalid_input(format!(
                "the packed vectors hold {} values, not the {packed:?} their items name",
                values.len()
            )));
        }
        let mut rest = values;
        let vectors = items
            .into_iter()
            .map(|item| {
                let (vector, tail) = rest.split_at(item.len as usize);
                rest = tail;
                ItemVector {
                    id: item.id,
                    vector: Some(vector.iter().copied().map(f64::from).collect()),
                }
            })
            .collect();
        Ok(Embeddings::Final(vectors))
    }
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

/// `applyEdits`'s input: a file as it is (`None`: there is none, or it cannot be read) and a
/// proposal's edits, with the admission routing kept for them. A proposal routed before
/// admissions were kept has none, and its fit's growth as `limit`, `None` for edits fit before
/// budgets were in tokens.
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ApplyEditsRequest {
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub file: Option<String>,
    pub edits: Vec<Edit>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub admission: Option<Admission>,
    #[serde(default)]
    #[cfg_attr(test, ts(optional = nullable))]
    pub limit: Option<GrowthLimit>,
}

#[derive(Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum ApplyEditsOutcome {
    Applied(Applied),
    Rejected(FitRejection),
    /// What admission knew of the file no longer holds: the proposal is admitted again, never
    /// applied as it stands.
    Readmit(Readmit),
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

#[cfg(test)]
mod tests {
    use nocturne_core::lanes::EntryKey;
    use serde_json::json;

    use super::*;

    fn unseen(id: &str) -> PoolId {
        PoolId::Unseen(EntryKey(id.into()))
    }

    #[test]
    fn packed_vectors_unpack_to_the_vectors_they_were_packed_from() {
        let vectors: [(PoolId, Vec<f32>); 3] = [
            (unseen("a"), vec![0.1, -0.7, 3.0e-8]),
            (
                PoolId::Insight(nocturne_core::partition::InsightId("i".into())),
                vec![1.0, 0.0, 0.25],
            ),
            (unseen("b"), vec![f32::MAX, f32::MIN_POSITIVE, -0.0]),
        ];
        let request: LanesRequest = serde_json::from_value(json!({
            "unseen": [], "earlier": [], "insights": [], "now": "2026-12-01",
            "embeddings": { "final": vectors.iter().map(|(id, v)| json!({ "id": id, "len": v.len() })).collect::<Vec<_>>() },
        }))
        .unwrap();
        let values: Vec<f32> = vectors.iter().flat_map(|(_, v)| v.clone()).collect();

        let unpacked = request.embeddings.unpack(&values).ok();

        // The core reads the exact f32 values, widened: no run plans from other numbers.
        let expected = vectors
            .into_iter()
            .map(|(id, v)| ItemVector {
                id,
                vector: Some(v.into_iter().map(f64::from).collect()),
            })
            .collect();
        assert_eq!(unpacked, Some(Embeddings::Final(expected)));
    }

    #[test]
    fn packed_values_must_match_the_items_exactly() {
        let items = || {
            PackedEmbeddings::Final(vec![PackedVector {
                id: unseen("a"),
                len: 2,
            }])
        };
        assert!(items().unpack(&[1.0]).is_err());
        assert!(items().unpack(&[1.0, 0.0, 0.0]).is_err());
        assert!(PackedEmbeddings::Pending.unpack(&[1.0]).is_err());
        assert_eq!(
            PackedEmbeddings::Pending.unpack(&[]).ok(),
            Some(Embeddings::Pending)
        );
        assert_eq!(
            PackedEmbeddings::Final(Vec::new()).unpack(&[]).ok(),
            Some(Embeddings::Final(Vec::new()))
        );
    }
}
