//! Run transitions shared by the local runner and the backend. Hosts supply
//! observations, execute the returned calls, and persist accepted changes.
use crate::eligibility::{
    Dismissal, Eligibility, EligibilityInput, RepoEvidence, TeamFloor, Workflow, eligibility,
};
use crate::grouper::{ConsolidateInsight, ConsolidateMerge, QUOTES_MAX, consolidate_call};
use crate::grouper::{GroupedInsight, InsightKey, LaneInsight};
use crate::lanes::{LanePlan, LaneRepo};
use crate::partition::InsightId;
use crate::weight::{TokenBudget, Weight, WeightConfig, WeightError, WeightInputs, weight};
use crate::{Call, CanonicalRepo, InsightKind, InsightQuote};
use crate::{Entry, GrouperLaneInput, Thresholds};
use crate::{
    MinerCheckpoint, MinerPlan, NextIds, Part, Prompt, Record, Session, TriagePolicy, miner_prompt,
    plan_review,
};
use serde::{Deserialize, Serialize};
use std::collections::{BTreeMap, BTreeSet};

pub const GROUPER_CONCURRENCY: usize = 12;
pub const MINER_CONCURRENCY: usize = 20;

/// State read by either host before processing a session piece. A published
/// record can have a higher id floor than the last accepted checkpoint.
#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ReviewState {
    pub thresholds: Thresholds,
    pub checkpoint: Option<MinerCheckpoint>,
    pub record: Option<Record>,
    pub floor: NextIds,
    pub triage: TriagePolicy,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "command", rename_all = "snake_case")]
pub enum ReviewCommand {
    Reuse,
    Supersede,
    Review {
        part: Part,
        checkpoint: MinerCheckpoint,
        continuing: bool,
        prompt: Prompt,
        triage_prompt: Option<String>,
        floor: Option<NextIds>,
    },
}

impl ReviewState {
    pub fn advance(&self, session: &Session) -> ReviewCommand {
        let (part, checkpoint, continuing) = match plan_review(
            session,
            &self.thresholds,
            self.checkpoint.as_ref(),
            self.triage,
        ) {
            MinerPlan::UpToDate => return ReviewCommand::Reuse,
            MinerPlan::TooShort => return ReviewCommand::Supersede,
            MinerPlan::Continue { part, checkpoint } => (part, checkpoint, true),
            MinerPlan::Fresh { part, checkpoint } => (part, checkpoint, false),
        };
        let previous = self.record.as_ref().filter(|_| continuing);
        let next = self.record.as_ref().map(|r| r.next_ids).unwrap_or_default();
        let floor = (!continuing).then_some(NextIds {
            task: next.task.max(self.floor.task),
            problem: next.problem.max(self.floor.problem),
        });
        ReviewCommand::Review {
            part,
            checkpoint,
            continuing,
            prompt: miner_prompt(session, part, previous),
            // A classification sees just the new text, never the old findings.
            triage_prompt: (previous.is_some() && self.triage == TriagePolicy::Active)
                .then(|| miner_prompt(session, part, None).user),
            floor,
        }
    }
}

/// The verdict can finish a piece without a model call. A paid decision
/// to mine is saved first, so an interrupted review can reuse it.
#[derive(Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct TriagedReview {
    pub verdict: crate::decisions::PieceTriage,
    pub next_ids: NextIds,
}

#[derive(Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "command", rename_all = "snake_case")]
pub enum ReviewAction {
    Withdraw,
    Save {
        record: Record,
        triage: crate::decisions::Triage,
    },
    CallMiner {
        remember: bool,
        triage: crate::decisions::Triage,
    },
}

impl TriagedReview {
    pub fn advance(self) -> ReviewAction {
        use crate::decisions::PieceTriage::*;
        match self.verdict {
            Private => ReviewAction::Withdraw,
            LowSignal { triage, .. } => ReviewAction::Save {
                record: Record {
                    next_ids: self.next_ids,
                    ..Default::default()
                },
                triage,
            },
            Mine { triage, asked } => ReviewAction::CallMiner {
                remember: asked,
                triage,
            },
        }
    }
}

