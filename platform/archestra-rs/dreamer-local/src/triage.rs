//! The pre-Miner triage of a piece, as the backend's `dreamer-triage.ts` runs it: one decision
//! call on the text the Miner would read. A local run reviews every piece afresh, so there is no
//! earlier triage to reuse; a record an earlier run stored is the pipeline's to keep from an
//! empty one.

use dreamer_core::sink::ContentHash;

use crate::decision::{Answered, DecisionClient};
use crate::dreamer_decisions::{
    DecisionCost, TRIAGE_MAX_CHARS, TRIAGE_QUESTIONS, TRIAGE_SPEC_VERSION, Triage, TriageOutcome,
    TriageProbabilities, TriageState, TriageVerdict, exceeds_chars, triage_skip_threshold,
    triage_verdict,
};

/// What the triage decides for a piece:
/// - `Private`: skipped as the Miner skips a private piece; nothing of it is kept.
/// - `LowSignal`: no Miner call; the piece gets an empty record, still part of the corpus.
/// - `Mine`: the Miner reviews it, as without triage.
#[derive(Clone, Debug, PartialEq)]
pub enum PieceTriage {
    Private,
    LowSignal(Triage),
    Mine(Triage),
}

/// Triage `rendered`, the Miner's user prompt for the piece. A failed call or a malformed
/// answer mines; so does a text past `TRIAGE_MAX_CHARS`, unasked.
pub async fn triage_piece(client: &DecisionClient, rendered: &str) -> PieceTriage {
    let skip_threshold = triage_skip_threshold(client.provider());
    let triage = |outcome, probabilities, cost| Triage {
        provider: client.provider(),
        model: client.model().to_owned(),
        spec_version: TRIAGE_SPEC_VERSION.to_owned(),
        render_version: dreamer_core::MINER_VERSION.to_owned(),
        skip_threshold,
        content_hash: ContentHash::of_text(rendered).0,
        outcome,
        probabilities,
        cost,
    };
    if exceeds_chars(rendered, TRIAGE_MAX_CHARS) {
        return PieceTriage::Mine(triage(TriageOutcome::Oversized, None, None));
    }
    let state = TriageState {
        transcript: rendered,
    };
    let unanswered = |reason: &str| {
        PieceTriage::Mine(triage(
            TriageOutcome::Unanswered {
                reason: reason.to_owned(),
            },
            None,
            None,
        ))
    };
    let answered = match client.ask(TRIAGE_QUESTIONS, &state).await {
        Ok(answered) => answered,
        Err(failure) => return unanswered(failure.reason()),
    };
    let answers = &answered.answers;
    let (Some(friction), Some(chore), Some(sensitive)) = (
        answers.noul("friction"),
        answers.noul("chore"),
        answers.noul("sensitive"),
    ) else {
        // The client checked every question was answered: a bug if one is missing.
        return unanswered("invalid_response");
    };
    let probabilities = TriageProbabilities {
        friction,
        chore,
        sensitive,
    };
    let cost = Some(cost_of(&answered));
    match triage_verdict(probabilities, skip_threshold) {
        TriageVerdict::Private => PieceTriage::Private,
        TriageVerdict::LowSignal => {
            PieceTriage::LowSignal(triage(TriageOutcome::LowSignal, Some(probabilities), cost))
        }
        TriageVerdict::Mine => {
            PieceTriage::Mine(triage(TriageOutcome::Mine, Some(probabilities), cost))
        }
    }
}

/// What an answered call cost, as triage and scores keep it.
pub fn cost_of(answered: &Answered) -> DecisionCost {
    DecisionCost {
        // Rounded, as the cloud keeps it.
        latency_ms: (answered.latency.as_secs_f64() * 1000.0).round() as u64,
        input_tokens: answered.usage.input_tokens,
        output_tokens: answered.usage.output_tokens,
        cost_usd: answered.cost_usd,
    }
}
