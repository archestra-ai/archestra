//! A handoff: friction no file edit of this repository or setup fixes (a product bug that needs
//! code and tests, a slow review, a missing permission), written up for a coding agent or a
//! person to act on. It goes to a scope, never a file: no base, no fit, no ledger entry.

use super::*;

/// `resolve_target` for a handoff target: bind and weigh the cited evidence for the scope. Whom
/// the handoff is for is not known yet, so only dismissals of no particular recipient hold here.
pub fn resolve_scope(
    target: &TargetRef,
    citations: &[PieceKey],
    ctx: &BatchContext,
    floor: TeamFloor,
) -> Result<ResolvedScope, Abstain> {
    resolve_scope_for(target, citations, None, None, ctx, floor)
}

fn resolve_scope_for(
    target: &TargetRef,
    citations: &[PieceKey],
    insights: Option<&[InsightId]>,
    recipient: Option<HandoffOwner>,
    ctx: &BatchContext,
    floor: TeamFloor,
) -> Result<ResolvedScope, Abstain> {
    ctx.weight.validate().map_err(|e| Abstain::InvalidContext {
        message: e.to_string(),
    })?;
    let pieces = live_pieces(citations, ctx)?;
    let evidence_repo = bound_repo(&pieces);
    let destination = match target {
        TargetRef::RepoHandoff { repo } => {
            bind(repo, &evidence_repo)?;
            Destination::RepoScope { repo: repo.clone() }
        }
        TargetRef::PersonalHandoff { owner } => {
            // A person's handoff only ever rests on that person's sessions.
            if pieces.iter().any(|(_, p)| &p.owner != owner) {
                return Err(Abstain::ForeignEvidence);
            }
            Destination::PersonalScope {
                owner: owner.clone(),
            }
        }
        TargetRef::RepoFile { .. }
        | TargetRef::RepoSkill { .. }
        | TargetRef::PersonalSettings { .. }
        | TargetRef::PersonalSkill { .. }
        | TargetRef::PersonalRule { .. } => return Err(Abstain::FileTarget),
    };
    let admits = |kind| kind == ChangeKind::Handoff;
    let weighed = weigh(
        &destination,
        &admits,
        recipient,
        &pieces,
        insights,
        ctx,
        floor,
    )?;
    Ok(ResolvedScope {
        target: target.clone(),
        destination,
        audience: weighed.audience,
        scope: weighed.scope,
        canonical_repo: weighed.canonical_repo,
        weight: weighed.weight,
        budget_tokens: weighed.budget,
        support: weighed.support,
        citations: weighed.citations,
    })
}

/// Route one handoff draft. `resolved` is what the agent saw; the draft must still resolve to the
/// same scope, now with its recipient's dismissals too.
pub fn submit_handoff(
    draft: &ProposalDraft,
    resolved: &ResolvedScope,
    ctx: &BatchContext,
    floor: TeamFloor,
) -> Result<Routed, Rejected> {
    let brief = match (draft.change, &draft.handoff) {
        (ChangeKind::Handoff, Some(brief))
            if draft.edits.is_empty()
                && draft.additional_files.is_empty()
                && draft.references.is_empty() =>
        {
            brief
        }
        _ => return Err(Rejected::HandoffBriefMismatch),
    };
    for (field, value) in [
        ("title", &brief.title),
        ("problem", &brief.problem),
        ("recommended_action", &brief.recommended_action),
    ] {
        if value.trim().is_empty() {
            return Err(Rejected::BlankHandoffField {
                field: field.to_owned(),
            });
        }
    }
    let fresh = resolve_scope_for(
        &draft.target,
        &draft.citations,
        Some(&draft.insight_ids),
        Some(brief.owner),
        ctx,
        floor,
    )
    .map_err(|abstain| match abstain {
        Abstain::FileTarget => Rejected::ScopeTargetMismatch,
        abstain => Rejected::Abstained { abstain },
    })?;
    if fresh.destination != resolved.destination {
        return Err(Rejected::ResolutionMismatch);
    }
    let insight_ids = check_insights(draft, &fresh.scope, ctx, floor)?;
    match (brief.owner, &fresh.destination) {
        (HandoffOwner::CodingAgent, Destination::PersonalScope { .. }) => {
            return Err(Rejected::CodingAgentNeedsRepo);
        }
        (HandoffOwner::CodingAgent | HandoffOwner::Human, _) => {}
    }
    verify_handoff_grounding(draft, brief.owner, &fresh, ctx)?;

    let repo_key = fresh
        .canonical_repo
        .as_ref()
        .map_or("", CanonicalRepo::as_str);
    let destination = fresh.destination.to_string();
    let owner = owner_name(brief.owner);
    let normalized_brief = normalized_brief(brief);
    Ok(Routed {
        change: ChangeKind::Handoff,
        fingerprint: Fingerprint(sha256_hex(&preimage(&[
            &ctx.org.0,
            &fresh.scope.to_string(),
            repo_key,
            &destination,
            &variant_name(&ChangeKind::Handoff),
            owner,
            &normalized_brief,
        ]))),
        intent_key: IntentKey(sha256_hex(&preimage(&[
            &fresh.scope.to_string(),
            repo_key,
            &destination,
            &variant_name(&ChangeKind::Handoff),
            owner,
            &topic(draft),
        ]))),
        destination: fresh.destination,
        audience: fresh.audience,
        canonical_repo: fresh.canonical_repo,
        skill: None,
        weight: fresh.weight,
        budget_tokens: fresh.budget_tokens,
        support: fresh.support,
        fit: None,
        edits: Vec::new(),
        references: Vec::new(),
        additional_files: Vec::new(),
        handoff: Some(brief.clone()),
        grounding: draft.grounding.clone(),
        citations: fresh.citations,
        insight_ids,
        rationale: draft.rationale.clone(),
        normalized_delta: normalized_brief,
    })
}