/// A valid Miner object is accepted even if the provider signalled length.
/// Only the Grouper rejects a parseable partial object. The batch host can
/// fall back to a normal review when the batch itself returned no object.
#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct MinerAttempt {
    pub retried: bool,
    pub failure: MinerFailure,
}
#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum MinerFailure {
    NoJson,
    Provider,
}
#[derive(Debug, Serialize, PartialEq, Eq)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum MinerCommand {
    Retry,
    SkipSession { message: String },
}
impl MinerAttempt {
    pub fn advance(self) -> MinerCommand {
        let message = match self.failure {
            MinerFailure::NoJson if !self.retried => return MinerCommand::Retry,
            MinerFailure::NoJson => "The model's answer held no JSON object",
            MinerFailure::Provider => "The Miner call failed",
        };
        MinerCommand::SkipSession {
            message: message.into(),
        }
    }
}

/// A lane and a consolidation call each have one retry, shared by both
/// rejection reasons. A truncated answer must never reach the parser.
#[derive(Debug, Clone, Copy, Serialize, Deserialize, PartialEq, Eq)]
#[serde(rename_all = "snake_case")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub enum Rejection {
    Length,
    NoJson,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct GroupAttempt {
    pub id: String,
    pub previous: Option<Rejection>,
    pub rejected: Rejection,
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub enum GroupCommand {
    Retry { previous: Rejection },
    Fail { message: String },
}

impl GroupAttempt {
    pub fn advance(self) -> GroupCommand {
        use Rejection::*;
        let id = self.id;
        let Some(first) = self.previous else {
            return GroupCommand::Retry {
                previous: self.rejected,
            };
        };
        let message = match (first, self.rejected) {
            (Length, Length) => {
                format!("The model answered {id} twice hitting the output token limit")
            }
            (NoJson, NoJson) => format!("The model answered {id} twice with no JSON object"),
            (NoJson, Length) => format!(
                "The model answer to {id} failed twice (first with no JSON object, then hitting the output token limit)"
            ),
            (Length, NoJson) => format!(
                "The model answer to {id} failed twice (first hitting the output token limit, then with no JSON object)"
            ),
        };
        GroupCommand::Fail { message }
    }
}

/// The lane plan determines ownership, secondary context and the order in
/// which the model sees its members. Keep that order even on resume.
pub fn prepare_lanes<'a>(
    plan: &LanePlan,
    entries: impl Iterator<Item = &'a Entry>,
    active: &[LaneInsight],
    thresholds: Thresholds,
) -> Vec<GrouperLaneInput> {
    let by_id: BTreeMap<_, _> = entries.map(|e| (&e.id, e)).collect();
    let prior: BTreeMap<_, _> = active.iter().map(|i| (&i.id, i)).collect();
    let listed = |ids: &[InsightId]| {
        ids.iter()
            .filter_map(|id| prior.get(id).copied().cloned())
            .collect::<Vec<_>>()
    };
    let entry = |id: &String| by_id.get(id).copied().cloned();
    plan.lanes
        .iter()
        .map(|lane| {
            let insights = listed(&lane.insights);
            let secondary_insights = listed(&lane.secondary_insights);
            let mut seen = BTreeSet::new();
            let members = insights
                .iter()
                .chain(&secondary_insights)
                .flat_map(|i| &i.entries)
                .filter(|id| seen.insert(*id))
                .filter_map(entry)
                .collect();
            GrouperLaneInput {
                lane: lane.id.clone(),
                insights,
                secondary_insights,
                members,
                earlier: lane.earlier.iter().filter_map(|k| entry(&k.0)).collect(),
                unseen: lane.unseen.iter().filter_map(|k| entry(&k.0)).collect(),
                thresholds,
            }
        })
        .collect()
}

