//! The Dreamer's System-1 decisions, as `platform/shared/dreamer-decisions.ts` has them: the
//! questions, the thresholds and the formulas of the pre-Miner triage and the post-Curator review
//! score, and the review order built on them. Pure; a shared fixture
//! (`tests/fixtures/decisions/spec.json`) keeps both copies the same.

use std::cmp::Ordering;

use serde::{Deserialize, Serialize};

use crate::decision::{DecisionFailure, DecisionProvider, Question, QuestionSpec};

// === Triage ===

/// Bumped whenever a triage question or the way its answers are read changes.
pub const TRIAGE_SPEC_VERSION: &str = "dreamer-triage/1";

/// Longer rendered pieces get no triage call: a small model reads such a transcript poorly, and
/// those pieces are rare and usually rich. They go to the Miner, which also judges their privacy.
pub const TRIAGE_MAX_CHARS: usize = 60_000;

/// At or above this probability of sensitive content, the piece is skipped as private.
pub const TRIAGE_PRIVACY_THRESHOLD: f64 = 0.5;

/// The low-signal cut for Jev's models.
pub const TRIAGE_SKIP_THRESHOLD_JEV: f64 = 0.25;
/// The low-signal cut for OpenAI-wire models (OpenAI, OpenRouter).
pub const TRIAGE_SKIP_THRESHOLD_OPENAI: f64 = 0.15;

/// The model a Jev decision key asks when none is named.
pub const DEFAULT_JEV_DECISION_MODEL: &str = "jev-1.16.0";

/// Both friction and chore probabilities below this skip the Miner; per provider, as their models
/// are calibrated differently.
pub fn triage_skip_threshold(provider: DecisionProvider) -> f64 {
    match provider {
        DecisionProvider::Jev => TRIAGE_SKIP_THRESHOLD_JEV,
        DecisionProvider::OpenRouter | DecisionProvider::OpenAi => TRIAGE_SKIP_THRESHOLD_OPENAI,
    }
}

pub const TRIAGE_QUESTIONS: &[Question] = &[
    Question {
        name: "friction",
        spec: QuestionSpec::Noul {
            instructions: "In `transcript`, did the user have to correct, redirect or push back on the coding agent, or did the agent struggle with a problem (repeated failed attempts, a wrong approach the user had to stop, a misunderstood task)? Do not count: a compiler, type-check, lint or test error the agent fixed on its own within a turn or two; ordinary back-and-forth that refines a request; the user moving on to the next task.",
        },
    },
    Question {
        name: "chore",
        spec: QuestionSpec::Noul {
            instructions: "Does `transcript` show a multi-step workflow that people are likely to repeat in other sessions, such as a release, a migration, a deployment, setting up an environment, or a recurring review or triage procedure? Do not count: one-off lookups, status checks, reading or explaining code, simple questions and answers, or a single small edit.",
        },
    },
    Question {
        name: "sensitive",
        spec: QuestionSpec::Noul {
            instructions: "Does `transcript` contain sensitive personal content: someone's medical or health information; personal identity data such as government ids, home addresses, private phone numbers or bank details; details of someone's private life; personal finances; or hostile HR matters about a named colleague (complaints, discipline, performance disputes)? Do not count: ordinary engineering work, internal company code, tickets, chat or pull-request discussion, work email addresses, test fixtures or obviously fake sample data.",
        },
    },
];

/// The state a triage is asked about: the user prompt the Miner would get for the same part with
/// no previous record.
#[derive(Debug, Serialize)]
pub struct TriageState<'a> {
    pub transcript: &'a str,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
pub struct TriageProbabilities {
    pub friction: f64,
    pub chore: f64,
    pub sensitive: f64,
}

/// What a triage's answers decide, privacy first: a private piece is never mined or kept,
/// whatever else it holds.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum TriageVerdict {
    Private,
    LowSignal,
    Mine,
}

pub fn triage_verdict(p: TriageProbabilities, skip_threshold: f64) -> TriageVerdict {
    match p {
        _ if p.sensitive >= TRIAGE_PRIVACY_THRESHOLD => TriageVerdict::Private,
        _ if p.friction < skip_threshold && p.chore < skip_threshold => TriageVerdict::LowSignal,
        _ => TriageVerdict::Mine,
    }
}

/// Whether `text` has more than `limit` code points, without counting past it.
pub fn exceeds_chars(text: &str, limit: usize) -> bool {
    text.chars().nth(limit).is_some()
}

