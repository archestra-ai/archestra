//! The pre-Miner triage of a piece: one decision call on the text the Miner would read decides
//! whether it is private, holds too little to mine, or goes to the Miner.

use serde::{Deserialize, Serialize};

use super::{Answers, DecisionCost, DecisionProvider, Questions, exceeds_chars, noul};
use crate::{MinerOutcome, NextIds, Record, SkipReason, sha256_hex};

/// Bumped whenever a triage question or the way its answers are read changes.
pub const TRIAGE_SPEC_VERSION: &str = "nocturne-triage/2";

/// Longer rendered pieces get no triage call: a small model reads such a transcript poorly, and
/// those pieces are rare and usually rich. They go to the Miner, which also judges their privacy.
pub const TRIAGE_MAX_CHARS: usize = 60_000;

/// At or above this probability of sensitive content, the piece is skipped as private.
pub const TRIAGE_PRIVACY_THRESHOLD: f64 = 0.5;

/// The friction, chore and setup probabilities all below this skip the Miner. Low on purpose: a skipped
/// piece loses its lessons for good, a mined one only costs a call. Per provider because their
/// models are calibrated differently; a change is a new triage (the threshold is part of a
/// triage's identity).
pub fn triage_skip_threshold(provider: DecisionProvider) -> f64 {
    match provider {
        DecisionProvider::Jev => 0.25,
        DecisionProvider::OpenRouter | DecisionProvider::OpenAi => 0.15,
    }
}

fn triage_questions() -> Questions {
    Questions::of(&[
        (
            "friction",
            noul(
                "In `transcript`, did the user have to correct, redirect or push back on the coding agent, or did the agent struggle with a problem (repeated failed attempts, a wrong approach the user had to stop, a misunderstood task)? Do not count: a compiler, type-check, lint or test error the agent fixed on its own within a turn or two; ordinary back-and-forth that refines a request; the user moving on to the next task.",
            ),
        ),
        (
            "chore",
            noul(
                "Does `transcript` show a multi-step workflow that people are likely to repeat in other sessions, such as a release, a migration, a deployment, setting up an environment, or a recurring review or triage procedure? Do not count: one-off lookups, status checks, reading or explaining code, simple questions and answers, or a single small edit.",
            ),
        ),
        // A short question about the agent's own rules is neither friction nor a chore, and says
        // the most about the setup.
        (
            "setup",
            noul(
                "In `transcript`, does the user complain about, question or try to change how their coding agent is set up or behaves: its instructions, rules, skills, hooks, permissions, tools or connections? Do not count: work on a product's own agents, tools or settings as the task; one-off instructions about the task at hand.",
            ),
        ),
        (
            "sensitive",
            noul(
                "Does `transcript` contain sensitive personal content: someone's medical or health information; personal identity data such as government ids, home addresses, private phone numbers or bank details; details of someone's private life; personal finances; or hostile HR matters about a named colleague (complaints, discipline, performance disputes)? Do not count: ordinary engineering work, internal company code, tickets, chat or pull-request discussion, work email addresses, test fixtures or obviously fake sample data.",
            ),
        ),
    ])
}

/// The state a triage is asked about: the user prompt the Miner would get for the same part with
/// no previous record, what `TRIAGE_MAX_CHARS` counts (code points).
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct TriageState {
    pub transcript: String,
}

#[derive(Clone, Copy, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct TriageProbabilities {
    pub friction: f64,
    pub chore: f64,
    /// 0 in a triage stored before the question was asked.
    #[serde(default)]
    pub setup: f64,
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
        _ if [p.friction, p.chore, p.setup]
            .iter()
            .all(|&s| s < skip_threshold) =>
        {
            TriageVerdict::LowSignal
        }
        _ => TriageVerdict::Mine,
    }
}

/// How a triage ended for a piece that was not found private.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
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
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct UnansweredCall {
    /// The cloud's `DecisionFailure.reason`.
    pub reason: String,
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub status: Option<u16>,
    /// The provider's error message, sanitized by the host.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional))]
    pub detail: Option<String>,
}

impl UnansweredCall {
    /// A call answered, but without every question asked.
    pub fn invalid_response() -> Self {
        Self {
            reason: "invalid_response".to_owned(),
            status: None,
            detail: None,
        }
    }
}

