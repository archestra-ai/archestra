//! What the person's feedback tells a scope's Curator, as the cloud builds it from an
//! organization's labels and applies (`scopeFeedback`, `landedProposals`): the dismissals the
//! sink holds drafts back by, the rejected items the agent reads with their reasons, the
//! dismissed insights, and the proposals that landed. Here every label and apply is the one
//! person's, and an apply that is done and not undone is what a merged pull request is there.

use std::collections::{BTreeMap, BTreeSet};

use nocturne_core::CanonicalRepo;
use nocturne_core::corpus::PieceKey;
use nocturne_core::sink::{
    ChangeKind, Destination, DismissedHandoff, DismissedIntent, Fingerprint, IntentKey, OwnerId,
    PersonalPath, PromptHash, RepoPath,
};
use nocturne_curator_agent::ipc::{Change, MergedProposal};
use serde_json::{Value, json};

use crate::local::OWNER;
use crate::store::types::{BadLabel, LabelTarget, LandedApply};
use crate::store::{Store, StoreError};

/// The newest rejected items a source repository gives, as the cloud keeps them.
const REJECTED_EDITS_LIMIT: usize = 20;
/// Enough to date the guidance a scope already got, few enough for its brief.
const LANDED_MAX: usize = 40;
const EXCERPT_CHARS: usize = 300;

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

/// What an item rests on, as `sameIntent` compares it: its pieces, and the prompts behind its
/// entries when every piece knows its own.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Intent {
    pub pieces: BTreeSet<String>,
    pub prompts: Option<BTreeSet<String>>,
}

impl Intent {
    /// An item's intent from its pieces and the prompts known of each.
    pub fn of<'a>(
        pieces: impl IntoIterator<Item = &'a str>,
        prompts: &BTreeMap<&str, Option<&BTreeSet<String>>>,
    ) -> Self {
        let pieces: BTreeSet<String> = pieces.into_iter().map(str::to_owned).collect();
        let known: Option<BTreeSet<String>> = match pieces.is_empty() {
            true => None,
            false => pieces
                .iter()
                .map(|p| prompts.get(p.as_str()).copied().flatten())
                .try_fold(BTreeSet::new(), |mut all, own| {
                    let own = own.filter(|o| !o.is_empty())?;
                    all.extend(own.iter().cloned());
                    Some(all)
                }),
        };
        Self {
            pieces,
            prompts: known,
        }
    }
}

/// D25: two items mean the same when they rest mostly on the same prompts (a Jaccard index of
/// at least one half) when both know theirs, else on the same pieces.
pub fn same_intent(a: &Intent, b: &Intent) -> bool {
    match (&a.prompts, &b.prompts) {
        (Some(x), Some(y)) => mostly_shared(x, y),
        _ => mostly_shared(&a.pieces, &b.pieces),
    }
}

