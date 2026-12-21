//! What the person's feedback tells a scope's Curator, as the cloud builds it from an
//! organization's labels and applies (`scopeFeedback`, `landedProposals`): the dismissals the
//! sink holds drafts back by, the rejected items the agent reads with their reasons, the
//! dismissed insights, and the proposals that landed. Here every label and apply is the one
//! person's, and an apply that is done and not undone is what a merged pull request is there.

use std::collections::BTreeSet;

use nocturne_core::CanonicalRepo;
use nocturne_core::corpus::PieceKey;
use nocturne_core::feedback::{FeedbackSource, LANDED_MAX, Label, REJECTED_MAX, excerpt};
use nocturne_core::sink::{DismissedIntent, Fingerprint, IntentKey, OwnerId, PromptHash};
use nocturne_curator_agent::ipc::{Change, MergedProposal};
use serde_json::{Value, json};

use crate::local::OWNER;
use crate::store::types::{BadLabel, LabelTarget, LandedApply};
use crate::store::{Store, StoreError};

/// Every `bad` label and every landed apply, read once for a run.
#[derive(Clone, Debug, Default)]
pub struct Feedback {
    pub labels: Vec<BadLabel>,
    pub landed: Vec<LandedApply>,
}

impl Feedback {
    pub fn load(store: &dyn Store) -> Result<Self, StoreError> {
        Ok(Self {
            labels: store.bad_labels()?,
            landed: store.landed()?,
        })
    }
}

pub use nocturne_core::pipeline::{Intent, same_intent};

/// One scope's feedback.
#[derive(Debug, Default)]
pub struct ScopeFeedback {
    /// What the sink holds a draft back by.
    pub dismissals: Vec<DismissedIntent>,
    /// The rejected items the agent reads, `{change, target, feedback}`, by source repository
    /// and then the newest first.
    pub rejected: Vec<Value>,
    /// The dismissed insights of the source repositories, by what they rest on.
    pub dismissed_insights: Vec<Intent>,
}

/// The scope's feedback: that of its repository, or for the person's own scope (`repo` none)
/// that of each of `sources`, the repositories (or none) its insights come from. As the
/// cloud's `scopeFeedback`, with one person.
pub fn scope_feedback(
    feedback: &Feedback,
    repo: Option<&CanonicalRepo>,
    sources: &BTreeSet<Option<String>>,
) -> ScopeFeedback {
    let owner = repo.is_none().then_some(OWNER);
    let on = |source: &Option<String>| -> Vec<&BadLabel> {
        feedback
            .labels
            .iter()
            .filter(|l| &l.canonical_repo == source)
            .collect()
    };
    let mut out = ScopeFeedback::default();
    for source in sources {
        let found = on(source);
        dismissals_on(&found, source.as_deref(), owner, false, &mut out);
        // A personal handoff's comment is about one person's own work: no curator reads it.
        out.rejected.extend(
            found
                .iter()
                .filter(|l| !is_personal_handoff(l))
                .take(REJECTED_MAX)
                .map(|l| {
                    json!({
                        "change": l.change_kind,
                        "target": l.target.clone().or_else(|| l.insight_what.clone()),
                        "feedback": l.feedback,
                    })
                }),
        );
    }
    if repo.is_none() && sources.len() > 1 && !sources.contains(&None) {
        let mut none = ScopeFeedback::default();
        dismissals_on(&on(&None), None, owner, false, &mut none);
        out.dismissals.extend(none.dismissals);
    }
    // A handoff of the person's own dismissed on any repository holds for every scope that can
    // hand off to them: its issue is theirs, not the repository's.
    let handoff_repos: BTreeSet<&Option<String>> = feedback
        .labels
        .iter()
        .filter(|l| is_personal_handoff(l))
        .map(|l| &l.canonical_repo)
        .collect();
    for source in handoff_repos {
        if sources.contains(source) {
            continue;
        }
        let mut more = ScopeFeedback::default();
        dismissals_on(&on(source), source.as_deref(), None, true, &mut more);
        out.dismissals.extend(more.dismissals);
    }
    out
}

