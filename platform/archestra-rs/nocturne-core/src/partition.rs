//! Splits a repository's pool (its active insights, unseen entries and earlier entries in no
//! insight) into leaves that each fit one Grouper call, so the leaves can be grouped in parallel
//! lanes, and merges the lanes' answers back deterministically.
//!
//! A leaf fits when its items' rendered size is within the capacity and it holds at most
//! `max_unseen` unseen entries. When the whole pool fits, there is one leaf and no embeddings
//! are needed. Otherwise recursive spherical 2-means bisects a bucket while it does not fit;
//! items without a usable vector are halved by id. An item too large for a leaf on its own is
//! an error, never cut.
//!
//! Every entry has exactly one leaf. An insight near a boundary may also join its second-nearest
//! leaf as a secondary, when that leaf still fits with it; never more than two leaves.

use std::cmp::Ordering;
use std::collections::BTreeMap;
use std::collections::btree_map::Entry;

use serde::{Deserialize, Serialize};

/// Seeds the choice of the first centroid, so a rerun gives the same partition.
const SEED: u64 = 0x5EED_D2EA_1234_5678;
/// An insight joins its second-nearest leaf too when that leaf is at least this close.
const SOFT_ROUTE_RATIO: f64 = 0.90;
const MAX_ITERATIONS: usize = 32;

/// The stable global id of an insight.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct InsightId(pub String);

/// An entry of the run, by its id in the run (`Entry::id`).
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct EntryKey(pub String);

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Tokens(pub u64);

/// The size of rendered prompt text.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct Chars(pub u64);

/// An item of a repository's pool. Unseen and earlier entries are disjoint sets.
#[derive(Clone, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum PoolId {
    Insight(InsightId),
    /// An entry this run groups.
    Unseen(EntryKey),
    /// An entry an earlier run went through and left in no insight.
    Earlier(EntryKey),
}

impl PoolId {
    fn key(&self) -> (&str, u8) {
        match self {
            Self::Insight(InsightId(id)) => (id, 0),
            Self::Unseen(EntryKey(id)) => (id, 1),
            Self::Earlier(EntryKey(id)) => (id, 2),
        }
    }
}

/// By the inner id first: halving by id then mixes insights and entries rather than splitting
/// them apart by kind, which would leave the insights in leaves with no entry to group.
impl Ord for PoolId {
    fn cmp(&self, other: &Self) -> Ordering {
        self.key().cmp(&other.key())
    }
}

impl PartialOrd for PoolId {
    fn partial_cmp(&self, other: &Self) -> Option<Ordering> {
        Some(self.cmp(other))
    }
}

#[derive(Clone, Debug, PartialEq)]
pub struct PoolItem {
    pub id: PoolId,
    /// Its rendered size in the Grouper's prompt, an upper bound.
    pub size: Chars,
    /// Used only when the pool does not fit one leaf.
    pub vector: Option<Vec<f64>>,
}

/// What one leaf, one Grouper call, holds at most.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Limits {
    /// The items' sizes together.
    pub capacity: Chars,
    pub max_unseen: usize,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum Branch {
    Left,
    Right,
}

/// Where a leaf sits in the bisection tree. Stable for the same input.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum LeafId {
    Embedded(Vec<Branch>),
    /// Items without a usable vector, halved by id while they do not fit.
    Unembedded(Vec<Branch>),
}

#[derive(Clone, Debug, PartialEq)]
pub struct Leaf {
    pub id: LeafId,
    /// The items this leaf owns, sorted. Each item is the primary of exactly one leaf.
    pub primary: Vec<PoolId>,
    /// Insights another leaf owns, admitted here too because they are close. Sorted.
    pub secondary: Vec<InsightId>,
}

#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum PartitionError {
    #[error("{0:?} is listed twice")]
    Duplicate(PoolId),
    #[error("{0:?} alone does not fit one Grouper call")]
    Oversized(PoolId),
    #[error("lane {0:?} is listed twice")]
    DuplicateLane(LaneId),
}

