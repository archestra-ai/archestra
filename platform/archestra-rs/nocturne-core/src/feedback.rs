//! Scope feedback is read under different storage and privacy boundaries.
//! Hosts retain the original rows and their provenance. This projection
//! decides which dismissals apply, including unbound evidence, multi-file
//! setups and personal handoffs from other repositories.
use crate::CanonicalRepo;
use crate::sink::{
    ChangeKind, Destination, DismissedHandoff, Fingerprint, IntentKey, OwnerId, PersonalPath,
    RepoPath,
};
use serde::{Deserialize, Serialize};
use std::collections::BTreeSet;

pub const LANDED_MAX: usize = 40;
pub const REJECTED_MAX: usize = 20;
const EXCERPT_CHARS: usize = 300;

/// Match ECMAScript whitespace and count code points in a rationale.
pub fn excerpt(text: &str) -> String {
    let flat = text
        .split(|c: char| c == '\u{feff}' || (c.is_whitespace() && c != '\u{85}'))
        .filter(|s| !s.is_empty())
        .collect::<Vec<_>>()
        .join(" ");
    if flat.chars().count() <= EXCERPT_CHARS {
        return flat;
    }
    flat.chars().take(EXCERPT_CHARS - 1).chain(['…']).collect()
}

#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct FeedbackSource {
    pub repo: Option<CanonicalRepo>,
    pub owner: Option<OwnerId>,
    /// When a source sits outside this scope, only handoffs belonging to a
    /// person the scope can reach matter. Never include their comments.
    pub handoffs_only: Option<BTreeSet<OwnerId>>,
    pub labels: Vec<Label>,
}

#[derive(Debug, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Label {
    pub insight: bool,
    pub change: Option<ChangeKind>,
    pub target: Option<String>,
    pub additional: Vec<String>,
    pub owners: BTreeSet<OwnerId>,
    pub issue_key: Option<IntentKey>,
    pub fingerprint: Option<Fingerprint>,
}

#[derive(Debug, Serialize, Default)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct FeedbackPlan {
    pub insights: Vec<usize>,
    pub dismissals: Vec<Hold>,
}
#[derive(Debug, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Hold {
    pub row: usize,
    pub kind: ChangeKind,
    pub destination: Option<Destination>,
    pub handoff: Option<DismissedHandoff>,
}

impl Label {
    fn only_owner(&self) -> Option<OwnerId> {
        (self.owners.len() == 1)
            .then(|| self.owners.first().cloned())
            .flatten()
    }
    fn handoff(&self) -> bool {
        !self.insight && self.change == Some(ChangeKind::Handoff)
    }
    fn destination(
        &self,
        target: Option<&str>,
        repo: Option<&CanonicalRepo>,
    ) -> Option<Destination> {
        let path = target?;
        if self.insight {
            return None;
        }
        if self.handoff() {
            return if path == "personal" {
                Some(Destination::PersonalScope {
                    owner: self.only_owner()?,
                })
            } else {
                Some(Destination::RepoScope {
                    repo: repo?.clone(),
                })
            };
        }
        if path.starts_with("~/") {
            return Some(Destination::Personal {
                owner: self.only_owner()?,
                path: PersonalPath::parse(path).filter(|p| p.as_str() == path)?,
            });
        }
        Some(Destination::Repo {
            repo: repo?.clone(),
            path: RepoPath::parse(path).filter(|p| p.as_str() == path)?,
        })
    }
}

impl FeedbackSource {
    pub fn plan(&self) -> FeedbackPlan {
        use ChangeKind::*;
        let mut plan = FeedbackPlan::default();
        for (row, label) in self.labels.iter().enumerate() {
            if let Some(people) = &self.handoffs_only
                && !(label.handoff()
                    && label.target.as_deref() == Some("personal")
                    && label.only_owner().is_some_and(|o| people.contains(&o)))
            {
                continue;
            }
            if label.insight {
                plan.insights.push(row);
            }
            if self.repo.is_none()
                && self
                    .owner
                    .as_ref()
                    .is_some_and(|o| !label.owners.contains(o))
            {
                continue;
            }
            let kinds = match label.change.as_ref() {
                Some(k) => std::slice::from_ref(k),
                None => &[Rule, SkillEdit, NewSkill, Setup, Handoff][..],
            };
            // Keep the original target order for old server checkpoints.
            let mut destinations = Vec::new();
            for path in std::iter::once(label.target.as_deref())
                .chain(label.additional.iter().map(|s| Some(s.as_str())))
            {
                let destination = label.destination(path, self.repo.as_ref());
                if !destinations.contains(&destination) {
                    destinations.push(destination);
                }
            }
            for kind in kinds {
                for destination in &destinations {
                    plan.dismissals.push(Hold {
                        row,
                        kind: *kind,
                        destination: destination.clone(),
                        handoff: label.handoff().then(|| DismissedHandoff {
                            issue_key: label.issue_key.clone(),
                            fingerprint: label.fingerprint.clone(),
                        }),
                    });
                }
            }
        }
        plan
    }
}
