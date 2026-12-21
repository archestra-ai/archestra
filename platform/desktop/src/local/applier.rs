//! Apply and undo of a proposal of the local app, with the same code as
//! `archestra nocturne apply` and the tray's apply of a proposal of a
//! deployment: [`crate::nocturne::change`] works out the files, and the
//! Nocturne history (`~/.archestra/nocturne/history`) keeps each apply as a
//! commit, which an undo reverts.
//!
//! A repository's proposal is written to the person's checkout of it, as
//! changes they have not committed: they review, commit or drop them as
//! their own. A file they changed and did not commit is written all the
//! same: the history keeps their text first ("Your edits"), so an undo takes
//! out only what the proposal wrote, and stops when they changed the same
//! lines since. The checkout must be in the home folder, where the history
//! keeps its copies.

use std::path::{Path, PathBuf};

use local_server::{Applier, ProposalDetail};
use serde::Deserialize;

use crate::nocturne::change::{Edit, OtherFile, Proposal, Reference};

/// The applier of the home folder `home`.
pub struct HomeApplier {
    pub home: PathBuf,
}

impl Applier for HomeApplier {
    fn apply(&self, proposal: &ProposalDetail, checkout: Option<&Path>) -> Result<(), String> {
        let (proposal, others) = of_local(proposal, checkout.is_some())?;
        let writes = match checkout {
            None => crate::nocturne::change::plan(&self.home, &proposal),
            Some(checkout) => {
                if !checkout.starts_with(&self.home) {
                    return Err(format!(
                        "{} is outside your home folder, so a change there could not be undone. Make it by hand.",
                        checkout.display()
                    ));
                }
                crate::nocturne::change::plan_repo(checkout, &proposal, &others)
            }
        };
        writes
            .and_then(|writes| crate::nocturne::write_with_history(&self.home, &proposal, &writes))
            .map(drop)
            .map_err(|error| error.to_string())
    }

    fn undo(&self, proposal: &ProposalDetail) -> Result<(), String> {
        let repo = proposal.proposal.scope != "personal";
        crate::nocturne::undo_with_history(&self.home, &of_local(proposal, repo)?.0)
    }
}

/// What the change reads of a proposal's body (`NocturneProposalBodySchema`).
#[derive(Deserialize)]
struct Body {
    rationale: String,
    edits: Vec<Edit>,
    #[serde(default)]
    new_skill: Option<NewSkill>,
    /// A repository's setup change edits these files of it at once.
    #[serde(default)]
    additional_files: Vec<OtherFile>,
    #[serde(default)]
    admission: Option<nocturne_core::protect::Admission>,
}

#[derive(Deserialize)]
struct NewSkill {
    #[serde(default)]
    references: Vec<Reference>,
}

