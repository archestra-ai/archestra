//! The Nocturne's System-1 decisions: typed questions a decision model answers with probabilities
//! instead of text, read and checked into typed answers here. The pre-Miner `triage` and the
//! post-Curator review `score` are built on them, and the review `order` on the score. Pure: the
//! hosts (the backend's transport, `nocturne-local`'s HTTP client) make the calls; a request's
//! questions and state, the reading of its answers and every formula are this module's.

mod order;
mod score;
mod triage;

pub use order::{ReviewKey, review_order};
pub use score::{
    CitedInsight, DecisionScore, SCORE_CONCURRENCY, SCORE_MAX_FIELD_CHARS, SCORE_SPEC_VERSION,
    ScoreAsk, ScoreFlags, ScoreSettle, ScoreState, actionable_quality, review_score, score_ask,
    settle_score,
};
pub use triage::{
    PieceTriage, TRIAGE_MAX_CHARS, TRIAGE_PRIVACY_THRESHOLD, TRIAGE_SPEC_VERSION, Triage,
    TriageAnswer, TriageIdentity, TriageOutcome, TriagePlan, TriageProbabilities, TriageRequest,
    TriageSettle, TriageState, TriageVerdict, UnansweredCall, plan_triage, settle_triage,
    triage_skip_threshold, triage_verdict,
};

use std::collections::BTreeMap;
use std::fmt;

use serde::de::{MapAccess, Visitor};
use serde::ser::SerializeMap;
use serde::{Deserialize, Deserializer, Serialize, Serializer};
use serde_json::Value;

/// The providers whose decision models the Nocturne asks, as the cloud's
/// `NOCTURNE_DECISION_PROVIDERS`.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[cfg_attr(feature = "clap", derive(clap::ValueEnum))]
#[serde(rename_all = "lowercase")]
pub enum DecisionProvider {
    #[cfg_attr(feature = "clap", value(name = "jev"))]
    Jev,
    #[cfg_attr(feature = "clap", value(name = "openrouter"))]
    OpenRouter,
    #[cfg_attr(feature = "clap", value(name = "openai"))]
    OpenAi,
}

/// The model a Jev decision key asks when none is named.
pub const DEFAULT_JEV_DECISION_MODEL: &str = "jev-1.16.0";

impl DecisionProvider {
    /// Its name, as the cloud's `NocturneDecisionProviderSchema` spells it.
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Jev => "jev",
            Self::OpenRouter => "openrouter",
            Self::OpenAi => "openai",
        }
    }

    /// The model asked when none is named; only Jev has one.
    pub fn default_model(self) -> Option<&'static str> {
        match self {
            Self::Jev => Some(DEFAULT_JEV_DECISION_MODEL),
            Self::OpenRouter | Self::OpenAi => None,
        }
    }
}

/// The numbers a host reads of the decisions: the rest stays behind the functions here.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct DecisionSpec {
    pub default_jev_model: &'static str,
    pub triage_spec_version: &'static str,
    pub triage_max_chars: usize,
    pub score_spec_version: &'static str,
    pub score_concurrency: usize,
}

pub const DECISION_SPEC: DecisionSpec = DecisionSpec {
    default_jev_model: DEFAULT_JEV_DECISION_MODEL,
    triage_spec_version: TRIAGE_SPEC_VERSION,
    triage_max_chars: TRIAGE_MAX_CHARS,
    score_spec_version: SCORE_SPEC_VERSION,
    score_concurrency: SCORE_CONCURRENCY,
};

/// A typed question, as the System One wire spells it.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum QuestionSpec {
    /// A yes/no judgment: the model answers the probability of yes.
    Noul { instructions: String },
    /// A graded judgment: the model answers a distribution over the ordered `criteria`.
    Score {
        instructions: String,
        criteria: Vec<String>,
    },
}

/// Named questions, in the order they are asked: a JSON object of `QuestionSpec`s by name, its
/// keys in this order (the OpenAI wire sends them as a list in it).
#[derive(Clone, Debug, PartialEq)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[cfg_attr(feature = "ts", ts(as = "BTreeMap<String, QuestionSpec>"))]
pub struct Questions(pub Vec<(String, QuestionSpec)>);

impl Questions {
    fn of(questions: &[(&str, QuestionSpec)]) -> Self {
        Self(
            questions
                .iter()
                .map(|(name, spec)| ((*name).to_owned(), spec.clone()))
                .collect(),
        )
    }
}

fn noul(instructions: &str) -> QuestionSpec {
    QuestionSpec::Noul {
        instructions: instructions.to_owned(),
    }
}

impl Serialize for Questions {
    fn serialize<S: Serializer>(&self, serializer: S) -> Result<S::Ok, S::Error> {
        let mut map = serializer.serialize_map(Some(self.0.len()))?;
        for (name, spec) in &self.0 {
            map.serialize_entry(name, spec)?;
        }
        map.end()
    }
}

