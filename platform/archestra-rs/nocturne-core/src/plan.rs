//! The Curator's plan: each insight's evidence of the window, its weight against the window's
//! corpus, the scope the eligibility sends it to (its repository, else its one person's own
//! setup), and each scope's sink context and agent input. Pure: the host reads the corpus and the
//! labels first, and adds what only it knows (checkouts, setups, landed proposals) after.

use std::collections::{BTreeMap, BTreeSet};

use indexmap::IndexMap;
use serde::{Deserialize, Serialize};

use crate::corpus::{
    Corpus, CorpusError, Day, PieceFacts, PieceKey, Scope, ScopeStats, UserId, Window,
};
use crate::eligibility::{
    Dismissal, Eligibility, EligibilityInput, RepoEvidence, TeamFloor, Workflow, eligibility,
};
use crate::evidence::{
    BriefInsight, EvidenceEntry, EvidenceFile, EvidenceInput, EvidenceOutput, InsightEvidence,
    PieceEvidence, brief, evidence,
};
use crate::feedback::{Label, Rejected, scope_feedback};
use crate::partition::InsightId;
use crate::person::PersonAlias;
use crate::run::{EntryRef, RunEntry, RunInsight};
use crate::sink::{BatchContext, CorpusStats, LivePiece, OrgId, OwnerId, PromptHash};
use crate::weight::{
    PieceFriction, TokenBudget, Weight, WeightConfig, WeightError, WeightInputs, weight,
};
use crate::{Audience, CanonicalRepo, EntryKind, InsightQuote, Problem, Record, Task, sha256_hex};

/// What the Curator's stage reads of a run.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct RunFacts {
    /// The evidence version of each record the run read.
    #[cfg_attr(feature = "ts", ts(type = "Record<string, string>"))]
    pub evidence: IndexMap<String, String>,
    #[cfg_attr(feature = "ts", ts(type = "Record<string, EntryRef>"))]
    pub refs: IndexMap<String, EntryRef>,
    pub entries: Vec<RunEntry>,
    pub insights: Vec<RunInsight>,
}

/// One piece of the window's corpus, as a host stores it.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct CorpusPiece {
    pub user_id: String,
    pub piece_key: String,
    pub day: Day,
    pub canonical_repo: Option<CanonicalRepo>,
    /// Skipped as private: counted in no denominator.
    pub skipped: bool,
    /// `tool_errors + 2 * interruptions`; 0 for a skipped piece.
    pub friction: u32,
    /// The skills its tasks and problems name.
    pub skills: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct PlanRequest {
    pub org: OrgId,
    /// The UTC day of the run: the window ends on it.
    pub run_day: Day,
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub window: Window,
    pub run: RunFacts,
    pub corpus: Vec<CorpusPiece>,
    /// Every `bad` label, the newest first.
    pub labels: Vec<Label>,
    /// The repositories a scope may be of, when the host knows them up front: an insight of
    /// another one can only go to its person.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub readable: Option<BTreeSet<CanonicalRepo>>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Plan {
    /// The repositories' first: a person's own is told what those proposed (`run_proposals`).
    pub scopes: Vec<ScopePlan>,
    /// The repositories each person worked in during the window.
    pub worked: BTreeMap<String, BTreeSet<CanonicalRepo>>,
    /// Each insight's weight in its scope, or in the last one it was not eligible in.
    #[serde(skip)]
    #[cfg_attr(feature = "ts", ts(skip))]
    pub weights: BTreeMap<InsightId, (Weight, TokenBudget)>,
}

/// A scope as planned: its key, whose it is, and what its sink and its agent are given.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct ScopePlan {
    /// `repo:<host/owner/repo>` or `personal:<user id>`.
    pub key: String,
    pub repo: Option<CanonicalRepo>,
    pub owner: Option<String>,
    pub insights: Vec<InsightId>,
    /// Without the checkout and the owners' setups: the host adds them.
    pub context: BatchContext,
    /// Whose own setups the scope may change.
    pub owners: Vec<String>,
    /// A person's own scope only: the repositories they worked in during the window.
    pub repos: BTreeSet<CanonicalRepo>,
    pub input: ScopeInput,
    pub rejected: Vec<Rejected>,
}

