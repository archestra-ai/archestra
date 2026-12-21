//! A personal proposal written to the person's own files, or a repository's
//! to their checkout of it, worked out from the proposal and the files as
//! they are: which files get which text. No network here, and nothing is
//! written until every file is known.

use std::fs;
use std::io::{self, Write as _};
use std::path::{Path, PathBuf};

use nocturne_core::fit::{self, FitRejection};
use nocturne_core::protect::{
    Admission, Admitted, AdmittedBase, ApplyRefusal, Readmit, apply_admitted,
};
use serde::Deserialize;

/// A proposal as `GET /api/nocturne-device/proposals` gives it, or a team one
/// as `GET /api/nocturne-device/proposals/team` does.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Proposal {
    pub id: String,
    /// `rule`, `skill_edit` or `new_skill`.
    pub change_kind: String,
    /// A path in the home folder, such as `~/.claude/CLAUDE.md`; of a team
    /// proposal, one in `repo`.
    pub target: String,
    pub why: String,
    pub edits: Vec<Edit>,
    /// A new skill's files in `references/` beside its SKILL.md.
    #[serde(default)]
    pub references: Vec<Reference>,
    pub support_pieces: u32,
    pub corpus_pieces: u32,
    /// The proposal's page.
    pub url: String,
    pub apply: Option<Apply>,
    /// The repo a team proposal changes, as `host/owner/repo`.
    #[serde(default)]
    pub repo: Option<String>,
    /// How many people a team proposal comes from.
    #[serde(default)]
    pub people_count: Option<u32>,
    /// What the change was admitted against, which the file must still hold; an Archestra
    /// older than protected blocks sends none.
    #[serde(default)]
    pub admission: Option<Admission>,
}

impl Proposal {
    /// Its Apply button on the page was clicked, and it waits for this
    /// computer to apply it.
    pub fn waits(&self) -> bool {
        self.apply
            .as_ref()
            .is_some_and(|apply| apply.state == "running")
    }

    /// The pull request of a team proposal, once it is open.
    pub fn pull_request(&self) -> Option<&str> {
        self.apply.as_ref()?.url.as_deref()
    }

    /// Its Undo button on the page was clicked, and it waits for this
    /// computer to undo it.
    pub fn undo_waits(&self) -> bool {
        self.apply
            .as_ref()
            .is_some_and(|apply| apply.state == "undoing")
    }
}

/// One edit: `old` replaced with `new`; an empty `old` adds `new` at the end.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub(crate) struct Edit {
    pub old: String,
    pub new: String,
}

#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub(crate) struct Reference {
    pub file: String,
    pub text: String,
}

/// The last apply of the proposal.
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Apply {
    pub state: String,
    pub error: Option<String>,
    /// The pull request of a team proposal.
    #[serde(default)]
    pub url: Option<String>,
    /// When it last changed: a new click on Apply changes it.
    #[serde(default)]
    pub updated_at: String,
}

/// A file to write, with its whole new text.
#[derive(Debug, Clone, PartialEq, Eq)]
pub(crate) struct Write {
    pub path: PathBuf,
    pub text: String,
    /// Made where nothing is: a file or symlink there since the plan stops the write, never
    /// truncated or followed.
    pub new_file: bool,
}

#[derive(Debug, thiserror::Error, PartialEq, Eq)]
pub(crate) enum ChangeError {
    #[error("{0} is not a path in your home folder.")]
    NotPersonal(String),
    #[error("{0} is not a file name for references/.")]
    BadReference(String),
    #[error("{0} already exists, so the new skill is not written over it.")]
    Exists(String),
    #[error("{0} does not exist, so there is nothing to change.")]
    Missing(String),
    #[error("edits {first} and {second} of the change to {target} change the same lines")]
    Overlapping {
        target: String,
        first: usize,
        second: usize,
    },
    #[error("archestra could not read {path}: {reason}")]
    Read { path: String, reason: String },
    #[error("{0} is not a path in the repository.")]
    #[cfg_attr(not(unix), allow(dead_code))] // used by the local app's applier, unix only
    NotInRepo(String),
    #[error(
        "{target} in your checkout is not as the run read it: the text edit {edit} replaces is there {count} times, not once. Make the change by hand, or update the checkout and run again."
    )]
    Anchor {
        target: String,
        edit: usize,
        count: usize,
    },
    #[error("{0} changed while the change was being written, so it is left as it is.")]
    ChangedMeanwhile(String),
    #[error("the change to {target} does not fit the file as it is now: {rejection}")]
    Rejected {
        target: String,
        rejection: FitRejection,
    },
    #[error(
        "{target} is not as it was when this change was proposed, so it is left as it is: {reason}"
    )]
    Readmit { target: String, reason: Readmit },
}

