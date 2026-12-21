//! What the upload of sessions keeps for one context, in
//! `~/.archestra/contexts/<id>/sessions/`: `state.json` (whether
//! `archestra connect` offered the upload), one file for each session in
//! `items/` (what the last scan found and what Archestra has of it), `progress.json`
//! of the upload that runs or ran last, `upload.lock`, held while an
//! upload runs, and `review.lock`, held while Claude checks the sessions. The files are only the user's to read: they name the
//! person's folders and the titles of their sessions.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{Duration, Instant};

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

/// What the program keeps of one session.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Entry {
    pub scanned: Scanned,
    /// The files Archestra confirmed, at their hashes.
    pub uploaded: Vec<FileHash>,
    /// When this program last uploaded it.
    #[serde(
        default,
        rename = "uploadedAt",
        skip_serializing_if = "Option::is_none"
    )]
    pub uploaded_at: Option<String>,
    /// Left out of every upload, by the person or their agent
    /// (`archestra sessions leave-out`), even after it changes.
    #[serde(default, rename = "leftOut", skip_serializing_if = "Option::is_none")]
    pub left_out: Option<LeftOut>,
    /// Its files when the periodic upload last had it reviewed: a session
    /// is reviewed again only once it changed.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub reviewed: Vec<FileHash>,
    /// What a review of an older program decided, read once to move the
    /// sessions it left out to the skip list ([`super::migrate`]). Kept as
    /// it is, so that nothing that saves the entry first loses it.
    #[serde(default, rename = "decision", skip_serializing_if = "Option::is_none")]
    pub legacy_decision: Option<serde_json::Value>,
}

/// Why and when a session was left out.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct LeftOut {
    pub why: String,
    pub at: String,
}

/// Where a session stands, from its entry.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum SessionState {
    /// Not on Archestra.
    New,
    /// Its files changed since it was uploaded.
    Changed,
    /// Archestra has it as it is here.
    Uploaded,
}

impl Entry {
    pub(crate) fn state(&self) -> SessionState {
        if self.uploaded.is_empty() {
            SessionState::New
        } else if sorted(&self.uploaded) == self.scanned.hashes() {
            SessionState::Uploaded
        } else {
            SessionState::Changed
        }
    }

    /// Neither uploaded as it is, nor left out: the next upload sends it,
    /// unless the skip list leaves it out.
    pub(crate) fn waits(&self) -> bool {
        self.left_out.is_none() && self.state() != SessionState::Uploaded
    }

    /// It waits, and the periodic upload did not have it reviewed as it is.
    pub(crate) fn needs_review(&self) -> bool {
        self.waits() && sorted(&self.reviewed) != self.scanned.hashes()
    }

    /// A review of an older program left it out.
    pub(crate) fn was_left_out(&self) -> bool {
        self.legacy_decision
            .as_ref()
            .and_then(|decision| decision.get("decision"))
            .and_then(|kind| kind.as_str())
            == Some("excluded")
    }
}

fn sorted(files: &[FileHash]) -> Vec<FileHash> {
    let mut files = files.to_vec();
    files.sort_by(|a, b| a.path.cmp(&b.path));
    files
}

/// `state.json`.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct StoreState {
    #[serde(default)]
    pub format: u64,
    /// The projects and folders that a review of an older program left
    /// out: moved to the skip list once ([`super::migrate`]).
    #[serde(default)]
    pub excluded_projects: Vec<String>,
    /// The rule files and skills that a review of an older program left
    /// out, by their path from `~`: no upload sends them.
    #[serde(default)]
    pub excluded_items: Vec<String>,
    /// What older reviews left out is in the skip list.
    #[serde(default)]
    pub skip_list_migrated: bool,
    /// The sessions the next upload sends, as the tray icon last counted
    /// them ([`super::refresh_waiting`]).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub waiting: Option<usize>,
    /// Of those, the ones Claude checked as they are: "Upload N checked
    /// sessions" sends them.
    #[serde(default)]
    pub checked: usize,
    /// The sessions Archestra has as they are here, and the ones left out
    /// one by one, as the tray icon last counted them.
    #[serde(default)]
    pub uploaded: usize,
    #[serde(default)]
    pub left_out: usize,
    /// A session of this context went to Archestra once. This program only
    /// writes it: the menu of an older one asks for the first upload by it.
    #[serde(default)]
    pub uploaded_any: bool,
    /// The upload every 12 hours, when it is on.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub periodic: Option<Periodic>,
}

/// The upload every 12 hours: Claude leaves the private sessions out first.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Periodic {
    /// Claude only leaves sessions out; the person uploads the rest.
    #[serde(default)]
    pub ask: bool,
    /// When the last periodic review ran.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub last_run: Option<String>,
    /// The last check did not finish, and why: nothing went then. The next
    /// check that finishes clears it.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub failed: Option<String>,
}