/// What a scope's agent is told, as far as the plan knows it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ScopeInput {
    pub corpus_stats: CorpusStats,
    pub insights: Vec<BriefInsight>,
    pub budgets: ScopeBudgets,
    pub dismissed_insight_keys: Vec<String>,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ScopeBudgets {
    pub batch_budget_tokens: TokenBudget,
    /// The distinct people a repository change needs, which the sink checks.
    pub team_people: u32,
}

/// A scope's evidence files, and the text each piece they show holds.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ScopeEvidence {
    pub files: Vec<EvidenceFile>,
    /// What a personal draft's commands and names are checked against.
    pub texts: BTreeMap<PieceKey, String>,
}

#[derive(Debug, thiserror::Error)]
pub enum PlanError {
    #[error(transparent)]
    Corpus(#[from] CorpusError),
    #[error(transparent)]
    Weight(#[from] WeightError),
}

/// A piece's name in a run: one per person and piece, and it says neither, as the Curator's agent
/// reads it.
pub fn piece_id(user_id: &str, piece_key: &str) -> PieceKey {
    let named = serde_json::json!([user_id, piece_key]).to_string();
    PieceKey(sha256_hex(named.as_bytes())[..16].to_owned())
}

/// An insight's evidence of the window: an older entry adds no person, day, citation, quote or
/// input, as the corpus does not count it.
pub struct WindowInsight<'a> {
    pub insight: &'a RunInsight,
    pub entries: Vec<&'a RunEntry>,
    pub pieces: BTreeSet<PieceKey>,
    pub owners: BTreeSet<&'a str>,
    pub days: BTreeSet<Day>,
    /// The one repository all of it is of.
    pub repo: Option<CanonicalRepo>,
    /// The prompts behind its entries, by piece; a piece left out has none known.
    pub prompts: BTreeMap<PieceKey, BTreeSet<PromptHash>>,
}

impl WindowInsight<'_> {
    pub fn quotes(&self) -> impl Iterator<Item = &InsightQuote> {
        let shown = |q: &&InsightQuote| self.entries.iter().any(|e| e.entry.id == q.entry);
        self.insight.quotes.iter().filter(shown)
    }

    /// Its prompts, when every piece knows its own.
    pub(crate) fn all_prompts(&self) -> Option<BTreeSet<PromptHash>> {
        (self.prompts.len() == self.pieces.len())
            .then(|| self.prompts.values().flatten().cloned().collect())
    }
}

impl RunEntry {
    /// The entry's piece: its session's, of its person.
    pub fn piece(&self) -> PieceKey {
        piece_id(&self.entry.person, &self.entry.session)
    }
}

/// The prompts the entries of each piece come from, `None` for a piece with an entry that names
/// none.
pub(crate) fn prompts_by_piece<'a>(
    entries: impl IntoIterator<Item = &'a RunEntry>,
) -> BTreeMap<PieceKey, Option<BTreeSet<&'a str>>> {
    let mut found: BTreeMap<PieceKey, Option<BTreeSet<&str>>> = BTreeMap::new();
    for entry in entries {
        let known = found
            .entry(entry.piece())
            .or_insert_with(|| Some(BTreeSet::new()));
        match (known.as_mut(), entry.prompt_hashes.is_empty()) {
            (Some(known), false) => known.extend(entry.prompt_hashes.iter().map(String::as_str)),
            _ => *known = None,
        }
    }
    found
}

