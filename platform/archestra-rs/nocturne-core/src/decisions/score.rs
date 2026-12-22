//! The post-Curator review score of a routed proposal: one decision call on what it changes,
//! where, the insights it rests on and the rationale. It orders the review list and never hides
//! a proposal.

use serde::{Deserialize, Serialize};

use super::{
    AnswerError, Answers, DecisionCost, DecisionProvider, QuestionSpec, Questions, head_chars, noul,
};
use crate::evidence::InsightKind;
use crate::fit::Edit;
use crate::partition::InsightId;
use crate::sink::{HandoffOwner, Routed};

/// Bumped whenever a score question or the formula changes.
pub const SCORE_SPEC_VERSION: &str = "nocturne-score/1";

/// Proposals scored at once: each is one short call.
pub const SCORE_CONCURRENCY: usize = 4;

/// Each field of a score's state is cut to this many code points: a new skill's files can run
/// long, and the judgment needs their gist, not all.
pub const SCORE_MAX_FIELD_CHARS: usize = 20_000;

const ACTIONABLE_QUALITY: &str = "actionable_quality";
const FLAGS: [&str; 4] = [
    "generic_platitude",
    "umbrella_or_bundled",
    "short_lived_or_trivial",
    "rewrites_unrelated_user_text",
];

fn score_questions() -> Questions {
    let quality = QuestionSpec::Score {
        instructions: "How actionable and valuable is `change`, a proposed change of kind `change_kind` to a coding agent's instructions at `target`, given the evidence it rests on (`evidence`) and its `rationale`?".to_owned(),
        criteria: [
            "Useless or harmful: vague, wrong for the evidence, or it would mislead an agent.",
            "Weak: a generic reminder, or a fix for a one-time slip an agent would rarely need again.",
            "Usable: a specific instruction, but narrow, partly redundant, or only loosely tied to the evidence.",
            "Good: a specific, concrete instruction that addresses a recurring problem the evidence shows.",
            "Excellent: a precise, verifiable instruction or workflow that clearly prevents a recurring failure or saves repeated work the evidence shows.",
        ]
        .map(str::to_owned)
        .to_vec(),
    };
    Questions::of(&[
        (ACTIONABLE_QUALITY, quality),
        (
            FLAGS[0],
            noul(
                "Is `change` generic advice that fits almost any project (such as write tests, be careful, follow best practices, communicate clearly), or a rule with no concrete project-specific reason, command, path or example? Do not count: short rules that name a specific command, file, tool, convention or failure of this project.",
            ),
        ),
        (
            FLAGS[1],
            noul(
                "Does `change` bundle unrelated problems, topics or owners into one proposal, so that accepting one part means accepting unrelated changes with it? Do not count: several steps of one workflow, or several edits that all serve one goal.",
            ),
        ),
        (
            FLAGS[2],
            noul(
                "Is `change` about something short-lived or trivial: a hobby or throwaway side project, a one-time event, a temporary state that will soon be stale, or a stub with almost no content? Do not count: durable conventions of an active codebase or team, even when the change itself is small.",
            ),
        ),
        (
            FLAGS[3],
            noul(
                "Does `change` remove, shorten, reword or reorder existing text people wrote that is unrelated to the problem in `evidence`, for example compressing other rules to make room? Do not count: edits to the very lines the evidence is about, or text that is only added.",
            ),
        ),
    ])
}

/// The state a proposal is scored on: what it changes, where, the evidence it cites (insights,
/// not transcripts) and the Curator's rationale, each cut to `SCORE_MAX_FIELD_CHARS`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ScoreState {
    pub change_kind: crate::sink::ChangeKind,
    pub target: String,
    pub change: String,
    pub evidence: String,
    pub rationale: String,
}

/// What a score reads of an insight the proposal cites.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct CitedInsight {
    pub id: InsightId,
    pub kind: InsightKind,
    pub what: String,
    pub description: String,
}

/// The call that scores a proposal.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ScoreAsk {
    pub questions: Questions,
    pub state: ScoreState,
}

/// The call that scores `routed`; `insights` holds the run's (those it does not cite are ignored, a missing
/// one is left out).
pub fn score_ask(routed: &Routed, insights: &[CitedInsight]) -> ScoreAsk {
    let cut = |text: String| head_chars(&text, SCORE_MAX_FIELD_CHARS).to_owned();
    ScoreAsk {
        questions: score_questions(),
        state: ScoreState {
            change_kind: routed.change,
            target: routed.destination.target(),
            change: cut(change_text(routed)),
            evidence: cut(evidence_text(routed, insights)),
            rationale: cut(routed.rationale.clone()),
        },
    }
}

