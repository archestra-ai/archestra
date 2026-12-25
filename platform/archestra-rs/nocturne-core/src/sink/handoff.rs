//! A handoff: friction no file edit fixes (a product bug that needs code and tests, a slow
//! review, a missing permission, a person's broken tool), written up for a coding agent or a
//! person to act on. It goes to the repository's team, or to one person alone, never a file: no
//! base, no fit, no ledger entry. One handoff is one problem for one owner: its issue key is its
//! home (the repository, or the person), the owner and the problem, so a reworded brief of the
//! same problem is the same issue, and two problems on the same evidence are two.

use super::*;

/// `resolve_target` for a handoff target: bind and weigh the cited evidence for the scope. The
/// brief is not known yet, so a dismissed handoff, which holds by its issue, waits for `submit`.
pub fn resolve_scope(
    target: &TargetRef,
    citations: &[PieceKey],
    ctx: &BatchContext,
    floor: TeamFloor,
) -> Result<ResolvedScope, Abstain> {
    resolve_scope_for(target, citations, None, ctx, floor).map(|scope| scope.resolved)
}

/// Whom a handoff is for. A person's handoff is keyed on the person, not on the repository its
/// evidence happens to bind to, which changes with what is cited: the same problem re-cited is
/// the same issue.
enum Home {
    Repo(CanonicalRepo),
    Person(OwnerId),
}

impl Home {
    fn key(&self) -> String {
        match self {
            Self::Repo(repo) => repo.as_str().to_owned(),
            Self::Person(owner) => Destination::PersonalScope {
                owner: owner.clone(),
            }
            .to_string(),
        }
    }

    /// Whether a dismissal was of a handoff of this home.
    fn holds(&self, d: &DismissedIntent) -> bool {
        match self {
            Self::Repo(repo) => d.canonical_repo.as_ref() == Some(repo),
            Self::Person(owner) => matches!(
                &d.destination,
                Some(Destination::PersonalScope { owner: o }) if o == owner
            ),
        }
    }
}

/// A resolved handoff scope with whom it is for.
struct HandoffScope {
    resolved: ResolvedScope,
    home: Home,
}

fn resolve_scope_for(
    target: &TargetRef,
    citations: &[PieceKey],
    insights: Option<&[InsightId]>,
    ctx: &BatchContext,
    floor: TeamFloor,
) -> Result<HandoffScope, Abstain> {
    ctx.weight.validate().map_err(|e| Abstain::InvalidContext {
        message: e.to_string(),
    })?;
    let pieces = live_pieces(citations, ctx)?;
    let evidence_repo = bound_repo(&pieces);
    let home = match target {
        TargetRef::RepoHandoff { repo } => {
            bind(repo, &evidence_repo)?;
            Home::Repo(repo.clone())
        }
        TargetRef::PersonalHandoff { owner } => {
            // A person's handoff only ever rests on that person's sessions.
            if pieces.iter().any(|(_, p)| &p.owner != owner) {
                return Err(Abstain::ForeignEvidence);
            }
            Home::Person(owner.clone())
        }
        TargetRef::RepoFile { .. }
        | TargetRef::RepoSkill { .. }
        | TargetRef::PersonalSettings { .. }
        | TargetRef::PersonalSkill { .. }
        | TargetRef::PersonalRule { .. } => return Err(Abstain::FileTarget),
    };
    let destination = match &home {
        Home::Repo(repo) => Destination::RepoScope { repo: repo.clone() },
        Home::Person(owner) => Destination::PersonalScope {
            owner: owner.clone(),
        },
    };
    let admits = |kind| kind == ChangeKind::Handoff;
    let weighed = weigh(&destination, &admits, &pieces, insights, ctx, floor)?;
    Ok(HandoffScope {
        resolved: ResolvedScope {
            target: target.clone(),
            destination,
            audience: weighed.audience,
            scope: weighed.scope,
            canonical_repo: weighed.canonical_repo,
            weight: weighed.weight,
            budget_tokens: weighed.budget,
            support: weighed.support,
            citations: weighed.citations,
        },
        home,
    })
}