impl RunFacts {
    /// The insights with evidence from `since` on.
    pub fn window_insights(&self, since: Day) -> Vec<WindowInsight<'_>> {
        let by_id: BTreeMap<&str, (&RunEntry, Day)> = (self.entries.iter())
            .filter_map(|e| Some((e.entry.id.as_str(), (e, Day::try_from(&*e.entry.day).ok()?))))
            .filter(|(_, (_, day))| *day >= since)
            .collect();
        let windowed = self.insights.iter().filter_map(|insight| {
            let kept: Vec<_> = insight
                .entries
                .iter()
                .filter_map(|id| by_id.get(id.as_str()))
                .collect();
            let entries: Vec<&RunEntry> = kept.iter().map(|(entry, _)| *entry).collect();
            let repo = entries.first()?.entry.canonical_repo.clone();
            let owner_of: BTreeMap<PieceKey, &str> = entries
                .iter()
                .map(|e| (e.piece(), e.entry.person.as_str()))
                .collect();
            Some(WindowInsight {
                repo: repo.filter(|r| {
                    entries
                        .iter()
                        .all(|e| e.entry.canonical_repo.as_ref() == Some(r))
                }),
                days: kept.iter().map(|(_, day)| *day).collect(),
                owners: owner_of.values().copied().collect(),
                prompts: prompts_by_piece(entries.iter().copied())
                    .into_iter()
                    .filter_map(|(piece, hashes)| {
                        let owner = owner_of.get(&piece)?;
                        let own = hashes?
                            .into_iter()
                            .map(|h| PromptHash::of(owner, h))
                            .collect();
                        Some((piece, own))
                    })
                    .collect(),
                pieces: owner_of.into_keys().collect(),
                insight,
                entries,
            })
        });
        windowed.collect()
    }

    /// The evidence files of `insights` and their index. People go by a pseudonym.
    pub fn evidence(&self, insights: &[&WindowInsight<'_>]) -> EvidenceOutput {
        let cited: BTreeSet<&PieceKey> = insights.iter().flat_map(|i| &i.pieces).collect();
        let alias = |e: &RunEntry| PersonAlias::of(&e.entry.person).pseudonym;
        let mut pieces: BTreeMap<PieceKey, PieceEvidence> = BTreeMap::new();
        // The run's entries keep their records' order: tasks, then problems.
        for e in &self.entries {
            let piece = e.piece();
            if !cited.contains(&piece) {
                continue;
            }
            let id = self
                .refs
                .get(&e.entry.id)
                .map_or(&e.entry.id, |at| &at.entry_id)
                .clone();
            let RunEntry { entry, .. } = e;
            let record = &mut pieces
                .entry(piece.clone())
                .or_insert_with(|| PieceEvidence {
                    piece,
                    day: entry.day.clone(),
                    owner: alias(e),
                    record: Record::default(),
                })
                .record;
            let (text, needed, skill) = (
                entry.text.clone(),
                entry.needed.clone(),
                entry.skill.clone(),
            );
            match entry.kind {
                EntryKind::Task => record.tasks.push(Task {
                    id,
                    did: text,
                    steps: needed,
                    skill,
                    ..Task::default()
                }),
                EntryKind::Problem => record.problems.push(Problem {
                    id,
                    what: text,
                    quote: entry.quote.clone(),
                    needed,
                    skill,
                    ..Problem::default()
                }),
            }
        }
        let insights = insights
            .iter()
            .map(|i| InsightEvidence {
                id: i.insight.id.clone(),
                kind: i.insight.kind,
                what: i.insight.what.clone(),
                description: i.insight.description.clone(),
                quotes: i.quotes().cloned().collect(),
                entries: (i.entries.iter())
                    .map(|e| EvidenceEntry {
                        id: e.entry.id.clone(),
                        piece: e.piece(),
                        session: e.entry.session.clone(),
                        owner: alias(e),
                        kind: e.entry.kind,
                        text: e.entry.text.clone(),
                        quote: e.entry.quote.clone(),
                        needed: e.entry.needed.clone(),
                        skill: e.entry.skill.clone(),
                        day: e.entry.day.clone(),
                    })
                    .collect(),
            })
            .collect();
        evidence(EvidenceInput {
            insights,
            pieces: pieces.into_values().collect(),
        })
    }

    /// The files a planned scope's agent reads, `INDEX.md` with them: from the run's state alone,
    /// so a resumed scope gets the bytes its turns were asked with.
    pub fn scope_evidence(&self, since: Day, briefs: Vec<BriefInsight>) -> ScopeEvidence {
        let ids: BTreeSet<&InsightId> = briefs.iter().map(|b| &b.facts.insight_id).collect();
        let windowed = self.window_insights(since);
        let scoped: Vec<_> = windowed
            .iter()
            .filter(|i| ids.contains(&i.insight.id))
            .collect();
        let mut files = self.evidence(&scoped).files;
        let mut texts: BTreeMap<PieceKey, String> = BTreeMap::new();
        let cited: BTreeSet<&PieceKey> = scoped.iter().flat_map(|i| &i.pieces).collect();
        for RunEntry { entry, .. } in &self.entries {
            let piece = piece_id(&entry.person, &entry.session);
            if cited.contains(&piece) {
                let text = texts.entry(piece).or_default();
                for part in [&entry.text, &entry.quote, &entry.needed] {
                    text.push_str(part);
                    text.push('\n');
                }
            }
        }
        let (_, index) = brief(briefs);
        files.push(EvidenceFile {
            path: "INDEX.md".into(),
            lines: index.lines().count(),
            text: index,
        });
        ScopeEvidence { files, texts }
    }
}