/// The proposals of the scope that landed, the newest first: for a repository, its team
/// proposals; for the person, their own personal ones.
pub fn merged_proposals(feedback: &Feedback, repo: Option<&CanonicalRepo>) -> Vec<MergedProposal> {
    feedback
        .landed
        .iter()
        .filter(|a| match repo {
            Some(repo) => a.scope == "team" && a.repo.as_deref() == Some(repo.as_str()),
            None => a.scope == "personal",
        })
        .filter_map(|a| {
            let change: Change = serde_json::from_value(json!(a.change_kind)).ok()?;
            Some(MergedProposal {
                change,
                path: a.path.clone(),
                merged_at: a.applied_at.clone(),
                rationale_excerpt: excerpt(&a.rationale),
            })
        })
        .take(LANDED_MAX)
        .collect()
}

fn dismissals_on(
    found: &[&BadLabel],
    source: Option<&str>,
    owner: Option<&str>,
    handoffs_only: bool,
    out: &mut ScopeFeedback,
) {
    let found: Vec<_> = found
        .iter()
        .filter(|l| !l.pieces.is_empty())
        .copied()
        .collect();
    let source = FeedbackSource {
        repo: source.and_then(|s| CanonicalRepo::try_from(s.to_owned()).ok()),
        owner: owner.map(|o| OwnerId(o.to_owned())),
        handoffs_only: handoffs_only.then(|| BTreeSet::from([OwnerId(OWNER.into())])),
        labels: found
            .iter()
            .map(|item| Label {
                insight: item.target_type == LabelTarget::Insight,
                change: item
                    .change_kind
                    .as_ref()
                    .and_then(|k| serde_json::from_value(json!(k)).ok()),
                target: item.target.clone(),
                additional: item.additional_targets.clone(),
                owners: item
                    .pieces
                    .iter()
                    .map(|p| OwnerId(p.user_id.clone()))
                    .collect(),
                issue_key: item.intent_key.clone().map(IntentKey),
                fingerprint: item.fingerprint.clone().map(Fingerprint),
            })
            .collect(),
    };
    let plan = source.plan();
    out.dismissed_insights
        .extend(plan.insights.into_iter().map(|row| {
            let item = found[row];
            Intent {
                pieces: item.pieces.iter().map(|p| p.piece_key.clone()).collect(),
                prompts: intent_prompts(item),
            }
        }));
    out.dismissals
        .extend(plan.dismissals.into_iter().map(|hold| {
            let item = found[hold.row];
            DismissedIntent {
                canonical_repo: source.repo.clone(),
                kind: hold.kind,
                destination: hold.destination,
                handoff: hold.handoff,
                pieces: item
                    .pieces
                    .iter()
                    .map(|p| PieceKey(p.piece_key.clone()))
                    .collect(),
                prompts: intent_prompts(item).map(|p| p.into_iter().map(PromptHash).collect()),
            }
        }));
}

/// The prompts behind a label's pieces: none unless every piece knows its own.
fn intent_prompts(item: &BadLabel) -> Option<BTreeSet<String>> {
    if item.pieces.is_empty() {
        return None;
    }
    item.pieces.iter().try_fold(BTreeSet::new(), |mut all, p| {
        let own = p.intent_prompts.as_ref().filter(|o| !o.is_empty())?;
        all.extend(own.iter().cloned());
        Some(all)
    })
}

