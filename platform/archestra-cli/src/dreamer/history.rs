//! `~/.archestra/dreamer/history`: a git repository that keeps a copy of
//! every file a Dreamer proposal changed here, under `files/` and the file's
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

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use super::change::Write;

/// The commit message of the edits made outside Dreamer.
const YOUR_EDITS: &str = "Your edits";

#[derive(Debug, thiserror::Error)]
pub(crate) enum HistoryError {
    #[error("git {args} failed: {reason}")]
    Git { args: String, reason: String },
    #[error("{path}: {reason}")]
    File { path: String, reason: String },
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
            repo: crate::layout::dreamer_history_dir(home),
        };
        if !history.repo.join(".git").exists() {
            fs::create_dir_all(&history.repo).map_err(|error| file_error(&history.repo, &error))?;
            history.git(&["init", "-q"])?;
            history.git(&[
                "commit",
                "-q",
                "--allow-empty",
                "-m",
                "History of the files Dreamer proposals changed",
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
        for write in writes {
            let now = match fs::read_to_string(&write.path) {
                Ok(text) => Some(text),
                Err(error) if error.kind() == io::ErrorKind::NotFound => None,
                Err(error) => return Err(file_error(&write.path, &error)),
            };
            self.put(&write.path, now.as_deref())?;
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
                "History of the files Dreamer proposals changed",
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
}