/// Weigh each insight, send it to its scope and pin each scope. A dismissed insight goes nowhere;
/// a dismissed proposal leaves other changes of its insight open: the sink holds that one back.
pub fn plan(request: PlanRequest, floor: TeamFloor) -> Result<Plan, PlanError> {
    let PlanRequest {
        org,
        run_day,
        window,
        run,
        corpus: pieces,
        labels,
        readable,
    } = request;
    let mut worked: BTreeMap<String, BTreeSet<CanonicalRepo>> = BTreeMap::new();
    let mut facts: BTreeMap<PieceKey, PieceFacts> = BTreeMap::new();
    for piece in pieces {
        let key = piece_id(&piece.user_id, &piece.piece_key);
        // A piece listed twice (a skipped piece two uploads share) is one piece.
        if facts.contains_key(&key) {
            continue;
        }
        if let Some(repo) = &piece.canonical_repo {
            worked
                .entry(piece.user_id.clone())
                .or_default()
                .insert(repo.clone());
        }
        let fact = PieceFacts {
            key: key.clone(),
            owner: UserId(piece.user_id),
            day: piece.day,
            canonical_repo: piece.canonical_repo,
            skipped: piece.skipped,
            friction: friction(piece.friction),
            skills: piece.skills,
        };
        facts.insert(key, fact);
    }
    let frictions: BTreeMap<PieceKey, PieceFriction> = facts
        .iter()
        .map(|(key, fact)| (key.clone(), fact.friction))
        .collect();
    let corpus = Corpus::build(facts.into_values().collect(), run_day, window)?;
    let config = WeightConfig::default();

    let windowed = run.window_insights(run_day.minus(window.days));
    let mut weights = BTreeMap::new();
    let mut scopes: BTreeMap<String, (Scope, Vec<Routed<'_>>)> = BTreeMap::new();
    for insight in &windowed {
        let dismissed = labels.iter().any(|label| label.dismisses(insight));
        for (scope, workflow) in candidates(insight, readable.as_ref()) {
            let cited: Vec<PieceKey> = insight.pieces.iter().cloned().collect();
            let newest = insight.days.last().copied().unwrap_or(run_day);
            let (distinct_users, distinct_days) = (count(&insight.owners), count(&insight.days));
            let weight = weight(
                &WeightInputs {
                    support: corpus.support(&scope, &cited),
                    distinct_users,
                    distinct_days,
                    age_days: run_day.days_since(newest).max(0) as f64,
                    frictions: corpus.frictions(&scope, &cited),
                },
                &config,
            )?;
            let budget = config.budget(weight);
            weights.insert(insight.insight.id.clone(), (weight, budget));
            let uploaders = corpus.stats(&scope).users;
            let verdict = eligibility(
                &EligibilityInput {
                    repo: match insight.repo {
                        Some(_) => RepoEvidence::Bound { uploaders },
                        None => RepoEvidence::Unbound,
                    },
                    workflow,
                    distinct_users,
                    distinct_days,
                    weight,
                    dismissal: match dismissed {
                        true => Dismissal::Dismissed,
                        false => Dismissal::Active,
                    },
                    team_floor: floor,
                },
                &config,
            );
            // D50: one agent per repository, whatever its insights' people; the sink keeps a
            // change of too few people out of the repository.
            if let Eligibility::Eligible(audience) = verdict {
                let routed = Routed {
                    insight,
                    weight,
                    budget,
                    audience,
                };
                let slot = scopes
                    .entry(key(&scope))
                    .or_insert_with(|| (scope, Vec::new()));
                slot.1.push(routed);
                break;
            }
        }
    }

    let mut scopes: Vec<ScopePlan> = scopes
        .into_iter()
        .map(|(key, (scope, routed))| {
            let stats = corpus.stats(&scope);
            let (repo, owner) = match scope {
                Scope::Repo(repo) => (Some(repo), None),
                Scope::Personal(UserId(owner)) => (None, Some(owner)),
                Scope::CrossRepo => (None, None),
            };
            pin(Pinning {
                key,
                repo,
                owner,
                routed,
                stats,
                worked: &worked,
                run: &run,
                org: &org,
                run_day,
                labels: &labels,
                frictions: &frictions,
                floor,
                config,
            })
        })
        .collect();
    scopes.sort_by_key(|scope| scope.repo.is_none());
    Ok(Plan {
        scopes,
        worked,
        weights,
    })
}

// === internal ===

/// An insight in the scope it is eligible in.
struct Routed<'a> {
    insight: &'a WindowInsight<'a>,
    weight: Weight,
    budget: TokenBudget,
    audience: Audience,
}

