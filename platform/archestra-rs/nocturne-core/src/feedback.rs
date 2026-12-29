//! What people said `bad` to, as a scope's Curator reads it: the dismissals its sink holds drafts
//! back by, the rejected items its agent reads with their reasons, and the dismissed insights.
//! The host loads every such label once; where each holds is decided here.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use crate::corpus::PieceKey;
use crate::plan::{WindowInsight, piece_id};
use crate::sink::{
    ChangeKind, Destination, DismissedHandoff, DismissedIntent, Fingerprint, IntentKey, OwnerId,
    PersonalPath, PromptHash, RepoPath, same_intent,
};
use crate::{Audience, CanonicalRepo};

/// The newest rejected items a source repository gives an agent.
const REJECTED_LIMIT: usize = 20;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum LabelTarget {
    Insight,
    Proposal,
}

impl LabelTarget {
    pub fn as_str(self) -> &'static str {
        match self {
            Self::Insight => "insight",
            Self::Proposal => "proposal",
        }
    }
}

/// A `bad` label, with what the item it is on says now.
#[derive(Clone, Debug, PartialEq, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct Label {
    pub target_type: LabelTarget,
    pub target_id: String,
    pub feedback: String,
    /// The repository the item was of when labeled; none for none or several.
    pub canonical_repo: Option<CanonicalRepo>,
    /// What the item cited when labeled.
    pub pieces: Vec<LabeledPiece>,
    /// The proposal's; none for an insight or a proposal since gone, as the fields below.
    pub change_kind: Option<ChangeKind>,
    /// Its path, or for a handoff its repository or `personal`.
    pub target: Option<String>,
    pub scope: Option<Audience>,
    /// The other files of a multi-file setup.
    pub additional_targets: Vec<String>,
    pub intent_key: Option<IntentKey>,
    pub fingerprint: Option<Fingerprint>,
    pub insight_what: Option<String>,
    /// The records the item rests on now: an agent that read its text quotes them, so taking one
    /// back reaches it.
    pub record_ids: Vec<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct LabeledPiece {
    pub user_id: String,
    pub piece_key: String,
    /// The hashes of the prompts behind the item's entries of the piece; none when unknown.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    #[cfg_attr(feature = "ts", ts(optional = nullable))]
    pub intent_prompts: Option<Vec<String>>,
}

/// A rejected item a scope's agent reads, and what it rests on.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Rejected {
    pub wire: RejectedItem,
    pub from: RejectedFrom,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct RejectedItem {
    pub change: Option<ChangeKind>,
    /// The proposal's target, or the insight's text; none once the item is gone.
    pub target: Option<String>,
    pub feedback: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "camelCase")]
pub struct RejectedFrom {
    pub repo: Option<CanonicalRepo>,
    pub target_type: LabelTarget,
    pub target_id: String,
    pub record_ids: Vec<String>,
}

/// One scope's feedback.
#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS), ts(rename = "ScopeFeedback"))]
pub struct Feedback {
    pub dismissals: Vec<DismissedIntent>,
    pub rejected: Vec<Rejected>,
    pub dismissed_insight_keys: Vec<String>,
}

