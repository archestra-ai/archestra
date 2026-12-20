//! The post-Curator review score of each routed proposal, as the backend's `stages/score.ts`
//! gives it: one decision call per proposal on what it changes, where, the insights it rests on
//! and the rationale. A proposal whose call fails stays unscored and is listed by its weight: no
//! proposal is dropped.

use std::collections::BTreeMap;
use std::sync::Arc;

use dreamer_core::evidence::InsightEvidence;
use dreamer_core::fit::Edit;
use dreamer_core::partition::InsightId;
use dreamer_core::sink::{HandoffOwner, Routed};
use tokio::sync::Semaphore;
use tokio::task::JoinSet;

use crate::decision::DecisionClient;
use crate::dreamer_decisions::{
    DecisionScore, SCORE_CONCURRENCY, SCORE_MAX_FIELD_CHARS, SCORE_QUESTIONS, SCORE_SPEC_VERSION,
    ScoreFlags, ScoreState, UnansweredCall, actionable_quality, head_chars, review_score,
};
use crate::host::Proposal;
use crate::pipeline::kind_name;
use crate::triage::cost_of;
use crate::writer::{change_name, target_of};

/// The scope's insights a proposal may cite, by id.
pub type ScopeInsights<'a> = BTreeMap<&'a InsightId, &'a InsightEvidence>;

/// Scores each of `proposals` in place, `SCORE_CONCURRENCY` at a time; one whose call fails
/// keeps no score, only why.
pub async fn score_proposals(
    client: &Arc<DecisionClient>,
    proposals: &mut [Proposal],
    insights: &ScopeInsights<'_>,
) {
    let gate = Arc::new(Semaphore::new(SCORE_CONCURRENCY));
    let mut tasks = JoinSet::new();
    for (index, proposal) in proposals.iter().enumerate() {
        let state = score_state(&proposal.routed, insights);
        let weight = proposal.routed.weight.value();
        let (gate, client) = (Arc::clone(&gate), Arc::clone(client));
        tasks.spawn(async move {
            let _permit = gate
                .acquire_owned()
                .await
                .expect("the gate is never closed");
            (index, score_one(&client, &state, weight).await)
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
    state: &ScoreState,
    weight: f64,
) -> Result<DecisionScore, UnansweredCall> {
    let answered = client
        .ask(SCORE_QUESTIONS, state)
        .await
        .map_err(|failure| UnansweredCall::from(&failure))?;
    let answers = &answered.answers;
    // The client checked every question was answered: a bug if one is missing.
    let missing = UnansweredCall::invalid_response;
    let distribution = answers
        .score("actionable_quality")
        .ok_or_else(missing)?
        .to_vec();
    let flag = |name| answers.noul(name).ok_or_else(missing);
    let flags = ScoreFlags {
        generic_platitude: flag("generic_platitude")?,
        umbrella_or_bundled: flag("umbrella_or_bundled")?,
        short_lived_or_trivial: flag("short_lived_or_trivial")?,
        rewrites_unrelated_user_text: flag("rewrites_unrelated_user_text")?,
    };
    let quality = actionable_quality(&distribution);
    Ok(DecisionScore {
        provider: client.provider(),
        model: client.model().to_owned(),
        spec_version: SCORE_SPEC_VERSION.to_owned(),
        review_score: review_score(weight, quality, &flags),
        actionable_quality: quality,
        distribution,
        flags,
        cost: cost_of(&answered),
    })
}

/// The state a proposal is scored on, each long field cut to its head.
fn score_state(routed: &Routed, insights: &ScopeInsights<'_>) -> ScoreState {
    let cut = |text: String| head_chars(&text, SCORE_MAX_FIELD_CHARS).to_owned();
    ScoreState {
        change_kind: change_name(routed.change).to_owned(),
        target: target_of(&routed.destination),
        change: cut(change_text(routed)),
        evidence: cut(evidence_text(routed, insights)),
        rationale: cut(routed.rationale.clone()),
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
    let files = std::iter::once((target_of(&routed.destination), &routed.edits)).chain(
        routed
            .additional_files
            .iter()
            .map(|f| (target_of(&f.destination), &f.edits)),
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
fn evidence_text(routed: &Routed, insights: &ScopeInsights<'_>) -> String {
    let seen = format!(
        "Seen in {} of {} sessions.",
        routed.support.supporting, routed.support.eligible
    );
    let cited = routed.insight_ids.iter().filter_map(|id| {
        let i = insights.get(id)?;
        Some(format!(
            "{}: {}\n{}",
            kind_name(i.kind),
            i.what,
            i.description
        ))
    });
    std::iter::once(seen)
        .chain(cited)
        .collect::<Vec<_>>()
        .join("\n\n")
}
