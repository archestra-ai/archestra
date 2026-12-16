//! What the upload of sessions keeps for one context, in
//! `~/.archestra/contexts/<id>/sessions/`: `state.json` (whether the first
//! review happened, and whether `archestra connect` offered it), one file for each session in `items/` (what the last scan found,
//! what the person decided, and what Archestra has of it), `progress.json`
//! of the upload that runs or ran last, and `upload.lock`, held while an
//! upload runs. The files are only the user's to read: they name the
//! person's folders and the titles of their sessions.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};

use crate::agent_files::sessions::is_session_id;
use crate::connect::files::write_private;
use crate::contexts::Context;

/// The `format` of the files that this program writes and reads.
const FORMAT: u64 = 1;

/// A file of a session at one hash.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct FileHash {
    pub path: String,
    pub size: u64,
    pub sha256: String,
}

/// A file of a session as the last scan saw it.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct SeenFile {
    pub path: String,
    pub size: u64,
    /// The time of its last change, in nanoseconds since 1970, as text: a
    /// file with the size and the time of before is not read again.
    pub modified: String,
    pub sha256: String,
}

/// What the last scan found of a session.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Scanned {
    /// The folder the session ran in. Kept here for the rule files and
    /// skills; never sent.
    pub cwd: String,
    pub title: String,
    /// The git remote of the folder, without secrets, or "".
    pub repo: String,
    /// The repo's name, or "no repo".
    pub project: String,
    /// The main checkout of the repo, from `~`, or "".
    pub checkout: String,
    /// The first and the last time of its messages, as the file has them.
    pub started_at: Option<String>,
    pub ended_at: Option<String>,
    pub files: Vec<SeenFile>,
}

impl Scanned {
    /// The files at their hashes.
    pub(crate) fn hashes(&self) -> Vec<FileHash> {
        let mut hashes: Vec<FileHash> = self
            .files
            .iter()
            .map(|file| FileHash {
                path: file.path.clone(),
                size: file.size,
                sha256: file.sha256.clone(),
            })
            .collect();
        hashes.sort_by(|a, b| a.path.cmp(&b.path));
        hashes
    }

    pub(crate) fn size(&self) -> u64 {
        self.files.iter().map(|file| file.size).sum()
    }
}

/// What the person decided about a session.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(tag = "decision", rename_all = "camelCase")]
pub(crate) enum Decision {
    /// Not reviewed yet.
    #[default]
    None,
    /// Approved at these files: a change after that needs a review again.
    /// `again`: send every file, also those Archestra has.
    Approved { files: Vec<FileHash>, again: bool },
    /// Never sent, until the person includes it again.
    Excluded,
    /// Older than the sessions a review proposed (its limit), at these
    /// files: it waits for no review until it changes, and a review with a
    /// higher limit proposes it.
    Later { files: Vec<FileHash> },
}

/// What the program keeps of one session.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Entry {
    pub scanned: Scanned,
    pub decision: Decision,
    /// The files Archestra confirmed, at their hashes.
    pub uploaded: Vec<FileHash>,
}

/// Where a session stands, from its entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionState {
    /// Never reviewed and not on Archestra.
    New,
    /// Its files changed since it was uploaded or approved.
    Changed,
    /// Archestra has it as it is here.
    Uploaded,
    /// Approved and not sent yet: the next upload sends it.
    Waiting,
    Excluded,
    /// Waiting while an upload runs. Only the review shows it.
    Uploading,
    /// Older than the sessions the last review proposed: no review waits
    /// for it until it changes.
    Later,
}

impl Entry {
    pub(crate) fn state(&self) -> SessionState {
        let current = self.scanned.hashes();
        match &self.decision {
            Decision::Excluded => SessionState::Excluded,
            Decision::Approved { files, again } if *files == current => {
                if *again || sorted(&self.uploaded) != current {
                    SessionState::Waiting
                } else {
                    SessionState::Uploaded
                }
            }
            Decision::Approved { .. } => SessionState::Changed,
            Decision::Later { files } if *files == current => SessionState::Later,
            Decision::Later { .. } if self.uploaded.is_empty() => SessionState::New,
            Decision::Later { .. } if sorted(&self.uploaded) == current => SessionState::Uploaded,
            Decision::Later { .. } => SessionState::Changed,
            Decision::None if self.uploaded.is_empty() => SessionState::New,
            Decision::None if sorted(&self.uploaded) == current => SessionState::Uploaded,
            Decision::None => SessionState::Changed,
        }
    }
}