/// Every active insight goes forward, even when no lane needed a model.
/// Hosts supply one persistent id per discovery, in reconciled order.
pub fn after_lanes(
    previous: Vec<LaneInsight>,
    changes: Vec<GroupedInsight>,
    mut fresh: impl Iterator<Item = InsightId>,
) -> Result<Vec<RunInsight>, &'static str> {
    let mut active: Vec<_> = previous
        .into_iter()
        .map(|i| RunInsight {
            id: i.id,
            existing: true,
            kind: i.kind,
            what: i.what,
            description: i.description,
            entries: i.entries,
            quotes: i.quotes,
            added: Vec::new(),
            revised: false,
        })
        .collect();
    let positions: BTreeMap<_, _> = active
        .iter()
        .enumerate()
        .map(|(n, i)| (i.id.clone(), n))
        .collect();
    for i in changes {
        let (id, existing) = match i.key {
            InsightKey::Existing { id } => (id, true),
            InsightKey::New { .. } => (fresh.next().ok_or("missing new insight id")?, false),
        };
        let item = RunInsight {
            id,
            existing,
            kind: i.kind,
            what: i.what,
            description: i.description,
            entries: i.entries,
            quotes: i.quotes,
            added: i.added,
            revised: i.revised,
        };
        if let Some(n) = positions.get(&item.id) {
            active[*n] = item;
        } else {
            active.push(item);
        }
    }
    Ok(active)
}

#[derive(Clone, Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct RunInsight {
    pub id: InsightId,
    pub existing: bool,
    pub kind: InsightKind,
    pub what: String,
    pub description: String,
    pub quotes: Vec<InsightQuote>,
    pub entries: Vec<String>,
    pub added: Vec<String>,
    pub revised: bool,
}

#[derive(Debug, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Consolidation {
    pub lane_repos: Vec<LaneRepo>,
    pub entry_repos: BTreeMap<String, Option<CanonicalRepo>>,
    pub insights: Vec<RunInsight>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ConsolidationCall {
    pub items: Vec<ConsolidateInsight>,
    pub call: Call,
}

impl Consolidation {
    /// Only split pools can have independent discoveries of the same issue.
    pub fn calls(&self) -> Vec<ConsolidationCall> {
        let mut counts = BTreeMap::new();
        for lane in &self.lane_repos {
            let repo = match lane {
                LaneRepo::Repo(repo) => Some(repo.clone()),
                LaneRepo::CrossRepo => None,
            };
            *counts.entry(repo).or_insert(0usize) += 1;
        }
        let mut buckets = BTreeMap::<_, Vec<_>>::new();
        for insight in &self.insights {
            let repos: BTreeSet<_> = insight
                .entries
                .iter()
                .map(|id| self.entry_repos.get(id).cloned().flatten())
                .collect();
            let repo = if repos.len() == 1 {
                repos.into_iter().next().flatten()
            } else {
                None
            };
            if counts.get(&repo).copied().unwrap_or_default() < 2 {
                continue;
            }
            buckets
                .entry(repo.clone())
                .or_default()
                .push(ConsolidateInsight {
                    id: insight.id.clone(),
                    existing: insight.existing,
                    kind: insight.kind,
                    canonical_repo: repo,
                    what: insight.what.clone(),
                    description: insight.description.clone(),
                    entries_count: insight.entries.len(),
                });
        }
        buckets
            .into_iter()
            .filter_map(|(repo, mut items)| {
                items.sort_by(|a, b| a.id.cmp(&b.id));
                let mut call = consolidate_call(&items)?;
                call.id = format!(
                    "grouper:consolidate:{}",
                    repo.as_ref().map_or("none", CanonicalRepo::as_str)
                );
                Some(ConsolidationCall { items, call })
            })
            .collect()
    }
}

