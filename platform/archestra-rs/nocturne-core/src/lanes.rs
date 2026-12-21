//! Plans the Grouper's lanes for a run: archives the insights the window left behind, then
//! splits the pool of every repository with unseen entries (plus one cross-repo pool) by
//! `partition` into leaves that each fit one Grouper call. A lane is `(repo, leaf)` and makes
//! exactly one call: its unseen entries, against its insights and earlier entries.
//!
//! Sizes are the rendered prompt text's, measured with the Grouper's own renderers, so a lane's
//! prompt is within `insights_budget` and holds at most `PER_CALL` unseen entries.
//!
//! Planning takes two passes at most. The first has no vectors: when a pool does not fit one
//! call, it returns the texts to embed. The second is final: an item without a usable vector is
//! halved by id with the others like it, and it never asks again.
//!
//! The plan depends only on its inputs as sets, so the host can persist it, resume a run from
//! it, and get the same plan back from the same data.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::corpus::{Day, Window};
use crate::entry::{Entry, embedding_text, line};
use crate::evidence::InsightKind;
use crate::grouper::{PER_CALL, listing_line, prompt_overhead};
use crate::partition::{
    self, Branch, Chars, Claim, InsightId, LaneId, LaneOutput, LeafId, Limits, PartitionError,
    PoolId, PoolItem, ProblemId, Tokens,
};
use crate::repo::CanonicalRepo;
use crate::text::{flat, head};

pub use crate::partition::EntryKey;

/// The characters of prompt text per token the budget counts.
pub(crate) const CHARS_PER_TOKEN: u64 = 4;
/// The characters of an insight's description its embedded text keeps.
const EMBEDDED_DESCRIPTION_CHARS: usize = 400;

/// An active insight as the plan needs it: where and when, and what its listing shows.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct InsightFacts {
    pub id: InsightId,
    pub canonical_repo: Option<CanonicalRepo>,
    /// The day of its newest entry.
    pub newest_day: Day,
    pub kind: InsightKind,
    pub what: String,
    pub description: String,
    /// How many entries it has: bounds the counts its listing shows.
    pub entries: u32,
}

/// The vector of one pool item, as the host's embedding model gave it; `None` when it gave none.
#[derive(Clone, Debug, PartialEq)]
pub struct ItemVector {
    pub id: PoolId,
    pub vector: Option<Vec<f64>>,
}

/// Which planning pass this is.
#[derive(Clone, Debug, Default, PartialEq)]
pub enum Embeddings {
    /// The first pass: no item is embedded yet.
    #[default]
    Pending,
    /// The final pass: the vectors the host got. An item left out, or with none, is unembedded;
    /// with no embedding model, the list is empty.
    Final(Vec<ItemVector>),
}