/// Route one handoff draft. `resolved` is what the agent saw; the draft must still resolve to the
/// same scope, and no dismissed handoff may be of its issue.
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
                && draft.removals.is_empty()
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
        ("done_condition", &brief.done_condition),
    ] {
        if value.trim().is_empty() {
            return Err(Rejected::BlankHandoffField {
                field: field.to_owned(),
            });
        }
    }
    let HandoffScope {
        resolved: fresh,
        home,
    } = resolve_scope_for(
        &draft.target,
        &draft.citations,
        Some(&draft.insight_ids),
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
    let insight_ids = check_insights(draft, &fresh.scope, None, ctx, floor)?;
    match (brief.owner, &home) {
        (HandoffOwner::CodingAgent, Home::Person(_)) => {
            return Err(Rejected::CodingAgentNeedsRepo);
        }
        (HandoffOwner::CodingAgent | HandoffOwner::Human, Home::Repo(_) | Home::Person(_)) => {}
    }
    if brief.policy.is_some()
        && !matches!(
            (brief.owner, &home),
            (HandoffOwner::CodingAgent, Home::Repo(_))
        )
    {
        return Err(Rejected::PolicyNeedsTeam);
    }
    // Policy rules are tried by a replay, not by the checkout: the policy lives elsewhere.
    let rests_on_checkout = brief.owner == HandoffOwner::CodingAgent && brief.policy.is_none();
    verify_handoff_grounding(draft, rests_on_checkout, &fresh, ctx)?;
    let home_key = home.key();
    // A person's handoff made before handoffs had an issue key was fingerprinted on the
    // repository its evidence bound to; a dismissal of one still holds by that fingerprint.
    let repo_key = fresh
        .canonical_repo
        .as_ref()
        .map_or("", CanonicalRepo::as_str);

    let owner = owner_name(brief.owner);
    let fingerprint_of = |normalized: &str| {
        Fingerprint(sha256_hex(&preimage(&[
            &ctx.org.0,
            &fresh.scope.to_string(),
            match home {
                Home::Repo(_) => &home_key,
                Home::Person(_) => repo_key,
            },
            &fresh.destination.to_string(),
            &variant_name(&ChangeKind::Handoff),
            owner,
            normalized,
        ])))
    };
    let normalized_brief = normalized_brief(brief);
    let fingerprint = fingerprint_of(&normalized_brief);
    // A handoff dismissed before briefs had a done condition was fingerprinted without one.
    let legacy_fingerprint = fingerprint_of(&legacy_normalized_brief(brief));
    let issue_key = IntentKey(sha256_hex(&preimage(&[
        &home_key,
        &variant_name(&ChangeKind::Handoff),
        owner,
        &issue_text(&brief.problem),
    ])));
    let dismissed = ctx.dismissals.iter().any(|d| {
        d.kind == ChangeKind::Handoff
            && home.holds(d)
            && d.handoff.as_ref().is_some_and(|h| {
                h.issue_key.as_ref() == Some(&issue_key)
                    || h.fingerprint
                        .as_ref()
                        .is_some_and(|f| *f == fingerprint || *f == legacy_fingerprint)
            })
    });
    if dismissed {
        return Err(Rejected::HandoffDismissed);
    }
    Ok(Routed {
        change: ChangeKind::Handoff,
        fingerprint,
        intent_key: issue_key,
        destination: fresh.destination,
        audience: fresh.audience,
        canonical_repo: fresh.canonical_repo,
        skill: None,
        weight: fresh.weight,
        budget_tokens: Some(fresh.budget_tokens),
        support: fresh.support,
        base_hash: None,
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
    rests_on_checkout: bool,
    fresh: &ResolvedScope,
    ctx: &BatchContext,
) -> Result<(), Rejected> {
    if draft.grounding.is_empty() {
        return Err(Rejected::NoGrounding);
    }
    // A person's own handoff is about their tools, not the repository's.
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
    match rests_on_checkout && !in_repo {
        true => Err(Rejected::NoRepoGrounding),
        false => Ok(()),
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
    let mut parts = vec![
        norm(&brief.title),
        norm(&brief.problem),
        norm(&brief.recommended_action),
        norm(&brief.done_condition),
    ];
    parts.extend(brief.policy.iter().map(|p| norm(&p.rules)));
    let parts: Vec<&str> = parts.iter().map(String::as_str).collect();
    String::from_utf8_lossy(&preimage(&parts)).into_owned()
}

/// The brief as a handoff dismissed before briefs had a done condition was fingerprinted.
fn legacy_normalized_brief(brief: &HandoffBrief) -> String {
    let norm = |s: &str| s.split_whitespace().collect::<Vec<_>>().join(" ");
    String::from_utf8_lossy(&preimage(&[
        &norm(&brief.title),
        &norm(&brief.problem),
        &norm(&brief.recommended_action),
    ]))
    .into_owned()
}

/// The problem as its issue key reads it: lowercase, whitespace collapsed, without the
/// punctuation that ends a sentence, so "Login fails." and "login  fails" are one issue while
/// "C++" and "C#" stay two.
fn issue_text(problem: &str) -> String {
    let lower = problem.to_lowercase();
    let collapsed = lower.split_whitespace().collect::<Vec<_>>().join(" ");
    collapsed
        .trim_end_matches(|c: char| {
            c.is_whitespace()
                || matches!(
                    c,
                    '.' | '!' | '?' | ',' | ';' | ':' | '…' | '。' | '！' | '？'
                )
        })
        .to_owned()
}