/// The first `limit` code points of `text`.
pub fn head_chars(text: &str, limit: usize) -> &str {
    match text.char_indices().nth(limit) {
        Some((end, _)) => &text[..end],
        None => text,
    }
}

/// What an answered call cost, as triage and scores keep it: camelCase, as the cloud's
/// `DreamerDecisionCostSchema`, also inside a snake_case score.
#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct DecisionCost {
    pub latency_ms: u64,
    pub input_tokens: Option<u64>,
    pub output_tokens: Option<u64>,
    pub cost_usd: Option<f64>,
}

/// How a triage ended for a piece that was not found private.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TriageOutcome {
    /// Both probabilities below the threshold: an empty record, still in the corpus.
    LowSignal,
    /// Mined as before triage.
    Mine,
    /// Longer than triage reads: mined, privacy left to the Miner.
    Oversized,
    /// The call failed or answered malformed probabilities: mined.
    Unanswered(UnansweredCall),
}

/// Why a decision call gave no usable answer, as the cloud's triage outcome keeps it. `status`
/// and `detail` only for an HTTP failure; absent, not null, in older records and other failures.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct UnansweredCall {
    /// The cloud's `DecisionFailure.reason`.
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub status: Option<u16>,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub detail: Option<String>,
}

impl UnansweredCall {
    /// A call answered, but without every question asked: a bug, as the client checks them.
    pub fn invalid_response() -> Self {
        Self {
            reason: "invalid_response".to_owned(),
            status: None,
            detail: None,
        }
    }
}

impl From<&DecisionFailure> for UnansweredCall {
    fn from(failure: &DecisionFailure) -> Self {
        Self {
            reason: failure.reason().to_owned(),
            status: failure.status(),
            detail: failure.detail().map(str::to_owned),
        }
    }
}

/// The pre-Miner triage of one piece, as the cloud's `DreamerTriageSchema` keeps it on the
/// piece's record. A piece skipped for privacy keeps none.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Triage {
    pub provider: DecisionProvider,
    pub model: String,
    pub spec_version: String,
    pub render_version: String,
    /// The low-signal threshold in force: both probabilities below it skip mining.
    pub skip_threshold: f64,
    /// The rendered piece's SHA-256, lowercase hex.
    pub content_hash: String,
    pub outcome: TriageOutcome,
    pub probabilities: Option<TriageProbabilities>,
    pub cost: Option<DecisionCost>,
}

// === Review score ===

/// Bumped whenever a score question or the formula changes.
pub const SCORE_SPEC_VERSION: &str = "dreamer-score/1";

/// Proposals scored at once: each is one short call.
pub const SCORE_CONCURRENCY: usize = 4;

/// Each field of a score's state is cut to this many code points.
pub const SCORE_MAX_FIELD_CHARS: usize = 20_000;

pub const SCORE_QUESTIONS: &[Question] = &[
    Question {
        name: "actionable_quality",
        spec: QuestionSpec::Score {
            instructions: "How actionable and valuable is `change`, a proposed change of kind `change_kind` to a coding agent's instructions at `target`, given the evidence it rests on (`evidence`) and its `rationale`?",
            criteria: &[
                "Useless or harmful: vague, wrong for the evidence, or it would mislead an agent.",
                "Weak: a generic reminder, or a fix for a one-time slip an agent would rarely need again.",
                "Usable: a specific instruction, but narrow, partly redundant, or only loosely tied to the evidence.",
                "Good: a specific, concrete instruction that addresses a recurring problem the evidence shows.",
                "Excellent: a precise, verifiable instruction or workflow that clearly prevents a recurring failure or saves repeated work the evidence shows.",
            ],
        },
    },
    Question {
        name: "generic_platitude",
        spec: QuestionSpec::Noul {
            instructions: "Is `change` generic advice that fits almost any project (such as write tests, be careful, follow best practices, communicate clearly), or a rule with no concrete project-specific reason, command, path or example? Do not count: short rules that name a specific command, file, tool, convention or failure of this project.",
        },
    },
    Question {
        name: "umbrella_or_bundled",
        spec: QuestionSpec::Noul {
            instructions: "Does `change` bundle unrelated problems, topics or owners into one proposal, so that accepting one part means accepting unrelated changes with it? Do not count: several steps of one workflow, or several edits that all serve one goal.",
        },
    },
    Question {
        name: "short_lived_or_trivial",
        spec: QuestionSpec::Noul {
            instructions: "Is `change` about something short-lived or trivial: a hobby or throwaway side project, a one-time event, a temporary state that will soon be stale, or a stub with almost no content? Do not count: durable conventions of an active codebase or team, even when the change itself is small.",
        },
    },
    Question {
        name: "rewrites_unrelated_user_text",
        spec: QuestionSpec::Noul {
            instructions: "Does `change` remove, shorten, reword or reorder existing text people wrote that is unrelated to the problem in `evidence`, for example compressing other rules to make room? Do not count: edits to the very lines the evidence is about, or text that is only added.",
        },
    },
];

