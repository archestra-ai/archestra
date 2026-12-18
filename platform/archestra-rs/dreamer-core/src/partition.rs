//! Splits the active insights into leaves that each fit the Grouper's token budget, so the
//! leaves can be grouped in parallel lanes, and merges the lanes' answers back deterministically.
//!
//! When everything fits, there is one leaf and no embeddings are needed. Otherwise recursive
//! spherical 2-means bisects a bucket while it is over budget and holds more than two insights.
//! An insight near a boundary also joins the second-nearest leaf, never more than two.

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

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Tokens(pub u64);

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct PartitionItem {
    pub id: InsightId,
    /// The estimated tokens of the insight in the Grouper prompt.
    pub tokens: Tokens,
    /// Needed only when the items do not fit the budget together.
    pub vector: Option<Vec<f64>>,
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
    /// Insights without a usable vector, split by id when over budget.
    Unembedded(Vec<Branch>),
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Leaf {
    pub id: LeafId,
    /// Sorted.
    pub members: Vec<InsightId>,
}

#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
pub enum PartitionError {
    #[error("insight {0:?} is listed twice")]
    DuplicateInsight(InsightId),
    #[error("the insights exceed the token budget and none has an embedding")]
    EmbeddingsRequired,
    #[error("lane {0:?} is listed twice")]
    DuplicateLane(LaneId),
}

/// Leaves sorted by id; every insight is in one or two of them.
pub fn partition(
    mut items: Vec<PartitionItem>,
    budget: Tokens,
) -> Result<Vec<Leaf>, PartitionError> {
    items.sort_by(|a, b| a.id.cmp(&b.id));
    if let Some(pair) = items.windows(2).find(|p| p[0].id == p[1].id) {
        return Err(PartitionError::DuplicateInsight(pair[0].id.clone()));
    }
    if total(items.iter().map(|i| i.tokens)) <= budget.0 {
        return Ok(vec![Leaf {
            id: LeafId::Embedded(Vec::new()),
            members: items.into_iter().map(|i| i.id).collect(),
        }]);
    }
    if items.iter().all(|i| i.vector.is_none()) {
        return Err(PartitionError::EmbeddingsRequired);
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
            tokens: item.tokens,
        })
        .partition(|n| n.vector.is_some());

    let mut rng = SplitMix64(SEED);
    let mut clusters = Vec::new();
    bisect(embedded, Vec::new(), budget, &mut rng, &mut clusters);
    let mut leaves = soft_route(clusters);
    let mut rest = Vec::new();
    halve(unembedded, Vec::new(), budget, &mut rest);
    leaves.extend(rest.into_iter().map(|(path, nodes)| Leaf {
        id: LeafId::Unembedded(path),
        members: nodes.into_iter().map(|n| n.id).collect(),
    }));
    leaves.sort_by(|a, b| a.id.cmp(&b.id));
    Ok(leaves)
}

/// An insight with its unit vector, if it has a usable one.
struct Node {
    id: InsightId,
    tokens: Tokens,
    vector: Option<Vec<f64>>,
}

impl Node {
    /// Only called on embedded nodes.
    fn unit(&self) -> &[f64] {
        self.vector.as_deref().unwrap_or_default()
    }
}

fn total(tokens: impl Iterator<Item = Tokens>) -> u64 {
    tokens.fold(0, |sum, t| sum.saturating_add(t.0))
}

fn over_budget(nodes: &[Node], budget: Tokens) -> bool {
    total(nodes.iter().map(|n| n.tokens)) > budget.0 && nodes.len() > 2
}

/// `nodes` stay sorted by id at every level.
fn bisect(
    nodes: Vec<Node>,
    path: Vec<Branch>,
    budget: Tokens,
    rng: &mut SplitMix64,
    out: &mut Vec<(Vec<Branch>, Vec<Node>)>,
) {
    if nodes.is_empty() {
        return;
    }
    if !over_budget(&nodes, budget) {
        out.push((path, nodes));
        return;
    }
    let (left, right) = match two_means(&nodes, rng) {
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
        bisect(side, sub, budget, rng, out);
    }
}