/// What a triage was asked under: a kept triage with the same identity is the answer again.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct TriageIdentity {
    pub provider: DecisionProvider,
    pub model: String,
    pub spec_version: String,
    pub render_version: String,
    /// The low-signal threshold in force: both probabilities below it skip mining.
    pub skip_threshold: f64,
    /// The rendered piece's SHA-256, lowercase hex.
    pub content_hash: String,
}

/// The pre-Miner triage of one piece, as the cloud's `NocturneTriageSchema` keeps it on the
/// piece's record. A piece skipped for privacy keeps none.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct Triage {
    #[serde(flatten)]
    pub identity: TriageIdentity,
    pub outcome: TriageOutcome,
    pub probabilities: Option<TriageProbabilities>,
    pub cost: Option<DecisionCost>,
}

/// What the triage decides for one review of a piece.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "verdict", rename_all = "snake_case")]
pub enum PieceTriage {
    /// No Miner call: the piece ends as if the Miner had answered `outcome`. A private one is
    /// skipped and keeps no triage; one of low signal gets an empty record, still part of the
    /// corpus.
    Settled {
        outcome: MinerOutcome,
        triage: Option<Triage>,
    },
    /// The Miner reviews it, as without triage. `asked` is false when a kept triage was the
    /// answer again, so it need not be saved again.
    Mine { triage: Triage, asked: bool },
}

/// A piece to triage: `rendered` is the Miner's user prompt for it. `kept` is the triage of an
/// earlier review, if any. `empty` is where an empty record of it goes on numbering; with none (the
/// piece has findings an empty record would erase), low signal mines too.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct TriageRequest {
    pub provider: DecisionProvider,
    pub model: String,
    pub render_version: String,
    pub rendered: String,
    pub kept: Option<Triage>,
    pub empty: Option<NextIds>,
}

/// Whether a triage needs a call: decided without one (a kept triage of the same identity, or a
/// text past `TRIAGE_MAX_CHARS`, mined unasked), or the call to make.
#[derive(Clone, Debug, PartialEq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "snake_case")]
pub enum TriagePlan {
    Decided {
        piece: PieceTriage,
    },
    Ask {
        identity: TriageIdentity,
        questions: Questions,
        state: TriageState,
    },
}

pub fn plan_triage(request: TriageRequest) -> TriagePlan {
    let identity = TriageIdentity {
        provider: request.provider,
        model: request.model,
        spec_version: TRIAGE_SPEC_VERSION.to_owned(),
        render_version: request.render_version,
        skip_threshold: triage_skip_threshold(request.provider),
        content_hash: sha256_hex(request.rendered.as_bytes()),
    };
    let decided = |triage, asked| TriagePlan::Decided {
        piece: settle(triage, asked, request.empty),
    };
    match request.kept {
        Some(kept) if kept.identity == identity => decided(kept, false),
        _ if exceeds_chars(&request.rendered, TRIAGE_MAX_CHARS) => decided(
            Triage {
                identity,
                outcome: TriageOutcome::Oversized,
                probabilities: None,
                cost: None,
            },
            true,
        ),
        _ => TriagePlan::Ask {
            identity,
            questions: triage_questions(),
            state: TriageState {
                transcript: request.rendered,
            },
        },
    }
}

/// What came of a triage call: its answers, read against the plan's questions, or why none.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum TriageAnswer {
    Answered {
        answers: Answers,
        cost: DecisionCost,
    },
    Unanswered(UnansweredCall),
}

/// A planned call's outcome to settle.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct TriageSettle {
    pub identity: TriageIdentity,
    pub empty: Option<NextIds>,
    pub answer: TriageAnswer,
}

/// The triage of a planned call's outcome. A failed call, or answers without the three
/// probabilities, mines.
pub fn settle_triage(request: TriageSettle) -> PieceTriage {
    let TriageSettle {
        identity,
        empty,
        answer,
    } = request;
    let unanswered = |identity, call| Triage {
        identity,
        outcome: TriageOutcome::Unanswered(call),
        probabilities: None,
        cost: None,
    };
    let (answers, cost) = match answer {
        TriageAnswer::Answered { answers, cost } => (answers, cost),
        TriageAnswer::Unanswered(call) => {
            return settle(unanswered(identity, call), true, empty);
        }
    };
    let (Some(friction), Some(chore), Some(setup), Some(sensitive)) = (
        answers.noul("friction"),
        answers.noul("chore"),
        answers.noul("setup"),
        answers.noul("sensitive"),
    ) else {
        return settle(
            unanswered(identity, UnansweredCall::invalid_response()),
            true,
            empty,
        );
    };
    let probabilities = TriageProbabilities {
        friction,
        chore,
        setup,
        sensitive,
    };
    let outcome = match triage_verdict(probabilities, identity.skip_threshold) {
        TriageVerdict::Private => {
            return PieceTriage::Settled {
                outcome: MinerOutcome::Skip(SkipReason::Private),
                triage: None,
            };
        }
        TriageVerdict::LowSignal => TriageOutcome::LowSignal,
        TriageVerdict::Mine => TriageOutcome::Mine,
    };
    let triage = Triage {
        identity,
        outcome,
        probabilities: Some(probabilities),
        cost: Some(cost),
    };
    settle(triage, true, empty)
}

