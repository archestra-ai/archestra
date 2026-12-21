//! What a scope's Curator is told of the proposals that landed, as the cloud's
//! `landedProposals`: here one that is applied and not undone is what a merged pull request is
//! there.

use nocturne_core::CanonicalRepo;
use nocturne_curator_agent::ipc::{Change, MergedProposal};
use serde_json::json;

use crate::store::types::LandedApply;

/// Enough to date the guidance a scope already got, few enough for its brief.
const LANDED_MAX: usize = 40;
const EXCERPT_CHARS: usize = 300;

/// The proposals of the scope that landed, the newest first: for a repository, its team
/// proposals; for the person, their own personal ones.
pub fn merged_proposals(
    landed: &[LandedApply],
    repo: Option<&CanonicalRepo>,
) -> Vec<MergedProposal> {
    landed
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

fn excerpt(text: &str) -> String {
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

#[cfg(test)]
mod tests {
    use super::*;

    const REPO: &str = "github.com/acme/demo";

    #[test]
    fn an_applied_proposal_lands_in_its_own_scope_only() {
        let repo = CanonicalRepo::try_from(REPO.to_owned()).unwrap();
        let landed = [LandedApply {
            proposal_id: "p".into(),
            change_kind: "rule".into(),
            scope: "personal".into(),
            repo: Some(REPO.into()),
            path: Some("~/.claude/CLAUDE.md".into()),
            rationale: "Agents  kept\nforgetting the VM.".into(),
            applied_at: "2026-12-20T09:00:00.000Z".into(),
        }];
        assert_eq!(
            merged_proposals(&landed, None),
            vec![MergedProposal {
                change: Change::Rule,
                path: Some("~/.claude/CLAUDE.md".into()),
                merged_at: "2026-12-20T09:00:00.000Z".into(),
                rationale_excerpt: "Agents kept forgetting the VM.".into(),
            }]
        );
        assert!(merged_proposals(&landed, Some(&repo)).is_empty());
    }
}
