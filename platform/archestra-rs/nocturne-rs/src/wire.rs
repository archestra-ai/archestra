//! The JSON shapes of the NAPI functions that only the binding has: requests that bundle several
//! core values, outcomes that join a core `Result`, and the error body. Every other input and
//! output is a core type as it is. `wire.d.ts` declares those the backend names.

use std::collections::{BTreeMap, BTreeSet};

use nocturne_core::checkout::TrackedFile;
use nocturne_core::corpus::Day;
use nocturne_core::decisions::{Answers, CitedInsight, DecisionScore, Questions};
use nocturne_core::evidence::BriefInsight;
use nocturne_core::fit::{Applied, Edit, FitRejection, GrowthLimit};
use nocturne_core::outcome::{CuratedScope, StoredChange};
use nocturne_core::plan::RunFacts;
use nocturne_core::run::EntryRef;
use nocturne_core::sink::Routed;
use nocturne_core::{CanonicalRepo, PieceMeta, Session};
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
}

/// One piece of a session with what the host keeps of it.
#[derive(Serialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct SessionPiece {
    #[serde(flatten)]
    session: Session,
    meta: PieceMeta,
}

impl SessionPiece {
    pub fn all(session: &Session) -> Vec<Self> {
        let pieces = session.pieces().into_iter();
        pieces
            .map(|piece| Self {
                meta: piece.meta(&session.id),
                session: piece,
            })
            .collect()
    }
}

/// `runSeen`'s input: what earlier runs saw, and the run's own entries.
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct SeenRequest {
    pub prior: Vec<String>,
    pub own: Vec<EntryRef>,
}

/// `scopeEvidence`'s input: a planned scope's insights, as its input keeps them.
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct ScopeEvidenceRequest {
    pub run: RunFacts,
    /// The first day of the run's window.
    pub since: Day,
    pub insights: Vec<BriefInsight>,
}

/// `runProposals`' input: what the run published so far, and the people to tell of it, each with
/// the repositories they worked in during the window.
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct RunProposalsRequest {
    pub stored: Vec<StoredChange>,
    pub people: BTreeMap<String, BTreeSet<CanonicalRepo>>,
}

/// `curatorDecisions`' input: an ended scope and the review scores of its proposals, by
/// `<scope key>:<call id>`.
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct DecisionsRequest {
    pub run: RunFacts,
    pub scope: CuratedScope,
    pub scores: BTreeMap<String, DecisionScore>,
}

/// `checkoutIndex`'s input: the `git ls-files -s` listing of the scope's checkout.
#[derive(Deserialize)]
#[cfg_attr(test, derive(ts_rs::TS))]
pub struct CheckoutIndexRequest {
    pub repo: CanonicalRepo,
    pub files: Vec<TrackedFile>,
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

/// `scoreAsk`'s input: a routed proposal and the run's insights, those it cites among them.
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
