//! What a run publishes of its Curator's scopes: a change for each proposal the sink routed, with
//! its citations and insights, then why each other insight a scope curated got none.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::corpus::{Day, PieceKey};
use crate::decisions::DecisionScore;
use crate::evidence::one_line;
use crate::fit::Edit;
use crate::host_tools::Receipt;
use crate::partition::InsightId;
use crate::pending::{Basis, PendingProposal};
use crate::plan::{RunFacts, prompts_by_piece};
use crate::run::{EntryRef, RunEntry};
use crate::sink::{ChangeKind, Destination, Fingerprint, IntentKey, Routed};
use crate::{Audience, CanonicalRepo};

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct Skipped {
    pub insight_id: InsightId,
    pub category: SkipReason,
    pub detail: String,
}

/// Why an insight got no accepted proposal. Typed so a strong pattern with no sink yet
/// (`no_matching_sink`) stays apart from one the setup already states and from noise.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "CuratorSkipReason"))]
#[serde(rename_all = "snake_case")]
pub enum SkipReason {
    /// The setup already states it.
    AlreadyCovered,
    /// A real pattern, but no target can carry a change for it.
    NoMatchingSink,
    /// No concrete, grounded change would help.
    NotActionable,
    /// Too few people back it for the target it needs.
    InsufficientAudience,
    /// A person dismissed it.
    Dismissed,
    /// An earlier run's open proposal answers it still.
    PendingStands,
    /// The same, but that proposal no longer helps: it is hidden.
    WithdrawPending,
}

impl SkipReason {
    /// Every reason, advertised to the model through serde, so the schema spells each value
    /// the way the decoder reads it.
    pub const ALL: [Self; 7] = [
        Self::AlreadyCovered,
        Self::NoMatchingSink,
        Self::NotActionable,
        Self::InsufficientAudience,
        Self::Dismissed,
        Self::PendingStands,
        Self::WithdrawPending,
    ];
}

/// A scope the Curator went through, as the run keeps it.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct CuratedScope {
    pub key: String,
    pub insights: Vec<InsightId>,
    pub receipts: Vec<Receipt>,
    /// The earlier runs' open proposals its agent was told of.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub pending: Vec<PendingProposal>,
    /// None while it is not finished.
    pub outcome: Option<ScopeOutcome>,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "CuratedScopeOutcome"))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ScopeOutcome {
    Done {
        skipped: Vec<Skipped>,
    },
    Failed {
        reason: String,
    },
    /// Its repository could not be read.
    Abstained {
        reason: String,
    },
}

/// How a scope of the Curator ended. `why` is in the host's own words; everyone in the
/// organization reads it, so a person's own scope is only counted, never named.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum ScopeEnd {
    Done,
    Abstained,
    RepoFailed { why: String },
    PersonalFailed { why: String },
}

/// How a run ends once its Curator has.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum CuratorEnd {
    /// The run goes on; the notice says which scopes could not finish.
    Done { notice: Option<String> },
    /// No scope finished and one failed: the run fails.
    Failed { error: String },
}

