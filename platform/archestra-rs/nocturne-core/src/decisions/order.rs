//! The order proposals are listed and stepped through, wherever they are listed: the cloud's
//! API, the local app's store and a local run's reports.

use std::cmp::Ordering;

use serde::{Deserialize, Serialize};

/// What the review order reads of a proposal. `id` breaks the last tie: the cloud's and the
/// local store's proposal id, or a report's routing position.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ReviewKey<I> {
    /// Its review score, when one was given (0 included).
    pub review_score: Option<f64>,
    /// The Curator's weight; none in a malformed stored body.
    pub weight: Option<f64>,
    pub support_pieces: u64,
    pub id: I,
}

impl<I> ReviewKey<I> {
    fn rank(score: Option<f64>) -> f64 {
        score.filter(|s| s.is_finite()).unwrap_or(f64::NEG_INFINITY)
    }
}

/// The highest review score first, those without one after them: a weight is on another scale.
/// Then the heavier, the one more pieces support, and by id, so every read agrees. With no scores
/// it is the weight order.
pub fn review_order<I: Ord>(a: &ReviewKey<I>, b: &ReviewKey<I>) -> Ordering {
    let rank = ReviewKey::<I>::rank;
    rank(b.review_score)
        .total_cmp(&rank(a.review_score))
        .then_with(|| rank(b.weight).total_cmp(&rank(a.weight)))
        .then_with(|| b.support_pieces.cmp(&a.support_pieces))
        .then_with(|| a.id.cmp(&b.id))
}

#[cfg(test)]
mod tests {
    use super::*;

    fn key(
        id: &str,
        weight: Option<f64>,
        review_score: Option<f64>,
        support: u64,
    ) -> ReviewKey<String> {
        ReviewKey {
            review_score,
            weight,
            support_pieces: support,
            id: id.to_owned(),
        }
    }

    fn ordered(mut keys: Vec<ReviewKey<String>>) -> Vec<String> {
        keys.sort_by(review_order);
        keys.into_iter().map(|k| k.id).collect()
    }

    #[test]
    fn a_scored_proposal_ranks_before_an_unscored_one_and_the_weight_breaks_ties() {
        let keys = vec![
            key("a", Some(0.9), Some(0.0), 1),
            key("b", Some(0.1), Some(0.5), 1),
            key("c", Some(0.95), None, 1),
            key("d", Some(0.2), Some(0.5), 1),
        ];
        assert_eq!(ordered(keys), ["d", "b", "a", "c"]);
    }

    #[test]
    fn ties_go_to_more_support_then_to_the_lower_id() {
        let keys = vec![
            key("c", Some(0.5), None, 2),
            key("b", Some(0.5), None, 3),
            key("a", Some(0.5), None, 2),
        ];
        assert_eq!(ordered(keys), ["b", "a", "c"]);
    }

    #[test]
    fn a_proposal_with_no_usable_score_ranks_last() {
        let keys = vec![
            key("a", None, None, 9),
            key("b", Some(9.0), Some(0.0), 1),
            key("c", Some(0.5), None, 1),
            key("d", Some(f64::NAN), None, 1),
        ];
        assert_eq!(ordered(keys), ["b", "c", "a", "d"]);
    }
}