fn halve(
    nodes: Vec<Node>,
    path: Vec<Branch>,
    budget: Tokens,
    out: &mut Vec<(Vec<Branch>, Vec<Node>)>,
) {
    if nodes.is_empty() {
        return;
    }
    if !over_budget(&nodes, budget) {
        out.push((path, nodes));
        return;
    }
    let (left, right) = split_half(nodes);
    for (branch, side) in [(Branch::Left, left), (Branch::Right, right)] {
        let mut sub = path.clone();
        sub.push(branch);
        halve(side, sub, budget, out);
    }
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

/// Each node goes to its own cluster, and also to the second-nearest cluster centroid iff
/// `cos1 > 0 && cos2 > 0 && cos2 / cos1 >= 0.90`.
fn soft_route(clusters: Vec<(Vec<Branch>, Vec<Node>)>) -> Vec<Leaf> {
    let centroids: Vec<Option<Vec<f64>>> = clusters
        .iter()
        .map(|(_, nodes)| mean_direction(&nodes.iter().map(Node::unit).collect::<Vec<_>>()))
        .collect();
    let mut members: Vec<Vec<InsightId>> = clusters
        .iter()
        .map(|(_, nodes)| nodes.iter().map(|n| n.id.clone()).collect())
        .collect();
    let cos = |v: &[f64], c: &Option<Vec<f64>>| c.as_deref().map_or(0.0, |c| dot(v, c));
    for (own, (_, nodes)) in clusters.iter().enumerate() {
        for node in nodes {
            let cos1 = cos(node.unit(), &centroids[own]);
            // The most similar other cluster; the earliest leaf on ties. A cluster with the same
            // centroid was split off only to fit the budget (identical vectors), and joining it
            // would pile every such insight into one leaf.
            let other = centroids
                .iter()
                .enumerate()
                .filter(|(i, c)| *i != own && !same_direction(&centroids[own], c))
                .map(|(i, c)| (i, cos(node.unit(), c)))
                .fold(None, |best: Option<(usize, f64)>, (i, s)| match best {
                    Some((_, b)) if b >= s => best,
                    _ => Some((i, s)),
                });
            if let Some((second, cos2)) = other
                && cos1 > 0.0
                && cos2 > 0.0
                && cos2 / cos1 >= SOFT_ROUTE_RATIO
            {
                members[second].push(node.id.clone());
            }
        }
    }
    clusters
        .into_iter()
        .zip(members)
        .map(|((path, _), mut members)| {
            members.sort();
            Leaf {
                id: LeafId::Embedded(path),
                members,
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
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ProblemId(pub String);

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct LaneOutput<V> {
    pub lane: LaneId,
    /// What the lane did with each problem, such as the insight it put the problem in.
    pub assignments: Vec<(ProblemId, V)>,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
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

    fn item(id: usize, tokens: u64, vector: Option<Vec<f64>>) -> PartitionItem {
        PartitionItem {
            id: InsightId(format!("i{id:04}")),
            tokens: Tokens(tokens),
            vector,
        }
    }

    fn coverage(leaves: &[Leaf]) -> BTreeMap<InsightId, usize> {
        let mut seen = BTreeMap::new();
        for leaf in leaves {
            for m in &leaf.members {
                *seen.entry(m.clone()).or_insert(0) += 1;
            }
        }
        seen
    }

    #[test]
    fn fits_in_one_leaf_without_embeddings() {
        let items = (0..5).map(|i| item(i, 10, None)).collect();
        let leaves = partition(items, Tokens(50)).unwrap();
        assert_eq!(leaves.len(), 1);
        assert_eq!(leaves[0].members.len(), 5);
        let items = (0..5).map(|i| item(i, 10, None)).collect();
        assert_eq!(
            partition(items, Tokens(49)),
            Err(PartitionError::EmbeddingsRequired)
        );
    }

    #[test]
    fn identical_vectors_bisect_evenly_by_id() {
        let items: Vec<_> = (0..151)
            .rev()
            .map(|i| item(i, 100, Some(vec![1.0, 2.0, 3.0])))
            .collect();
        let leaves = partition(items, Tokens(1_000)).unwrap();
        let cover = coverage(&leaves);
        assert_eq!(cover.len(), 151);
        assert!(cover.values().all(|&n| (1..=2).contains(&n)));
        // Primary sizes: 151 -> 76/75 -> 38/38/38/37 -> 19/19/19/19/19/19/19/18, each <= 10 * 100...
        // ...and on down while over budget, so every leaf's own share is at most 10 insights.
        let first = &leaves[0];
        assert_eq!(first.members.first(), Some(&InsightId("i0000".into())));
        assert!(
            leaves
                .iter()
                .all(|l| l.members.windows(2).all(|p| p[0] < p[1]))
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
                item(i, 10, Some(v))
            })
            .collect();
        let leaves = partition(items, Tokens(100)).unwrap();
        let cover = coverage(&leaves);
        assert_eq!(cover.len(), 40);
        assert!(cover.values().all(|&n| (1..=2).contains(&n)));
        // The first split separates the two directions.
        for leaf in &leaves {
            let parities: BTreeSet<_> = leaf
                .members
                .iter()
                .map(|m| m.0[1..].parse::<usize>().unwrap() % 2)
                .collect();
            assert_eq!(parities.len(), 1, "{leaf:?}");
        }
    }

    #[test]
    fn soft_routing_needs_positive_close_similarities() {
        // Opposite clusters: cos2 < 0, no second leaf.
        let mut items: Vec<_> = (0..4).map(|i| item(i, 10, Some(vec![1.0, 0.0]))).collect();
        items.extend((4..8).map(|i| item(i, 10, Some(vec![-1.0, 0.0]))));
        let leaves = partition(items, Tokens(40)).unwrap();
        assert!(coverage(&leaves).values().all(|&n| n == 1));
        assert_eq!(leaves.len(), 2);

        // A point halfway between two orthogonal clusters joins both.
        let mut items: Vec<_> = (0..10).map(|i| item(i, 10, Some(vec![1.0, 0.0]))).collect();
        items.extend((10..20).map(|i| item(i, 10, Some(vec![0.0, 1.0]))));
        items.push(item(20, 1, Some(vec![1.0, 1.0])));
        let leaves = partition(items, Tokens(101)).unwrap();
        assert_eq!(leaves.len(), 2);
        let cover = coverage(&leaves);
        assert_eq!(cover[&InsightId("i0020".into())], 2);
        assert_eq!(cover.values().filter(|&&n| n == 2).count(), 1);
    }

    #[test]
    fn invalid_vectors_go_to_the_unembedded_leaf() {
        let mut items: Vec<_> = (0..4).map(|i| item(i, 10, Some(vec![1.0, 0.0]))).collect();
        items.push(item(4, 10, Some(vec![0.0, 0.0])));
        items.push(item(5, 10, Some(vec![f64::NAN, 1.0])));
        items.push(item(6, 10, None));
        items.push(item(7, 10, Some(vec![1.0, 0.0, 0.0])));
        let leaves = partition(items, Tokens(50)).unwrap();
        let unembedded: Vec<_> = leaves
            .iter()
            .filter(|l| matches!(l.id, LeafId::Unembedded(_)))
            .flat_map(|l| l.members.iter().map(|m| m.0.as_str()))
            .collect();
        assert_eq!(unembedded, ["i0004", "i0005", "i0006", "i0007"]);
    }

    #[test]
    fn a_rerun_gives_the_same_partition() {
        let make = || {
            (0..120)
                .map(|i| {
                    let x = i as f64;
                    item(
                        i,
                        37,
                        Some(vec![
                            (x * 0.7).sin(),
                            (x * 1.3).cos(),
                            (x * 0.1).sin() + 0.2,
                        ]),
                    )
                })
                .collect::<Vec<_>>()
        };
        let a = partition(make(), Tokens(500)).unwrap();
        let mut shuffled = make();
        shuffled.reverse();
        let b = partition(shuffled, Tokens(500)).unwrap();
        assert_eq!(a, b);
        assert!(a.len() > 1);
        assert!(coverage(&a).values().all(|&n| (1..=2).contains(&n)));
    }

    #[test]
    fn duplicate_ids_are_rejected() {
        let items = vec![item(1, 10, None), item(1, 10, None)];
        assert!(matches!(
            partition(items, Tokens(5)),
            Err(PartitionError::DuplicateInsight(_))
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