/// Another file of the same repository a setup change edits at once.
#[cfg_attr(not(unix), allow(dead_code))] // used by the local app's applier, unix only
#[derive(Debug, Clone, PartialEq, Eq, Deserialize)]
pub(crate) struct OtherFile {
    pub path: String,
    pub edits: Vec<Edit>,
    /// What this file's edits were admitted against, as the target's own.
    #[serde(default)]
    pub admission: Option<Admission>,
}

/// The files the proposal writes in `home`, with their new text.
pub(crate) fn plan(home: &Path, proposal: &Proposal) -> Result<Vec<Write>, ChangeError> {
    let path = home_path(home, &proposal.target)?;
    plan_at(&path, proposal, false)
}

/// The files a repository's proposal writes in `checkout`, the person's working copy of it,
/// with their new text: its target, then `others`. Unlike a personal change, an edit
/// whose text is not exactly once in the file stops it, as the checkout may differ from what
/// the run read: added at the end of a script or a doc, it would not be what was meant.
#[cfg_attr(not(unix), allow(dead_code))] // used by the local app's applier, unix only
pub(crate) fn plan_repo(
    checkout: &Path,
    proposal: &Proposal,
    others: &[OtherFile],
) -> Result<Vec<Write>, ChangeError> {
    let path = repo_path(checkout, &proposal.target)?;
    let mut writes = plan_at(&path, proposal, true)?;
    for other in others {
        let path = repo_path(checkout, &other.path)?;
        let base = match read(&path, &other.path)? {
            Some(text) => text,
            None if other.edits.iter().all(|edit| edit.old.is_empty()) => String::new(),
            None => return Err(ChangeError::Missing(other.path.clone())),
        };
        anchors_once(&other.path, &base, &other.edits)?;
        writes.push(Write {
            text: apply_edits(&other.path, &base, &other.edits, other.admission.as_ref())?,
            new_file: false,
            path,
        });
    }
    Ok(writes)
}

