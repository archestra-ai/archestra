//! The evidence window and routing policy are shared by both run hosts.
//! Storage-specific identifiers are opaque. Hosts only supply the facts
//! they can read, including whether a checkout can be offered.
use crate::corpus::{Corpus, Day, PieceFacts, PieceKey, Scope, ScopeStats, UserId, Window};
use crate::eligibility::{Dismissal, RepoEvidence, TeamFloor, Workflow};
use crate::partition::InsightId;
use crate::pipeline::{Candidate, CuratorPlan, RunInsight};
use crate::weight::{TokenBudget, WeightConfig, WeightError, WeightInputs};
use crate::{CanonicalRepo, Entry, InsightQuote};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

#[derive(Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct EvidenceWindow {
    pub since: Day,
    pub entries: Vec<Entry>,
    pub insights: Vec<RunInsight>,
}

#[derive(Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Windowed {
    pub id: InsightId,
    pub entries: Vec<String>,
    pub quotes: Vec<InsightQuote>,
    pub owners: Vec<UserId>,
    pub days: BTreeSet<Day>,
    pub repo: Option<CanonicalRepo>,
}

impl EvidenceWindow {
    pub fn select(self) -> Vec<Windowed> {
        let by_id = self
            .entries
            .iter()
            .map(|e| (e.id.as_str(), e))
            .collect::<BTreeMap<_, _>>();
        self.insights
            .iter()
            .filter_map(|i| windowed(i, &by_id, self.since))
            .collect()
    }
}

/// An old entry contributes neither a citation, an author, a repo nor a quote.
/// Keep entry and first-seen owner order for the frozen Curator brief.
pub fn windowed(
    insight: &RunInsight,
    by_id: &BTreeMap<&str, &Entry>,
    since: Day,
) -> Option<Windowed> {
    let mut entries = Vec::new();
    let mut kept = BTreeSet::new();
    let mut owners = Vec::new();
    let mut days = BTreeSet::new();
    let mut repos = BTreeSet::new();
    for id in &insight.entries {
        let Some(entry) = by_id.get(id.as_str()) else {
            continue;
        };
        let Ok(day) = Day::try_from(entry.day.as_str()) else {
            continue;
        };
        if day < since {
            continue;
        }
        entries.push(id.clone());
        kept.insert(id);
        let owner = UserId(entry.person.clone());
        if !owners.contains(&owner) {
            owners.push(owner);
        }
        days.insert(day);
        repos.insert(entry.canonical_repo.clone());
    }
    if entries.is_empty() {
        return None;
    }
    let repo = if repos.len() == 1 {
        repos.pop_first().flatten()
    } else {
        None
    };
    let quotes = insight
        .quotes
        .iter()
        .filter(|q| kept.contains(&q.entry))
        .cloned()
        .collect();
    Some(Windowed {
        id: insight.id.clone(),
        entries,
        quotes,
        owners,
        days,
        repo,
    })
}

#[derive(Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ScopeRequest {
    pub pieces: Vec<PieceFacts>,
    pub now: Day,
    pub window: Window,
    pub insights: Vec<ScopeInput>,
}

#[derive(Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ScopeInput {
    pub id: InsightId,
    pub repo: Option<CanonicalRepo>,
    pub owners: Vec<UserId>,
    pub days: BTreeSet<Day>,
    pub citations: Vec<PieceKey>,
    pub dismissal: Dismissal,
}

#[derive(Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ScopePlan {
    pub key: String,
    pub repo: Option<CanonicalRepo>,
    pub owner: Option<UserId>,
    pub stats: ScopeStats,
    pub members: Vec<ScopeMember>,
    pub budget: TokenBudget,
}

#[derive(Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ScopeMember {
    pub id: InsightId,
    pub plan: CuratorPlan,
}

impl ScopeInput {
    pub fn inputs(&self, corpus: &Corpus, scope: &Scope, now: Day) -> WeightInputs {
        let newest = self.days.last().copied().unwrap_or(now);
        WeightInputs {
            support: corpus.support(scope, &self.citations),
            frictions: corpus.frictions(scope, &self.citations),
            distinct_users: self.owners.len().try_into().unwrap_or(u32::MAX),
            distinct_days: self.days.len().try_into().unwrap_or(u32::MAX),
            age_days: now.days_since(newest).max(0) as f64,
        }
    }
}

/// A single person's insight can fall back to their own setup. Never expose
/// a multi-person insight in a personal scope, even when no repo is readable.
pub fn plan_scopes(
    corpus: &Corpus,
    now: Day,
    insights: &[ScopeInput],
    floor: TeamFloor,
    available: impl Fn(&CanonicalRepo) -> bool,
) -> Result<Vec<ScopePlan>, WeightError> {
    let mut scopes = BTreeMap::new();
    for i in insights {
        let repo = i
            .repo
            .as_ref()
            .filter(|r| available(r))
            .cloned()
            .map(Scope::Repo);
        let personal = match i.owners.as_slice() {
            [owner] => Some(Scope::Personal(owner.clone())),
            _ => None,
        };
        for scope in repo.into_iter().chain(personal) {
            let (key, repo, owner, workflow) = match &scope {
                Scope::Repo(r) => (
                    format!("repo:{}", r.as_str()),
                    Some(r.clone()),
                    None,
                    Workflow::RepoScoped,
                ),
                Scope::Personal(u) => (
                    format!("personal:{}", u.0),
                    None,
                    Some(u.clone()),
                    Workflow::PersonalOnly,
                ),
                Scope::CrossRepo => unreachable!(),
            };
            let stats = corpus.stats(&scope);
            let candidate = Candidate {
                inputs: i.inputs(corpus, &scope, now),
                repo: if i.repo.is_some() {
                    RepoEvidence::Bound {
                        uploaders: stats.users,
                    }
                } else {
                    RepoEvidence::Unbound
                },
                workflow,
                dismissal: i.dismissal,
            };
            if let Some(plan) = candidate.plan(floor, &WeightConfig::default())? {
                let scope = scopes.entry(key.clone()).or_insert_with(|| ScopePlan {
                    key,
                    repo,
                    owner,
                    stats,
                    members: vec![],
                    budget: TokenBudget(0),
                });
                scope.budget = scope.budget.max(plan.budget_tokens);
                scope.members.push(ScopeMember {
                    id: i.id.clone(),
                    plan,
                });
                break;
            }
        }
    }
    Ok(scopes.into_values().collect())
}