/// Where an insight may go, in order: its repository, then its one person's setup.
fn candidates(
    insight: &WindowInsight<'_>,
    readable: Option<&BTreeSet<CanonicalRepo>>,
) -> Vec<(Scope, Workflow)> {
    let repo = insight
        .repo
        .clone()
        .filter(|r| readable.is_none_or(|all| all.contains(r)));
    let mut out: Vec<_> = repo
        .map(|r| (Scope::Repo(r), Workflow::RepoScoped))
        .into_iter()
        .collect();
    if let (Some(owner), 1) = (insight.owners.first(), insight.owners.len()) {
        out.push((
            Scope::Personal(UserId((*owner).to_owned())),
            Workflow::PersonalOnly,
        ));
    }
    out
}

fn key(scope: &Scope) -> String {
    match scope {
        Scope::Repo(repo) => format!("repo:{}", repo.as_str()),
        Scope::Personal(UserId(owner)) => format!("personal:{owner}"),
        Scope::CrossRepo => "cross_repo".to_owned(),
    }
}

/// A stored friction is kept as its value: all of it as tool errors.
fn friction(tool_errors: u32) -> PieceFriction {
    PieceFriction {
        tool_errors,
        user_interruptions: 0,
    }
}

fn count<T>(items: &BTreeSet<T>) -> u32 {
    u32::try_from(items.len()).unwrap_or(u32::MAX)
}

struct Pinning<'a> {
    key: String,
    repo: Option<CanonicalRepo>,
    owner: Option<String>,
    routed: Vec<Routed<'a>>,
    stats: ScopeStats,
    worked: &'a BTreeMap<String, BTreeSet<CanonicalRepo>>,
    run: &'a RunFacts,
    org: &'a OrgId,
    run_day: Day,
    labels: &'a [Label],
    frictions: &'a BTreeMap<PieceKey, PieceFriction>,
    floor: TeamFloor,
    config: WeightConfig,
}