/// Whether the items fit one leaf.
pub fn fits(items: &[PoolItem], limits: Limits) -> bool {
    within(
        items
            .iter()
            .map(|i| (i.size, matches!(i.id, PoolId::Unseen(_)))),
        limits,
    )
}

/// Leaves sorted by id, each fitting `limits`. Leaves with no unseen entry are left out: they
/// have nothing to group, and the host keeps their insights as they are.
pub fn partition(mut items: Vec<PoolItem>, limits: Limits) -> Result<Vec<Leaf>, PartitionError> {
    items.sort_by(|a, b| a.id.cmp(&b.id));
    if let Some(pair) = items.windows(2).find(|p| p[0].id == p[1].id) {
        return Err(PartitionError::Duplicate(pair[0].id.clone()));
    }
    if fits(&items, limits) {
        let leaf = Leaf {
            id: LeafId::Embedded(Vec::new()),
            primary: items.into_iter().map(|i| i.id).collect(),
            secondary: Vec::new(),
        };
        return Ok(executable(vec![leaf]));
    }

    let dimension = items
        .iter()
        .find_map(|i| i.vector.as_deref().and_then(normalized).map(|v| v.len()));
    let (embedded, unembedded): (Vec<Node>, Vec<Node>) = items
        .into_iter()
        .map(|item| Node {
            vector: item
                .vector
                .as_deref()
                .and_then(normalized)
                .filter(|v| Some(v.len()) == dimension),
            id: item.id,
            size: item.size,
        })
        .partition(|n| n.vector.is_some());

    let mut rng = SplitMix64(SEED);
    let mut clusters = Vec::new();
    bisect(embedded, Vec::new(), limits, Some(&mut rng), &mut clusters)?;
    let mut leaves = soft_route(clusters, limits);
    let mut rest = Vec::new();
    bisect(unembedded, Vec::new(), limits, None, &mut rest)?;
    leaves.extend(rest.into_iter().map(|(path, nodes)| Leaf {
        id: LeafId::Unembedded(path),
        primary: nodes.into_iter().map(|n| n.id).collect(),
        secondary: Vec::new(),
    }));
    leaves.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(executable(leaves))
}

/// Drops the leaves with no unseen entry. An insight whose own leaf is dropped is owned by its
/// secondary leaf instead, so the lane that groups entries into it may also revise it.
fn executable(leaves: Vec<Leaf>) -> Vec<Leaf> {
    let (live, idle): (Vec<Leaf>, Vec<Leaf>) = leaves
        .into_iter()
        .partition(|l| l.primary.iter().any(|i| matches!(i, PoolId::Unseen(_))));
    let orphans: Vec<InsightId> = idle
        .into_iter()
        .flat_map(|l| l.primary)
        .filter_map(|i| match i {
            PoolId::Insight(id) => Some(id),
            PoolId::Unseen(_) | PoolId::Earlier(_) => None,
        })
        .collect();
    live.into_iter()
        .map(|mut leaf| {
            let (adopted, kept): (Vec<InsightId>, Vec<InsightId>) = leaf
                .secondary
                .into_iter()
                .partition(|id| orphans.contains(id));
            leaf.secondary = kept;
            leaf.primary
                .extend(adopted.into_iter().map(PoolId::Insight));
            leaf.primary.sort();
            leaf
        })
        .collect()
}

/// An item with its unit vector, if it has a usable one.
struct Node {
    id: PoolId,
    size: Chars,
    vector: Option<Vec<f64>>,
}

impl Node {
    /// Only called on embedded nodes.
    fn unit(&self) -> &[f64] {
        self.vector.as_deref().unwrap_or_default()
    }
}

/// Sizes, each with whether it is an unseen entry.
fn within(items: impl Iterator<Item = (Chars, bool)>, limits: Limits) -> bool {
    let (size, unseen) = items.fold((0u64, 0usize), |(size, unseen), (s, u)| {
        (size.saturating_add(s.0), unseen + usize::from(u))
    });
    size <= limits.capacity.0 && unseen <= limits.max_unseen
}

fn nodes_fit(nodes: &[Node], limits: Limits) -> bool {
    within(
        nodes
            .iter()
            .map(|n| (n.size, matches!(n.id, PoolId::Unseen(_)))),
        limits,
    )
}