/// Apply validated answers in planned order, irrespective of provider timing.
/// Persisted insights retain their identity. Only newly discovered duplicates go.
pub fn consolidate(
    mut insights: Vec<RunInsight>,
    merges: Vec<ConsolidateMerge>,
) -> Vec<RunInsight> {
    let positions: BTreeMap<_, _> = insights
        .iter()
        .enumerate()
        .map(|(n, i)| (i.id.clone(), n))
        .collect();
    let mut dropped = BTreeSet::new();
    for merge in merges {
        let (Some(&keep), Some(&drop)) = (positions.get(&merge.keep), positions.get(&merge.drop))
        else {
            continue;
        };
        if keep == drop
            || insights[drop].existing
            || dropped.contains(&merge.keep)
            || !dropped.insert(merge.drop)
        {
            continue;
        }
        let other = &mut insights[drop];
        let entries = std::mem::take(&mut other.entries);
        let added = std::mem::take(&mut other.added);
        let quotes = std::mem::take(&mut other.quotes);
        let kept = &mut insights[keep];
        for (ids, more) in [(&mut kept.entries, entries), (&mut kept.added, added)] {
            for id in more {
                if !ids.contains(&id) {
                    ids.push(id);
                }
            }
        }
        for q in quotes {
            if kept.quotes.len() >= QUOTES_MAX {
                break;
            }
            if !kept.quotes.iter().any(|old| old.entry == q.entry) {
                kept.quotes.push(q);
                kept.revised = true;
            }
        }
        if let Some(text) = merge.description
            && !text.is_empty()
            && text != kept.description
        {
            kept.description = text;
            kept.revised = true;
        }
    }
    insights.retain(|i| !dropped.contains(&i.id));
    insights
}

/// A scope's view of one insight. Corpus queries and feedback reads are host
/// operations. Both runners apply the same gate before spending a curator turn.
#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Candidate {
    pub inputs: WeightInputs,
    pub repo: RepoEvidence,
    pub workflow: Workflow,
    pub dismissal: Dismissal,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct CuratorPlan {
    pub weight: Weight,
    pub budget_tokens: TokenBudget,
    pub audience: crate::Audience,
}

impl Candidate {
    pub fn plan(
        &self,
        team_floor: TeamFloor,
        config: &WeightConfig,
    ) -> Result<Option<CuratorPlan>, WeightError> {
        let weight = weight(&self.inputs, config)?;
        let input = EligibilityInput {
            repo: self.repo,
            workflow: self.workflow,
            dismissal: self.dismissal,
            weight,
            distinct_users: self.inputs.distinct_users,
            distinct_days: self.inputs.distinct_days,
            team_floor,
        };
        Ok(match eligibility(&input, config) {
            Eligibility::Eligible(audience) => Some(CuratorPlan {
                weight,
                budget_tokens: config.budget(weight),
                audience,
            }),
            Eligibility::Ineligible(_) => None,
        })
    }
}

/// A dismissal can be compared on prompts only if both sides have complete
/// prompt attribution. Otherwise compare all the pieces on both sides.
#[derive(Clone, Debug, PartialEq, Eq, Deserialize)]
pub struct Intent {
    pub pieces: BTreeSet<String>,
    pub prompts: Option<BTreeSet<String>>,
}

pub fn same_intent(a: &Intent, b: &Intent) -> bool {
    match (&a.prompts, &b.prompts) {
        (Some(x), Some(y)) => crate::sink::same_intent(x, y),
        _ => crate::sink::same_intent(&a.pieces, &b.pieces),
    }
}

