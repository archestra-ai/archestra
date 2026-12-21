//! The pre-Miner triage of a piece (`nocturne_core::decisions::plan_triage`): one decision call
//! on the text the Miner would read. Only a piece about to be mined is triaged, and a local run
//! keeps no triage of one it then failed to mine, so there is none to reuse.

use nocturne_core::NextIds;
use nocturne_core::decisions::{
    DecisionCost, PieceTriage, TriageAnswer, TriagePlan, TriageRequest, TriageSettle, plan_triage,
    settle_triage,
};

use crate::decision::{Answered, DecisionClient};

/// Triage `rendered`, the Miner's user prompt for the piece. `empty` is where an empty record of
/// it goes on numbering; none when its stored record has findings an empty one would erase.
pub async fn triage_piece(
    client: &DecisionClient,
    rendered: &str,
    empty: Option<NextIds>,
) -> PieceTriage {
    let plan = plan_triage(TriageRequest {
        provider: client.provider(),
        model: client.model().to_owned(),
        render_version: nocturne_core::MINER_VERSION.to_owned(),
        rendered: rendered.to_owned(),
        kept: None,
        empty,
    });
    let (identity, questions, state) = match plan {
        TriagePlan::Decided { piece } => return piece,
        TriagePlan::Ask {
            identity,
            questions,
            state,
        } => (identity, questions, state),
    };
    let answer = match client.ask(&questions, &state).await {
        Ok(answered) => TriageAnswer::Answered {
            cost: cost_of(&answered),
            answers: answered.answers,
        },
        Err(failure) => TriageAnswer::Unanswered(failure.unanswered()),
    };
    settle_triage(TriageSettle {
        identity,
        empty,
        answer,
    })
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
