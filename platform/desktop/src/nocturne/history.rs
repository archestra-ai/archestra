//! `~/.archestra/nocturne/history`: a git repository that keeps a copy of
//! every file a Nocturne proposal changed here, under `files/` and the file's
//! path in the home folder (`files/.claude/CLAUDE.md`), with one commit for
//! each applied proposal.
//!
//! Before a proposal is written, each file it changes is copied in. When the
//! copy differs from the last commit, that difference is committed first as
//! "Your edits", so the commit of a proposal holds only what it wrote.
//! `git log -p` there shows what each proposal changed, and when.
//!
//! The history needs `git`. Without it, or when git fails, the proposal is
//! still applied: the history only records it.
//!
//! An undo reverts the proposal's commit there and writes the files back
//! ([`History::undo`]). It works only on the computer that applied the
//! proposal, and stops, writing nothing, when the person changed the same
//! lines since.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use super::change::Write;

/// The commit message of the edits made outside Nocturne.
const YOUR_EDITS: &str = "Your edits";
/// The start of the commit message of an undo.
const UNDO: &str = "Undo ";

#[derive(Debug, thiserror::Error)]
pub(crate) enum HistoryError {
    #[error("git {args} failed: {reason}")]
    Git { args: String, reason: String },
    #[error("{path}: {reason}")]
    File { path: String, reason: String },
}

#[derive(Debug, thiserror::Error)]
pub(crate) enum UndoError {
    #[error(
        "This computer did not apply this change, so it cannot undo it: ~/.archestra/nocturne/history has no record of it."
    )]
    NotHere,
    #[error("You changed {} since, where this change was. Undo it by hand.", .0.join(", "))]
    Edited(Vec<String>),
    #[error(transparent)]
    History(#[from] HistoryError),
}

/// The history repository of a home folder.
pub(crate) struct History {
    home: PathBuf,
    repo: PathBuf,
}

impl History {
    /// The history of `home`, made with its first commit when there is none.
    pub(crate) fn open(home: &Path) -> Result<Self, HistoryError> {
        let history = Self {
            home: home.to_path_buf(),
            repo: crate::layout::nocturne_history_dir(home),
        };
        if !history.repo.join(".git").exists() {
            fs::create_dir_all(&history.repo).map_err(|error| file_error(&history.repo, &error))?;
            history.git(&["init", "-q"])?;
            history.git(&[
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "History of the files Nocturne proposals changed",
            ])?;
        }
        Ok(history)
    }

    /// The folder of the repository.
    #[cfg(test)]
    fn repo(&self) -> &Path {
        &self.repo
    }

    /// Copies in the files that `writes` change as they are now, and commits
    /// what changed since the last commit as "Your edits". Call it before
    /// the files are written.
    pub(crate) fn keep_edits(&self, writes: &[Write]) -> Result<(), HistoryError> {
        let paths: Vec<PathBuf> = writes.iter().map(|write| write.path.clone()).collect();
        self.keep_edits_of(&paths)
    }

    fn keep_edits_of(&self, paths: &[PathBuf]) -> Result<(), HistoryError> {
        for path in paths {
            let now = match fs::read_to_string(path) {
                Ok(text) => Some(text),
                Err(error) if error.kind() == io::ErrorKind::NotFound => None,
                Err(error) => return Err(file_error(path, &error)),
            };
            self.put(path, now.as_deref())?;
        }
        if self.staged()? {
            self.git(&["commit", "-q", "-m", YOUR_EDITS])?;
        }
        Ok(())
    }

    /// Copies in the new text of each file and commits it with `message`.
    /// Returns the commit, or `None` when no file changed.
    pub(crate) fn keep_change(
        &self,
        writes: &[Write],
        message: &str,
    ) -> Result<Option<String>, HistoryError> {
        for write in writes {
            self.put(&write.path, Some(&write.text))?;
        }
        if !self.staged()? {
            return Ok(None);
        }
        self.git(&["commit", "-q", "-m", message])?;
        Ok(Some(
            self.git(&["rev-parse", "--short", "HEAD"])?
                .trim()
                .to_owned(),
        ))
    }