/// How long a lock that is held is waited for before it counts as taken.
/// A run holds its lock for seconds or longer. A program that this process
/// starts holds a copy of every open file from its fork to its exec, the
/// file of a lock too: the lock of a run that has just ended stays held
/// that long (on macOS a few milliseconds, more on a busy computer).
const LOCK_WAIT: Duration = Duration::from_millis(500);

/// The lock of `name` in `dir`; none when another run holds it.
fn lock(dir: &Path, name: &str) -> io::Result<Option<fs::File>> {
    fs::create_dir_all(dir)?;
    let file = fs::OpenOptions::new()
        .create(true)
        .truncate(false)
        .write(true)
        .open(dir.join(name))?;
    let start = Instant::now();
    loop {
        match file.try_lock() {
            Ok(()) => return Ok(Some(file)),
            Err(fs::TryLockError::WouldBlock) if start.elapsed() < LOCK_WAIT => {
                std::thread::sleep(Duration::from_millis(10));
            }
            Err(fs::TryLockError::WouldBlock) => return Ok(None),
            Err(fs::TryLockError::Error(error)) => return Err(error),
        }
    }
}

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

    pub(crate) fn dir(&self) -> &Path {
        &self.dir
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
        lock(&self.dir, "upload.lock")
    }

    /// Held while Claude checks the sessions for the periodic upload; none
    /// when another check runs.
    pub(crate) fn lock_review(&self) -> io::Result<Option<fs::File>> {
        lock(&self.dir, "review.lock")
    }

    /// Every session the program keeps, by its id.
    pub(crate) fn entries(&self) -> Vec<(String, Entry)> {
        let files = fs::read_dir(self.items_dir())
            .into_iter()
            .flatten()
            .flatten();
        files
            .filter_map(|file| {
                let name = file.file_name().to_string_lossy().into_owned();
                let id = name.strip_suffix(".json")?.to_owned();
                let entry = self.entry(&id)?;
                Some((id, entry))
            })
            .collect()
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

    fn entry(files: &[(&str, &str)], uploaded: &[(&str, &str)]) -> Entry {
        Entry {
            scanned: Scanned {
                files: files.iter().map(|(p, h)| file(p, h)).collect(),
                ..Scanned::default()
            },
            uploaded: uploaded.iter().map(|(p, h)| hash(p, h)).collect(),
            ..Entry::default()
        }
    }

    #[test]
    fn a_session_is_new_until_uploaded_and_changed_when_it_grows() {
        let before = [("s.jsonl", "a")];
        let grown = [("s.jsonl", "b")];
        let more = [("s.jsonl", "a"), ("s/subagents/x.jsonl", "c")];
        assert_eq!(entry(&before, &[]).state(), SessionState::New);
        assert_eq!(entry(&before, &before).state(), SessionState::Uploaded);
        assert_eq!(entry(&grown, &before).state(), SessionState::Changed);
        assert_eq!(entry(&more, &before).state(), SessionState::Changed);
    }

    #[test]
    fn a_session_an_older_review_left_out_is_known_as_such() {
        let old: Entry = serde_json::from_str(
            r#"{"scanned":{"cwd":"/w","title":"t","repo":"","project":"no repo","checkout":"","files":[]},"decision":{"decision":"excluded"},"uploaded":[]}"#,
        )
        .unwrap();
        assert!(old.was_left_out());
        // A write keeps it, so that a save before the move loses nothing.
        let text = serde_json::to_string(&old).unwrap();
        let again: Entry = serde_json::from_str(&text).unwrap();
        assert!(again.was_left_out(), "{text}");
        let approved: Entry = serde_json::from_str(
            r#"{"scanned":{"cwd":"/w","title":"t","repo":"","project":"no repo","checkout":"","files":[]},"decision":{"decision":"approved","files":[],"again":false},"uploaded":[]}"#,
        )
        .unwrap();
        assert!(!approved.was_left_out());
    }

    #[test]
    fn the_files_are_kept_between_runs_and_are_private() {
        let home = tempfile::tempdir().unwrap();
        let store = Store {
            dir: home.path().join("sessions"),
        };
        assert_eq!(store.state(), StoreState::default());
        assert_eq!(store.entry("s1"), None);

        let kept = entry(&[("s1.jsonl", "a")], &[]);
        store.save_entry("s1", &kept).unwrap();
        store
            .save_state(&StoreState {
                skip_list_migrated: true,
                ..StoreState::default()
            })
            .unwrap();
        assert!(store.save_entry("../x", &kept).is_err());

        assert_eq!(store.entry("s1"), Some(kept));
        assert!(store.state().skip_list_migrated);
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

    #[test]
    fn a_lock_that_is_freed_soon_is_waited_for() {
        // A program that was started holds the lock for a moment after
        // the run that held it ended (from its fork to its exec).
        let home = tempfile::tempdir().unwrap();
        let store = Store {
            dir: home.path().join("sessions"),
        };
        let held = store.lock_upload().unwrap().unwrap();
        let freed = std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(50));
            drop(held);
        });
        assert!(store.lock_upload().unwrap().is_some());
        freed.join().unwrap();
    }
}