impl<'de> Deserialize<'de> for Questions {
    fn deserialize<D: Deserializer<'de>>(deserializer: D) -> Result<Self, D::Error> {
        struct InOrder;
        impl<'de> Visitor<'de> for InOrder {
            type Value = Questions;
            fn expecting(&self, f: &mut fmt::Formatter) -> fmt::Result {
                f.write_str("questions by name")
            }
            // Read entry by entry, so the order is the JSON's whatever map serde_json keeps.
            fn visit_map<A: MapAccess<'de>>(self, mut map: A) -> Result<Questions, A::Error> {
                let mut questions = Vec::new();
                while let Some(entry) = map.next_entry()? {
                    questions.push(entry);
                }
                Ok(Questions(questions))
            }
        }
        deserializer.deserialize_map(InOrder)
    }
}

/// One question's answer, read and checked.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "type", rename_all = "lowercase")]
pub enum Answer {
    /// Probability of yes, in [0, 1].
    Noul { probability: f64 },
    /// Probability of each level, index-aligned with the question's criteria; sums to 1.
    Score { distribution: Vec<f64> },
}

/// Every question's answer, by name.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(transparent)]
pub struct Answers(pub BTreeMap<String, Answer>);

impl Answers {
    /// The probability of yes to `name`; `None` when it is not a yes/no question answered.
    pub fn noul(&self, name: &str) -> Option<f64> {
        match self.0.get(name) {
            Some(Answer::Noul { probability }) => Some(*probability),
            _ => None,
        }
    }

    /// The level distribution answered to `name`; `None` when it is not a score answered.
    pub fn score(&self, name: &str) -> Option<&[f64]> {
        match self.0.get(name) {
            Some(Answer::Score { distribution }) => Some(distribution),
            _ => None,
        }
    }
}

/// An answer that does not answer its question: the whole call is a malformed response.
#[derive(Clone, Debug, PartialEq, Eq, thiserror::Error)]
#[error("Decision model answer to {name:?} {problem}")]
pub struct AnswerError {
    pub name: String,
    pub problem: String,
}

/// Answers' probabilities are rounded; a sum further from 1 is a broken answer.
const PROBABILITY_SUM_TOLERANCE: f64 = 0.01;

/// Reads `answers`, keyed by question name as the System One wire has them, into the typed
/// answers of `questions`; names no question asked are ignored. A yes/no answer is `noul` (or an
/// OpenAI `predicate` with its `probability`) in [0, 1]. A score is exactly the levels `"0"` to
/// `"N-1"`, none negative, whose sum (in level order) lies within 1 ± 0.01, both ends included;
/// it is normalized to sum to 1. An extra level would shift every level's meaning: refused.
pub fn parse_answers(
    questions: &Questions,
    answers: &serde_json::Map<String, Value>,
) -> Result<Answers, AnswerError> {
    let mut parsed = BTreeMap::new();
    for (name, spec) in &questions.0 {
        let answer = parse_answer(spec, answers.get(name)).map_err(|problem| AnswerError {
            name: name.clone(),
            problem: problem.to_owned(),
        })?;
        parsed.insert(name.clone(), answer);
    }
    Ok(Answers(parsed))
}

#[derive(Deserialize)]
#[serde(tag = "type", rename_all = "lowercase")]
enum WireAnswer {
    Noul {
        noul: f64,
    },
    Predicate {
        probability: f64,
    },
    Score {
        probabilities: BTreeMap<String, f64>,
    },
}

fn parse_answer(spec: &QuestionSpec, raw: Option<&Value>) -> Result<Answer, &'static str> {
    let wire = raw.and_then(|raw| WireAnswer::deserialize(raw).ok());
    match (spec, wire) {
        (
            QuestionSpec::Noul { .. },
            Some(WireAnswer::Noul { noul: p } | WireAnswer::Predicate { probability: p }),
        ) if (0.0..=1.0).contains(&p) => Ok(Answer::Noul { probability: p }),
        (QuestionSpec::Noul { .. }, _) => Err("is not a yes/no probability"),
        (QuestionSpec::Score { criteria, .. }, Some(WireAnswer::Score { probabilities }))
            if probabilities.values().all(|p| *p >= 0.0) =>
        {
            score_distribution(&probabilities, criteria.len())
                .ok_or("is not a distribution over its levels")
        }
        (QuestionSpec::Score { .. }, _) => Err("is not a score"),
    }
}

fn score_distribution(probabilities: &BTreeMap<String, f64>, levels: usize) -> Option<Answer> {
    if probabilities.len() != levels {
        return None;
    }
    let values: Vec<f64> = (0..levels)
        .map(|level| probabilities.get(&level.to_string()).copied())
        .collect::<Option<_>>()?;
    let sum: f64 = values.iter().sum();
    let near_one = 1.0 - PROBABILITY_SUM_TOLERANCE..=1.0 + PROBABILITY_SUM_TOLERANCE;
    near_one.contains(&sum).then(|| Answer::Score {
        distribution: values.into_iter().map(|p| p / sum).collect(),
    })
}