fn is_personal_handoff(item: &BadLabel) -> bool {
    item.change_kind.as_deref() == Some("handoff") && item.scope.as_deref() == Some("personal")
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::types::LabeledPiece;
    use nocturne_core::sink::{ChangeKind, Destination, RepoPath};

    const REPO: &str = "github.com/acme/demo";

    fn piece(key: &str, prompts: Option<&[&str]>) -> LabeledPiece {
        LabeledPiece {
            user_id: OWNER.into(),
            piece_key: key.into(),
            intent_prompts: prompts.map(|p| p.iter().map(|h| format!("{OWNER}:{h}")).collect()),
        }
    }

    fn proposal(kind: &str, target: &str, scope: &str, feedback: &str) -> BadLabel {
        BadLabel {
            target_type: LabelTarget::Proposal,
            target_id: format!("{kind}-{target}"),
            feedback: feedback.into(),
            canonical_repo: Some(REPO.into()),
            pieces: vec![piece("s1", Some(&["a"])), piece("s2", Some(&["b"]))],
            labeled_at: "2026-12-20T10:00:00.000Z".into(),
            change_kind: Some(kind.into()),
            target: Some(target.into()),
            scope: Some(scope.into()),
            intent_key: Some("issue".into()),
            fingerprint: Some("fp".into()),
            additional_targets: Vec::new(),
            insight_what: None,
        }
    }

    fn repo() -> CanonicalRepo {
        CanonicalRepo::try_from(REPO.to_owned()).unwrap()
    }

    #[test]
    fn a_rejected_proposal_reaches_its_repository_with_the_reason() {
        let feedback = Feedback {
            labels: vec![proposal(
                "rule",
                "AGENTS.md",
                "team",
                "says what the linter says",
            )],
            landed: Vec::new(),
        };
        let sources = BTreeSet::from([Some(REPO.to_owned())]);
        let got = scope_feedback(&feedback, Some(&repo()), &sources);
        assert_eq!(
            got.rejected,
            vec![
                json!({"change": "rule", "target": "AGENTS.md", "feedback": "says what the linter says"})
            ]
        );
        let other = BTreeSet::from([Some("github.com/acme/other".to_owned())]);
        assert!(scope_feedback(&feedback, None, &other).rejected.is_empty());
    }

    #[test]
    fn a_dismissed_rule_holds_back_its_file_and_its_evidence() {
        let feedback = Feedback {
            labels: vec![proposal("rule", "AGENTS.md", "team", "")],
            landed: Vec::new(),
        };
        let sources = BTreeSet::from([Some(REPO.to_owned())]);
        let got = scope_feedback(&feedback, Some(&repo()), &sources);
        let [d] = got.dismissals.as_slice() else {
            panic!("{:?}", got.dismissals);
        };
        assert_eq!(d.kind, ChangeKind::Rule);
        assert_eq!(
            d.destination,
            Some(Destination::Repo {
                repo: repo(),
                path: RepoPath::parse("AGENTS.md").unwrap()
            })
        );
        assert_eq!(
            d.prompts,
            Some(BTreeSet::from([
                PromptHash(format!("{OWNER}:a")),
                PromptHash(format!("{OWNER}:b"))
            ]))
        );
        assert!(d.handoff.is_none());
    }

    #[test]
    fn a_dismissed_insight_matches_an_insight_on_mostly_the_same_prompts() {
        let dismissed = Intent {
            pieces: BTreeSet::from(["s1".to_owned()]),
            prompts: Some(BTreeSet::from(["me:a".to_owned(), "me:b".to_owned()])),
        };
        let same = Intent {
            pieces: BTreeSet::from(["s9".to_owned()]),
            prompts: Some(BTreeSet::from(["me:a".to_owned(), "me:b".to_owned()])),
        };
        let other = Intent {
            pieces: BTreeSet::from(["s1".to_owned()]),
            prompts: Some(BTreeSet::from(["me:c".to_owned()])),
        };
        assert!(same_intent(&dismissed, &same));
        assert!(!same_intent(&dismissed, &other));
    }

    #[test]
    fn an_applied_proposal_lands_in_its_own_scope_only() {
        let feedback = Feedback {
            labels: Vec::new(),
            landed: vec![LandedApply {
                proposal_id: "p".into(),
                change_kind: "rule".into(),
                scope: "personal".into(),
                repo: Some(REPO.into()),
                path: Some("~/.claude/CLAUDE.md".into()),
                rationale: "Agents  kept\nforgetting the VM.".into(),
                applied_at: "2026-12-20T09:00:00.000Z".into(),
            }],
        };
        assert_eq!(
            merged_proposals(&feedback, None),
            vec![MergedProposal {
                change: Change::Rule,
                path: Some("~/.claude/CLAUDE.md".into()),
                merged_at: "2026-12-20T09:00:00.000Z".into(),
                rationale_excerpt: "Agents kept forgetting the VM.".into(),
            }]
        );
        assert!(merged_proposals(&feedback, Some(&repo())).is_empty());
    }
}