fn mostly_shared(a: &BTreeSet<String>, b: &BTreeSet<String>) -> bool {
    let shared = a.intersection(b).count();
    let union = a.len() + b.len() - shared;
    union > 0 && 2 * shared >= union
}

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
        dismissals_on(&found, source.as_deref(), owner, &mut out);
        // A personal handoff's comment is about one person's own work: no curator reads it.
        out.rejected.extend(
            found
                .iter()
                .filter(|l| !is_personal_handoff(l))
                .take(REJECTED_EDITS_LIMIT)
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
        dismissals_on(&on(&None), None, owner, &mut none);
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
        let theirs: Vec<&BadLabel> = on(source)
            .into_iter()
            .filter(|l| is_personal_handoff_of(l, OWNER))
            .collect();
        let mut more = ScopeFeedback::default();
        dismissals_on(&theirs, source.as_deref(), None, &mut more);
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

pub(crate) fn excerpt(text: &str) -> String {
    let flat: Vec<char> = text
        .split_whitespace()
        .collect::<Vec<_>>()
        .join(" ")
        .chars()
        .collect();
    match flat.len() <= EXCERPT_CHARS {
        true => flat.into_iter().collect(),
        false => {
            let mut cut: String = flat[..EXCERPT_CHARS - 1].iter().collect();
            cut.push('…');
            cut
        }
    }
}

/// The sink's dismissals of one source's (or no repository's) labels, and its dismissed
/// insights. `owner`, for a person's own scope: of the dismissals on none, only theirs stand.
fn dismissals_on(
    found: &[&BadLabel],
    source: Option<&str>,
    owner: Option<&str>,
    out: &mut ScopeFeedback,
) {
    let repo = source.and_then(|s| CanonicalRepo::try_from(s.to_owned()).ok());
    for item in found.iter().filter(|l| !l.pieces.is_empty()) {
        let pieces: BTreeSet<String> = item.pieces.iter().map(|p| p.piece_key.clone()).collect();
        let prompts = intent_prompts(item);
        if item.target_type == LabelTarget::Insight {
            out.dismissed_insights.push(Intent {
                pieces: pieces.clone(),
                prompts: prompts.clone(),
            });
        }
        if source.is_none()
            && let Some(owner) = owner
            && !item.pieces.iter().any(|p| p.user_id == owner)
        {
            continue;
        }
        // A dismissed insight stands for every kind of change, for anyone.
        let kinds: Vec<ChangeKind> = match item.change_kind.as_deref().and_then(change_kind) {
            Some(kind) => vec![kind],
            None => vec![
                ChangeKind::Rule,
                ChangeKind::SkillEdit,
                ChangeKind::NewSkill,
                ChangeKind::Setup,
                ChangeKind::Handoff,
            ],
        };
        // A multi-file setup was dismissed on each of its files.
        let destinations: BTreeSet<Option<Destination>> = std::iter::once(item.target.clone())
            .chain(item.additional_targets.iter().cloned().map(Some))
            .map(|target| destination(item, target.as_deref(), repo.as_ref()))
            .collect();
        // A dismissed handoff holds for its issue alone, not for a sibling handoff of another
        // problem on the same sessions.
        let handoff = (item.target_type == LabelTarget::Proposal
            && item.change_kind.as_deref() == Some("handoff"))
        .then(|| DismissedHandoff {
            issue_key: item.intent_key.clone().map(IntentKey),
            fingerprint: item.fingerprint.clone().map(Fingerprint),
        });
        for kind in &kinds {
            for d in &destinations {
                out.dismissals.push(DismissedIntent {
                    canonical_repo: repo.clone(),
                    kind: *kind,
                    destination: d.clone(),
                    pieces: pieces.iter().cloned().map(PieceKey).collect(),
                    prompts: prompts
                        .as_ref()
                        .map(|p| p.iter().cloned().map(PromptHash).collect()),
                    handoff: handoff.clone(),
                });
            }
        }
    }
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

fn change_kind(name: &str) -> Option<ChangeKind> {
    serde_json::from_value(json!(name)).ok()
}

fn owners(item: &BadLabel) -> BTreeSet<&str> {
    item.pieces.iter().map(|p| p.user_id.as_str()).collect()
}

fn is_personal_handoff(item: &BadLabel) -> bool {
    item.change_kind.as_deref() == Some("handoff") && item.scope.as_deref() == Some("personal")
}

fn is_personal_handoff_of(item: &BadLabel, person: &str) -> bool {
    let owners = owners(item);
    item.target_type == LabelTarget::Proposal
        && item.change_kind.as_deref() == Some("handoff")
        && item.target.as_deref() == Some("personal")
        && owners.len() == 1
        && owners.contains(person)
}

/// Where a dismissed proposal went, as the sink names a destination; none for an insight, or
/// a target the sink would not take as a path: such a dismissal holds by its evidence alone.
fn destination(
    item: &BadLabel,
    target: Option<&str>,
    repo: Option<&CanonicalRepo>,
) -> Option<Destination> {
    let path = target?;
    if item.target_type != LabelTarget::Proposal {
        return None;
    }
    let owners = owners(item);
    let only = match owners.len() {
        1 => owners.iter().next().map(|o| OwnerId((*o).to_owned())),
        _ => None,
    };
    if item.change_kind.as_deref() == Some("handoff") {
        // A handoff went to a scope: the person's own, or the repository's team.
        return match path {
            "personal" => only.map(|owner| Destination::PersonalScope { owner }),
            _ => repo.map(|r| Destination::RepoScope { repo: r.clone() }),
        };
    }
    if path.starts_with("~/") {
        let parsed = PersonalPath::parse(path).filter(|p| p.as_str() == path)?;
        return only.map(|owner| Destination::Personal {
            owner,
            path: parsed,
        });
    }
    let parsed = RepoPath::parse(path).filter(|p| p.as_str() == path)?;
    repo.map(|r| Destination::Repo {
        repo: r.clone(),
        path: parsed,
    })
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::store::types::LabeledPiece;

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