/// The feedback of a scope: that of its repository, or of the repositories (or none) of a
/// person's entries. A person's draft citing several repositories has none, so a personal scope
/// over several holds back what was dismissed on none too. A person's own handoff dismissed on any
/// repository holds for every scope that can hand off to that person: its issue is the person's,
/// not the repository's.
pub fn scope_feedback(
    labels: &[Label],
    repo: Option<&CanonicalRepo>,
    owner: Option<&str>,
    insights: &[&WindowInsight<'_>],
) -> Feedback {
    let mut sources: Vec<Option<&CanonicalRepo>> = Vec::new();
    let entry_repos = insights.iter().flat_map(|i| match &i.repo {
        Some(repo) => vec![Some(repo)],
        None => i
            .entries
            .iter()
            .map(|e| e.entry.canonical_repo.as_ref())
            .collect(),
    });
    let all: Vec<_> = match repo {
        Some(repo) => vec![Some(repo)],
        None => entry_repos.collect(),
    };
    for source in all {
        if !sources.contains(&source) {
            sources.push(source);
        }
    }

    let on = |source| {
        labels
            .iter()
            .filter(move |l| l.canonical_repo.as_ref() == source)
    };
    // Of the dismissals on no repository, a person's own scope takes only theirs.
    let theirs = |l: &&Label| {
        l.canonical_repo.is_some() || owner.is_none_or(|o| l.pieces.iter().any(|p| p.user_id == o))
    };
    let mut out = Feedback::default();
    for source in &sources {
        for label in on(*source).filter(|l| l.is_insight() && !l.pieces.is_empty()) {
            if !out.dismissed_insight_keys.contains(&label.target_id) {
                out.dismissed_insight_keys.push(label.target_id.clone());
            }
        }
        out.dismissals
            .extend(on(*source).filter(theirs).flat_map(Label::dismissals));
        // A personal handoff's comment is about one person's own work: no curator reads it.
        out.rejected.extend(
            on(*source)
                .filter(|l| !l.is_personal_handoff())
                .take(REJECTED_LIMIT)
                .map(Label::rejected),
        );
    }
    if repo.is_none() && sources.len() > 1 && !sources.contains(&None) {
        out.dismissals
            .extend(on(None).filter(theirs).flat_map(Label::dismissals));
    }
    // A repository scope hands off to the one person its citations come from.
    let people: BTreeSet<&str> = match owner {
        Some(owner) => BTreeSet::from([owner]),
        None => insights
            .iter()
            .flat_map(|i| i.owners.iter().copied())
            .collect(),
    };
    out.dismissals.extend(
        labels
            .iter()
            .filter(|l| !sources.contains(&l.canonical_repo.as_ref()))
            .filter(|l| l.is_personal_handoff() && l.target.as_deref() == Some("personal"))
            .filter(|l| l.only_owner().is_some_and(|o| people.contains(o)))
            .flat_map(Label::dismissals),
    );
    out
}

/// What still stands of a restored scope's `held` feedback: a rejected item, dismissal or
/// dismissed insight whose label was taken back or changed goes. Feedback given since is not added.
pub fn standing(labels: &[Label], held: Feedback) -> Feedback {
    let Feedback {
        mut dismissals,
        mut rejected,
        mut dismissed_insight_keys,
    } = held;
    rejected.retain(|item| {
        let from = &item.from;
        labels.iter().any(|l| {
            l.canonical_repo == from.repo
                && l.target_type == from.target_type
                && l.target_id == from.target_id
                && !l.is_personal_handoff()
                && l.feedback == item.wire.feedback
                && from.record_ids.iter().all(|id| l.record_ids.contains(id))
        })
    });
    // A dismissal is derived from its label alone: it stands while a label still derives it.
    let sources: BTreeSet<_> = dismissals
        .iter()
        .map(|d| d.canonical_repo.clone())
        .collect();
    let now: Vec<DismissedIntent> = labels.iter().flat_map(Label::dismissals).collect();
    dismissals.retain(|d| now.contains(d));
    dismissed_insight_keys.retain(|id| {
        labels.iter().any(|l| {
            l.is_insight()
                && l.target_id == *id
                && !l.pieces.is_empty()
                && sources.contains(&l.canonical_repo)
        })
    });
    Feedback {
        dismissals,
        rejected,
        dismissed_insight_keys,
    }
}

impl Label {
    fn is_insight(&self) -> bool {
        self.target_type == LabelTarget::Insight
    }

    fn is_personal_handoff(&self) -> bool {
        self.change_kind == Some(ChangeKind::Handoff) && self.scope == Some(Audience::Personal)
    }

    fn piece_ids(&self) -> BTreeSet<PieceKey> {
        self.pieces
            .iter()
            .map(|p| piece_id(&p.user_id, &p.piece_key))
            .collect()
    }

    /// The prompts behind the item: none unless every piece knows its own, so a side is never
    /// compared on part of its evidence.
    fn prompts(&self) -> Option<BTreeSet<PromptHash>> {
        let mut all = BTreeSet::new();
        for piece in &self.pieces {
            let own = piece
                .intent_prompts
                .as_ref()
                .filter(|own| !own.is_empty())?;
            all.extend(own.iter().map(|hash| PromptHash::of(&piece.user_id, hash)));
        }
        (!all.is_empty()).then_some(all)
    }

    /// The one person the item cites.
    fn only_owner(&self) -> Option<&str> {
        let first = self.pieces.first()?.user_id.as_str();
        self.pieces
            .iter()
            .all(|p| p.user_id == first)
            .then_some(first)
    }

    /// Whether this is a dismissed insight that means the same as `insight` (D25): they rest
    /// mostly on the same prompts when both know theirs, else on the same pieces.
    pub(crate) fn dismisses(&self, insight: &WindowInsight<'_>) -> bool {
        self.is_insight()
            && self.canonical_repo == insight.repo
            && match (self.prompts(), insight.all_prompts()) {
                (Some(dismissed), Some(own)) => same_intent(&own, &dismissed),
                _ => same_intent(&insight.pieces, &self.piece_ids()),
            }
    }

    fn rejected(&self) -> Rejected {
        Rejected {
            wire: RejectedItem {
                change: self.change_kind,
                target: self.target.clone().or_else(|| self.insight_what.clone()),
                feedback: self.feedback.clone(),
            },
            from: RejectedFrom {
                repo: self.canonical_repo.clone(),
                target_type: self.target_type,
                target_id: self.target_id.clone(),
                record_ids: self.record_ids.clone(),
            },
        }
    }

    /// What the sink holds back by this label; nothing by one that cites no piece.
    fn dismissals(&self) -> Vec<DismissedIntent> {
        if self.pieces.is_empty() {
            return Vec::new();
        }
        // A dismissed insight stands for every kind of change, for anyone.
        let kinds = match self.change_kind {
            Some(kind) => vec![kind],
            None => ChangeKind::ALL.to_vec(),
        };
        // A multi-file setup was dismissed on each of its files.
        let destinations: BTreeSet<Option<Destination>> = std::iter::once(self.target.as_ref())
            .chain(self.additional_targets.iter().map(Some))
            .map(|target| self.destination(target?))
            .collect();
        // A dismissed handoff holds for its issue alone, not for a sibling handoff of another
        // problem on the same sessions.
        let handoff =
            (!self.is_insight() && self.change_kind == Some(ChangeKind::Handoff)).then(|| {
                DismissedHandoff {
                    issue_key: self.intent_key.clone(),
                    fingerprint: self.fingerprint.clone(),
                }
            });
        let (pieces, prompts) = (self.piece_ids(), self.prompts());
        kinds
            .iter()
            .flat_map(|kind| destinations.iter().map(move |to| (kind, to)))
            .map(|(kind, destination)| DismissedIntent {
                canonical_repo: self.canonical_repo.clone(),
                kind: *kind,
                destination: destination.clone(),
                pieces: pieces.clone(),
                prompts: prompts.clone(),
                handoff: handoff.clone(),
            })
            .collect()
    }

    /// Where a dismissed proposal went, as the sink names a destination (D48: a draft there citing
    /// mostly its pieces stays dismissed); none for an insight, or a target the sink would not
    /// take as a path: such a dismissal holds by its evidence alone.
    fn destination(&self, path: &str) -> Option<Destination> {
        if self.is_insight() {
            return None;
        }
        let owner = || self.only_owner().map(|o| OwnerId(o.to_owned()));
        let repo = || self.canonical_repo.clone();
        if self.change_kind == Some(ChangeKind::Handoff) {
            // A handoff went to a scope: the person's own, or the repository's team.
            return match path {
                "personal" => Some(Destination::PersonalScope { owner: owner()? }),
                _ => Some(Destination::RepoScope { repo: repo()? }),
            };
        }
        if path.starts_with("~/") {
            let path = PersonalPath::parse(path).filter(|p| p.as_str() == path)?;
            return Some(Destination::Personal {
                owner: owner()?,
                path,
            });
        }
        let path = RepoPath::parse(path).filter(|p| p.as_str() == path)?;
        Some(Destination::Repo {
            repo: repo()?,
            path,
        })
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::plan::tests::{APP, entry, facts, insight, repo};

    const API: &str = "github.com/acme/api";

    fn label(on: Option<&str>, user: &str, piece: &str) -> Label {
        Label {
            target_type: LabelTarget::Proposal,
            target_id: format!("{user}-{piece}"),
            feedback: "not this".into(),
            canonical_repo: on.map(repo),
            pieces: vec![LabeledPiece {
                user_id: user.into(),
                piece_key: piece.into(),
                intent_prompts: None,
            }],
            change_kind: Some(ChangeKind::Rule),
            target: Some("AGENTS.md".into()),
            scope: Some(Audience::Team),
            additional_targets: Vec::new(),
            intent_key: None,
            fingerprint: None,
            insight_what: None,
            record_ids: vec!["r1".into()],
        }
    }

    fn handoff(user: &str, issue: &str) -> Label {
        Label {
            change_kind: Some(ChangeKind::Handoff),
            target: Some("personal".into()),
            scope: Some(Audience::Personal),
            intent_key: Some(IntentKey(issue.into())),
            ..label(Some(APP), user, issue)
        }
    }

    /// The feedback of alice's scope, or of `on`'s, over one insight with an entry in each of
    /// `repos`.
    fn fed(labels: &[Label], on: Option<&str>, repos: &[&str]) -> Feedback {
        let entries: Vec<_> = (repos.iter().enumerate())
            .map(|(k, r)| entry(&format!("e{k}"), "alice", "2026-12-10", Some(r)))
            .collect();
        let ids: Vec<&str> = entries.iter().map(|e| e.entry.id.as_str()).collect();
        let run = facts(entries.clone(), vec![insight("i1", &ids)]);
        let windowed = run.window_insights("2026-09-01".try_into().unwrap());
        let owner = on.is_none().then_some("alice");
        let on = on.map(repo);
        scope_feedback(
            labels,
            on.as_ref(),
            owner,
            &windowed.iter().collect::<Vec<_>>(),
        )
    }

    fn sources(fed: &Feedback) -> BTreeSet<(Option<&str>, PieceKey)> {
        fed.dismissals
            .iter()
            .flat_map(|d| {
                let repo = d.canonical_repo.as_ref().map(CanonicalRepo::as_str);
                d.pieces.iter().map(move |p| (repo, p.clone()))
            })
            .collect()
    }

    #[test]
    fn a_personal_scope_over_several_repositories_holds_back_theirs_and_its_own_on_none() {
        let labels = [
            label(None, "alice", "s1"),
            label(None, "bob", "s3"),
            label(Some(APP), "alice", "s2"),
        ];
        let expected = BTreeSet::from([
            (None, piece_id("alice", "s1")),
            (Some(APP), piece_id("alice", "s2")),
        ]);
        assert_eq!(sources(&fed(&labels, None, &[APP, API])), expected);
        // One repository's scope holds back only what was dismissed on it.
        assert!(fed(&labels[..2], None, &[APP]).dismissals.is_empty());
    }

    #[test]
    fn a_persons_own_dismissed_handoff_holds_for_them_in_every_scope_and_is_read_by_none() {
        let labels = [handoff("alice", "alice-issue"), handoff("bob", "bob-issue")];
        for on in [None, Some(API)] {
            let fed = fed(&labels, on, &[API]);
            let [d] = fed.dismissals.as_slice() else {
                panic!("{fed:?}");
            };
            let owner = OwnerId("alice".into());
            assert_eq!(d.destination, Some(Destination::PersonalScope { owner }));
            let issue = d.handoff.as_ref().and_then(|h| h.issue_key.clone());
            assert_eq!(issue, Some(IntentKey("alice-issue".into())));
        }
        assert!(fed(&labels, Some(APP), &[APP]).rejected.is_empty());
    }

    #[test]
    fn a_dismissed_insight_stands_for_every_kind_of_change() {
        let dismissed = Label {
            target_type: LabelTarget::Insight,
            change_kind: None,
            target: None,
            scope: None,
            insight_what: Some("The login expires".into()),
            ..label(Some(APP), "alice", "s1")
        };
        let fed = fed(std::slice::from_ref(&dismissed), Some(APP), &[APP]);
        assert_eq!(fed.dismissals.len(), ChangeKind::ALL.len());
        assert!(fed.dismissals.iter().all(|d| d.destination.is_none()));
        assert_eq!(fed.dismissed_insight_keys, [dismissed.target_id]);
        assert_eq!(
            fed.rejected[0].wire.target.as_deref(),
            Some("The login expires")
        );
    }

    #[test]
    fn a_restored_scope_loses_only_the_feedback_whose_label_changed() {
        let mut labels = vec![
            label(Some(APP), "alice", "s1"),
            label(Some(APP), "bob", "b1"),
        ];
        let held = fed(&labels, Some(APP), &[APP]);
        assert_eq!(standing(&labels, held.clone()), held);
        // A record under one was taken back; the other label is gone.
        labels[0].record_ids.clear();
        labels.pop();
        let left = standing(&labels, held);
        assert!(left.rejected.is_empty());
        assert_eq!(
            sources(&left),
            BTreeSet::from([(Some(APP), piece_id("alice", "s1"))])
        );
    }
}