/// `nodes` stay sorted by id at every level. Without `rng` (nodes with no embedding) every split
/// is by id.
fn bisect(
    mut nodes: Vec<Node>,
    path: Vec<Branch>,
    limits: Limits,
    mut rng: Option<&mut SplitMix64>,
    out: &mut Vec<(Vec<Branch>, Vec<Node>)>,
) -> Result<(), PartitionError> {
    if nodes_fit(&nodes, limits) {
        if !nodes.is_empty() {
            out.push((path, nodes));
        }
        return Ok(());
    }
    if nodes.len() == 1 {
        return Err(PartitionError::Oversized(nodes.remove(0).id));
    }
    let (left, right) = match rng.as_deref_mut().and_then(|rng| two_means(&nodes, rng)) {
        Some(sides) => {
            let mut left = Vec::new();
            let mut right = Vec::new();
            for (node, side) in nodes.into_iter().zip(sides) {
                match side {
                    Branch::Left => left.push(node),
                    Branch::Right => right.push(node),
                }
            }
            (left, right)
        }
        // Identical or degenerate vectors: split evenly by id.
        None => split_half(nodes),
    };
    for (branch, side) in [(Branch::Left, left), (Branch::Right, right)] {
        let mut sub = path.clone();
        sub.push(branch);
        bisect(side, sub, limits, rng.as_deref_mut(), out)?;
    }
    Ok(())
}

fn split_half(mut nodes: Vec<Node>) -> (Vec<Node>, Vec<Node>) {
    let right = nodes.split_off(nodes.len().div_ceil(2));
    (nodes, right)
}

/// Spherical 2-means. `None` when the vectors do not separate into two non-empty sides.
fn two_means(nodes: &[Node], rng: &mut SplitMix64) -> Option<Vec<Branch>> {
    let first = &nodes[rng.below(nodes.len())];
    // The second centroid is the point least similar to the first; the earliest id on ties.
    let second = nodes
        .iter()
        .map(|n| dot(n.unit(), first.unit()))
        .enumerate()
        .fold((0, f64::INFINITY), |best, (i, s)| match s < best.1 {
            true => (i, s),
            false => best,
        })
        .0;
    let mut centroids = [first.unit().to_vec(), nodes[second].unit().to_vec()];
    let mut sides: Vec<Branch> = Vec::new();
    for _ in 0..MAX_ITERATIONS {
        let next: Vec<Branch> = nodes
            .iter()
            .map(|n| {
                // Ties go left.
                match dot(n.unit(), &centroids[0]) >= dot(n.unit(), &centroids[1]) {
                    true => Branch::Left,
                    false => Branch::Right,
                }
            })
            .collect();
        if next == sides {
            break;
        }
        sides = next;
        centroids = [
            centroid(nodes, &sides, Branch::Left)?,
            centroid(nodes, &sides, Branch::Right)?,
        ];
    }
    Some(sides)
}

/// The unit mean of one side; `None` when the side is empty or its vectors cancel out.
fn centroid(nodes: &[Node], sides: &[Branch], side: Branch) -> Option<Vec<f64>> {
    let members: Vec<&[f64]> = nodes
        .iter()
        .zip(sides)
        .filter(|(_, s)| **s == side)
        .map(|(n, _)| n.unit())
        .collect();
    mean_direction(&members)
}

fn mean_direction(vectors: &[&[f64]]) -> Option<Vec<f64>> {
    let first = vectors.first()?;
    let mut sum = vec![0.0; first.len()];
    for v in vectors {
        sum.iter_mut().zip(v.iter()).for_each(|(s, x)| *s += x);
    }
    normalized(&sum)
}

/// An insight that would also join another cluster.
struct Candidate {
    id: InsightId,
    size: Chars,
    to: usize,
    ratio: f64,
}