/// The state a proposal is scored on: what it changes, where, the evidence it cites (insights,
/// not transcripts) and the Curator's rationale.
#[derive(Debug, Serialize)]
pub struct ScoreState {
    pub change_kind: String,
    pub target: String,
    pub change: String,
    pub evidence: String,
    pub rationale: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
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

/// The post-Curator review score of a proposal, as the cloud's `DreamerDecisionScoreSchema`:
/// snake case, as the rest of a proposal's body, but for the camelCase `cost`.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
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

// === Review order ===

/// What the review order reads of a proposal. `id` breaks the last tie: locally, the proposal's
/// position in routing order, which the cloud's row id stands for.
#[derive(Clone, Copy, Debug)]
pub struct ReviewKey {
    pub review_score: Option<f64>,
    pub weight: f64,
    pub support_pieces: u32,
    pub id: usize,
}

impl ReviewKey {
    /// The review score when one was given (0 included), else the weight; a proposal with
    /// neither ranks last.
    pub fn effective_score(&self) -> f64 {
        let score = self.review_score.unwrap_or(self.weight);
        if score.is_finite() {
            score
        } else {
            f64::NEG_INFINITY
        }
    }
}

/// The order proposals are listed in: the highest effective score first, then the one more
/// pieces support, then by id. With no scores it is the weight order.
pub fn review_order(a: &ReviewKey, b: &ReviewKey) -> Ordering {
    b.effective_score()
        .total_cmp(&a.effective_score())
        .then_with(|| b.support_pieces.cmp(&a.support_pieces))
        .then_with(|| a.id.cmp(&b.id))
}

#[cfg(test)]
mod tests {
    use super::*;

    const NO_FLAGS: ScoreFlags = ScoreFlags {
        generic_platitude: 0.0,
        umbrella_or_bundled: 0.0,
        short_lived_or_trivial: 0.0,
        rewrites_unrelated_user_text: 0.0,
    };

    #[test]
    fn chars_are_code_points_not_bytes() {
        let astral = "😀".repeat(10);
        assert!(!exceeds_chars(&astral, 10));
        assert!(exceeds_chars(&astral, 9));
        assert_eq!(head_chars(&astral, 3), "😀😀😀");
        let at_limit = "ł".repeat(TRIAGE_MAX_CHARS);
        assert!(!exceeds_chars(&at_limit, TRIAGE_MAX_CHARS));
        assert!(exceeds_chars(&format!("{at_limit}x"), TRIAGE_MAX_CHARS));
    }

    #[test]
    fn privacy_wins_then_both_signals_must_be_low_to_skip() {
        let cases = [
            (0.01, 0.01, 0.5, TriageVerdict::Private),
            (0.24, 0.1, 0.49, TriageVerdict::LowSignal),
            (0.25, 0.1, 0.0, TriageVerdict::Mine),
            (0.0, 0.9, 0.0, TriageVerdict::Mine),
        ];
        for (friction, chore, sensitive, verdict) in cases {
            let p = TriageProbabilities {
                friction,
                chore,
                sensitive,
            };
            assert_eq!(triage_verdict(p, 0.25), verdict, "{p:?}");
        }
    }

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

    #[test]
    fn a_proposal_with_no_usable_score_ranks_last() {
        let key = |id, weight: f64, review_score| ReviewKey {
            review_score,
            weight,
            support_pieces: 1,
            id,
        };
        let mut keys = [
            key(0, f64::NAN, None),
            key(1, 9.0, Some(0.0)),
            key(2, 0.5, None),
            key(3, f64::NAN, None),
        ];
        keys.sort_by(review_order);
        assert_eq!(keys.map(|k| k.id), [2, 1, 0, 3]);
    }
}
