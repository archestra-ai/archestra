//! Plans the Grouper's lanes for a run: archives the insights the window left behind, then
//! gives every repository with unseen entries (plus one cross-repo lane) its active insights,
//! split by `partition` into leaves that fit the token budget. A lane is `(repo, leaf)`; it
//! replays its repository's unseen entries `PER_CALL` at a time against its leaf's insights.
//!
//! The plan depends only on its inputs as sets, so the host can persist it, resume a run from
//! it, and get the same plan back from the same data.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::corpus::{Day, Window};
use crate::grouper::PER_CALL;
use crate::partition::{
    self, Branch, Claim, InsightId, LaneId, LaneOutput, LeafId, PartitionError, PartitionItem,
    ProblemId, Tokens,
};
use crate::repo::CanonicalRepo;

/// An entry the Grouper has not seen yet, by the host's `done.seen` key.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct EntryKey(pub String);

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct UnseenEntry {
    pub key: EntryKey,
    pub day: Day,
    pub canonical_repo: Option<CanonicalRepo>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct InsightFacts {
    pub id: InsightId,
    pub canonical_repo: Option<CanonicalRepo>,
    /// The day of its newest entry.
    pub newest_day: Day,
    /// The estimated tokens of the insight in the Grouper prompt.
    pub tokens: Tokens,
    /// Needed only when the repository's active insights exceed the budget.
    pub vector: Option<Vec<f64>>,
}

/// The repository a lane groups: one canonical repository, or every entry without one.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum LaneRepo {
    Repo(CanonicalRepo),
    CrossRepo,
}