fn sorted(files: &[FileHash]) -> Vec<FileHash> {
    let mut files = files.to_vec();
    files.sort_by(|a, b| a.path.cmp(&b.path));
    files
}

/// `state.json`.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoreState {
    #[serde(default)]
    pub format: u64,
    /// The person went through a review once.
    #[serde(default)]
    pub reviewed: bool,
    /// `archestra connect` asked once whether to review now.
    #[serde(default)]
    pub offered: bool,
    /// The projects and folders the person left out in the last review:
    /// the next review has them unselected.
    #[serde(default)]
    pub excluded_projects: Vec<String>,
    /// The most sessions the last review proposed; none: all.
    #[serde(default = "default_limit")]
    pub limit: Option<usize>,
    /// The rule files and skills the person left out, by their path from
    /// `~`: no upload sends them, and the next one takes them away from
    /// Archestra.
    #[serde(default)]
    pub excluded_items: Vec<String>,
}

fn default_limit() -> Option<usize> {
    Some(DEFAULT_LIMIT)
}

impl Default for StoreState {
    fn default() -> Self {
        Self {
            format: 0,
            reviewed: false,
            offered: false,
            excluded_projects: Vec::new(),
            limit: default_limit(),
            excluded_items: Vec::new(),
        }
    }
}

/// The most sessions a review proposes, the newest first, unless the person
/// chooses another limit.
pub(crate) const DEFAULT_LIMIT: usize = 500;

/// The folder of one context's files.
#[derive(Debug, Clone)]
pub(crate) struct Store {
    dir: PathBuf,
}

impl Store {
    pub(crate) fn of(home: &Path, context: &Context) -> Self {
        Self {
            dir: context.folder(home).join("sessions"),
        }
    }

    /// A store in `dir`, for the tests.
    #[cfg(test)]
    pub(crate) fn for_folder(dir: &Path) -> Self {
        Self {
            dir: dir.to_path_buf(),
        }
    }

    /// A file of the store, by its name.
    pub(crate) fn file(&self, name: &str) -> PathBuf {
        self.dir.join(name)
    }

    pub(crate) fn progress_path(&self) -> PathBuf {
        self.dir.join("progress.json")
    }

    pub(crate) fn state(&self) -> StoreState {
        read_json(&self.dir.join("state.json"))
            .ok()
            .flatten()
            .unwrap_or_default()
    }

    pub(crate) fn save_state(&self, state: &StoreState) -> io::Result<()> {
        let state = StoreState {
            format: FORMAT,
            ..state.clone()
        };
        write_json(&self.dir.join("state.json"), &state)
    }

    /// What the program keeps of a session. A file that cannot be read is
    /// none: the session is scanned again and shows as new.
    pub(crate) fn entry(&self, id: &str) -> Option<Entry> {
        if !is_session_id(id) {
            return None;
        }
        read_json(&self.items_dir().join(format!("{id}.json")))
            .ok()
            .flatten()
    }

    pub(crate) fn save_entry(&self, id: &str, entry: &Entry) -> io::Result<()> {
        if !is_session_id(id) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "not a session id",
            ));
        }
        write_json(&self.items_dir().join(format!("{id}.json")), entry)
    }

    /// Held while an upload runs; none when another run holds it. The OS
    /// frees it when the process ends.
    pub(crate) fn lock_upload(&self) -> io::Result<Option<fs::File>> {
        fs::create_dir_all(&self.dir)?;
        let file = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(self.dir.join("upload.lock"))?;
        match file.try_lock() {
            Ok(()) => Ok(Some(file)),
            Err(fs::TryLockError::WouldBlock) => Ok(None),
            Err(fs::TryLockError::Error(error)) => Err(error),
        }
    }

    fn items_dir(&self) -> PathBuf {
        self.dir.join("items")
    }
}

pub(crate) fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> io::Result<Option<T>> {
    match fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text)
            .map(Some)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