/// Each node goes to its own cluster. An insight is also a candidate for the second-nearest
/// cluster centroid iff `cos1 > 0 && cos2 > 0 && cos2 / cos1 >= 0.90`; candidates are admitted
/// closest first (then by id) while the destination still fits. Entries never join a second
/// cluster: each has one owner.
fn soft_route(clusters: Vec<(Vec<Branch>, Vec<Node>)>, limits: Limits) -> Vec<Leaf> {
    let centroids: Vec<Option<Vec<f64>>> = clusters
        .iter()
        .map(|(_, nodes)| mean_direction(&nodes.iter().map(Node::unit).collect::<Vec<_>>()))
        .collect();
    let cos = |v: &[f64], c: &Option<Vec<f64>>| c.as_deref().map_or(0.0, |c| dot(v, c));
    let mut candidates = Vec::new();
    for (own, (_, nodes)) in clusters.iter().enumerate() {
        for node in nodes {
            let PoolId::Insight(id) = &node.id else {
                continue;
            };
            let cos1 = cos(node.unit(), &centroids[own]);
            // The most similar other cluster; the earliest leaf on ties. A cluster with the same
            // centroid was split off only to fit (identical vectors), and joining it would pile
            // every such insight into one leaf.
            let other = centroids
                .iter()
                .enumerate()
                .filter(|(i, c)| *i != own && !same_direction(&centroids[own], c))
                .map(|(i, c)| (i, cos(node.unit(), c)))
                .fold(None, |best: Option<(usize, f64)>, (i, s)| match best {
                    Some((_, b)) if b >= s => best,
                    _ => Some((i, s)),
                });
            if let Some((to, cos2)) = other
                && cos1 > 0.0
                && cos2 > 0.0
                && cos2 / cos1 >= SOFT_ROUTE_RATIO
            {
                candidates.push(Candidate {
                    id: id.clone(),
                    size: node.size,
                    to,
                    ratio: cos2 / cos1,
                });
            }
        }
    }
    candidates.sort_by(|a, b| b.ratio.total_cmp(&a.ratio).then_with(|| a.id.cmp(&b.id)));

    // The primaries fit already; a secondary insight adds size but no unseen entry.
    let mut sizes: Vec<u64> = clusters
        .iter()
        .map(|(_, nodes)| nodes.iter().fold(0u64, |s, n| s.saturating_add(n.size.0)))
        .collect();
    let mut secondary: Vec<Vec<InsightId>> = vec![Vec::new(); clusters.len()];
    for c in candidates {
        let grown = sizes[c.to].saturating_add(c.size.0);
        if grown <= limits.capacity.0 {
            sizes[c.to] = grown;
            secondary[c.to].push(c.id);
        }
    }
    clusters
        .into_iter()
        .zip(secondary)
        .map(|((path, nodes), mut secondary)| {
            secondary.sort();
            Leaf {
                id: LeafId::Embedded(path),
                primary: nodes.into_iter().map(|n| n.id).collect(),
                secondary,
            }
        })
        .collect()
}

fn same_direction(a: &Option<Vec<f64>>, b: &Option<Vec<f64>>) -> bool {
    match (a, b) {
        (Some(a), Some(b)) => dot(a, b) >= 1.0 - 1e-9,
        _ => false,
    }
}

fn dot(a: &[f64], b: &[f64]) -> f64 {
    a.iter().zip(b).map(|(x, y)| x * y).sum()
}

/// The unit vector, or `None` for an empty, zero or non-finite one.
fn normalized(v: &[f64]) -> Option<Vec<f64>> {
    let norm = dot(v, v).sqrt();
    match norm.is_finite() && norm > 0.0 && v.iter().all(|x| x.is_finite()) {
        true => Some(v.iter().map(|x| x / norm).collect()),
        false => None,
    }
}

/// A tiny deterministic PRNG, enough to pick a starting point.
struct SplitMix64(u64);

impl SplitMix64 {
    fn next(&mut self) -> u64 {
        self.0 = self.0.wrapping_add(0x9E37_79B9_7F4A_7C15);
        let mut z = self.0;
        z = (z ^ (z >> 30)).wrapping_mul(0xBF58_476D_1CE4_E5B9);
        z = (z ^ (z >> 27)).wrapping_mul(0x94D0_49BB_1331_11EB);
        z ^ (z >> 31)
    }