/// A local proposal as the change takes one: as a deployment gives it to
/// this computer (`toDeviceProposal` in the backend), with the other files a
/// repository's setup change edits. Its "page" is the local app's, which the
/// history's commit names. `in_checkout` says whether it goes to a checkout:
/// a repository's proposal does, a personal one does not.
fn of_local(
    detail: &ProposalDetail,
    in_checkout: bool,
) -> Result<(Proposal, Vec<OtherFile>), String> {
    let proposal = &detail.proposal;
    match (proposal.scope == "personal", in_checkout) {
        (true, true) => {
            return Err("A personal proposal goes to your home folder, not a checkout.".to_owned());
        }
        (false, false) => {
            return Err("A repository's proposal goes to your checkout of it.".to_owned());
        }
        _ => {}
    }
    let body = Body::deserialize(&proposal.body)
        .map_err(|error| format!("The proposal cannot be read: {error}"))?;
    let count = |n: i64| u32::try_from(n).unwrap_or(0);
    let others = body.additional_files;
    let converted = Proposal {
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
        repo: proposal.repo.clone().filter(|_| in_checkout),
        people_count: None,
        admission: body.admission,
    };
    Ok((converted, others))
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
        applier.apply(&proposal, None).unwrap();
        let written = std::fs::read_to_string(&file).unwrap();
        assert!(
            written.contains("- Set strict mode before a rerun."),
            "{written}"
        );
        applier.undo(&proposal).unwrap();
        assert_eq!(std::fs::read_to_string(&file).unwrap(), "# Notes\n");
    }

    #[test]
    fn a_repository_proposal_needs_a_checkout() {
        let home = tempfile::tempdir().unwrap();
        let applier = HomeApplier {
            home: home.path().to_path_buf(),
        };
        let error = applier.apply(&detail("team", body()), None).unwrap_err();
        assert!(error.contains("checkout"), "{error}");
        assert!(!home.path().join(".claude").exists());
    }

    /// A home with a checkout of a repository at `code/demo`, its AGENTS.md as given.
    fn checkout(agents: &str) -> (tempfile::TempDir, PathBuf, HomeApplier) {
        let home = tempfile::tempdir().unwrap();
        let checkout = home.path().join("code/demo");
        std::fs::create_dir_all(&checkout).unwrap();
        std::fs::write(checkout.join("AGENTS.md"), agents).unwrap();
        let applier = HomeApplier {
            home: home.path().to_path_buf(),
        };
        (home, checkout, applier)
    }

    fn repo_detail(kind: &str, target: &str, body: serde_json::Value) -> ProposalDetail {
        let mut proposal = detail("team", body);
        proposal.proposal.change_kind = kind.to_owned();
        proposal.proposal.target = target.to_owned();
        proposal.proposal.repo = Some("github.com/acme/demo".to_owned());
        proposal
    }

    #[test]
    fn a_repository_change_is_written_to_the_checkout_and_undone() {
        let (_home, checkout, applier) = checkout("# Agents\n- Run the tests.\n");
        let proposal = repo_detail(
            "rule",
            "AGENTS.md",
            serde_json::json!({
                "rationale": "Reruns went without strict mode.",
                "edits": [{"old": "- Run the tests.", "new": "- Run the tests with --strict."}]
            }),
        );
        applier.apply(&proposal, Some(&checkout)).unwrap();
        let agents = checkout.join("AGENTS.md");
        assert_eq!(
            std::fs::read_to_string(&agents).unwrap(),
            "# Agents\n- Run the tests with --strict.\n"
        );
        applier.undo(&proposal).unwrap();
        assert_eq!(
            std::fs::read_to_string(&agents).unwrap(),
            "# Agents\n- Run the tests.\n"
        );
    }

    #[test]
    fn an_edit_whose_text_is_not_in_the_checkout_writes_nothing() {
        let (_home, checkout, applier) = checkout("# Agents\n- Run every test.\n");
        let proposal = repo_detail(
            "rule",
            "AGENTS.md",
            serde_json::json!({
                "rationale": "Reruns went without strict mode.",
                "edits": [{"old": "- Run the tests.", "new": "- Run the tests with --strict."}]
            }),
        );
        let error = applier.apply(&proposal, Some(&checkout)).unwrap_err();
        assert!(error.contains("not as the run read it"), "{error}");
        assert_eq!(
            std::fs::read_to_string(checkout.join("AGENTS.md")).unwrap(),
            "# Agents\n- Run every test.\n"
        );
    }

    #[test]
    fn a_new_skill_and_another_file_are_added_and_taken_out_with_the_persons_edits_kept() {
        let (_home, checkout, applier) = checkout("# Agents\n\nRead the docs.\n\nRun the tests.\n");
        let proposal = repo_detail(
            "new_skill",
            ".agents/skills/strict/SKILL.md",
            serde_json::json!({
                "rationale": "Reruns went without strict mode.",
                "edits": [{"old": "", "new": "# Strict reruns\n"}],
                "additional_files": [{"path": "AGENTS.md", "edits": [{"old": "", "new": "- See the strict skill.\n"}]}]
            }),
        );
        applier.apply(&proposal, Some(&checkout)).unwrap();
        let skill = checkout.join(".agents/skills/strict/SKILL.md");
        assert_eq!(
            std::fs::read_to_string(&skill).unwrap(),
            "# Strict reruns\n"
        );
        let agents = checkout.join("AGENTS.md");
        assert!(
            std::fs::read_to_string(&agents)
                .unwrap()
                .contains("- See the strict skill.")
        );
        // The person edits another line of the file before the undo.
        let edited = std::fs::read_to_string(&agents)
            .unwrap()
            .replace("# Agents", "# Agents of demo");
        std::fs::write(&agents, edited).unwrap();
        applier.undo(&proposal).unwrap();
        assert!(!skill.exists(), "the new skill is taken out");
        assert_eq!(
            std::fs::read_to_string(&agents).unwrap(),
            "# Agents of demo\n\nRead the docs.\n\nRun the tests.\n"
        );
    }

    #[test]
    fn a_path_out_of_the_checkout_or_a_checkout_out_of_home_is_refused() {
        let (_home, checkout, applier) = checkout("# Agents\n");
        let escape = repo_detail("rule", "../outside.md", body());
        let error = applier.apply(&escape, Some(&checkout)).unwrap_err();
        assert!(error.contains("not a path in the repository"), "{error}");
        let elsewhere = tempfile::tempdir().unwrap();
        let proposal = repo_detail("rule", "AGENTS.md", body());
        let error = applier
            .apply(&proposal, Some(elsewhere.path()))
            .unwrap_err();
        assert!(error.contains("outside your home folder"), "{error}");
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
        let (converted, _) = of_local(&proposal, false).unwrap();
        assert_eq!(converted.references.len(), 1);
        assert_eq!(converted.references[0].file, "tags.md");
    }
}