/// What the proposal changes: a handoff's brief, else its edits per file.
fn change_text(routed: &Routed) -> String {
    if let Some(h) = &routed.handoff {
        let owner = match h.owner {
            HandoffOwner::Human => "a person",
            HandoffOwner::CodingAgent => "a coding agent",
        };
        return [
            format!("Handoff to {owner}: {}", h.title),
            format!("Problem: {}", h.problem),
            format!("Recommended action: {}", h.recommended_action),
            format!("Done when: {}", h.done_condition),
        ]
        .join("\n");
    }
    let files = std::iter::once((routed.destination.target(), &routed.edits)).chain(
        routed
            .additional_files
            .iter()
            .map(|f| (f.destination.target(), &f.edits)),
    );
    let edits = files.flat_map(|(path, edits)| {
        edits.iter().map(move |edit| match edit {
            Edit::Append { text } => format!("In {path}, append:\n{text}"),
            Edit::Replace { anchor, with } => {
                format!("In {path}, replace:\n{anchor}\nwith:\n{with}")
            }
        })
    });
    let references = routed
        .references
        .iter()
        .map(|r| format!("Reference file {}:\n{}", r.file, r.text));
    edits.chain(references).collect::<Vec<_>>().join("\n\n")
}

/// The insights the proposal rests on, and how many pieces support it.
fn evidence_text(routed: &Routed, insights: &[CitedInsight]) -> String {
    let seen = format!(
        "Seen in {} of {} sessions.",
        routed.support.supporting, routed.support.eligible
    );
    let cited = routed.insight_ids.iter().filter_map(|id| {
        let i = insights.iter().find(|i| &i.id == id)?;
        let kind = match i.kind {
            InsightKind::Problem => "problem",
            InsightKind::Chore => "chore",
        };
        Some(format!("{kind}: {}\n{}", i.what, i.description))
    });
    std::iter::once(seen)
        .chain(cited)
        .collect::<Vec<_>>()
        .join("\n\n")
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ScoreFlags {
    pub generic_platitude: f64,
    pub umbrella_or_bundled: f64,
    pub short_lived_or_trivial: f64,
    pub rewrites_unrelated_user_text: f64,
}

impl ScoreFlags {
    fn worst(&self) -> f64 {
        [
            self.generic_platitude,
            self.umbrella_or_bundled,
            self.short_lived_or_trivial,
            self.rewrites_unrelated_user_text,
        ]
        .into_iter()
        .fold(f64::NEG_INFINITY, f64::max)
    }
}

/// `sum(i * p_i) / (levels - 1)`: the expected level, in [0, 1].
pub fn actionable_quality(distribution: &[f64]) -> f64 {
    let top = distribution.len().saturating_sub(1);
    if top == 0 {
        return 0.0;
    }
    let expected: f64 = distribution
        .iter()
        .enumerate()
        .map(|(level, p)| level as f64 * p)
        .sum();
    (expected / top as f64).clamp(0.0, 1.0)
}

/// `weight * actionable_quality * (1 - max(flags))`: any one serious flaw sinks the proposal,
/// however good the rest; the weight keeps its scale, so scored and unscored proposals compare.
pub fn review_score(weight: f64, actionable_quality: f64, flags: &ScoreFlags) -> f64 {
    (weight * actionable_quality * (1.0 - flags.worst())).max(0.0)
}

/// The post-Curator review score of a proposal, as the cloud's `NocturneDecisionScoreSchema`:
/// snake case, as the rest of a proposal's body, but for the camelCase `cost`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct DecisionScore {
    pub provider: DecisionProvider,
    pub model: String,
    pub spec_version: String,
    pub review_score: f64,
    pub actionable_quality: f64,
    /// Probability of each quality level, lowest first.
    pub distribution: Vec<f64>,
    pub flags: ScoreFlags,
    pub cost: DecisionCost,
}

/// An answered score call, of a proposal of `weight`.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct ScoreSettle {
    pub provider: DecisionProvider,
    pub model: String,
    pub weight: f64,
    pub answers: Answers,
    pub cost: DecisionCost,
}