/// Every grounding item is a fact of the checkout or of the cited sessions' evidence. A coding
/// agent works in the repository, so its handoff rests on at least one fact of the checkout; a
/// person's may rest on what the sessions showed alone (a slow review, a missing permission).
fn verify_handoff_grounding(
    draft: &ProposalDraft,
    owner: HandoffOwner,
    fresh: &ResolvedScope,
    ctx: &BatchContext,
) -> Result<(), Rejected> {
    if draft.grounding.is_empty() {
        return Err(Rejected::NoGrounding);
    }
    let checkout = match fresh.destination {
        Destination::RepoScope { .. } => ctx.checkout.as_ref(),
        Destination::Repo { .. }
        | Destination::Personal { .. }
        | Destination::PersonalScope { .. } => None,
    };
    let in_evidence = |value: &str| {
        fresh.citations.iter().any(|c| {
            ctx.citations
                .get(&c.piece_key)
                .is_some_and(|p| contains_token(&normalize_fact(&p.evidence), value))
        })
    };
    let mut in_repo = false;
    for (index, g) in draft.grounding.iter().enumerate() {
        let value = grounding_key(g);
        let unverified = || Rejected::UnverifiedGrounding {
            index,
            value: g.value.clone(),
        };
        if !meaningful_fact(&value) {
            return Err(unverified());
        }
        let repo_fact = checkout.is_some()
            && match g.kind {
                GroundingKind::Evidence => false,
                GroundingKind::Path => path_known(&value, &fresh.destination, ctx),
                GroundingKind::Skill => skill_known(&value, &fresh.destination, ctx),
                GroundingKind::Command | GroundingKind::Script
                    if command_resolves(g.kind, &value, checkout)? =>
                {
                    true
                }
                GroundingKind::Command
                | GroundingKind::Script
                | GroundingKind::Env
                | GroundingKind::Flag
                | GroundingKind::Table
                | GroundingKind::Route => {
                    ctx.documented.contains(&value)
                        || checkout.is_some_and(|c| c.facts.contains(&value))
                }
            };
        if !repo_fact && !in_evidence(&value) {
            return Err(unverified());
        }
        in_repo |= repo_fact;
    }
    match (owner, in_repo) {
        (HandoffOwner::CodingAgent, false) => Err(Rejected::NoRepoGrounding),
        (HandoffOwner::CodingAgent | HandoffOwner::Human, _) => Ok(()),
    }
}

fn owner_name(owner: HandoffOwner) -> &'static str {
    match owner {
        HandoffOwner::CodingAgent => "coding_agent",
        HandoffOwner::Human => "human",
    }
}

/// The brief with whitespace collapsed, so a re-proposal that differs only in spacing is the
/// same handoff.
fn normalized_brief(brief: &HandoffBrief) -> String {
    let norm = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ");
    String::from_utf8_lossy(&preimage(&[
        &norm(&brief.title),
        &norm(&brief.problem),
        &norm(&brief.recommended_action),
    ]))
    .into_owned()
}
