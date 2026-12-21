//! Apply and undo of a personal proposal of the local app, with the same
//! code as `archestra nocturne apply` and the tray's apply of a proposal of
//! a deployment: [`crate::nocturne::change`] works out the files, and the
//! Nocturne history (`~/.archestra/nocturne/history`) keeps each apply as a
//! commit, which an undo reverts.

use std::path::PathBuf;

use local_server::{Applier, ProposalDetail};
use serde::Deserialize;

use crate::nocturne::change::{Edit, Proposal, Reference};

/// The applier of the home folder `home`.
pub struct HomeApplier {
    pub home: PathBuf,
}

impl Applier for HomeApplier {
    fn apply(&self, proposal: &ProposalDetail) -> Result<(), String> {
        let proposal = of_local(proposal)?;
        crate::nocturne::change::plan(&self.home, &proposal)
            .and_then(|writes| crate::nocturne::write_with_history(&self.home, &proposal, &writes))
            .map(drop)
            .map_err(|error| error.to_string())
    }

    fn undo(&self, proposal: &ProposalDetail) -> Result<(), String> {
        crate::nocturne::undo_with_history(&self.home, &of_local(proposal)?)
    }
}

/// What the change reads of a proposal's body (`NocturneProposalBodySchema`).
#[derive(Deserialize)]
struct Body {
    rationale: String,
    edits: Vec<Edit>,
    #[serde(default)]
    new_skill: Option<NewSkill>,
}

#[derive(Deserialize)]
struct NewSkill {
    #[serde(default)]
    references: Vec<Reference>,
}

/// A local proposal as the change takes one: as a deployment gives it to
/// this computer (`toDeviceProposal` in the backend). Its "page" is the
/// local app's, which the history's commit names.
fn of_local(detail: &ProposalDetail) -> Result<Proposal, String> {
    let proposal = &detail.proposal;
    if proposal.scope != "personal" {
        return Err("Only a personal proposal is applied here.".to_owned());
    }
    let body = Body::deserialize(&proposal.body)
        .map_err(|error| format!("The proposal cannot be read: {error}"))?;
    let count = |n: i64| u32::try_from(n).unwrap_or(0);
    Ok(Proposal {
        id: proposal.id.clone(),
        change_kind: proposal.change_kind.clone(),
        target: proposal.target.clone(),
        why: body.rationale,
        edits: body.edits,
        references: body
            .new_skill
            .map(|skill| skill.references)
            .unwrap_or_default(),
        support_pieces: count(proposal.support_pieces),
        corpus_pieces: count(proposal.corpus_pieces),
        url: format!("/nocturne/proposals/{}", proposal.id),
        apply: None,
        repo: None,
        people_count: None,
    })
}

#[cfg(test)]
mod tests {
    use super::*;

    fn detail(scope: &str, body: serde_json::Value) -> ProposalDetail {
        serde_json::from_value(serde_json::json!({
            "id": "00000000-0000-4000-8000-000000000006",
            "runId": "00000000-0000-4000-8000-000000000001",
            "changeKind": "rule",
            "scope": scope,
            "repo": null,
            "target": "~/.claude/CLAUDE.md",
            "body": body,
            "supportPieces": 2,
            "corpusPieces": 2,
            "peopleCount": 1,
            "fromViewer": true,
            "label": null,
            "sink": "archestra_cli",
            "apply": null,
            "insights": [],
            "people": [],
            "repos": []
        }))
        .expect("a proposal detail")
    }

    fn body() -> serde_json::Value {
        serde_json::json!({
            "rationale": "Reruns went without strict mode.",
            "edits": [{"old": "", "new": "- Set strict mode before a rerun.\n"}],
            "new_skill": null
        })
    }

    #[test]
    fn apply_writes_the_file_and_undo_puts_it_back() {
        let home = tempfile::tempdir().unwrap();
        let file = home.path().join(".claude/CLAUDE.md");
        std::fs::create_dir_all(file.parent().unwrap()).unwrap();
        std::fs::write(&file, "# Notes\n").unwrap();
        let applier = HomeApplier {
            home: home.path().to_path_buf(),
        };
        let proposal = detail("personal", body());
        applier.apply(&proposal).unwrap();
        let written = std::fs::read_to_string(&file).unwrap();
        assert!(
            written.contains("- Set strict mode before a rerun."),
            "{written}"
        );
        applier.undo(&proposal).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "# Notes\n");
    }

    #[test]
    fn a_repository_proposal_is_not_applied() {
        let home = tempfile::tempdir().unwrap();
        let applier = HomeApplier {
            home: home.path().to_path_buf(),
        };
        let error = applier.apply(&detail("repo", body())).unwrap_err();
        assert!(error.contains("personal"), "{error}");
        assert!(!home.path().join(".claude").exists());
    }

    #[test]
    fn a_new_skill_brings_its_references() {
        let mut proposal = detail(
            "personal",
            serde_json::json!({
                "rationale": "Release notes were written by hand.",
                "edits": [{"old": "", "new": "# Release notes\n"}],
                "new_skill": {"name": "release-notes", "references": [{"file": "tags.md", "text": "# Tags\n"}]}
            }),
        );
        proposal.proposal.change_kind = "new_skill".to_owned();
        proposal.proposal.target = "~/.claude/skills/release-notes/SKILL.md".to_owned();
        let converted = of_local(&proposal).unwrap();
        assert_eq!(converted.references.len(), 1);
        assert_eq!(converted.references[0].file, "tags.md");
    }
}
