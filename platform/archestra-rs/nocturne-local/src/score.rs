//! The post-Curator review score of each routed proposal (`nocturne_core::decisions::score_ask`):
//! one decision call per proposal. A proposal whose call fails stays unscored and is listed by
//! its weight: no proposal is dropped.

use std::sync::Arc;

use nocturne_core::decisions::{
    CitedInsight, DecisionScore, SCORE_CONCURRENCY, ScoreSettle, UnansweredCall, score_ask,
    settle_score,
};
use nocturne_core::sink::Routed;
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

use crate::decision::DecisionClient;
use crate::host::Proposal;
use crate::triage::cost_of;

/// Scores each of `proposals` in place, `SCORE_CONCURRENCY` at a time; one whose call fails
/// keeps no score, only why.
pub async fn score_proposals(
    client: &Arc<DecisionClient>,
    proposals: &mut [Proposal],
    insights: &Arc<[CitedInsight]>,
) {
    let gate = Arc::new(Semaphore::new(SCORE_CONCURRENCY));
    let mut tasks = JoinSet::new();
    for (index, proposal) in proposals.iter().enumerate() {
        let routed = proposal.routed.clone();
        let insights = Arc::clone(insights);
        let (gate, client) = (Arc::clone(&gate), Arc::clone(client));
        tasks.spawn(async move {
            let _permit = gate
                .acquire_owned()
                .await
                .expect("the gate is never closed");
            (index, score_one(&client, &routed, &insights).await)
        });
    }
    for (index, score) in tasks.join_all().await {
        let proposal = &mut proposals[index];
        (proposal.decision_score, proposal.decision_failure) = match score {
            Ok(score) => (Some(score), None),
            Err(failure) => (None, Some(failure)),
        };
    }
}

async fn score_one(
    client: &DecisionClient,
    routed: &Routed,
    insights: &[CitedInsight],
) -> Result<DecisionScore, UnansweredCall> {
    let ask = score_ask(routed, insights);
    let answered = client
        .ask(&ask.questions, &ask.state)
        .await
        .map_err(|failure| failure.unanswered())?;
    settle_score(ScoreSettle {
        provider: client.provider(),
        model: client.model().to_owned(),
        weight: routed.weight.value(),
        cost: cost_of(&answered),
        answers: answered.answers,
    })
    // The client checked every question was answered: a bug if one is missing.
    .map_err(|_| UnansweredCall::invalid_response())
}