/// The score of an answered call; an error when `answers` lacks one of the score's questions
/// (they were not read against `score_ask`'s).
pub fn settle_score(settle: ScoreSettle) -> Result<DecisionScore, AnswerError> {
    let missing = |name: &str| AnswerError {
        name: name.to_owned(),
        problem: "is missing".to_owned(),
    };
    let answers = &settle.answers;
    let distribution = answers
        .score(ACTIONABLE_QUALITY)
        .ok_or_else(|| missing(ACTIONABLE_QUALITY))?
        .to_vec();
    let flag = |name: &str| answers.noul(name).ok_or_else(|| missing(name));
    let flags = ScoreFlags {
        generic_platitude: flag(FLAGS[0])?,
        umbrella_or_bundled: flag(FLAGS[1])?,
        short_lived_or_trivial: flag(FLAGS[2])?,
        rewrites_unrelated_user_text: flag(FLAGS[3])?,
    };
    let quality = actionable_quality(&distribution);
    Ok(DecisionScore {
        provider: settle.provider,
        model: settle.model,
        spec_version: SCORE_SPEC_VERSION.to_owned(),
        review_score: review_score(settle.weight, quality, &flags),
        actionable_quality: quality,
        distribution,
        flags,
        cost: settle.cost,
    })
}

#[cfg(test)]
mod tests {
    use super::super::Answer;
    use super::*;

    const NO_FLAGS: ScoreFlags = ScoreFlags {
        generic_platitude: 0.0,
        umbrella_or_bundled: 0.0,
        short_lived_or_trivial: 0.0,
        rewrites_unrelated_user_text: 0.0,
    };

    #[test]
    fn the_review_score_is_weight_times_quality_times_one_minus_the_worst_flag() {
        let quality = actionable_quality(&[0.0, 0.0, 0.25, 0.5, 0.25]);
        assert!((quality - 0.75).abs() < 1e-12);
        let flags = ScoreFlags {
            umbrella_or_bundled: 0.4,
            generic_platitude: 0.1,
            ..NO_FLAGS
        };
        assert!((review_score(2.0, quality, &flags) - 2.0 * 0.75 * 0.6).abs() < 1e-12);
    }

    #[test]
    fn a_sure_flaw_or_the_lowest_level_scores_zero() {
        let flaw = ScoreFlags {
            rewrites_unrelated_user_text: 1.0,
            ..NO_FLAGS
        };
        assert_eq!(review_score(3.0, 1.0, &flaw), 0.0);
        let lowest = actionable_quality(&[1.0, 0.0, 0.0, 0.0, 0.0]);
        assert_eq!(lowest, 0.0);
        assert_eq!(review_score(3.0, lowest, &NO_FLAGS), 0.0);
        assert_eq!(actionable_quality(&[1.0]), 0.0);
    }

    fn cost() -> DecisionCost {
        DecisionCost {
            latency_ms: 10,
            input_tokens: Some(100),
            output_tokens: Some(0),
            cost_usd: None,
        }
    }

    #[test]
    fn settling_answers_every_question_of_the_ask_into_a_stored_score() {
        let mut answers = Answers::default();
        for (name, spec) in score_questions().0 {
            let answer = match spec {
                QuestionSpec::Score { criteria, .. } => Answer::Score {
                    distribution: (0..criteria.len())
                        .map(|level| {
                            if level == criteria.len() - 1 {
                                1.0
                            } else {
                                0.0
                            }
                        })
                        .collect(),
                },
                QuestionSpec::Noul { .. } => Answer::Noul {
                    probability: if name == FLAGS[1] { 0.5 } else { 0.0 },
                },
            };
            answers.0.insert(name, answer);
        }
        let score = settle_score(ScoreSettle {
            provider: DecisionProvider::OpenAi,
            model: "m".into(),
            weight: 0.8,
            answers,
            cost: cost(),
        })
        .unwrap();
        assert!((score.review_score - 0.4).abs() < 1e-12);
        assert_eq!(score.actionable_quality, 1.0);
        let stored = serde_json::to_value(&score).unwrap();
        assert_eq!(stored["spec_version"], SCORE_SPEC_VERSION);
        assert_eq!(stored["provider"], "openai");
        assert_eq!(stored["cost"]["latencyMs"], 10);
        assert_eq!(stored["cost"]["costUsd"], serde_json::Value::Null);
    }

    #[test]
    fn settling_without_every_answer_is_an_error() {
        let result = settle_score(ScoreSettle {
            provider: DecisionProvider::Jev,
            model: "m".into(),
            weight: 1.0,
            answers: Answers::default(),
            cost: cost(),
        });
        assert_eq!(result.unwrap_err().name, ACTIONABLE_QUALITY);
    }
}