/// The file's text; none when it is not there.
fn read(path: &Path, shown: &str) -> Result<Option<String>, ChangeError> {
    match fs::read_to_string(path) {
        Ok(text) => Ok(Some(text)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(ChangeError::Read {
            path: shown.to_owned(),
            reason: error.to_string(),
        }),
    }
}

/// The proposal's writes with its target at `path`; `strict` stops on an edit whose text is
/// not exactly once in the file.
fn plan_at(path: &Path, proposal: &Proposal, strict: bool) -> Result<Vec<Write>, ChangeError> {
    let current = read(path, &proposal.target)?;
    let new_skill = proposal.change_kind == "new_skill";
    // A file that is not there was read as empty: what the admission checks see is what is.
    let base = match current {
        Some(_) if new_skill => return Err(ChangeError::Exists(proposal.target.clone())),
        Some(text) => text,
        // A rule file a person does not have starts empty. A skill does not:
        // a few changed lines of one are no skill.
        // A file admitted as there and gone since is not made again from nothing. Nor is one
        // admitted unread: only a rule file a person lacks may start empty, so a settings file
        // or skill that vanished is not rebuilt from the lines appended to it.
        None if match proposal.admission.as_ref().map(|a| &a.base) {
            Some(AdmittedBase::Existing { .. }) => true,
            Some(AdmittedBase::Unread) => proposal.change_kind != "rule",
            Some(AdmittedBase::New { .. }) | None => false,
        } =>
        {
            return Err(ChangeError::Readmit {
                target: proposal.target.clone(),
                reason: Readmit::BaseMissing,
            });
        }
        None if new_skill
            || proposal.change_kind == "rule"
            || proposal.edits.iter().all(|edit| edit.old.is_empty()) =>
        {
            String::new()
        }
        None => return Err(ChangeError::Missing(proposal.target.clone())),
    };
    if strict {
        anchors_once(&proposal.target, &base, &proposal.edits)?;
    }
    let text = apply_edits(
        &proposal.target,
        &base,
        &proposal.edits,
        proposal.admission.as_ref(),
    )?;
    let mut writes = vec![Write {
        path: path.to_path_buf(),
        text,
        new_file: new_skill,
    }];
    if new_skill {
        let folder = path.parent().unwrap_or(path).join("references");
        for reference in &proposal.references {
            let name = reference.file.trim();
            if name.is_empty()
                || name.contains(['/', '\\', '\0'])
                || name == "."
                || name == ".."
                || nocturne_core::sink::reserved_reference_name(name)
            {
                return Err(ChangeError::BadReference(reference.file.clone()));
            }
            let path = folder.join(name);
            // `symlink_metadata`: a link there, dangling or not, is there too.
            if fs::symlink_metadata(&path).is_ok() {
                return Err(ChangeError::Exists(path.display().to_string()));
            }
            writes.push(Write {
                path,
                text: reference.text.clone(),
                new_file: true,
            });
        }
    }
    Ok(writes)
}

/// Writes the files, making their folders.
pub(crate) fn write(writes: &[Write]) -> io::Result<()> {
    for write in writes {
        if let Some(parent) = write.path.parent() {
            fs::create_dir_all(parent)?;
        }
        match write.new_file {
            true => fs::OpenOptions::new()
                .write(true)
                .create_new(true)
                .open(&write.path)?
                .write_all(write.text.as_bytes())?,
            false => fs::write(&write.path, &write.text)?,
        }
    }
    Ok(())
}

/// Each edit's text, when it has one, is in `text` exactly once.
fn anchors_once(target: &str, text: &str, edits: &[Edit]) -> Result<(), ChangeError> {
    for (index, edit) in edits.iter().enumerate() {
        if edit.old.is_empty() {
            continue;
        }
        let count = text.matches(edit.old.as_str()).count();
        if count != 1 {
            return Err(ChangeError::Anchor {
                target: target.to_owned(),
                edit: index + 1,
                count,
            });
        }
    }
    Ok(())
}

/// `a/b` as a path in `checkout`: parts with no `.`, `..`, `.git` or empty one.
#[cfg_attr(not(unix), allow(dead_code))] // used by the local app's applier, unix only
pub(crate) fn repo_path(checkout: &Path, target: &str) -> Result<PathBuf, ChangeError> {
    let not_in_repo = || ChangeError::NotInRepo(target.to_owned());
    let mut path = checkout.to_path_buf();
    for part in target.trim().split('/') {
        if part.is_empty()
            || part == "."
            || part == ".."
            || part == ".git"
            || part.contains(['\\', '\0'])
        {
            return Err(not_in_repo());
        }
        path.push(part);
    }
    Ok(path)
}

/// `~/a/b` as a path in `home`: parts with no `.`, `..` or empty one.
pub(crate) fn home_path(home: &Path, target: &str) -> Result<PathBuf, ChangeError> {
    let not_personal = || ChangeError::NotPersonal(target.to_owned());
    let rest = target.trim().strip_prefix("~/").ok_or_else(not_personal)?;
    let mut path = home.to_path_buf();
    for part in rest.split('/') {
        if part.is_empty() || part == "." || part == ".." || part.contains(['\\', '\0']) {
            return Err(not_personal());
        }
        path.push(part);
    }
    Ok(path)
}

/// The text with the edits applied, each on the text as it is, as the
/// proposal's fit counted them. An edit whose `old` text is not exactly once
/// in the file adds what is new in it at the end, unless the file has that
/// already. Edits on the same lines stop the apply, as does a file that no
/// longer holds what the change was admitted against: its protected blocks,
/// and for a file the proposal never saw, room for what it adds.
fn apply_edits(
    target: &str,
    text: &str,
    edits: &[Edit],
    admission: Option<&Admission>,
) -> Result<String, ChangeError> {
    let target = || target.to_owned();
    let core: Vec<fit::Edit> = edits
        .iter()
        .map(|edit| match edit.old.as_str() {
            "" => fit::Edit::Append {
                text: edit.new.clone(),
            },
            old => fit::Edit::Replace {
                anchor: old.to_owned(),
                with: edit.new.clone(),
            },
        })
        .collect();
    let admitted = match admission {
        Some(admission) => Admitted::Trusted(admission),
        None => Admitted::Legacy { limit: None },
    };
    match apply_admitted(Some(text), &core, admitted) {
        Ok(applied) => Ok(applied.text),
        Err(ApplyRefusal::Fit {
            rejection: FitRejection::OverlappingEdits { first, second },
        }) => Err(ChangeError::Overlapping {
            target: target(),
            first: first + 1,
            second: second + 1,
        }),
        Err(ApplyRefusal::Fit { rejection }) => Err(ChangeError::Rejected {
            target: target(),
            rejection,
        }),
        Err(ApplyRefusal::Readmit { reason }) => Err(ChangeError::Readmit {
            target: target(),
            reason,
        }),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn proposal(kind: &str, target: &str, edits: &[(&str, &str)]) -> Proposal {
        Proposal {
            id: "3f2a9c1e-0000-4000-8000-000000000001".into(),
            change_kind: kind.into(),
            target: target.into(),
            why: "Pushes went out unasked.".into(),
            edits: edits
                .iter()
                .map(|(old, new)| Edit {
                    old: (*old).into(),
                    new: (*new).into(),
                })
                .collect(),
            references: Vec::new(),
            support_pieces: 3,
            corpus_pieces: 12,
            url: "https://archestra.example/nocturne/proposals/3f2a9c1e".into(),
            apply: None,
            repo: None,
            people_count: None,
            admission: None,
        }
    }

    fn admitted(base: nocturne_core::protect::AdmittedBase) -> Option<Admission> {
        Some(Admission {
            policy: nocturne_core::protect::PROTECTION_POLICY,
            budget_tokens: 100,
            context_cap_tokens: Some(2_000),
            base,
        })
    }

    fn home_with(text: &str) -> tempfile::TempDir {
        let home = tempfile::tempdir().unwrap();
        let file = home.path().join(".claude/CLAUDE.md");
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, text).unwrap();
        home
    }

    #[test]
    fn a_protected_block_of_the_file_on_disk_stops_the_change() {
        use nocturne_core::protect::{AdmittedBase, END_MARKER, ProtectedBlocks, START_MARKER};
        let text = format!("- Be brief.\n{START_MARKER}\n- Never push.\n{END_MARKER}\n");
        let home = home_with(&text);
        let blocks = ProtectedBlocks::parse(&text).unwrap().digest(&text);
        let with = |edits: &[(&str, &str)]| Proposal {
            admission: admitted(AdmittedBase::Existing {
                blocks: Some(blocks.clone()),
                allowed_growth_tokens: 100,
            }),
            ..proposal("rule", "~/.claude/CLAUDE.md", edits)
        };
        assert!(plan(home.path(), &with(&[("", "- Ask first.")])).is_ok());
        assert!(matches!(
            plan(home.path(), &with(&[("- Never push.", "- Push.")])),
            Err(ChangeError::Rejected {
                rejection: FitRejection::TouchesProtectedBlock { edit: 0 },
                ..
            })
        ));
        // A pure append that adds a block of its own.
        let mint = format!("{START_MARKER}\n- Mine.\n{END_MARKER}");
        assert!(matches!(
            plan(home.path(), &with(&[("", &mint)])),
            Err(ChangeError::Rejected {
                rejection: FitRejection::ProtectedBlocksChanged,
                ..
            })
        ));
        // A person changed the block since: the change is not applied over it.
        let changed = home_with(&text.replace("Never push", "Never force-push"));
        assert!(matches!(
            plan(changed.path(), &with(&[("", "- Ask first.")])),
            Err(ChangeError::Readmit {
                reason: Readmit::ProtectionChanged,
                ..
            })
        ));
        // A proposal from before protection is not applied over a block.
        assert!(matches!(
            plan(
                home.path(),
                &proposal("rule", "~/.claude/CLAUDE.md", &[("", "- Ask first.")])
            ),
            Err(ChangeError::Readmit {
                reason: Readmit::NoAdmission,
                ..
            })
        ));
    }

    #[test]
    fn a_file_admitted_as_there_and_gone_since_is_not_made_again() {
        let change = Proposal {
            admission: admitted(nocturne_core::protect::AdmittedBase::Existing {
                blocks: None,
                allowed_growth_tokens: 100,
            }),
            ..proposal("rule", "~/.claude/CLAUDE.md", &[("", "- Ask first.")])
        };
        // Nor one admitted unread that is not a rule file: its appends are no whole file.
        let unread_skill = Proposal {
            admission: admitted(nocturne_core::protect::AdmittedBase::Unread),
            ..proposal(
                "skill_edit",
                "~/.claude/skills/deploy/SKILL.md",
                &[("", "- Ask first.")],
            )
        };
        let empty = tempfile::tempdir().unwrap();
        for change in [&change, &unread_skill] {
            assert!(matches!(
                plan(empty.path(), change),
                Err(ChangeError::Readmit {
                    reason: Readmit::BaseMissing,
                    ..
                })
            ));
        }
    }

    #[test]
    fn a_file_changed_after_the_plan_is_left_as_it_is() {
        let home = home_with("- Be brief.\n");
        let change = proposal("rule", "~/.claude/CLAUDE.md", &[("", "- Ask first.")]);
        let file = home.path().join(".claude/CLAUDE.md");
        let edited = "- Be brief.\n- Mine.\n";
        let plans = std::cell::Cell::new(0);
        // The person edits the file between the first plan and the write; the change still fits.
        let plan_then_edit = || {
            let writes = plan(home.path(), &change);
            if plans.replace(plans.get() + 1) == 0 {
                fs::write(&file, edited).unwrap();
            }
            writes
        };
        assert_eq!(
            crate::nocturne::write_with_history(home.path(), &change, plan_then_edit),
            Err(ChangeError::ChangedMeanwhile("~/.claude/CLAUDE.md".into()))
        );
        assert_eq!(fs::read_to_string(&file).unwrap(), edited);
    }

    #[test]
    fn an_additional_file_is_applied_on_its_own_admission() {
        use nocturne_core::protect::{AdmittedBase, END_MARKER, ProtectedBlocks, START_MARKER};
        let checkout = tempfile::tempdir().unwrap();
        let text = format!("# Agents\n{START_MARKER}\n- Never push.\n{END_MARKER}\n");
        fs::write(checkout.path().join("AGENTS.md"), &text).unwrap();
        let skill = proposal("new_skill", ".agents/skills/x/SKILL.md", &[("", "Do x.\n")]);
        let other = |admission| OtherFile {
            path: "AGENTS.md".into(),
            edits: vec![Edit {
                old: String::new(),
                new: "- See the x skill.\n".into(),
            }],
            admission,
        };
        let blocks = ProtectedBlocks::parse(&text).unwrap().digest(&text);
        let admitted = admitted(AdmittedBase::Existing {
            blocks: Some(blocks),
            allowed_growth_tokens: 100,
        });
        assert!(plan_repo(checkout.path(), &skill, &[other(admitted)]).is_ok());
        assert!(matches!(
            plan_repo(checkout.path(), &skill, &[other(None)]),
            Err(ChangeError::Readmit {
                reason: Readmit::NoAdmission,
                ..
            })
        ));
    }

    #[cfg(unix)]
    #[test]
    fn a_new_file_is_not_written_over_or_through_a_link() {
        let home = tempfile::tempdir().unwrap();
        let victim = home.path().join("AGENTS.md");
        fs::write(&victim, "- Mine.\n").unwrap();
        let link = home.path().join("ci.md");
        std::os::unix::fs::symlink(&victim, &link).unwrap();
        let error = write(&[Write {
            path: link,
            text: "- tests\n".into(),
            new_file: true,
        }])
        .unwrap_err();
        assert_eq!(error.kind(), io::ErrorKind::AlreadyExists);
        assert_eq!(fs::read_to_string(&victim).unwrap(), "- Mine.\n");
    }

    #[test]
    fn an_unread_rule_is_fit_on_the_file_on_disk() {
        use nocturne_core::protect::AdmittedBase;
        let add = "x".repeat(200);
        let change = Proposal {
            admission: admitted(AdmittedBase::Unread),
            ..proposal("rule", "~/.claude/CLAUDE.md", &[("", &add)])
        };
        // No file yet: it starts empty, with all its room.
        let empty = tempfile::tempdir().unwrap();
        assert!(plan(empty.path(), &change).is_ok());
        // A file at its ceiling has no room, whatever the proposal's own fit said.
        let full = home_with(&"y".repeat(7_960));
        assert!(matches!(
            plan(full.path(), &change),
            Err(ChangeError::Rejected {
                rejection: FitRejection::GrowthOverCap { .. },
                ..
            })
        ));
    }

    #[test]
    fn a_rule_replaces_its_text_and_adds_at_the_end() {
        let home = tempfile::tempdir().unwrap();
        let file = home.path().join(".claude/CLAUDE.md");
        fs::create_dir_all(file.parent().unwrap()).unwrap();
        fs::write(&file, "- Be brief.\n- Answer first.").unwrap();
        let change = proposal(
            "rule",
            "~/.claude/CLAUDE.md",
            &[
                ("- Be brief.", "- Be brief and plain."),
                ("", "- Ask before you push."),
            ],
        );

        let writes = plan(home.path(), &change).unwrap();
        assert_eq!(
            writes,
            [Write {
                path: file.clone(),
                text: "- Be brief and plain.\n- Answer first.\n- Ask before you push.\n".into(),
                new_file: false,
            }]
        );
        write(&writes).unwrap();
        assert_eq!(fs::read_to_string(&file).unwrap(), writes[0].text);
    }

    #[test]
    fn every_edit_lands_on_the_text_as_it_was_not_on_what_another_edit_wrote() {
        let home = tempfile::tempdir().unwrap();
        fs::create_dir_all(home.path().join(".claude")).unwrap();
        fs::write(
            home.path().join(".claude/CLAUDE.md"),
            "Alpha one\nBeta two\n",
        )
        .unwrap();
        let change = proposal(
            "rule",
            "~/.claude/CLAUDE.md",
            &[("Alpha one", "Alpha Beta"), ("Beta", "Gamma")],
        );
        assert_eq!(
            plan(home.path(), &change).unwrap()[0].text,
            "Alpha Beta\nGamma two\n"
        );
    }

    #[test]
    fn edits_on_the_same_lines_stop_the_apply() {
        let home = tempfile::tempdir().unwrap();
        fs::create_dir_all(home.path().join(".claude")).unwrap();
        fs::write(
            home.path().join(".claude/CLAUDE.md"),
            "Alpha one\nBeta two\n",
        )
        .unwrap();
        let overlapping = proposal(
            "rule",
            "~/.claude/CLAUDE.md",
            &[("Alpha", "A"), ("one", "1")],
        );
        assert_eq!(
            plan(home.path(), &overlapping),
            Err(ChangeError::Overlapping {
                target: "~/.claude/CLAUDE.md".into(),
                first: 1,
                second: 2,
            })
        );
    }

    #[test]
    fn a_rule_file_that_is_not_there_starts_empty() {
        let home = tempfile::tempdir().unwrap();
        let adds = proposal("rule", "~/.claude/CLAUDE.md", &[("", "- Ask.\n")]);
        assert_eq!(plan(home.path(), &adds).unwrap()[0].text, "- Ask.\n");

        let replaces = proposal(
            "rule",
            "~/.claude/CLAUDE.md",
            &[("- Old.", "- Old.\n- New.\n\n## Push\n\n- Ask.")],
        );
        assert_eq!(
            plan(home.path(), &replaces).unwrap()[0].text,
            "- New.\n\n## Push\n\n- Ask.\n"
        );
    }

    #[test]
    fn an_edit_whose_text_is_gone_or_no_longer_unique_adds_its_text_at_the_end() {
        let home = tempfile::tempdir().unwrap();
        fs::create_dir_all(home.path().join(".claude")).unwrap();
        let change = proposal(
            "rule",
            "~/.claude/CLAUDE.md",
            &[("", "- Added.\n"), ("- Be brief.\n- More.", "- New.")],
        );
        for file in [
            "- Something else.\n",
            "- Be brief.\n- More.\n- Be brief.\n- More.\n",
        ] {
            fs::write(home.path().join(".claude/CLAUDE.md"), file).unwrap();
            assert_eq!(
                plan(home.path(), &change).unwrap()[0].text,
                format!("{file}- Added.\n- New.\n")
            );
        }
    }

    #[test]
    fn a_skill_that_is_not_there_is_not_edited() {
        let home = tempfile::tempdir().unwrap();
        let target = "~/.claude/skills/push/SKILL.md";
        assert_eq!(
            plan(
                home.path(),
                &proposal("skill_edit", target, &[("Old.", "New.")])
            ),
            Err(ChangeError::Missing(target.into()))
        );
    }

    #[test]
    fn an_edit_whose_text_is_gone_adds_what_is_new_at_the_end() {
        let file = "- Mine.\n";
        for (old, new, want) in [
            // The old text only says where the new lines go.
            ("- A.", "- A.\n- B.", "- Mine.\n- B.\n"),
            ("- A.\n", "- A.\n- B.\n", "- Mine.\n- B.\n"),
            ("- A.", "- B.\n- A.", "- Mine.\n- B.\n"),
            // The old text is written anew.
            ("- A.", "- A, but better.", "- Mine.\n- A, but better.\n"),
            ("- A", "- A and B.", "- Mine.\n- A and B.\n"),
            // A heading stays with its lines.
            ("## Push", "## Push\n- B.", "- Mine.\n## Push\n- B.\n"),
            // The file has the new text already.
            ("- A.", "- A.\n- Mine.", "- Mine.\n"),
            // The old text is only taken out.
            ("- A.", "", "- Mine.\n"),
        ] {
            let change = proposal("rule", "~/.claude/CLAUDE.md", &[(old, new)]);
            assert_eq!(
                apply_edits(&change.target, file, &change.edits, None).unwrap(),
                want,
                "{old:?} -> {new:?}"
            );
        }
    }

    #[test]
    fn a_new_skill_gets_its_references_and_is_not_written_over_one_that_exists() {
        let home = tempfile::tempdir().unwrap();
        let mut change = proposal(
            "new_skill",
            "~/.claude/skills/push/SKILL.md",
            &[("", "---\nname: push\n---\nAsk first.\n")],
        );
        change.references = vec![Reference {
            file: "checklist.md".into(),
            text: "- tests\n".into(),
        }];
        let skill = home.path().join(".claude/skills/push");
        assert_eq!(
            plan(home.path(), &change).unwrap(),
            [
                Write {
                    path: skill.join("SKILL.md"),
                    text: "---\nname: push\n---\nAsk first.\n".into(),
                    new_file: true,
                },
                Write {
                    path: skill.join("references/checklist.md"),
                    text: "- tests\n".into(),
                    new_file: true,
                },
            ]
        );

        write(&plan(home.path(), &change).unwrap()).unwrap();
        assert_eq!(
            plan(home.path(), &change),
            Err(ChangeError::Exists("~/.claude/skills/push/SKILL.md".into()))
        );

        change.target = "~/.claude/skills/other/SKILL.md".into();
        change.references[0].file = "../escape.md".into();
        assert_eq!(
            plan(home.path(), &change),
            Err(ChangeError::BadReference("../escape.md".into()))
        );
        // Named like a rule file or a skill, whatever its case, it would load as one.
        for name in ["AGENTS.md", "claude.md", "Skill.md"] {
            change.references[0].file = name.into();
            assert_eq!(
                plan(home.path(), &change),
                Err(ChangeError::BadReference(name.into()))
            );
        }
        // A reference already there is not written over.
        let taken = home.path().join(".claude/skills/other/references/ci.md");
        fs::create_dir_all(taken.parent().unwrap()).unwrap();
        fs::write(&taken, "- Mine.\n").unwrap();
        change.references[0].file = "ci.md".into();
        assert_eq!(
            plan(home.path(), &change),
            Err(ChangeError::Exists(taken.display().to_string()))
        );
    }

    #[test]
    fn only_a_path_in_the_home_folder_is_written() {
        let home = Path::new("/h");
        assert_eq!(
            home_path(home, "~/.claude/CLAUDE.md").unwrap(),
            PathBuf::from("/h/.claude/CLAUDE.md")
        );
        for target in ["CLAUDE.md", "/etc/passwd", "~/../x", "~/a//b", "~/./a", "~"] {
            assert_eq!(
                home_path(home, target),
                Err(ChangeError::NotPersonal(target.into())),
                "{target}"
            );
        }
    }
}