/// What an answered call cost, as triage and scores keep it: camelCase, as the cloud's
/// `NocturneDecisionCostSchema`, also inside a snake_case score.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct DecisionCost {
    pub latency_ms: u64,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub cost_usd: Option<f64>,
}

/// Whether `text` has more than `limit` code points, without counting past it.
fn exceeds_chars(text: &str, limit: usize) -> bool {
    text.chars().nth(limit).is_some()
}

/// The first `limit` code points of `text`.
fn head_chars(text: &str, limit: usize) -> &str {
    match text.char_indices().nth(limit) {
        Some((end, _)) => &text[..end],
        None => text,
    }
}

#[cfg(test)]
mod tests {
    use serde_json::json;

    use super::*;

    fn score_question(levels: usize) -> Questions {
        Questions(vec![(
            "quality".into(),
            QuestionSpec::Score {
                instructions: String::new(),
                criteria: vec![String::new(); levels],
            },
        )])
    }

    fn parse(questions: &Questions, answers: Value) -> Result<Answers, AnswerError> {
        parse_answers(questions, answers.as_object().unwrap())
    }

    fn score(probabilities: Value) -> Value {
        json!({"quality": {"type": "score", "probabilities": probabilities}})
    }

    #[test]
    fn a_score_needs_exactly_its_levels_none_negative() {
        let q = score_question(2);
        assert!(parse(&q, score(json!({"0": 1.0}))).is_err());
        assert!(parse(&q, score(json!({"0": 1.0, "1": 0.0, "2": 0.0}))).is_err());
        assert!(parse(&q, score(json!({"0": 1.0, "x": 0.0}))).is_err());
        assert!(parse(&q, score(json!({"0": 1.1, "1": -0.1}))).is_err());
    }

    #[test]
    fn a_score_sum_within_the_tolerance_inclusive_is_renormalised() {
        let q = score_question(3);
        for edge in [
            json!({"0": 0.33, "1": 0.33, "2": 0.33}),
            json!({"0": 0.34, "1": 0.34, "2": 0.33}),
        ] {
            let read = parse(&q, score(edge.clone())).unwrap();
            let levels = read.score("quality").unwrap();
            assert!((levels.iter().sum::<f64>() - 1.0).abs() < 1e-12, "{edge}");
        }
        let read = parse(&q, score(json!({"0": 0.2, "1": 0.5, "2": 0.305}))).unwrap();
        assert!((read.score("quality").unwrap()[0] - 0.2 / 1.005).abs() < 1e-12);
        for past in [
            json!({"0": 0.33, "1": 0.33, "2": 0.32}),
            json!({"0": 0.34, "1": 0.34, "2": 0.34}),
        ] {
            assert!(parse(&q, score(past.clone())).is_err(), "{past}");
        }
    }

    #[test]
    fn a_yes_no_answer_is_noul_or_predicate_within_zero_and_one() {
        let q = Questions(vec![("sensitive".into(), noul(""))]);
        let read = parse(&q, json!({"sensitive": {"type": "noul", "noul": 0.3}})).unwrap();
        assert_eq!(read.noul("sensitive"), Some(0.3));
        let read = parse(
            &q,
            json!({"sensitive": {"type": "predicate", "probability": 0.4}}),
        )
        .unwrap();
        assert_eq!(read.noul("sensitive"), Some(0.4));
        assert!(parse(&q, json!({"sensitive": {"type": "noul", "noul": 1.2}})).is_err());
        assert!(parse(&q, score(json!({"0": 1.0}))).is_err());
    }

    #[test]
    fn a_missing_answer_fails_and_an_unknown_one_is_ignored() {
        let q = Questions(vec![("a".into(), noul("")), ("b".into(), noul(""))]);
        let err = parse(&q, json!({"a": {"type": "noul", "noul": 0.1}})).unwrap_err();
        assert_eq!(err.name, "b");
        let read = parse(
            &q,
            json!({
                "a": {"type": "noul", "noul": 0.1},
                "b": {"type": "noul", "noul": 0.2},
                "c": {"type": "noul", "noul": 0.3},
            }),
        )
        .unwrap();
        assert_eq!(read.0.len(), 2);
    }

    #[test]
    fn questions_keep_their_order_both_ways() {
        let q = Questions(vec![("z".into(), noul("1")), ("a".into(), noul("2"))]);
        let text = serde_json::to_string(&q).unwrap();
        assert!(text.find("\"z\"").unwrap() < text.find("\"a\"").unwrap());
        let back: Questions = serde_json::from_str(&text).unwrap();
        assert_eq!(back, q);
    }

    #[test]
    fn chars_are_code_points_not_bytes() {
        let astral = "😀".repeat(10);
        assert!(!exceeds_chars(&astral, 10));
        assert!(exceeds_chars(&astral, 9));
        assert_eq!(head_chars(&astral, 3), "😀😀😀");
    }
}