fn pin(p: Pinning<'_>) -> ScopePlan {
    let insights: Vec<&WindowInsight<'_>> = p.routed.iter().map(|r| r.insight).collect();
    let fed = scope_feedback(p.labels, p.repo.as_ref(), p.owner.as_deref(), &insights);
    let mut citations: BTreeMap<PieceKey, LivePiece> = BTreeMap::new();
    for e in insights.iter().flat_map(|i| &i.entries) {
        let (piece, RunEntry { entry, .. }) = (e.piece(), e);
        let stands = |at: &EntryRef| p.run.evidence.contains_key(&at.record_id);
        let (true, Ok(day)) = (
            p.run.refs.get(&entry.id).is_some_and(stands),
            Day::try_from(entry.day.as_str()),
        ) else {
            continue;
        };
        let friction = p.frictions.get(&piece).copied().unwrap_or(friction(0));
        citations.entry(piece).or_insert_with(|| LivePiece {
            owner: OwnerId(entry.person.clone()),
            day,
            repo: entry.repo.clone(),
            canonical_repo: entry.canonical_repo.clone(),
            friction,
            evidence: String::new(),
        });
    }
    // A repository scope's insights of too few people for the team can still go to their person's
    // own setup; where one person is a team (a local replay), any of them can.
    let owners: BTreeSet<&str> = match &p.owner {
        Some(owner) => BTreeSet::from([owner.as_str()]),
        None => (p.routed.iter())
            .filter(|r| r.audience == Audience::Personal || p.floor.people() == 1)
            .flat_map(|r| r.insight.owners.iter().copied())
            .collect(),
    };
    let owners = owners.into_iter().map(str::to_owned).collect();
    let budget = p
        .routed
        .iter()
        .map(|r| r.budget)
        .max()
        .unwrap_or(TokenBudget(0));
    let weighed: BTreeMap<&InsightId, &Routed<'_>> = p
        .routed
        .iter()
        .map(|r| (&r.insight.insight.id, r))
        .collect();
    let briefs = (p.run.evidence(&insights).index.into_iter())
        .filter_map(|facts| {
            let routed = weighed.get(&facts.insight_id)?;
            Some(BriefInsight {
                weight: routed.weight.value(),
                people: count(&routed.insight.owners),
                audience: routed.audience,
                facts,
            })
        })
        .collect();
    let corpus = CorpusStats {
        eligible_pieces: p.stats.eligible_pieces,
        uploaders: p.stats.users,
    };
    let live = |piece: &PieceKey| citations.contains_key(piece);
    let context = BatchContext {
        org: p.org.clone(),
        run_day: p.run_day,
        insights: (insights.iter())
            .map(|i| {
                let pieces = i
                    .pieces
                    .iter()
                    .filter(|piece| live(piece))
                    .cloned()
                    .collect();
                (i.insight.id.clone(), pieces)
            })
            .collect(),
        insight_prompts: (insights.iter())
            .map(|i| {
                let mut prompts = i.prompts.clone();
                prompts.retain(|piece, _| live(piece));
                (i.insight.id.clone(), prompts)
            })
            .collect(),
        insight_problems: (insights.iter())
            .map(|i| {
                let problems = i
                    .entries
                    .iter()
                    .filter(|e| e.entry.kind == EntryKind::Problem);
                let pieces = problems.map(|e| e.piece()).filter(live).collect();
                (i.insight.id.clone(), pieces)
            })
            .collect(),
        citations,
        corpus,
        skill_pieces: p.stats.skill_pieces,
        weight: p.config,
        batch_budget_tokens: budget,
        dismissals: fed.dismissals,
        checkout: None,
        personal: BTreeMap::new(),
        documented: BTreeSet::new(),
        frozen: Vec::new(),
    };
    ScopePlan {
        key: p.key,
        insights: insights.iter().map(|i| i.insight.id.clone()).collect(),
        repo: p.repo,
        repos: (p.owner.as_ref())
            .and_then(|owner| p.worked.get(owner).cloned())
            .unwrap_or_default(),
        owner: p.owner,
        context,
        owners,
        input: ScopeInput {
            corpus_stats: corpus,
            insights: brief(briefs).0,
            budgets: ScopeBudgets {
                batch_budget_tokens: budget,
                team_people: p.floor.people(),
            },
            dismissed_insight_keys: fed.dismissed_insight_keys,
        },
        rejected: fed.rejected,
    }
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;
    use crate::InsightKind;
    use crate::feedback::{LabelTarget, LabeledPiece};

    pub(crate) const APP: &str = "github.com/acme/app";
    const NOW: &str = "2026-12-18";

    pub(crate) fn repo(name: &str) -> CanonicalRepo {
        CanonicalRepo::try_from(name.to_owned()).unwrap()
    }

    /// A problem `id` of session `s-<id>`.
    pub(crate) fn entry(id: &str, person: &str, day: &str, on: Option<&str>) -> RunEntry {
        serde_json::from_value(serde_json::json!({
            "id": id, "kind": "problem", "session": format!("s-{id}"), "day": day,
            "repo": on.unwrap_or(""), "canonical_repo": on, "project": "", "person": person,
            "text": format!("{id} failed"), "quote": "again", "needed": "log in", "skill": "",
            "content_hash": "h",
        }))
        .unwrap()
    }

    pub(crate) fn insight(id: &str, entries: &[&str]) -> RunInsight {
        RunInsight {
            id: InsightId(id.into()),
            kind: InsightKind::Problem,
            what: format!("{id} repeats"),
            description: String::new(),
            quotes: (entries.iter())
                .map(|e| InsightQuote {
                    entry: (*e).into(),
                    piece: format!("s-{e}"),
                    text: "again".into(),
                })
                .collect(),
            entries: entries.iter().map(|e| (*e).to_owned()).collect(),
            existing: false,
            added: Vec::new(),
            revised: false,
        }
    }

    pub(crate) fn facts(entries: Vec<RunEntry>, insights: Vec<RunInsight>) -> RunFacts {
        RunFacts {
            evidence: entries
                .iter()
                .map(|e| (format!("r-{}", e.entry.id), "v".into()))
                .collect(),
            refs: (entries.iter())
                .map(|e| {
                    let at = EntryRef {
                        record_id: format!("r-{}", e.entry.id),
                        entry_id: "p0".into(),
                        content_hash: "h".into(),
                    };
                    (e.entry.id.clone(), at)
                })
                .collect(),
            entries,
            insights,
        }
    }

    /// A request whose corpus is the entries' own pieces.
    fn request(run: RunFacts) -> PlanRequest {
        PlanRequest {
            org: OrgId("org".into()),
            run_day: Day::try_from(NOW).unwrap(),
            window: Window::default(),
            corpus: (run.entries.iter())
                .map(|e| CorpusPiece {
                    user_id: e.entry.person.clone(),
                    piece_key: e.entry.session.clone(),
                    day: Day::try_from(e.entry.day.as_str()).unwrap(),
                    canonical_repo: e.entry.canonical_repo.clone(),
                    skipped: false,
                    friction: 3,
                    skills: Vec::new(),
                })
                .collect(),
            run,
            labels: Vec::new(),
            readable: None,
        }
    }

    fn keys(plan: &Plan) -> Vec<(&str, &[InsightId])> {
        plan.scopes
            .iter()
            .map(|s| (s.key.as_str(), s.insights.as_slice()))
            .collect()
    }

    #[test]
    fn where_one_person_is_a_team_their_own_setup_stays_open_to_the_repository_scope() {
        let entries = ["a1", "a2"].map(|id| entry(id, "alice", "2026-12-10", Some(APP)));
        let run = facts(entries.into(), vec![insight("solo", &["a1", "a2"])]);
        let floor = TeamFloor::local(std::num::NonZeroU32::MIN);
        let plan = plan(request(run), floor).unwrap();
        assert_eq!(plan.scopes[0].key, format!("repo:{APP}"));
        assert_eq!(plan.scopes[0].owners, ["alice"]);
    }

    #[test]
    fn an_insight_goes_to_its_repository_or_its_one_person_or_nowhere() {
        let run = facts(
            vec![
                entry("a1", "alice", "2026-12-10", Some(APP)),
                entry("b1", "bob", "2026-12-12", Some(APP)),
                entry("a2", "alice", "2026-12-11", Some(APP)),
                entry("a3", "alice", "2026-12-13", None),
                entry("b2", "bob", "2026-12-13", None),
            ],
            vec![
                insight("team", &["a1", "b1"]),
                // One of the repository's two people: only their own setup may take it.
                insight("solo", &["a1", "a2"]),
                // Several people and no one repository: no candidate.
                insight("nowhere", &["a3", "b2"]),
                // One day is too few for a person's own setup.
                insight("once", &["a3"]),
            ],
        );
        let plan = plan(request(run), TeamFloor::hosted(2)).unwrap();
        let id = |id: &str| [InsightId(id.into())];
        assert_eq!(
            keys(&plan),
            [
                ("repo:github.com/acme/app", &id("team")[..]),
                ("personal:alice", &id("solo")[..])
            ]
        );
        let [team, personal] = plan.scopes.as_slice() else {
            panic!("{plan:?}");
        };
        assert_eq!(
            (&personal.owners, &team.owners),
            (&vec!["alice".into()], &Vec::new())
        );
        assert_eq!(
            team.context.corpus,
            CorpusStats {
                eligible_pieces: 3,
                uploaders: 2
            }
        );
        let cited = &team.context.citations[&piece_id("bob", "s-b1")];
        assert_eq!(
            (cited.owner.0.as_str(), cited.friction),
            ("bob", friction(3))
        );
        assert_eq!(plan.worked["alice"], BTreeSet::from([repo(APP)]));
        assert_eq!(personal.repos, plan.worked["alice"]);
        let told = |scope: &ScopePlan| {
            (
                scope.input.insights[0].people,
                scope.input.insights[0].audience,
            )
        };
        assert_eq!(told(team), (2, Audience::Team));
        assert_eq!(told(personal), (1, Audience::Personal));
    }

    #[test]
    fn an_insight_of_a_repository_the_host_cannot_read_goes_to_its_person() {
        let run = facts(
            vec![
                entry("a1", "alice", "2026-12-10", Some(APP)),
                entry("a2", "alice", "2026-12-11", Some(APP)),
            ],
            vec![insight("i1", &["a1", "a2"])],
        );
        let floor = TeamFloor::hosted(2);
        let readable = plan(request(run.clone()), floor).unwrap();
        assert_eq!(readable.scopes[0].key, "repo:github.com/acme/app");
        let blind = PlanRequest {
            readable: Some(BTreeSet::new()),
            ..request(run)
        };
        assert_eq!(plan(blind, floor).unwrap().scopes[0].key, "personal:alice");
    }

    #[test]
    fn a_dismissed_insight_goes_nowhere_unless_its_prompts_say_it_is_another() {
        let mut entries = vec![
            entry("a1", "alice", "2026-12-10", Some(APP)),
            entry("a2", "alice", "2026-12-11", Some(APP)),
        ];
        let label = |hashes: Option<[&str; 2]>| Label {
            target_type: LabelTarget::Insight,
            target_id: "i1".into(),
            feedback: String::new(),
            canonical_repo: Some(repo(APP)),
            pieces: (["s-a1", "s-a2"].iter().enumerate())
                .map(|(k, piece)| LabeledPiece {
                    user_id: "alice".into(),
                    piece_key: (*piece).into(),
                    intent_prompts: hashes.map(|h| vec![h[k].to_owned()]),
                })
                .collect(),
            change_kind: None,
            target: None,
            scope: None,
            additional_targets: Vec::new(),
            intent_key: None,
            fingerprint: None,
            insight_what: None,
            record_ids: Vec::new(),
        };
        let scopes = |entries: &[RunEntry], label| {
            let run = facts(entries.to_vec(), vec![insight("i1", &["a1", "a2"])]);
            let request = PlanRequest {
                labels: vec![label],
                ..request(run)
            };
            plan(request, TeamFloor::hosted(2)).unwrap().scopes.len()
        };
        assert_eq!(scopes(&entries, label(None)), 0);
        for (entry, hash) in entries.iter_mut().zip(["h1", "h2"]) {
            entry.prompt_hashes = vec![hash.into()];
        }
        assert_eq!(scopes(&entries, label(Some(["h1", "h2"]))), 0);
        // The same sessions, but other prompts of them.
        assert_eq!(scopes(&entries, label(Some(["h8", "h9"]))), 1);
    }

    #[test]
    fn evidence_before_the_window_is_not_shown() {
        let entries = vec![
            entry("a1", "alice", "2026-12-10", None),
            entry("b1", "bob", "2026-08-01", None),
        ];
        let run = facts(entries, vec![insight("i1", &["a1", "b1"])]);
        let windowed = run.window_insights(Day::try_from("2026-09-19").unwrap());
        let shown = run.evidence(&[&windowed[0]]);
        let paths: Vec<_> = shown.files.iter().map(|f| f.path.clone()).collect();
        assert_eq!(
            paths,
            [
                "i1.md".into(),
                format!("pieces/{}.md", piece_id("alice", "s-a1").0)
            ]
        );
        assert!(!shown.files[0].text.contains("b1 failed"));
        assert_eq!(windowed[0].owners, BTreeSet::from(["alice"]));
    }
}