impl Intent {
    /// An item's intent from its pieces and the prompts known of each.
    pub fn of<'a>(
        pieces: impl IntoIterator<Item = &'a str>,
        prompts: &BTreeMap<&str, Option<&BTreeSet<String>>>,
    ) -> Self {
        let pieces: BTreeSet<String> = pieces.into_iter().map(str::to_owned).collect();
        let known: Option<BTreeSet<String>> = match pieces.is_empty() {
            true => None,
            false => pieces
                .iter()
                .map(|p| prompts.get(p.as_str()).copied().flatten())
                .try_fold(BTreeSet::new(), |mut all, own| {
                    let own = own.filter(|o| !o.is_empty())?;
                    all.extend(own.iter().cloned());
                    Some(all)
                }),
        };
        Self {
            pieces,
            prompts: known,
        }
    }
}

/// Advance after sink and blame checks, before committing a scratch ledger.
/// Missing facts are requested in order, so rejected drafts never pay for
/// further database reads. Personal handoffs follow an issue across repos.
#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Submission {
    pub handoff: bool,
    pub personal: bool,
    pub handed_off: bool,
    pub pending: Option<bool>,
    pub proposed: Option<bool>,
}

#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "command", rename_all = "snake_case")]
pub enum SubmissionCommand {
    CheckPending,
    CheckFingerprint,
    Reject { code: String, reason: String },
    Accept,
}

impl Submission {
    pub const DUPLICATE_REASON: &'static str =
        "exactly this change was proposed before: propose something else or nothing";

    pub fn advance(&self) -> SubmissionCommand {
        use SubmissionCommand::*;
        let reject = |code: &str, reason: &str| Reject {
            code: code.into(),
            reason: reason.into(),
        };
        if self.handoff && self.handed_off {
            return reject(
                "duplicate_handoff",
                "this run already handed this problem off to the same owner: hand off a different problem or owner, or nothing",
            );
        }
        if self.handoff && self.personal {
            match self.pending {
                None => return CheckPending,
                Some(true) => {
                    return reject(
                        "pending_handoff",
                        "this person's handoff of this problem from an earlier run is still pending: hand off a different problem, or nothing",
                    );
                }
                Some(false) => {}
            }
        }
        match self.proposed {
            None => CheckFingerprint,
            Some(true) => reject("duplicate_proposal", Self::DUPLICATE_REASON),
            Some(false) => Accept,
        }
    }
}

/// Only public failure descriptions cross this boundary. A personal scope
/// contributes a count and its failure category, never its owner's name.
#[derive(Debug, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub enum ScopeStatus {
    Done,
    Pending,
    Failed { personal: bool, reason: String },
}

#[derive(Debug, Serialize, PartialEq, Eq)]
#[serde(tag = "kind", content = "message", rename_all = "snake_case")]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub enum CuratorNotice {
    None,
    Some(String),
    Failed(String),
}

/// A single completed scope permits publication after other scopes failed.
/// No eligible scopes is a successful run.
pub fn finish_curation(scopes: &[ScopeStatus]) -> CuratorNotice {
    let mut finished = false;
    let mut failed = 0;
    let mut personal_count = 0;
    let mut personal_reasons = Vec::new();
    let mut reasons = Vec::new();
    for scope in scopes {
        match scope {
            ScopeStatus::Done => finished = true,
            ScopeStatus::Pending => {}
            ScopeStatus::Failed { personal, reason } => {
                failed += 1;
                if *personal {
                    personal_count += 1;
                    if !personal_reasons.contains(&reason.as_str()) {
                        personal_reasons.push(reason.as_str());
                    }
                } else if !reasons.contains(reason) {
                    reasons.push(reason.clone());
                }
            }
        }
    }
    if failed == 0 {
        return CuratorNotice::None;
    }
    if personal_count > 0 {
        let noun = if personal_count == 1 { "part" } else { "parts" };
        reasons.push(format!(
            "{personal_count} personal {noun}: {}",
            personal_reasons.join(", ")
        ));
    }
    let why = reasons.join("; ");
    if finished {
        CuratorNotice::Some(format!(
            "The curator could not finish {failed} of {} parts: {why}",
            scopes.len()
        ))
    } else {
        CuratorNotice::Failed(format!("The curator could not finish: {why}"))
    }
}