pub fn curator_end(scopes: &[ScopeEnd]) -> CuratorEnd {
    let mut why: Vec<&str> = Vec::new();
    let mut personal: Vec<&str> = Vec::new();
    for scope in scopes {
        match scope {
            ScopeEnd::RepoFailed { why: words } => why.push(words),
            ScopeEnd::PersonalFailed { why: words } => personal.push(words),
            ScopeEnd::Done | ScopeEnd::Abstained => {}
        }
    }
    let failed = why.len() + personal.len();
    if failed == 0 {
        return CuratorEnd::Done { notice: None };
    }
    let parts = match personal.len() {
        0 => None,
        1 => Some("1 personal part".to_owned()),
        n => Some(format!("{n} personal parts")),
    };
    let mut told = BTreeSet::new();
    personal.retain(|words| told.insert(*words));
    let personal = parts.map(|parts| format!("{parts}: {}", personal.join(", ")));
    why.extend(personal.as_deref());
    let why = why.join("; ");
    if scopes.contains(&ScopeEnd::Done) {
        CuratorEnd::Done {
            notice: Some(format!(
                "The curator could not finish {failed} of {} parts: {why}",
                scopes.len()
            )),
        }
    } else {
        CuratorEnd::Failed {
            error: format!("The curator could not finish: {why}"),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum Decision {
    Change(Box<Change>),
    #[serde(rename_all = "camelCase")]
    NoChange {
        insight_id: InsightId,
        reason: String,
        /// The curator's category; null when it gave none.
        category: Option<SkipReason>,
    },
    /// An earlier run's open proposal the agent found no longer helps.
    #[serde(rename_all = "camelCase")]
    Withdraw {
        proposal_id: String,
        reason: String,
    },
    /// An earlier run's open proposal the agent found one of its insights still needs: what the
    /// run proposes for the others does not replace it.
    #[serde(rename_all = "camelCase")]
    Stand {
        proposal_id: String,
    },
}

/// A routed proposal as a host stores it.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct Change {
    pub change_kind: ChangeKind,
    pub scope: Audience,
    pub repo: Option<CanonicalRepo>,
    /// Its file, or a handoff's repository or `personal`.
    pub target: String,
    /// `NocturneProposalBodySchema`.
    #[cfg_attr(feature = "ts", ts(type = "unknown"))]
    pub body: Value,
    pub sessions_n: u64,
    pub sessions_m: u64,
    pub fingerprint: Fingerprint,
    pub intent_key: IntentKey,
    pub citations: Vec<Citation>,
    pub insight_ids: Vec<InsightId>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct Citation {
    /// The session of the piece, as the host stores it.
    pub piece_key: String,
    pub user_id: String,
    pub canonical_repo: Option<CanonicalRepo>,
    pub day: Day,
    /// The prompts behind the insights' entries of the piece; null when unknown.
    pub intent_prompts: Option<Vec<String>>,
    pub record_id: String,
}

/// A `Change` as a host reads it back: what says whom it reaches and what it proposes.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StoredChange {
    pub change_kind: ChangeKind,
    pub scope: Audience,
    pub repo: Option<CanonicalRepo>,
    pub target: String,
    #[cfg_attr(feature = "ts", ts(type = "unknown"))]
    pub body: Value,
    pub citations: Option<Vec<StoredCitation>>,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct StoredCitation {
    pub user_id: String,
    pub canonical_repo: Option<CanonicalRepo>,
}

/// A proposal an earlier scope of the same run made: pending, so nothing landed yet.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "CuratorRunProposal"))]
#[serde(deny_unknown_fields)]
pub struct RunProposal {
    /// The repository whose scope made it.
    pub repo: CanonicalRepo,
    pub change: ChangeKind,
    /// The file it changes, or a handoff's title.
    pub target: String,
    pub rationale_excerpt: String,
}

/// What a person's own scope is told the run already proposed: a team's proposal reaches whoever
/// worked in its repository (`repos`); a personal one only the one person it comes from, as
/// nobody else may read it.
pub fn run_proposals(
    stored: &[StoredChange],
    owner: &str,
    repos: &BTreeSet<CanonicalRepo>,
) -> Vec<RunProposal> {
    let told = stored.iter().filter_map(|p| {
        let citations = p.citations.as_deref().unwrap_or_default();
        let reaches = match p.scope {
            Audience::Team => p.repo.as_ref().is_some_and(|r| repos.contains(r)),
            Audience::Personal => {
                !citations.is_empty() && citations.iter().all(|c| c.user_id == owner)
            }
        };
        // A personal one names its repository only in its citations.
        let cited = citations.iter().find_map(|c| c.canonical_repo.as_ref());
        Some(RunProposal {
            repo: p.repo.as_ref().or(cited).filter(|_| reaches)?.clone(),
            change: p.change_kind,
            target: match &p.body["handoff"]["title"] {
                Value::String(title) => title.clone(),
                _ => p.target.clone(),
            },
            rationale_excerpt: excerpt(p.body["rationale"].as_str().unwrap_or_default()),
        })
    });
    told.collect()
}

/// A rationale as a brief quotes it: one line, cut short.
pub fn excerpt(text: &str) -> String {
    const CHARS: usize = 300;
    let line = one_line(text);
    match line.char_indices().nth(CHARS) {
        None => line,
        Some(_) => line.chars().take(CHARS - 1).chain(['…']).collect(),
    }
}

/// What an ended scope decided: its changes, then why each other insight it curated got none,
/// then the open proposals it withdrew. One of an insight it proposed for is replaced instead.
/// `scores` by the key of `CuratedScope::routed`.
pub fn decisions(
    run: &RunFacts,
    scope: &CuratedScope,
    scores: &BTreeMap<String, DecisionScore>,
) -> Vec<Decision> {
    let changes = scope.changes(run, scores);
    let proposed: BTreeSet<InsightId> = changes
        .iter()
        .flat_map(|c| c.insight_ids.iter().cloned())
        .collect();
    let why = scope.outcome.iter().flat_map(|outcome| {
        let left = scope.insights.iter().filter(|id| !proposed.contains(id));
        left.map(|id| {
            let (reason, category) = outcome.why_no_change(id);
            Decision::NoChange {
                insight_id: id.clone(),
                reason,
                category,
            }
        })
    });
    let skipped = match &scope.outcome {
        Some(ScopeOutcome::Done { skipped }) => skipped.as_slice(),
        Some(ScopeOutcome::Failed { .. } | ScopeOutcome::Abstained { .. }) | None => &[],
    };
    // One already hidden has nothing left to decide.
    let open: Vec<&PendingProposal> = scope.pending.iter().filter(|p| p.is_open()).collect();
    // Only when each of its insights is done with: one that still needs the fix keeps it open.
    let withdrawn = open.iter().filter_map(|p| {
        let left = p.insight_ids.iter().filter(|id| !proposed.contains(id));
        let whys: Option<Vec<&Skipped>> = left
            .map(|id| {
                let mut of = skipped.iter().filter(|s| s.insight_id == *id);
                of.find(|s| s.category == SkipReason::WithdrawPending)
            })
            .collect();
        Some(Decision::Withdraw {
            proposal_id: p.proposal_id.clone(),
            reason: whys?.first()?.detail.clone(),
        })
    });
    let stands = |id: &InsightId| {
        !proposed.contains(id)
            && (skipped.iter())
                .any(|s| s.insight_id == *id && s.category == SkipReason::PendingStands)
    };
    let standing =
        (open.iter().filter(|p| p.insight_ids.iter().any(stands))).map(|p| Decision::Stand {
            proposal_id: p.proposal_id.clone(),
        });
    let changes = changes.into_iter().map(|c| Decision::Change(Box::new(c)));
    (changes.chain(why).chain(withdrawn).chain(standing)).collect()
}

impl CuratedScope {
    /// The proposals the scope routed, by the scope, and the turn and call that submitted it: the key a
    /// review score is kept under.
    pub fn routed(&self) -> impl Iterator<Item = (String, &Routed)> {
        self.receipts.iter().filter_map(|receipt| match receipt {
            Receipt::SubmitProposal {
                turn,
                call_id,
                routed: Some(routed),
                ..
            } => Some((format!("{}:{turn}:{call_id}", self.key), routed)),
            _ => None,
        })
    }

    pub fn changes(&self, run: &RunFacts, scores: &BTreeMap<String, DecisionScore>) -> Vec<Change> {
        let mut pieces: BTreeMap<PieceKey, Vec<(&EntryRef, &RunEntry)>> = BTreeMap::new();
        for e in &run.entries {
            if let Some(at) = run.refs.get(&e.entry.id) {
                pieces.entry(e.piece()).or_default().push((at, e));
            }
        }
        self.routed()
            .map(|(key, routed)| change(run, &pieces, routed, scores.get(&key)))
            .collect()
    }
}

impl From<Change> for StoredChange {
    fn from(change: Change) -> Self {
        let citations = change.citations.into_iter().map(|c| StoredCitation {
            user_id: c.user_id,
            canonical_repo: c.canonical_repo,
        });
        Self {
            change_kind: change.change_kind,
            scope: change.scope,
            repo: change.repo,
            target: change.target,
            body: change.body,
            citations: Some(citations.collect()),
        }
    }
}

// === internal ===

impl ScopeOutcome {
    fn why_no_change(&self, insight: &InsightId) -> (String, Option<SkipReason>) {
        let words = |reason: &str| reason.replace('_', " ");
        let reason = match self {
            Self::Abstained { reason } => format!(
                "The repository could not be read ({}), so no change was proposed",
                words(reason)
            ),
            Self::Failed { reason } => {
                format!(
                    "The curator stopped before proposing a change ({})",
                    words(reason)
                )
            }
            Self::Done { skipped } => match skipped.iter().find(|s| s.insight_id == *insight) {
                Some(s) => return (s.detail.clone(), Some(s.category)),
                None => "The curator proposed no change for it".to_owned(),
            },
        };
        (reason, None)
    }
}

/// `pieces` are the run's entries with a record, by piece.
fn change(
    run: &RunFacts,
    pieces: &BTreeMap<PieceKey, Vec<(&EntryRef, &RunEntry)>>,
    r: &Routed,
    score: Option<&DecisionScore>,
) -> Change {
    // The sink accepted only insights of the scope, each with its own cited pieces.
    let insights: Vec<_> = run
        .insights
        .iter()
        .filter(|i| r.insight_ids.contains(&i.id))
        .collect();
    let evidence: BTreeSet<&String> = insights.iter().flat_map(|i| &i.entries).collect();
    let cited = r.citations.iter().filter_map(|c| pieces.get(&c.piece_key));
    let behind = cited.flatten().map(|(_, e)| *e);
    let prompts = prompts_by_piece(behind.filter(|e| evidence.contains(&e.entry.id)));
    Change {
        change_kind: r.change,
        scope: r.audience,
        repo: r.canonical_repo.clone(),
        target: r.destination.target(),
        body: body(run, r, score),
        sessions_n: r.support.supporting,
        sessions_m: r.support.eligible,
        fingerprint: r.fingerprint.clone(),
        intent_key: r.intent_key.clone(),
        citations: (r.citations.iter())
            .filter_map(|c| {
                let (at, e) = pieces.get(&c.piece_key)?.first()?;
                let known = prompts.get(&c.piece_key).and_then(Option::as_ref);
                Some(Citation {
                    piece_key: e.entry.session.clone(),
                    user_id: c.owner.0.clone(),
                    canonical_repo: c.canonical_repo.clone(),
                    day: c.day,
                    intent_prompts: known.map(|p| p.iter().map(|h| (*h).to_owned()).collect()),
                    record_id: at.record_id.clone(),
                })
            })
            .collect(),
        insight_ids: (r.insight_ids.iter())
            .filter(|id| insights.iter().any(|i| i.id == **id))
            .cloned()
            .collect(),
    }
}

/// `NocturneProposalBodySchema`.
fn body(run: &RunFacts, r: &Routed, score: Option<&DecisionScore>) -> Value {
    let edits = |edits: &[Edit]| -> Vec<Value> {
        let part = |edit: &Edit| match edit {
            Edit::Append { text } => json!({"old": "", "new": text}),
            Edit::Replace { anchor, with } => json!({"old": anchor, "new": with}),
        };
        edits.iter().map(part).collect()
    };
    // The file it is; none for a handoff's scope.
    let path = match &r.destination {
        Destination::Repo { .. } | Destination::Personal { .. } => Some(r.destination.target()),
        Destination::RepoScope { .. } | Destination::PersonalScope { .. } => None,
    };
    let mut body = json!({
        "rationale": r.rationale,
        "to": {
            "scope": r.audience,
            "path": path,
            "destination": r.destination.to_string(),
        },
        "edits": edits(&r.edits),
        "additional_files": r.additional_files.iter().map(|f| json!({
            "path": f.destination.target(),
            "destination": f.destination.to_string(),
            "edits": edits(&f.edits),
            "fit": f.fit,
        })).collect::<Vec<_>>(),
        "grounding": r.grounding,
        "weight": r.weight.value(),
        "budget_tokens": r.budget_tokens,
        "fit": r.fit,
        "handoff": r.handoff,
        "basis": Basis::of(r, run),
        "new_skill": (r.change == ChangeKind::NewSkill).then(|| json!({
            "name": r.skill,
            "references": r.references,
        })),
    });
    if let Some(score) = score {
        body["decision_score"] = json!(score);
    }
    body
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plan::tests::{entry, facts, insight};

    #[test]
    fn a_run_fails_when_no_scope_finished_and_else_says_which_did_not() {
        let repo = |why: &str| ScopeEnd::RepoFailed { why: why.into() };
        let personal = |why: &str| ScopeEnd::PersonalFailed { why: why.into() };
        let done = |notice: Option<&str>| CuratorEnd::Done {
            notice: notice.map(str::to_owned),
        };
        let failed = |error: &str| CuratorEnd::Failed {
            error: error.into(),
        };
        assert_eq!(curator_end(&[]), done(None));
        // A repository that could not be read is no failure.
        assert_eq!(curator_end(&[ScopeEnd::Abstained]), done(None));
        assert_eq!(
            curator_end(&[
                repo("repo:a at turn 2: a model call failed"),
                ScopeEnd::Done,
                personal("it ran out of time"),
                personal("it ran out of time"),
            ]),
            done(Some(
                "The curator could not finish 3 of 4 parts: repo:a at turn 2: a model call failed; 2 personal parts: it ran out of time"
            ))
        );
        assert_eq!(
            curator_end(&[personal("the agent stopped"), ScopeEnd::Abstained]),
            failed("The curator could not finish: 1 personal part: the agent stopped")
        );
    }

    #[test]
    fn each_insight_without_a_change_says_why() {
        let entries = vec![entry("a1", "alice", "2026-12-10", None)];
        let run = facts(entries, vec![insight("i1", &["a1"])]);
        let said = |outcome| {
            let scope = CuratedScope {
                key: "k".into(),
                insights: vec![InsightId("i1".into())],
                receipts: Vec::new(),
                pending: Vec::new(),
                outcome: Some(outcome),
            };
            match decisions(&run, &scope, &BTreeMap::new()).remove(0) {
                Decision::NoChange {
                    reason, category, ..
                } => (reason, category),
                other => panic!("{other:?}"),
            }
        };
        let category = SkipReason::AlreadyCovered;
        let skipped = vec![Skipped {
            insight_id: InsightId("i1".into()),
            category,
            detail: "AGENTS.md states it".into(),
        }];
        assert_eq!(
            said(ScopeOutcome::Done { skipped }),
            ("AGENTS.md states it".into(), Some(category))
        );
        let told = CuratedScope {
            key: "k".into(),
            insights: vec![InsightId("i1".into())],
            receipts: Vec::new(),
            pending: vec![PendingProposal {
                proposal_id: "p1".into(),
                insight_ids: vec![InsightId("i1".into())],
                change: ChangeKind::Rule,
                target: "AGENTS.md".into(),
                rationale_excerpt: String::new(),
                text_excerpt: String::new(),
                has_policy: false,
                hidden_because: None,
            }],
            outcome: Some(ScopeOutcome::Done {
                skipped: vec![Skipped {
                    insight_id: InsightId("i1".into()),
                    category: SkipReason::WithdrawPending,
                    detail: "fixed since".into(),
                }],
            }),
        };
        let withdrawn = |scope: &CuratedScope| {
            let all = decisions(&run, scope, &BTreeMap::new());
            all.contains(&Decision::Withdraw {
                proposal_id: "p1".into(),
                reason: "fixed since".into(),
            })
        };
        let stands = |scope: &CuratedScope| {
            let all = decisions(&run, scope, &BTreeMap::new());
            all.contains(&Decision::Stand {
                proposal_id: "p1".into(),
            })
        };
        assert!(withdrawn(&told) && !stands(&told));
        // One hidden before is not hidden again: its first reason stays.
        let mut hidden = told.clone();
        hidden.pending[0].hidden_because = Some("covered".into());
        assert!(!withdrawn(&hidden));
        // Another of its insights still needs it, or nobody said that none does.
        for second in [Some(SkipReason::PendingStands), None] {
            let mut split = told.clone();
            split.pending[0].insight_ids.push(InsightId("i2".into()));
            if let Some(ScopeOutcome::Done { skipped }) = &mut split.outcome {
                skipped.extend(second.map(|category| Skipped {
                    insight_id: InsightId("i2".into()),
                    category,
                    detail: "still open".into(),
                }));
            }
            assert!(!withdrawn(&split));
            assert_eq!(stands(&split), second.is_some());
        }
        // A scope that failed decided nothing about it.
        assert!(!withdrawn(&CuratedScope {
            outcome: Some(ScopeOutcome::Failed {
                reason: "timed_out".into()
            }),
            ..told
        }));
        let silent = said(ScopeOutcome::Done {
            skipped: Vec::new(),
        });
        assert!(silent.0.contains("proposed no change"), "{silent:?}");
        let reason = "timed_out".to_owned();
        let failed = said(ScopeOutcome::Failed { reason });
        assert!(failed.0.contains("timed out"), "{failed:?}");
        let reason = "no_access".to_owned();
        let unread = said(ScopeOutcome::Abstained { reason });
        assert!(unread.0.contains("no access"), "{unread:?}");
    }
}