pub(crate) fn write_json<T: Serialize>(path: &Path, value: &T) -> io::Result<()> {
    let mut text = serde_json::to_string_pretty(value).map_err(io::Error::other)?;
    text.push('\n');
    write_private(path, text.as_bytes())
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    pub(crate) fn file(path: &str, sha256: &str) -> SeenFile {
        SeenFile {
            path: path.to_owned(),
            size: 10,
            modified: "1".to_owned(),
            sha256: sha256.to_owned(),
        }
    }

    pub(crate) fn hash(path: &str, sha256: &str) -> FileHash {
        FileHash {
            path: path.to_owned(),
            size: 10,
            sha256: sha256.to_owned(),
        }
    }

    fn entry(files: &[(&str, &str)], decision: Decision, uploaded: &[(&str, &str)]) -> Entry {
        Entry {
            scanned: Scanned {
                files: files.iter().map(|(p, h)| file(p, h)).collect(),
                ..Scanned::default()
            },
            decision,
            uploaded: uploaded.iter().map(|(p, h)| hash(p, h)).collect(),
        }
    }

    fn approved(files: &[(&str, &str)], again: bool) -> Decision {
        Decision::Approved {
            files: files.iter().map(|(p, h)| hash(p, h)).collect(),
            again,
        }
    }

    #[test]
    fn a_session_is_new_until_decided_and_waits_once_approved() {
        let now = [("s.jsonl", "a")];
        assert_eq!(entry(&now, Decision::None, &[]).state(), SessionState::New);
        assert_eq!(
            entry(&now, approved(&now, false), &[]).state(),
            SessionState::Waiting
        );
        assert_eq!(
            entry(&now, approved(&now, false), &now).state(),
            SessionState::Uploaded
        );
        assert_eq!(
            entry(&now, approved(&now, true), &now).state(),
            SessionState::Waiting
        );
        assert_eq!(
            entry(&now, Decision::Excluded, &[]).state(),
            SessionState::Excluded
        );
    }

    #[test]
    fn a_change_after_the_approval_or_the_upload_needs_a_review() {
        let before = [("s.jsonl", "a")];
        let grown = [("s.jsonl", "b")];
        let more = [("s.jsonl", "a"), ("s/subagents/x.jsonl", "c")];
        assert_eq!(
            entry(&grown, approved(&before, false), &before).state(),
            SessionState::Changed
        );
        assert_eq!(
            entry(&more, approved(&before, false), &before).state(),
            SessionState::Changed
        );
        // On Archestra from another computer: it was approved there.
        assert_eq!(
            entry(&before, Decision::None, &before).state(),
            SessionState::Uploaded
        );
        assert_eq!(
            entry(&grown, Decision::None, &before).state(),
            SessionState::Changed
        );
        // Excluded stays excluded, also when it changes.
        assert_eq!(
            entry(&grown, Decision::Excluded, &before).state(),
            SessionState::Excluded
        );
    }

    #[test]
    fn the_files_are_kept_between_runs_and_are_private() {
        let home = tempfile::tempdir().unwrap();
        let store = Store {
            dir: home.path().join("sessions"),
        };
        assert_eq!(store.state(), StoreState::default());
        assert_eq!(store.entry("s1"), None);

        let kept = entry(&[("s1.jsonl", "a")], Decision::Excluded, &[]);
        store.save_entry("s1", &kept).unwrap();
        store
            .save_state(&StoreState {
                reviewed: true,
                ..StoreState::default()
            })
            .unwrap();
        assert!(store.save_entry("../x", &kept).is_err());

        assert_eq!(store.entry("s1"), Some(kept));
        assert!(store.state().reviewed);
        assert_eq!(store.state().format, FORMAT);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let mode = fs::metadata(store.items_dir().join("s1.json"))
                .unwrap()
                .permissions()
                .mode();
            assert_eq!(mode & 0o777, 0o600);
        }
    }

    #[test]
    fn one_upload_at_a_time() {
        let home = tempfile::tempdir().unwrap();
        let store = Store {
            dir: home.path().join("sessions"),
        };
        let held = store.lock_upload().unwrap();
        assert!(held.is_some());
        assert!(store.lock_upload().unwrap().is_none());
        drop(held);
        assert!(store.lock_upload().unwrap().is_some());
    }
}