/// The text to embed for one pool item: a compact summary, never a person's own words.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct EmbeddingRequest {
    pub id: PoolId,
    pub text: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct LanesInput {
    /// The entries this run groups.
    pub unseen: Vec<Entry>,
    /// Entries earlier runs went through that are in no insight; disjoint from `unseen`.
    pub earlier: Vec<Entry>,
    pub insights: Vec<InsightFacts>,
    /// The run start's UTC day, frozen for the whole run.
    pub now: Day,
    /// Never in JSON: a run's vectors as a JSON array outgrow the longest string a JS host can
    /// build, so a host binding passes them packed and sets this. JSON reads the first pass.
    #[serde(skip)]
    #[cfg_attr(feature = "ts", ts(skip))]
    pub embeddings: Embeddings,
    /// Left out: the pipeline's own.
    #[serde(default)]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub config: LaneConfig,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum LanesOutcome {
    Plan(LanePlan),
    /// Only on the first pass: a pool with unseen entries does not fit one call. Every item of
    /// every such pool, to embed and plan again with `Embeddings::Final`.
    EmbeddingsRequired(Vec<EmbeddingRequest>),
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
    /// `INSIGHTS_BUDGET_TOKENS`: a lane's whole prompt fits in this many tokens.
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
    /// The insights this lane owns: only it may revise them. Sorted.
    pub insights: Vec<InsightId>,
    /// Insights another lane owns, shown here too because they are close: this lane may only
    /// add entries to them. Sorted.
    pub secondary_insights: Vec<InsightId>,
    /// Earlier entries in no insight that only this lane shows. Sorted.
    pub earlier: Vec<EntryKey>,
    /// The unseen entries only this lane groups, by day then key; at least one, at most
    /// `PER_CALL`.
    pub unseen: Vec<EntryKey>,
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

/// One repository's pool, before vectors.
#[derive(Default)]
struct Pool {
    unseen: Vec<Entry>,
    earlier: Vec<Entry>,
    insights: Vec<InsightFacts>,
}

pub fn plan_lanes(input: LanesInput) -> Result<LanesOutcome, LaneError> {
    let LanesInput {
        unseen,
        earlier,
        insights,
        now,
        embeddings,
        config,
    } = input;
    let mut seen = BTreeSet::new();
    if let Some(dup) = unseen.iter().chain(&earlier).find(|e| !seen.insert(&e.id)) {
        return Err(LaneError::DuplicateEntry(EntryKey(dup.id.clone())));
    }
    let mut seen = BTreeSet::new();
    if let Some(dup) = insights.iter().find(|i| !seen.insert(&i.id)) {
        return Err(LaneError::DuplicateInsight(dup.id.clone()));
    }

    let mut pools: BTreeMap<LaneRepo, Pool> = BTreeMap::new();
    for entry in unseen {
        pools
            .entry(LaneRepo::of(&entry.canonical_repo))
            .or_default()
            .unseen
            .push(entry);
    }
    let mut archived = Vec::new();
    let mut earlier_by_repo: BTreeMap<LaneRepo, Vec<Entry>> = BTreeMap::new();
    for entry in earlier {
        earlier_by_repo
            .entry(LaneRepo::of(&entry.canonical_repo))
            .or_default()
            .push(entry);
    }
    let mut insights_by_repo: BTreeMap<LaneRepo, Vec<InsightFacts>> = BTreeMap::new();
    for insight in insights {
        match config.archive_window.contains(now, insight.newest_day) {
            true => insights_by_repo
                .entry(LaneRepo::of(&insight.canonical_repo))
                .or_default()
                .push(insight),
            false => archived.push(insight.id),
        }
    }
    archived.sort();
    // Only a repository with unseen entries has a pool: the others have nothing to group.
    for (repo, pool) in &mut pools {
        pool.earlier = earlier_by_repo.remove(repo).unwrap_or_default();
        pool.insights = insights_by_repo.remove(repo).unwrap_or_default();
    }

    let limits = Limits {
        capacity: Chars(
            config
                .insights_budget
                .0
                .saturating_mul(CHARS_PER_TOKEN)
                .saturating_sub(prompt_overhead().0),
        ),
        max_unseen: PER_CALL,
    };
    let vectors: Option<BTreeMap<PoolId, Vec<f64>>> = match embeddings {
        Embeddings::Pending => None,
        Embeddings::Final(given) => Some(
            given
                .into_iter()
                .filter_map(|v| Some((v.id, v.vector?)))
                .collect(),
        ),
    };

    let mut lanes = Vec::new();
    let mut to_embed = Vec::new();
    for (repo, pool) in pools {
        let mut items = items_of(&pool);
        match &vectors {
            None if !partition::fits(&items, limits) => {
                to_embed.extend(embedding_requests(&pool));
                continue;
            }
            None => {}
            Some(vectors) => {
                for item in &mut items {
                    item.vector = vectors.get(&item.id).cloned();
                }
            }
        }
        let leaves =
            partition::partition(items, limits).map_err(|source| LaneError::Partition {
                repo: repo.clone(),
                source,
            })?;
        let days: BTreeMap<&str, &str> = pool
            .unseen
            .iter()
            .map(|e| (e.id.as_str(), e.day.as_str()))
            .collect();
        lanes.extend(leaves.into_iter().map(|leaf| {
            let mut lane = Lane {
                id: lane_id(&repo, &leaf.id),
                repo: repo.clone(),
                leaf: leaf.id,
                insights: Vec::new(),
                secondary_insights: leaf.secondary,
                earlier: Vec::new(),
                unseen: Vec::new(),
            };
            for item in leaf.primary {
                match item {
                    PoolId::Insight(id) => lane.insights.push(id),
                    PoolId::Earlier(key) => lane.earlier.push(key),
                    PoolId::Unseen(key) => lane.unseen.push(key),
                }
            }
            let day = |k: &EntryKey| days.get(k.0.as_str()).copied().unwrap_or_default();
            lane.unseen.sort_by(|a, b| (day(a), a).cmp(&(day(b), b)));
            lane
        }));
    }
    if !to_embed.is_empty() {
        return Ok(LanesOutcome::EmbeddingsRequired(to_embed));
    }
    lanes.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(LanesOutcome::Plan(LanePlan { lanes, archived }))
}

/// The pool's items with their rendered sizes, without vectors. An insight's listing is sized
/// with the largest label and counts it can show, so the size bounds what the lane renders.
fn items_of(pool: &Pool) -> Vec<PoolItem> {
    let entry = |id: PoolId, e: &Entry| PoolItem {
        id,
        size: Chars(line(e).len() as u64 + 1),
        vector: None,
    };
    let label = pool.insights.len();
    pool.insights
        .iter()
        .map(|i| {
            let n = i.entries as usize;
            let listing = listing_line(label, &i.kind, n, n, &i.what, &i.description);
            PoolItem {
                id: PoolId::Insight(i.id.clone()),
                size: Chars(listing.len() as u64 + 1),
                vector: None,
            }
        })
        .chain(
            pool.unseen
                .iter()
                .map(|e| entry(PoolId::Unseen(EntryKey(e.id.clone())), e)),
        )
        .chain(
            pool.earlier
                .iter()
                .map(|e| entry(PoolId::Earlier(EntryKey(e.id.clone())), e)),
        )
        .collect()
}

fn embedding_requests(pool: &Pool) -> Vec<EmbeddingRequest> {
    let insights = pool.insights.iter().map(|i| EmbeddingRequest {
        id: PoolId::Insight(i.id.clone()),
        text: format!(
            "{}: {}",
            flat(&i.what),
            head(&flat(&i.description), EMBEDDED_DESCRIPTION_CHARS)
        ),
    });
    let entries = |of: fn(EntryKey) -> PoolId, list: &[Entry]| -> Vec<EmbeddingRequest> {
        list.iter()
            .map(|e| EmbeddingRequest {
                id: of(EntryKey(e.id.clone())),
                text: embedding_text(e),
            })
            .collect()
    };
    insights
        .chain(entries(PoolId::Unseen, &pool.unseen))
        .chain(entries(PoolId::Earlier, &pool.earlier))
        .collect()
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
    use crate::entry::EntryKind;
    use crate::grouper::{GrouperLaneInput, GrouperState, LaneInsight, prompt_chars};
    use crate::{Thresholds, canonical_repo};

    const NOW: &str = "2026-12-16";

    fn day(s: &str) -> Day {
        Day::try_from(s).unwrap()
    }

    fn repo(name: &str) -> Option<CanonicalRepo> {
        canonical_repo(&format!("git@github.com:acme/{name}.git"))
    }

    fn entry(key: usize, d: &str, name: Option<&str>) -> Entry {
        let remote = name.map_or(String::new(), |n| format!("git@github.com:acme/{n}.git"));
        Entry {
            id: format!("e{key:03}"),
            kind: EntryKind::Problem,
            session: format!("s{key:03}"),
            day: d.into(),
            canonical_repo: canonical_repo(&remote),
            project: crate::project(&remote),
            repo: remote,
            person: "dev".into(),
            text: format!("the build of module {key} failed on a stale cache"),
            quote: format!("why is it broken again {key}"),
            needed: "a clean cache step".into(),
            skill: String::new(),
            content_hash: Default::default(),
            prompts: Vec::new(),
        }
    }

    fn insight(
        id: &str,
        name: Option<&str>,
        newest: &str,
        description_chars: usize,
    ) -> InsightFacts {
        InsightFacts {
            id: InsightId(id.into()),
            canonical_repo: name.and_then(repo),
            newest_day: day(newest),
            kind: InsightKind::Problem,
            what: format!("insight {id}"),
            description: "d".repeat(description_chars),
            entries: 3,
        }
    }

    fn input(unseen: Vec<Entry>, earlier: Vec<Entry>, insights: Vec<InsightFacts>) -> LanesInput {
        LanesInput {
            unseen,
            earlier,
            insights,
            now: day(NOW),
            embeddings: Embeddings::Pending,
            config: LaneConfig::default(),
        }
    }

    fn plan(input: LanesInput) -> LanePlan {
        match plan_lanes(input).unwrap() {
            LanesOutcome::Plan(plan) => plan,
            other => panic!("{other:?}"),
        }
    }

    fn fixture() -> LanesInput {
        let days = ["2026-12-14", "2026-12-15", "2026-12-16"];
        let unseen = (0..150)
            .map(|i| {
                let name = match i % 3 {
                    0 => Some("api"),
                    1 => Some("web"),
                    _ => None,
                };
                entry(i, days[i % days.len()], name)
            })
            .filter(|e| e.id.as_str() < "e030" || e.canonical_repo.is_none())
            .collect();
        let insights = vec![
            insight("i-api-1", Some("api"), "2026-12-01", 100),
            insight("i-api-2", Some("api"), "2026-09-17", 100),
            insight("i-api-old", Some("api"), "2026-09-16", 100),
            insight("i-x-1", None, "2026-12-10", 100),
            insight("i-lonely", Some("docs"), "2026-12-10", 100),
        ];
        input(unseen, Vec::new(), insights)
    }

    #[test]
    fn archives_insights_older_than_the_window_boundary_inclusive() {
        let plan = plan(fixture());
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
    fn a_repository_without_unseen_entries_has_no_lane() {
        let plan = plan(fixture());
        let ids: Vec<&str> = plan.lanes.iter().map(|l| l.id.0.as_str()).collect();
        // docs has an insight but no unseen entries: nothing to group, nothing to embed.
        assert!(!ids.iter().any(|id| id.contains("docs")));
        assert!(ids.contains(&"github.com/acme/api#e"));
    }

    #[test]
    fn entries_go_by_day_then_key() {
        let unseen = vec![
            entry(1, "2026-12-15", None),
            entry(0, "2026-12-16", None),
            entry(2, "2026-12-14", None),
        ];
        let plan = plan(input(unseen, Vec::new(), Vec::new()));
        let keys: Vec<&str> = plan.lanes[0].unseen.iter().map(|k| k.0.as_str()).collect();
        assert_eq!(keys, ["e002", "e001", "e000"]);
    }

    #[test]
    fn the_plan_does_not_depend_on_input_order_and_round_trips() {
        let first = plan(fixture());
        let mut shuffled = fixture();
        shuffled.unseen.reverse();
        shuffled.unseen.rotate_left(37);
        shuffled.insights.rotate_left(2);
        assert_eq!(first, plan(shuffled));
        let json = serde_json::to_string(&first).unwrap();
        assert_eq!(serde_json::from_str::<LanePlan>(&json).unwrap(), first);
    }

    #[test]
    fn a_pool_that_fits_is_one_lane_and_needs_no_embedding() {
        let unseen = vec![entry(0, NOW, Some("api"))];
        let earlier = vec![entry(1, "2026-12-01", Some("api"))];
        let insights = (0..300)
            .map(|i| insight(&format!("i{i:04}"), Some("api"), NOW, 100))
            .collect();
        let plan = plan(input(unseen, earlier, insights));
        assert_eq!(plan.lanes.len(), 1);
        let lane = &plan.lanes[0];
        assert_eq!(lane.leaf, LeafId::Embedded(Vec::new()));
        assert_eq!(
            (lane.insights.len(), lane.earlier.len(), lane.unseen.len()),
            (300, 1, 1)
        );
    }

    #[test]
    fn a_pool_over_one_call_asks_for_compact_texts_of_its_items_only() {
        let over = PER_CALL + 1;
        let mut unseen: Vec<Entry> = (0..over).map(|i| entry(i, NOW, Some("api"))).collect();
        unseen.push(entry(over + 100, NOW, Some("web")));
        let earlier = vec![entry(over + 200, "2026-12-01", Some("api"))];
        let insights = vec![
            insight("i-api", Some("api"), NOW, 10),
            insight("i-web", Some("web"), NOW, 10),
        ];
        let LanesOutcome::EmbeddingsRequired(requests) =
            plan_lanes(input(unseen, earlier, insights)).unwrap()
        else {
            panic!("{over} unseen entries need two calls");
        };
        // Every item of the api pool; nothing of web, which fits.
        assert_eq!(requests.len(), over + 1 + 1);
        assert!(requests.contains(&EmbeddingRequest {
            id: PoolId::Insight(InsightId("i-api".into())),
            text: format!("insight i-api: {}", "d".repeat(10)),
        }));
        assert!(
            requests
                .iter()
                .any(|r| r.id == PoolId::Earlier(EntryKey(format!("e{}", over + 200))))
        );
        // The person's own words stay out of what is sent to embed.
        assert!(
            requests
                .iter()
                .all(|r| !r.text.contains("why is it broken"))
        );
    }

    #[test]
    fn the_final_pass_without_any_vector_halves_by_id_and_never_asks_again() {
        let count = PER_CALL * 2 + 10;
        let unseen: Vec<Entry> = (0..count).map(|i| entry(i, NOW, Some("api"))).collect();
        let earlier: Vec<Entry> = (count + 100..count + 140)
            .map(|i| entry(i, "2026-12-01", Some("api")))
            .collect();
        let insights = vec![insight("i-api", Some("api"), NOW, 10)];
        // No embedding model: the host gives no vector at all.
        let plan = plan(LanesInput {
            embeddings: Embeddings::Final(Vec::new()),
            ..input(unseen, earlier, insights)
        });
        assert!(plan.lanes.len() >= 3);
        assert!(
            plan.lanes
                .iter()
                .all(|l| matches!(l.leaf, LeafId::Unembedded(_)) && l.id.0.contains("#u"))
        );
        assert_planned_once(&plan, count);

        // The model answered, but with no usable vector for any item: the same plan.
        let unseen: Vec<Entry> = (0..count).map(|i| entry(i, NOW, Some("api"))).collect();
        let earlier: Vec<Entry> = (count + 100..count + 140)
            .map(|i| entry(i, "2026-12-01", Some("api")))
            .collect();
        let nulls = unseen
            .iter()
            .map(|e| PoolId::Unseen(EntryKey(e.id.clone())))
            .chain(
                earlier
                    .iter()
                    .map(|e| PoolId::Earlier(EntryKey(e.id.clone()))),
            )
            .chain([PoolId::Insight(InsightId("i-api".into()))])
            .map(|id| ItemVector { id, vector: None })
            .collect();
        let all_null = LanesInput {
            embeddings: Embeddings::Final(nulls),
            ..input(
                unseen,
                earlier,
                vec![insight("i-api", Some("api"), NOW, 10)],
            )
        };
        assert_eq!(super::tests::plan(all_null), plan);
    }

    #[test]
    fn partial_vectors_split_the_embedded_items_and_halve_the_rest() {
        let unseen: Vec<Entry> = (0..130).map(|i| entry(i, NOW, Some("api"))).collect();
        let vectors = unseen
            .iter()
            .enumerate()
            .map(|(i, e)| ItemVector {
                id: PoolId::Unseen(EntryKey(e.id.clone())),
                vector: match i % 3 {
                    0 => None,
                    1 => Some(vec![1.0, 0.0]),
                    _ => Some(vec![0.0, 1.0]),
                },
            })
            .collect();
        let plan = plan(LanesInput {
            embeddings: Embeddings::Final(vectors),
            ..input(unseen, Vec::new(), Vec::new())
        });
        let kinds: BTreeSet<bool> = plan
            .lanes
            .iter()
            .map(|l| matches!(l.leaf, LeafId::Embedded(_)))
            .collect();
        assert_eq!(kinds, BTreeSet::from([true, false]));
        assert_planned_once(&plan, 130);
    }

    #[test]
    fn an_item_too_large_for_a_call_alone_fails_the_plan() {
        let unseen = vec![entry(0, NOW, Some("api"))];
        let insights = vec![insight("huge", Some("api"), NOW, 400_000)];
        let error = plan_lanes(LanesInput {
            embeddings: Embeddings::Final(Vec::new()),
            ..input(unseen, Vec::new(), insights)
        });
        assert!(matches!(
            error,
            Err(LaneError::Partition {
                source: PartitionError::Oversized(PoolId::Insight(_)),
                ..
            })
        ));
    }

    /// Every unseen entry is in exactly one lane, every earlier one in one at most (a leaf with
    /// no unseen entry is dropped with its earlier ones); every lane has unseen entries.
    fn assert_planned_once(plan: &LanePlan, unseen: usize) {
        let mut seen = BTreeSet::new();
        let mut earlier = BTreeSet::new();
        for lane in &plan.lanes {
            assert!((1..=PER_CALL).contains(&lane.unseen.len()), "{}", lane.id.0);
            for key in &lane.unseen {
                assert!(seen.insert(key.clone()), "{key:?} twice");
            }
            for key in &lane.earlier {
                assert!(earlier.insert(key.clone()), "{key:?} twice");
            }
        }
        assert_eq!(seen.len(), unseen);
    }

    /// Each lane's state as the host starts it from the plan and the run's data.
    fn states(plan: &LanePlan, input: &LanesInput) -> Vec<GrouperState> {
        let by_id: BTreeMap<&str, &Entry> = input
            .unseen
            .iter()
            .chain(&input.earlier)
            .map(|e| (e.id.as_str(), e))
            .collect();
        let insight = |id: &InsightId| {
            let facts = input.insights.iter().find(|i| &i.id == id).unwrap();
            LaneInsight {
                id: id.clone(),
                kind: facts.kind,
                what: facts.what.clone(),
                description: facts.description.clone(),
                quotes: Vec::new(),
                entries: Vec::new(),
            }
        };
        let entries =
            |keys: &[EntryKey]| keys.iter().map(|k| by_id[k.0.as_str()].clone()).collect();
        plan.lanes
            .iter()
            .map(|lane| {
                GrouperState::new(GrouperLaneInput {
                    lane: lane.id.clone(),
                    insights: lane.insights.iter().map(insight).collect(),
                    secondary_insights: lane.secondary_insights.iter().map(insight).collect(),
                    members: Vec::new(),
                    earlier: entries(&lane.earlier),
                    unseen: entries(&lane.unseen),
                    thresholds: Thresholds::default(),
                })
            })
            .collect()
    }

    #[test]
    fn every_lane_s_prompt_is_within_the_budget_and_the_call_size() {
        // A pool far over one call on both limits: large insights, many earlier entries, more
        // than two calls of unseen ones, in three directions with some items unembedded. Every
        // fourth insight sits halfway between two directions.
        let directions = [
            vec![1.0, 0.0, 0.0],
            vec![0.0, 1.0, 0.0],
            vec![0.0, 0.0, 1.0],
        ];
        let halfway = vec![1.0, 1.0, 0.0];
        let unseen: Vec<Entry> = (0..170).map(|i| entry(i, NOW, Some("api"))).collect();
        let earlier: Vec<Entry> = (300..420)
            .map(|i| entry(i, "2026-12-01", Some("api")))
            .collect();
        let insights: Vec<InsightFacts> = (0..40)
            .map(|i| insight(&format!("i{i:03}"), Some("api"), NOW, 200 + 37 * i))
            .collect();
        let mut vectors: Vec<ItemVector> = Vec::new();
        let ids = insights
            .iter()
            .map(|i| PoolId::Insight(i.id.clone()))
            .chain(
                unseen
                    .iter()
                    .map(|e| PoolId::Unseen(EntryKey(e.id.clone()))),
            )
            .chain(
                earlier
                    .iter()
                    .map(|e| PoolId::Earlier(EntryKey(e.id.clone()))),
            );
        for (k, id) in ids.enumerate() {
            let base = match (&id, k % 4) {
                (PoolId::Insight(_), 0) => &halfway,
                _ => &directions[k % 3],
            };
            let x = k as f64;
            let jitter = [(x * 0.7).sin(), (x * 1.3).cos(), (x * 2.1).sin()];
            let direction: Vec<f64> = base.iter().zip(jitter).map(|(b, j)| b + 0.08 * j).collect();
            vectors.push(ItemVector {
                id,
                vector: (k % 11 != 1).then_some(direction),
            });
        }
        let budget = Tokens(prompt_overhead().0 / CHARS_PER_TOKEN + 2_500);
        let input = LanesInput {
            embeddings: Embeddings::Final(vectors),
            config: LaneConfig {
                insights_budget: budget,
                ..LaneConfig::default()
            },
            ..input(unseen, earlier, insights)
        };
        let plan = plan(input.clone());
        assert!(plan.lanes.len() > 3);
        assert_planned_once(&plan, 170);
        let secondaries: usize = plan.lanes.iter().map(|l| l.secondary_insights.len()).sum();
        assert!(
            secondaries > 0,
            "the halfway insights are close to two leaves"
        );
        for state in states(&plan, &input) {
            let call = state.next_call().unwrap();
            assert!(
                prompt_chars(&call.prompt) <= budget.0 * CHARS_PER_TOKEN,
                "{}",
                call.id
            );
        }
        // The default budget too: one call of at most PER_CALL entries each.
        let default = LanesInput {
            config: LaneConfig::default(),
            ..input
        };
        let plan = plan_lanes(default.clone()).unwrap();
        let LanesOutcome::Plan(plan) = plan else {
            panic!("vectors are given");
        };
        for state in states(&plan, &default) {
            let call = state.next_call().unwrap();
            assert!(prompt_chars(&call.prompt) <= 80_000 * CHARS_PER_TOKEN);
        }
        assert_planned_once(&plan, 170);
    }

    #[test]
    fn duplicates_are_rejected() {
        let twice = vec![entry(0, NOW, None)];
        assert_eq!(
            plan_lanes(input(twice.clone(), twice, Vec::new())),
            Err(LaneError::DuplicateEntry(EntryKey("e000".into())))
        );
        let insights = vec![
            insight("i", Some("api"), NOW, 1),
            insight("i", Some("web"), NOW, 1),
        ];
        assert_eq!(
            plan_lanes(input(Vec::new(), Vec::new(), insights)),
            Err(LaneError::DuplicateInsight(InsightId("i".into())))
        );
    }

    #[test]
    fn reconcile_needs_exactly_the_planned_lanes() {
        let unseen = vec![entry(0, NOW, Some("api")), entry(1, NOW, None)];
        let plan = plan(input(unseen, Vec::new(), Vec::new()));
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