    /// Undoes the last apply of proposal `id` here: its commit is reverted,
    /// committed with `message` (which starts with "Undo "), and the files
    /// it changed are written back, a file it added removed. The person's
    /// edits since are kept as "Your edits" first, and stay when they are on
    /// other lines. Nothing to do when its last commit here is an undo.
    pub(crate) fn undo(&self, id: &str, message: &str) -> Result<(), UndoError> {
        let commits = self.git(&["log", "--format=%H %s", "--fixed-strings", "--grep", id])?;
        let (commit, subject) = commits
            .lines()
            .next()
            .and_then(|line| line.split_once(' '))
            .ok_or(UndoError::NotHere)?;
        if subject.starts_with(UNDO) {
            return Ok(());
        }
        let copies: Vec<String> = self
            .git(&["diff-tree", "--no-commit-id", "--name-only", "-r", commit])?
            .lines()
            .map(str::to_owned)
            .collect();
        let reals: Vec<PathBuf> = copies.iter().map(|copy| self.real(copy)).collect();
        self.keep_edits_of(&reals)?;
        if let Err(error) = self.git(&["revert", "--no-commit", commit]) {
            let edited = self
                .git(&["diff", "--name-only", "--diff-filter=U"])
                .unwrap_or_default();
            let _ = self.git(&["revert", "--abort"]);
            let edited: Vec<String> = edited.lines().map(|copy| self.shown(copy)).collect();
            if edited.is_empty() {
                return Err(error.into());
            }
            return Err(UndoError::Edited(edited));
        }
        if self.staged()? {
            self.git(&["commit", "-q", "-m", message])?;
        }
        for (copy, real) in copies.iter().zip(&reals) {
            match fs::read_to_string(self.repo.join(copy)) {
                Ok(text) => super::change::write(&[Write {
                    path: real.clone(),
                    text,
                    new_file: false,
                }])
                .map_err(|error| file_error(real, &error))?,
                Err(error) if error.kind() == io::ErrorKind::NotFound => self.remove(real)?,
                Err(error) => return Err(file_error(&self.repo.join(copy), &error).into()),
            }
        }
        Ok(())
    }

    /// The file of the home folder that a path in the repository copies.
    fn real(&self, copy: &str) -> PathBuf {
        let relative = copy.strip_prefix("files/").unwrap_or(copy);
        self.home.join(relative)
    }

    /// A path in the repository as the person knows it: `~/.claude/CLAUDE.md`.
    fn shown(&self, copy: &str) -> String {
        format!("~/{}", copy.strip_prefix("files/").unwrap_or(copy))
    }

    /// Removes a file the undone change added, and the folders that it
    /// leaves empty, such as a new skill's, but not `~/.claude/skills` or
    /// `~/.claude`.
    fn remove(&self, real: &Path) -> Result<(), HistoryError> {
        match fs::remove_file(real) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => {
                return Err(file_error(real, &error));
            }
            _ => {}
        }
        let mut dir = real.parent();
        while let Some(folder) = dir {
            let kept = [
                self.home.clone(),
                self.home.join(".claude"),
                self.home.join(".claude/skills"),
            ];
            if kept.iter().any(|kept| folder == kept)
                || !folder.starts_with(&self.home)
                || fs::remove_dir(folder).is_err()
            {
                break;
            }
            dir = folder.parent();
        }
        Ok(())
    }

    /// The copy of a file of the home folder.
    fn copy(&self, real: &Path) -> PathBuf {
        let relative = real.strip_prefix(&self.home).unwrap_or(real);
        self.repo.join("files").join(relative)
    }

    fn put(&self, real: &Path, text: Option<&str>) -> Result<(), HistoryError> {
        let copy = self.copy(real);
        match text {
            Some(text) => {
                if let Some(dir) = copy.parent() {
                    fs::create_dir_all(dir).map_err(|error| file_error(dir, &error))?;
                }
                fs::write(&copy, text).map_err(|error| file_error(&copy, &error))
            }
            None => match fs::remove_file(&copy) {
                Err(error) if error.kind() != io::ErrorKind::NotFound => {
                    Err(file_error(&copy, &error))
                }
                _ => Ok(()),
            },
        }
    }

    /// Stages every copy; true when that changed anything.
    fn staged(&self) -> Result<bool, HistoryError> {
        self.git(&["add", "-A", "."])?;
        Ok(self.git(&["diff", "--cached", "--quiet"]).is_err())
    }

    fn git(&self, args: &[&str]) -> Result<String, HistoryError> {
        let failed = |reason: String| HistoryError::Git {
            args: args.join(" "),
            reason,
        };
        let output = Command::new("git")
            .args([
                "-c",
                "user.name=archestra",
                "-c",
                "user.email=archestra@localhost",
            ])
            .args([
                "-c",
                "commit.gpgsign=false",
                "-c",
                "core.hooksPath=/dev/null",
            ])
            .args(["-c", "core.autocrlf=false"])
            .args(args)
            .current_dir(&self.repo)
            .env("GIT_CONFIG_NOSYSTEM", "1")
            .stdin(Stdio::null())
            .output()
            .map_err(|error| failed(error.to_string()))?;
        if output.status.success() {
            Ok(String::from_utf8_lossy(&output.stdout).into_owned())
        } else {
            Err(failed(
                String::from_utf8_lossy(&output.stderr).trim().to_owned(),
            ))
        }
    }
}