impl LaneRepo {
    fn of(repo: &Option<CanonicalRepo>) -> Self {
        repo.clone().map_or(Self::CrossRepo, Self::Repo)
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(default)]
pub struct LaneConfig {
    /// `INSIGHTS_BUDGET_TOKENS`: a lane's insights fit in this many prompt tokens.
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub insights_budget: Tokens,
    /// Insights without an entry in the window are archived.
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub archive_window: Window,
}

impl Default for LaneConfig {
    fn default() -> Self {
        Self {
            insights_budget: Tokens(80_000),
            archive_window: Window::default(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Lane {
    /// `<repo>#<leaf>`, stable for the same input.
    pub id: LaneId,
    pub repo: LaneRepo,
    pub leaf: LeafId,
    /// Sorted.
    pub insights: Vec<InsightId>,
    /// The repository's unseen entries by day then key, at most `PER_CALL` per call.
    pub calls: Vec<Vec<EntryKey>>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct LanePlan {
    /// Sorted by id.
    pub lanes: Vec<Lane>,
    /// Left out of every lane; kept by the host. Sorted.
    pub archived: Vec<InsightId>,
}

#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum LaneError {
    #[error("entry {0:?} is listed twice")]
    DuplicateEntry(EntryKey),
    #[error("insight {0:?} is listed twice")]
    DuplicateInsight(InsightId),
    /// The active insights of a repository exceed the budget and none has a vector: these,
    /// every active insight of such repositories, need embedding, or the run fails (D19).
    #[error("{} insights exceed the token budget of their repository and none has an embedding", .0.len())]
    EmbeddingsRequired(Vec<InsightId>),
    #[error("partitioning {repo:?}: {source}")]
    Partition {
        repo: LaneRepo,
        source: PartitionError,
    },
    #[error("lane {0:?} is not in the plan")]
    UnknownLane(LaneId),
    #[error("lane {0:?} of the plan has no output")]
    MissingLane(LaneId),
    #[error(transparent)]
    Reconcile(PartitionError),
}

/// `now` is the run start's UTC day, frozen for the whole run.
pub fn plan_lanes(
    entries: Vec<UnseenEntry>,
    insights: Vec<InsightFacts>,
    now: Day,
    config: &LaneConfig,
) -> Result<LanePlan, LaneError> {
    let mut seen = BTreeSet::new();
    if let Some(dup) = entries.iter().find(|e| !seen.insert(&e.key)) {
        return Err(LaneError::DuplicateEntry(dup.key.clone()));
    }
    let mut seen = BTreeSet::new();
    if let Some(dup) = insights.iter().find(|i| !seen.insert(&i.id)) {
        return Err(LaneError::DuplicateInsight(dup.id.clone()));
    }

    let mut by_repo: BTreeMap<LaneRepo, Vec<UnseenEntry>> = BTreeMap::new();
    for entry in entries {
        by_repo
            .entry(LaneRepo::of(&entry.canonical_repo))
            .or_default()
            .push(entry);
    }
    let mut active: BTreeMap<LaneRepo, Vec<PartitionItem>> = BTreeMap::new();
    let mut archived = Vec::new();
    for insight in insights {
        match config.archive_window.contains(now, insight.newest_day) {
            true => active
                .entry(LaneRepo::of(&insight.canonical_repo))
                .or_default()
                .push(PartitionItem {
                    id: insight.id,
                    tokens: insight.tokens,
                    vector: insight.vector,
                }),
            false => archived.push(insight.id),
        }
    }
    archived.sort();

    let mut lanes = Vec::new();
    let mut unembedded = Vec::new();
    for (repo, mut repo_entries) in by_repo {
        repo_entries.sort_by(|a, b| (a.day, &a.key).cmp(&(b.day, &b.key)));
        let calls: Vec<Vec<EntryKey>> = repo_entries
            .chunks(PER_CALL)
            .map(|chunk| chunk.iter().map(|e| e.key.clone()).collect())
            .collect();
        let items = active.remove(&repo).unwrap_or_default();
        let ids: Vec<InsightId> = items.iter().map(|item| item.id.clone()).collect();
        let leaves = match partition::partition(items, config.insights_budget) {
            Ok(leaves) => leaves,
            Err(PartitionError::EmbeddingsRequired) => {
                unembedded.extend(ids);
                continue;
            }
            Err(source) => return Err(LaneError::Partition { repo, source }),
        };
        lanes.extend(leaves.into_iter().map(|leaf| Lane {
            id: lane_id(&repo, &leaf.id),
            repo: repo.clone(),
            leaf: leaf.id,
            insights: leaf.members,
            calls: calls.clone(),
        }));
    }
    if !unembedded.is_empty() {
        unembedded.sort();
        return Err(LaneError::EmbeddingsRequired(unembedded));
    }
    lanes.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(LanePlan { lanes, archived })
}

/// A canonical repository always holds a `/`, so it never reads as `cross-repo`.
fn lane_id(repo: &LaneRepo, leaf: &LeafId) -> LaneId {
    let repo = match repo {
        LaneRepo::Repo(r) => r.as_str(),
        LaneRepo::CrossRepo => "cross-repo",
    };
    let (tag, path) = match leaf {
        LeafId::Embedded(path) => ('e', path),
        LeafId::Unembedded(path) => ('u', path),
    };
    let path: String = path
        .iter()
        .map(|b| match b {
            Branch::Left => 'l',
            Branch::Right => 'r',
        })
        .collect();
    LaneId(format!("{repo}#{tag}{path}"))
}

impl LanePlan {
    /// Merges the outputs of every lane of the plan; an output of another plan, or a missing
    /// one, is an error, so a partial or mixed resume cannot change who wins a problem.
    pub fn reconcile<V>(
        &self,
        outputs: Vec<LaneOutput<V>>,
    ) -> Result<BTreeMap<ProblemId, Claim<V>>, LaneError> {
        let planned: BTreeSet<&LaneId> = self.lanes.iter().map(|l| &l.id).collect();
        if let Some(unknown) = outputs.iter().find(|o| !planned.contains(&o.lane)) {
            return Err(LaneError::UnknownLane(unknown.lane.clone()));
        }
        let done: BTreeSet<&LaneId> = outputs.iter().map(|o| &o.lane).collect();
        if let Some(missing) = planned.iter().find(|l| !done.contains(*l)) {
            return Err(LaneError::MissingLane((*missing).clone()));
        }
        partition::reconcile(outputs).map_err(LaneError::Reconcile)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    const NOW: &str = "2026-12-16";

    fn day(s: &str) -> Day {
        Day::try_from(s).unwrap()
    }

    fn repo(name: &str) -> Option<CanonicalRepo> {
        Some(CanonicalRepo::try_from(format!("github.com/acme/{name}")).unwrap())
    }

    fn entry(key: usize, d: &str, repo: Option<CanonicalRepo>) -> UnseenEntry {
        UnseenEntry {
            key: EntryKey(format!("e{key:03}")),
            day: day(d),
            canonical_repo: repo,
        }
    }

    fn insight(id: &str, repo: Option<CanonicalRepo>, newest: &str, tokens: u64) -> InsightFacts {
        InsightFacts {
            id: InsightId(id.into()),
            canonical_repo: repo,
            newest_day: day(newest),
            tokens: Tokens(tokens),
            vector: None,
        }
    }

    fn fixture() -> (Vec<UnseenEntry>, Vec<InsightFacts>) {
        let days = ["2026-12-14", "2026-12-15", "2026-12-16"];
        let entries = (0..150)
            .map(|i| {
                let r = match i % 3 {
                    0 => repo("api"),
                    1 => repo("web"),
                    _ => None,
                };
                entry(i, days[i % days.len()], r)
            })
            .collect();
        let insights = vec![
            insight("i-api-1", repo("api"), "2026-12-01", 100),
            insight("i-api-2", repo("api"), "2026-09-17", 100),
            insight("i-api-old", repo("api"), "2026-09-16", 100),
            insight("i-x-1", None, "2026-12-10", 100),
            insight("i-lonely", repo("docs"), "2026-12-10", 100),
        ];
        (entries, insights)
    }

    #[test]
    fn archives_insights_older_than_the_window_boundary_inclusive() {
        let (entries, insights) = fixture();
        let plan = plan_lanes(entries, insights, day(NOW), &LaneConfig::default()).unwrap();
        // 2026-09-17 is exactly 90 days before the run start: still active.
        assert_eq!(plan.archived, vec![InsightId("i-api-old".into())]);
        let api = plan
            .lanes
            .iter()
            .find(|l| l.id.0 == "github.com/acme/api#e");
        assert_eq!(
            api.map(|l| l.insights.clone()),
            Some(vec![
                InsightId("i-api-1".into()),
                InsightId("i-api-2".into())
            ])
        );
    }

    #[test]
    fn one_lane_per_repository_with_entries_chunked_per_call() {
        let (entries, insights) = fixture();
        let plan = plan_lanes(entries, insights, day(NOW), &LaneConfig::default()).unwrap();
        let ids: Vec<&str> = plan.lanes.iter().map(|l| l.id.0.as_str()).collect();
        // docs has insights but no unseen entries: nothing to group.
        assert_eq!(
            ids,
            [
                "cross-repo#e",
                "github.com/acme/api#e",
                "github.com/acme/web#e"
            ]
        );
        for lane in &plan.lanes {
            let sizes: Vec<usize> = lane.calls.iter().map(Vec::len).collect();
            assert_eq!(sizes, [50]);
        }
        let many: Vec<_> = (0..130).map(|i| entry(i, NOW, repo("api"))).collect();
        let plan = plan_lanes(many, Vec::new(), day(NOW), &LaneConfig::default()).unwrap();
        let sizes: Vec<usize> = plan.lanes[0].calls.iter().map(Vec::len).collect();
        assert_eq!(sizes, [PER_CALL, PER_CALL, 10]);
        assert!(plan.lanes[0].insights.is_empty());
    }

    #[test]
    fn entries_replay_by_day_then_key() {
        let entries = vec![
            entry(1, "2026-12-15", None),
            entry(0, "2026-12-16", None),
            entry(2, "2026-12-14", None),
        ];
        let plan = plan_lanes(entries, Vec::new(), day(NOW), &LaneConfig::default()).unwrap();
        let keys: Vec<&str> = plan.lanes[0].calls[0]
            .iter()
            .map(|k| k.0.as_str())
            .collect();
        assert_eq!(keys, ["e002", "e001", "e000"]);
    }

    #[test]
    fn the_plan_does_not_depend_on_input_order_and_round_trips() {
        let (entries, insights) = fixture();
        let plan = plan_lanes(
            entries.clone(),
            insights.clone(),
            day(NOW),
            &LaneConfig::default(),
        )
        .unwrap();
        let (mut shuffled_entries, mut shuffled_insights) = (entries, insights);
        shuffled_entries.reverse();
        shuffled_entries.rotate_left(37);
        shuffled_insights.rotate_left(2);
        let again = plan_lanes(
            shuffled_entries,
            shuffled_insights,
            day(NOW),
            &LaneConfig::default(),
        )
        .unwrap();
        assert_eq!(plan, again);
        let json = serde_json::to_string(&plan).unwrap();
        assert_eq!(serde_json::from_str::<LanePlan>(&json).unwrap(), plan);
    }

    #[test]
    fn within_budget_is_one_leaf_without_vectors() {
        let entries = vec![entry(0, NOW, repo("api"))];
        let insights = (0..800)
            .map(|i| insight(&format!("i{i:04}"), repo("api"), NOW, 100))
            .collect();
        let plan = plan_lanes(entries, insights, day(NOW), &LaneConfig::default()).unwrap();
        assert_eq!(plan.lanes.len(), 1);
        assert_eq!(plan.lanes[0].leaf, LeafId::Embedded(Vec::new()));
        assert_eq!(plan.lanes[0].insights.len(), 800);
    }

    #[test]
    fn over_budget_without_vectors_names_the_insights_to_embed() {
        let entries = vec![entry(0, NOW, repo("api")), entry(1, NOW, repo("web"))];
        let insights = vec![
            insight("a1", repo("api"), NOW, 50_000),
            insight("a2", repo("api"), NOW, 50_000),
            insight("w1", repo("web"), NOW, 50_000),
        ];
        assert_eq!(
            plan_lanes(entries, insights, day(NOW), &LaneConfig::default()),
            Err(LaneError::EmbeddingsRequired(vec![
                InsightId("a1".into()),
                InsightId("a2".into())
            ]))
        );
    }

    #[test]
    fn over_budget_with_vectors_splits_into_leaf_lanes() {
        let entries = vec![entry(0, NOW, repo("api"))];
        let insights = (0..4)
            .map(|i| InsightFacts {
                vector: Some(match i % 2 {
                    0 => vec![1.0, 0.0],
                    _ => vec![0.0, 1.0],
                }),
                ..insight(&format!("a{i}"), repo("api"), NOW, 30_000)
            })
            .collect();
        let plan = plan_lanes(entries, insights, day(NOW), &LaneConfig::default()).unwrap();
        let ids: Vec<&str> = plan.lanes.iter().map(|l| l.id.0.as_str()).collect();
        assert_eq!(ids, ["github.com/acme/api#el", "github.com/acme/api#er"]);
        assert!(plan.lanes.iter().all(|l| l.calls == plan.lanes[0].calls));
    }

    #[test]
    fn duplicates_are_rejected() {
        let entries = vec![entry(0, NOW, None), entry(0, NOW, repo("api"))];
        assert_eq!(
            plan_lanes(entries, Vec::new(), day(NOW), &LaneConfig::default()),
            Err(LaneError::DuplicateEntry(EntryKey("e000".into())))
        );
        let insights = vec![
            insight("i", repo("api"), NOW, 1),
            insight("i", repo("web"), NOW, 1),
        ];
        assert_eq!(
            plan_lanes(Vec::new(), insights, day(NOW), &LaneConfig::default()),
            Err(LaneError::DuplicateInsight(InsightId("i".into())))
        );
    }

    #[test]
    fn reconcile_needs_exactly_the_planned_lanes() {
        let entries = vec![entry(0, NOW, repo("api")), entry(1, NOW, None)];
        let plan = plan_lanes(entries, Vec::new(), day(NOW), &LaneConfig::default()).unwrap();
        let output = |lane: &str, value: &str| LaneOutput {
            lane: LaneId(lane.into()),
            assignments: vec![(ProblemId("p".into()), value.to_owned())],
        };
        assert_eq!(
            plan.reconcile(vec![output("cross-repo#e", "x")]),
            Err(LaneError::MissingLane(LaneId(
                "github.com/acme/api#e".into()
            )))
        );
        assert_eq!(
            plan.reconcile(vec![output("elsewhere#e", "x")]),
            Err(LaneError::UnknownLane(LaneId("elsewhere#e".into())))
        );
        let merged = plan
            .reconcile(vec![
                output("github.com/acme/api#e", "api"),
                output("cross-repo#e", "cross"),
            ])
            .unwrap();
        assert_eq!(merged[&ProblemId("p".into())].value, "cross");
    }
}