    /// Below `n`, which is > 0.
    fn below(&mut self, n: usize) -> usize {
        (self.next() % n as u64) as usize
    }
}

/// A Grouper lane, such as `(repo, leaf)`, named by the host.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct LaneId(pub String);

/// A problem the Miner found, by its stable id.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
pub struct ProblemId(pub String);

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct LaneOutput<V> {
    pub lane: LaneId,
    /// What the lane did with each problem, such as the insight it put the problem in.
    pub assignments: Vec<(ProblemId, V)>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Claim<V> {
    pub lane: LaneId,
    pub value: V,
}

/// Merges the lanes in sorted lane-id order, whatever order they finished in: the first claim
/// on a problem wins, so a problem ends up in at most one insight.
pub fn reconcile<V>(
    mut lanes: Vec<LaneOutput<V>>,
) -> Result<BTreeMap<ProblemId, Claim<V>>, PartitionError> {
    lanes.sort_by(|a, b| a.lane.cmp(&b.lane));
    if let Some(pair) = lanes.windows(2).find(|p| p[0].lane == p[1].lane) {
        return Err(PartitionError::DuplicateLane(pair[0].lane.clone()));
    }
    let mut merged = BTreeMap::new();
    for output in lanes {
        for (problem, value) in output.assignments {
            if let Entry::Vacant(slot) = merged.entry(problem) {
                slot.insert(Claim {
                    lane: output.lane.clone(),
                    value,
                });
            }
        }
    }
    Ok(merged)
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::collections::BTreeSet;

    const ROOMY: Limits = Limits {
        capacity: Chars(1_000_000),
        max_unseen: 60,
    };

    fn insight(id: usize, size: u64, vector: Option<Vec<f64>>) -> PoolItem {
        PoolItem {
            id: PoolId::Insight(InsightId(format!("i{id:04}"))),
            size: Chars(size),
            vector,
        }
    }

    fn unseen(id: usize, size: u64, vector: Option<Vec<f64>>) -> PoolItem {
        PoolItem {
            id: PoolId::Unseen(EntryKey(format!("u{id:04}"))),
            size: Chars(size),
            vector,
        }
    }

    fn earlier(id: usize, size: u64, vector: Option<Vec<f64>>) -> PoolItem {
        PoolItem {
            id: PoolId::Earlier(EntryKey(format!("e{id:04}"))),
            size: Chars(size),
            vector,
        }
    }

    /// How many leaves hold each item, as a primary and as a secondary.
    fn coverage(leaves: &[Leaf]) -> BTreeMap<PoolId, (usize, usize)> {
        let mut seen: BTreeMap<PoolId, (usize, usize)> = BTreeMap::new();
        for leaf in leaves {
            for m in &leaf.primary {
                seen.entry(m.clone()).or_default().0 += 1;
            }
            for m in &leaf.secondary {
                seen.entry(PoolId::Insight(m.clone())).or_default().1 += 1;
            }
        }
        seen
    }

    /// Every leaf fits and has an unseen entry; every entry has one owner, every insight at most
    /// one primary and one secondary leaf.
    fn assert_sound(leaves: &[Leaf], items: &[PoolItem], limits: Limits) {
        let size: BTreeMap<&PoolId, u64> = items.iter().map(|i| (&i.id, i.size.0)).collect();
        for leaf in leaves {
            let total: u64 = leaf.primary.iter().map(|i| size[i]).sum::<u64>()
                + leaf
                    .secondary
                    .iter()
                    .map(|i| size[&PoolId::Insight(i.clone())])
                    .sum::<u64>();
            let unseen = leaf
                .primary
                .iter()
                .filter(|i| matches!(i, PoolId::Unseen(_)))
                .count();
            assert!(total <= limits.capacity.0, "{leaf:?}");
            assert!((1..=limits.max_unseen).contains(&unseen), "{leaf:?}");
        }
        for (id, (primary, secondary)) in coverage(leaves) {
            assert_eq!(primary, 1, "{id:?}");
            match id {
                PoolId::Insight(_) => assert!(secondary <= 1),
                PoolId::Unseen(_) | PoolId::Earlier(_) => assert_eq!(secondary, 0),
            }
        }
        let entries: BTreeSet<&PoolId> = items
            .iter()
            .map(|i| &i.id)
            .filter(|i| matches!(i, PoolId::Unseen(_)))
            .collect();
        let owned: BTreeSet<&PoolId> = leaves.iter().flat_map(|l| &l.primary).collect();
        assert!(entries.is_subset(&owned));
    }

    #[test]
    fn a_pool_that_fits_is_one_leaf_without_embeddings() {
        let mut items: Vec<_> = (0..5).map(|i| insight(i, 10, None)).collect();
        items.push(unseen(0, 10, None));
        items.push(earlier(0, 10, None));
        let leaves = partition(items.clone(), ROOMY).unwrap();
        assert_eq!(leaves.len(), 1);
        assert_eq!(leaves[0].id, LeafId::Embedded(Vec::new()));
        assert_eq!(leaves[0].primary.len(), 7);
        assert!(fits(&items, ROOMY));
    }

    #[test]
    fn a_pool_with_no_unseen_entry_has_no_leaf() {
        let items = vec![insight(0, 10, None), earlier(0, 10, None)];
        assert_eq!(partition(items, ROOMY).unwrap(), Vec::new());
    }

    #[test]
    fn unseen_entries_over_the_call_size_split_without_vectors() {
        let items: Vec<_> = (0..130).map(|i| unseen(i, 10, None)).collect();
        let leaves = partition(items.clone(), ROOMY).unwrap();
        assert_sound(&leaves, &items, ROOMY);
        let sizes: Vec<usize> = leaves.iter().map(|l| l.primary.len()).collect();
        assert_eq!(sizes, [33, 32, 33, 32]);
        assert!(leaves.iter().all(|l| matches!(l.id, LeafId::Unembedded(_))));
    }

    #[test]
    fn halving_by_id_keeps_insights_beside_entries() {
        // An insight id and an entry key that sort together stay in one half.
        let mut items: Vec<_> = (0..4)
            .map(|i| PoolItem {
                id: PoolId::Insight(InsightId(format!("k{i}a"))),
                size: Chars(10),
                vector: None,
            })
            .collect();
        items.extend((0..4).map(|i| PoolItem {
            id: PoolId::Unseen(EntryKey(format!("k{i}b"))),
            size: Chars(10),
            vector: None,
        }));
        let limits = Limits {
            capacity: Chars(40),
            max_unseen: 60,
        };
        let leaves = partition(items.clone(), limits).unwrap();
        assert_sound(&leaves, &items, limits);
        assert_eq!(leaves.len(), 2);
        for leaf in &leaves {
            let insights = leaf
                .primary
                .iter()
                .filter(|i| matches!(i, PoolId::Insight(_)))
                .count();
            assert_eq!(insights, 2, "{leaf:?}");
        }
    }

    #[test]
    fn identical_vectors_bisect_until_both_limits_hold() {
        let items: Vec<_> = (0..151)
            .rev()
            .map(|i| match i % 3 {
                0 => insight(i, 100, Some(vec![1.0, 2.0, 3.0])),
                1 => unseen(i, 100, Some(vec![1.0, 2.0, 3.0])),
                _ => earlier(i, 100, Some(vec![1.0, 2.0, 3.0])),
            })
            .collect();
        let limits = Limits {
            capacity: Chars(1_000),
            max_unseen: 3,
        };
        let leaves = partition(items.clone(), limits).unwrap();
        assert_sound(&leaves, &items, limits);
        assert!(
            leaves
                .iter()
                .all(|l| l.primary.windows(2).all(|p| p[0] < p[1]))
        );
    }

    #[test]
    fn a_pair_over_the_limits_still_splits_and_an_item_too_large_alone_fails() {
        let items = vec![unseen(0, 60, None), unseen(1, 60, None)];
        let limits = Limits {
            capacity: Chars(100),
            max_unseen: 60,
        };
        let leaves = partition(items.clone(), limits).unwrap();
        assert_eq!(leaves.len(), 2);
        assert_sound(&leaves, &items, limits);

        let items = vec![unseen(0, 10, None), insight(1, 101, None)];
        assert_eq!(
            partition(items, limits),
            Err(PartitionError::Oversized(PoolId::Insight(InsightId(
                "i0001".into()
            ))))
        );
    }

    #[test]
    fn separate_directions_split_apart() {
        // Two well separated directions, many points each, with no soft routing between them.
        let items: Vec<_> = (0..40)
            .map(|i| {
                let v = match i % 2 {
                    0 => vec![1.0, 0.01 * i as f64],
                    _ => vec![-0.01 * i as f64, 1.0],
                };
                unseen(i, 10, Some(v))
            })
            .collect();
        let limits = Limits {
            capacity: Chars(100),
            max_unseen: 60,
        };
        let leaves = partition(items.clone(), limits).unwrap();
        assert_sound(&leaves, &items, limits);
        // The first split separates the two directions.
        for leaf in &leaves {
            let parities: BTreeSet<_> = leaf
                .primary
                .iter()
                .map(|m| m.key().0[1..].parse::<usize>().unwrap() % 2)
                .collect();
            assert_eq!(parities.len(), 1, "{leaf:?}");
        }
    }

    /// Two clusters of unseen entries 53 degrees apart, the second one larger, with an insight in
    /// each, and one insight between them, a little closer to the first.
    fn two_clusters_and_a_bridge(bridge_size: u64) -> Vec<PoolItem> {
        let mut items: Vec<_> = (0..10)
            .map(|i| unseen(i, 10, Some(vec![1.0, 0.0])))
            .collect();
        items.extend((10..21).map(|i| unseen(i, 10, Some(vec![0.6, 0.8]))));
        items.push(insight(0, 1, Some(vec![1.0, 0.0])));
        items.push(insight(1, 1, Some(vec![0.6, 0.8])));
        items.push(insight(2, bridge_size, Some(vec![0.906, 0.423])));
        items
    }

    #[test]
    fn an_insight_between_two_leaves_joins_the_second_as_a_secondary_when_it_fits() {
        let limits = Limits {
            capacity: Chars(120),
            max_unseen: 60,
        };
        // Its own leaf holds 101 + 5, the other 111 + 5.
        let items = two_clusters_and_a_bridge(5);
        let leaves = partition(items.clone(), limits).unwrap();
        assert_eq!(leaves.len(), 2);
        assert_sound(&leaves, &items, limits);
        let bridge = PoolId::Insight(InsightId("i0002".into()));
        assert_eq!(coverage(&leaves)[&bridge], (1, 1));
        // Only the bridge is close enough to both.
        assert_eq!(leaves.iter().map(|l| l.secondary.len()).sum::<usize>(), 1);

        // 101 + 15 fits its own leaf, 111 + 15 does not fit the other: no secondary.
        let items = two_clusters_and_a_bridge(15);
        let leaves = partition(items.clone(), limits).unwrap();
        assert_eq!(leaves.len(), 2);
        assert_sound(&leaves, &items, limits);
        assert_eq!(coverage(&leaves)[&bridge], (1, 0));
    }

    #[test]
    fn opposite_clusters_share_no_insight() {
        let mut items: Vec<_> = (0..4)
            .map(|i| unseen(i, 10, Some(vec![1.0, 0.0])))
            .collect();
        items.extend((4..8).map(|i| unseen(i, 10, Some(vec![-1.0, 0.0]))));
        items.push(insight(0, 1, Some(vec![1.0, 0.0])));
        let limits = Limits {
            capacity: Chars(50),
            max_unseen: 60,
        };
        let leaves = partition(items.clone(), limits).unwrap();
        assert_eq!(leaves.len(), 2);
        assert!(leaves.iter().all(|l| l.secondary.is_empty()));
    }

    #[test]
    fn an_insight_whose_own_leaf_has_no_unseen_entry_is_owned_by_its_secondary_leaf() {
        // The bridge's own leaf would be the cluster of earlier entries, which has nothing to
        // group: the unseen cluster it is close to takes it.
        let mut items: Vec<_> = (0..10)
            .map(|i| unseen(i, 10, Some(vec![1.0, 0.0])))
            .collect();
        items.extend((0..10).map(|i| earlier(i, 10, Some(vec![0.6, 0.8]))));
        items.push(insight(0, 1, Some(vec![0.883, 0.469])));
        let limits = Limits {
            capacity: Chars(120),
            max_unseen: 60,
        };
        let leaves = partition(items.clone(), limits).unwrap();
        assert_eq!(leaves.len(), 1);
        assert!(
            leaves[0]
                .primary
                .contains(&PoolId::Insight(InsightId("i0000".into())))
        );
        assert!(leaves[0].secondary.is_empty());
    }

    #[test]
    fn unusable_vectors_go_to_the_unembedded_leaves() {
        let mut items: Vec<_> = (0..4)
            .map(|i| unseen(i, 10, Some(vec![1.0, 0.0])))
            .collect();
        items.push(unseen(4, 10, Some(vec![0.0, 0.0])));
        items.push(unseen(5, 10, Some(vec![f64::NAN, 1.0])));
        items.push(unseen(6, 10, None));
        items.push(unseen(7, 10, Some(vec![1.0, 0.0, 0.0])));
        let limits = Limits {
            capacity: Chars(50),
            max_unseen: 60,
        };
        let leaves = partition(items.clone(), limits).unwrap();
        assert_sound(&leaves, &items, limits);
        let unembedded: Vec<_> = leaves
            .iter()
            .filter(|l| matches!(l.id, LeafId::Unembedded(_)))
            .flat_map(|l| l.primary.iter().map(|m| m.key().0))
            .collect();
        assert_eq!(unembedded, ["u0004", "u0005", "u0006", "u0007"]);
    }

    #[test]
    fn a_rerun_gives_the_same_partition() {
        let make = || {
            (0..120)
                .map(|i| {
                    let x = i as f64;
                    let v = Some(vec![
                        (x * 0.7).sin(),
                        (x * 1.3).cos(),
                        (x * 0.1).sin() + 0.2,
                    ]);
                    match i % 4 {
                        0 => insight(i, 37, v),
                        3 => earlier(i, 37, v),
                        _ => unseen(i, 37, v),
                    }
                })
                .collect::<Vec<_>>()
        };
        let limits = Limits {
            capacity: Chars(500),
            max_unseen: 8,
        };
        let a = partition(make(), limits).unwrap();
        let mut shuffled = make();
        shuffled.reverse();
        let b = partition(shuffled, limits).unwrap();
        assert_eq!(a, b);
        assert!(a.len() > 1);
        assert_sound(&a, &make(), limits);
    }

    #[test]
    fn duplicate_ids_are_rejected() {
        let items = vec![unseen(1, 10, None), unseen(1, 10, None)];
        assert!(matches!(
            partition(items, ROOMY),
            Err(PartitionError::Duplicate(_))
        ));
    }

    #[test]
    fn reconcile_ignores_completion_order() {
        let p = |s: &str| ProblemId(s.into());
        let lanes = || {
            vec![
                LaneOutput {
                    lane: LaneId("repo-a/0".into()),
                    assignments: vec![(p("x"), "I1"), (p("y"), "I2")],
                },
                LaneOutput {
                    lane: LaneId("repo-a/1".into()),
                    assignments: vec![(p("y"), "I3"), (p("z"), "I3")],
                },
            ]
        };
        let forward = reconcile(lanes()).unwrap();
        let mut reversed = lanes();
        reversed.reverse();
        assert_eq!(reconcile(reversed).unwrap(), forward);
        assert_eq!(forward.len(), 3);
        assert_eq!(forward[&p("y")].value, "I2");
        assert_eq!(forward[&p("y")].lane, LaneId("repo-a/0".into()));

        let mut dup = lanes();
        dup[1].lane = dup[0].lane.clone();
        assert!(matches!(
            reconcile(dup),
            Err(PartitionError::DuplicateLane(_))
        ));
    }
}