fn file_error(path: &Path, error: &io::Error) -> HistoryError {
    HistoryError::File {
        path: path.display().to_string(),
        reason: error.to_string(),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn log(history: &History) -> Vec<String> {
        history
            .git(&["log", "--format=%s"])
            .unwrap()
            .lines()
            .map(str::to_owned)
            .collect()
    }

    #[test]
    fn each_change_is_a_commit_and_an_edit_between_is_your_edits() {
        let home = tempfile::tempdir().unwrap();
        let rules = home.path().join(".claude/CLAUDE.md");
        let history = History::open(home.path()).unwrap();
        let write = |text: &str| Write {
            path: rules.clone(),
            text: text.to_owned(),
            new_file: false,
        };

        // A new file: nothing to keep before it.
        let first = [write("- Ask before you push.\n")];
        history.keep_edits(&first).unwrap();
        change::write(&first).unwrap();
        assert!(
            history
                .keep_change(&first, "rule to ~/.claude/CLAUDE.md")
                .unwrap()
                .is_some()
        );

        // The person edits the file by hand, then a second rule comes.
        fs::write(&rules, "- Ask before you push.\n- Be brief.\n").unwrap();
        let second = [write("- Ask before you push.\n- Be brief.\n- Be plain.\n")];
        history.keep_edits(&second).unwrap();
        change::write(&second).unwrap();
        history
            .keep_change(&second, "rule to ~/.claude/CLAUDE.md, again")
            .unwrap();

        assert_eq!(
            log(&history),
            [
                "rule to ~/.claude/CLAUDE.md, again",
                YOUR_EDITS,
                "rule to ~/.claude/CLAUDE.md",
                "History of the files Nocturne proposals changed",
            ]
        );
        assert_eq!(
            fs::read_to_string(history.repo().join("files/.claude/CLAUDE.md")).unwrap(),
            "- Ask before you push.\n- Be brief.\n- Be plain.\n"
        );
        // The last commit holds only what the proposal wrote.
        let last = history.git(&["show", "--format=", "HEAD"]).unwrap();
        assert!(last.contains("+- Be plain."), "{last}");
        assert!(!last.contains("+- Be brief."), "{last}");

        // Opening it again keeps what is there.
        let again = History::open(home.path()).unwrap();
        assert_eq!(log(&again).len(), 4);
    }

    use super::super::change;

    #[test]
    fn an_undo_reverts_the_proposal_keeps_your_other_edits_and_stops_on_yours() {
        let home = tempfile::tempdir().unwrap();
        let history = History::open(home.path()).unwrap();
        let apply = |id: &str, writes: &[Write]| {
            history.keep_edits(writes).unwrap();
            change::write(writes).unwrap();
            history
                .keep_change(writes, &format!("rule\n\nProposal: https://archestra/{id}"))
                .unwrap();
        };
        let rules = home.path().join(".claude/CLAUDE.md");
        let skill = home.path().join(".claude/skills/notes/SKILL.md");
        let reference = home.path().join(".claude/skills/notes/references/form.md");

        // A new skill with a reference: the undo removes its files and folder.
        apply(
            "skill-1",
            &[
                Write {
                    path: skill.clone(),
                    text: "Write notes.\n".into(),
                    new_file: false,
                },
                Write {
                    path: reference.clone(),
                    text: "Form\n".into(),
                    new_file: false,
                },
            ],
        );
        history.undo("skill-1", "Undo new skill").unwrap();
        assert!(!home.path().join(".claude/skills/notes").exists());
        assert!(home.path().join(".claude/skills").exists());
        // Asked again: it is undone already.
        history.undo("skill-1", "Undo new skill").unwrap();

        // A rule, then the person adds a line of their own above it.
        fs::create_dir_all(rules.parent().unwrap()).unwrap();
        fs::write(&rules, "- Be brief.\n").unwrap();
        apply(
            "rule-1",
            &[Write {
                path: rules.clone(),
                text: "- Be brief.\n- Ask before you push.\n".into(),
                new_file: false,
            }],
        );
        fs::write(&rules, "- Be kind.\n- Be brief.\n- Ask before you push.\n").unwrap();
        history.undo("rule-1", "Undo rule").unwrap();
        assert_eq!(
            fs::read_to_string(&rules).unwrap(),
            "- Be kind.\n- Be brief.\n"
        );
        assert_eq!(
            log(&history)[..2],
            ["Undo rule".to_owned(), YOUR_EDITS.to_owned()]
        );

        // A rule whose line the person changed: nothing is written.
        apply(
            "rule-2",
            &[Write {
                path: rules.clone(),
                text: "- Be kind.\n- Be brief.\n- Be plain.\n".into(),
                new_file: false,
            }],
        );
        fs::write(&rules, "- Be kind.\n- Be brief.\n- Be very plain.\n").unwrap();
        let error = history.undo("rule-2", "Undo rule").unwrap_err();
        assert_eq!(
            error.to_string(),
            "You changed ~/.claude/CLAUDE.md since, where this change was. Undo it by hand."
        );
        assert_eq!(
            fs::read_to_string(&rules).unwrap(),
            "- Be kind.\n- Be brief.\n- Be very plain.\n"
        );
        assert!(history.git(&["status", "--porcelain"]).unwrap().is_empty());

        // A change this computer did not apply.
        assert!(matches!(
            history.undo("elsewhere", "Undo"),
            Err(UndoError::NotHere)
        ));
    }
}