fn settle(triage: Triage, asked: bool, empty: Option<NextIds>) -> PieceTriage {
    match (&triage.outcome, empty) {
        (TriageOutcome::LowSignal, Some(next_ids)) => PieceTriage::Settled {
            outcome: MinerOutcome::Record(Record {
                next_ids,
                ..Record::default()
            }),
            triage: Some(triage),
        },
        (TriageOutcome::LowSignal, None) => PieceTriage::Mine {
            triage: Triage {
                outcome: TriageOutcome::Mine,
                ..triage
            },
            asked,
        },
        (TriageOutcome::Mine | TriageOutcome::Oversized | TriageOutcome::Unanswered(_), _) => {
            PieceTriage::Mine { triage, asked }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::super::Answer;
    use super::*;

    /// Where an empty record goes on numbering.
    const EMPTY: Option<NextIds> = Some(NextIds {
        task: 3,
        problem: 1,
    });

    fn low_signal(triage: Triage) -> PieceTriage {
        PieceTriage::Settled {
            outcome: MinerOutcome::Record(Record {
                next_ids: EMPTY.unwrap(),
                ..Record::default()
            }),
            triage: Some(triage),
        }
    }

    fn request(rendered: &str, empty: Option<NextIds>) -> TriageRequest {
        TriageRequest {
            provider: DecisionProvider::Jev,
            model: "jev-1.16.0".into(),
            render_version: "r1".into(),
            rendered: rendered.into(),
            kept: None,
            empty,
        }
    }

    fn answered(friction: f64, chore: f64, sensitive: f64) -> TriageAnswer {
        let answers = [
            ("friction", friction),
            ("chore", chore),
            ("setup", 0.0),
            ("sensitive", sensitive),
        ]
        .into_iter()
        .map(|(name, probability)| (name.to_owned(), Answer::Noul { probability }))
        .collect();
        TriageAnswer::Answered {
            answers: Answers(answers),
            cost: DecisionCost {
                latency_ms: 5,
                input_tokens: Some(10),
                output_tokens: Some(0),
                cost_usd: None,
            },
        }
    }

    fn identity_of(plan: TriagePlan) -> TriageIdentity {
        match plan {
            TriagePlan::Ask {
                identity,
                questions,
                ..
            } => {
                let names: Vec<&str> = questions.0.iter().map(|(n, _)| n.as_str()).collect();
                assert_eq!(names, ["friction", "chore", "setup", "sensitive"]);
                identity
            }
            TriagePlan::Decided { piece } => panic!("{piece:?}"),
        }
    }

    fn settled(empty: Option<NextIds>, answer: TriageAnswer) -> PieceTriage {
        settle_triage(TriageSettle {
            identity: identity_of(plan_triage(request("user: hi", empty))),
            empty,
            answer,
        })
    }

    fn low_signal_triage() -> Triage {
        match settled(EMPTY, answered(0.1, 0.1, 0.0)) {
            PieceTriage::Settled {
                triage: Some(triage),
                ..
            } => triage,
            other => panic!("{other:?}"),
        }
    }

    #[test]
    fn privacy_wins_then_every_signal_must_be_low_to_skip() {
        let cases = [
            (0.01, 0.01, 0.9, 0.5, TriageVerdict::Private),
            (0.24, 0.1, 0.24, 0.49, TriageVerdict::LowSignal),
            (0.25, 0.1, 0.0, 0.0, TriageVerdict::Mine),
            (0.0, 0.9, 0.0, 0.0, TriageVerdict::Mine),
            (0.0, 0.0, 0.25, 0.0, TriageVerdict::Mine),
        ];
        for (friction, chore, setup, sensitive, verdict) in cases {
            let p = TriageProbabilities {
                friction,
                chore,
                setup,
                sensitive,
            };
            assert_eq!(triage_verdict(p, 0.25), verdict, "{p:?}");
        }
        assert_eq!(
            settled(EMPTY, answered(0.0, 0.0, 0.9)),
            PieceTriage::Settled {
                outcome: MinerOutcome::Skip(SkipReason::Private),
                triage: None,
            }
        );
    }

    #[test]
    fn low_signal_mines_when_the_piece_may_not_be_left_empty() {
        let triage = low_signal_triage();
        assert_eq!(triage.cost.map(|c| c.latency_ms), Some(5));
        assert_eq!(settled(EMPTY, answered(0.1, 0.1, 0.0)), low_signal(triage));
        let PieceTriage::Mine { triage, .. } = settled(None, answered(0.1, 0.1, 0.0)) else {
            panic!("mined");
        };
        assert_eq!(triage.outcome, TriageOutcome::Mine);
        assert!(triage.probabilities.is_some());
    }

    #[test]
    fn a_failed_or_incomplete_answer_mines() {
        let call = UnansweredCall {
            reason: "http".into(),
            status: Some(404),
            detail: Some("No such model".into()),
        };
        let failed = settled(EMPTY, TriageAnswer::Unanswered(call.clone()));
        let PieceTriage::Mine { triage, .. } = failed else {
            panic!("{failed:?}");
        };
        assert_eq!(triage.outcome, TriageOutcome::Unanswered(call));
        let stored = serde_json::to_value(&triage.outcome).unwrap();
        assert_eq!(
            stored,
            serde_json::json!({"kind": "unanswered", "reason": "http", "status": 404, "detail": "No such model"})
        );
        let plain = TriageOutcome::Unanswered(UnansweredCall::invalid_response());
        assert_eq!(
            serde_json::to_value(&plain).unwrap(),
            serde_json::json!({"kind": "unanswered", "reason": "invalid_response"})
        );
        let partial = TriageAnswer::Answered {
            answers: Answers::default(),
            cost: DecisionCost {
                latency_ms: 1,
                input_tokens: None,
                output_tokens: None,
                cost_usd: None,
            },
        };
        let PieceTriage::Mine { triage, .. } = settled(EMPTY, partial) else {
            panic!("mined");
        };
        assert_eq!(triage.probabilities, None);
    }

    #[test]
    fn a_text_past_the_limit_is_mined_unasked() {
        let at_limit = "ł".repeat(TRIAGE_MAX_CHARS);
        identity_of(plan_triage(request(&at_limit, EMPTY)));
        let past = plan_triage(request(&format!("{at_limit}x"), EMPTY));
        let TriagePlan::Decided {
            piece: PieceTriage::Mine { triage, asked },
        } = past
        else {
            panic!("{past:?}");
        };
        assert!(asked);
        assert_eq!(triage.outcome, TriageOutcome::Oversized);
    }

    #[test]
    fn a_kept_triage_of_the_same_identity_is_reused_and_another_asks_again() {
        let kept = low_signal_triage();
        let again = TriageRequest {
            kept: Some(kept.clone()),
            ..request("user: hi", EMPTY)
        };
        assert_eq!(
            plan_triage(again.clone()),
            TriagePlan::Decided {
                piece: low_signal(kept)
            }
        );
        // A kept low signal still may not erase findings.
        let full = plan_triage(TriageRequest {
            empty: None,
            ..again.clone()
        });
        assert!(matches!(
            full,
            TriagePlan::Decided {
                piece: PieceTriage::Mine { asked: false, .. }
            }
        ));
        let other_model = TriageRequest {
            model: "jev-2".into(),
            ..again
        };
        identity_of(plan_triage(other_model));
    }

    #[test]
    fn a_triage_reads_as_the_cloud_stores_it() {
        let triage = low_signal_triage();
        let stored = serde_json::to_value(&triage).unwrap();
        assert_eq!(stored["specVersion"], TRIAGE_SPEC_VERSION);
        assert_eq!(stored["outcome"], serde_json::json!({"kind": "low_signal"}));
        assert_eq!(stored["cost"]["latencyMs"], 5);
        assert_eq!(serde_json::from_value::<Triage>(stored).unwrap(), triage);
    }
}
