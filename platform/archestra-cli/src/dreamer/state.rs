//! What the dreamer keeps on this device, in `~/.archestra/dreamer/`: the
//! connection to Archestra in `state.json`, and for each session it reviewed
//! a file in `sessions/`. The files are only the user's to read: they hold the
//! API key and the records, which quote the person's prompts.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use dreamer_core::{Part, Record, Session, SkipReason, parts};
use serde::{Deserialize, Serialize};

use super::api::RecordBody;
use crate::bridge::files::replace_file;
use crate::rooms::state::write_private;

/// The Archestra the records go to.
#[derive(Debug, Clone, PartialEq, Eq, Serialize, Deserialize)]
pub(crate) struct Connection {
    pub url: String,
    /// The API key. "" when `login` is set.
    pub key: String,
    /// The calls use the login of `archestra login`, not a key.
    #[serde(default)]
    pub login: bool,
}

/// What the dreamer has of one session.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub(crate) struct Mined {
    /// The folder the session ran in. Kept here for the agent setup; never
    /// sent.
    pub cwd: String,
    /// The typed prompts reviewed so far.
    pub reviewed: usize,
    /// The Miner's record after the last review, which the next review goes
    /// on from; none for a private session.
    pub record: Option<Record>,
    /// Why the Miner skipped the session as private. Kept only here, so
    /// that the session is never reviewed again: nothing of it goes to
    /// Archestra.
    #[serde(default)]
    pub skipped: Option<SkipReason>,
    /// What goes to Archestra; none for a private session.
    pub body: Option<RecordBody>,
    /// The address of the Archestra that has `body`; "" until one has it.
    #[serde(default)]
    pub sent_to: String,
}

impl Mined {
    /// What the dreamer keeps of a private session: why it was skipped and
    /// how far it was reviewed, and nothing else.
    pub(crate) fn private(reviewed: usize, why: SkipReason) -> Self {
        Self {
            cwd: String::new(),
            reviewed,
            record: None,
            skipped: Some(why),
            body: None,
            sent_to: String::new(),
        }
    }

    pub(crate) fn is_private(&self) -> bool {
        self.skipped.is_some()
    }
}

/// The parts of `session` still to review: the typed prompts after those
/// `before` reviewed. None for a session that is too short, that has no new
/// prompt, or that was skipped as private (it is never reviewed again).
pub(crate) fn to_review(session: &Session, before: Option<&Mined>) -> Vec<Part> {
    if before.is_some_and(Mined::is_private) {
        return Vec::new();
    }
    let reviewed = before.map_or(0, |mined| mined.reviewed);
    parts(session)
        .into_iter()
        .filter(|part| part.upto > reviewed)
        .map(|part| Part {
            done: part.done.max(reviewed),
            upto: part.upto,
        })
        .collect()
}

/// A session id that can name a file: the file name of a session, which
/// Claude Code makes a UUID.
pub(crate) fn is_file_name(id: &str) -> bool {
    !id.is_empty()
        && !id.starts_with('.')
        && id
            .chars()
            .all(|c| c.is_ascii_alphanumeric() || matches!(c, '-' | '_' | '.'))
}

/// The folder of the dreamer's files.
pub(crate) struct Store {
    dir: PathBuf,
}

impl Store {
    pub(crate) fn new(home: &Path) -> Self {
        Self {
            dir: crate::layout::dreamer_dir(home),
        }
    }

    fn sessions_dir(&self) -> PathBuf {
        self.dir.join("sessions")
    }

    pub(crate) fn connection(&self) -> io::Result<Option<Connection>> {
        read_json(&self.dir.join("state.json"))
    }

    pub(crate) fn save_connection(&self, connection: &Connection) -> io::Result<()> {
        write_json(&self.dir.join("state.json"), connection)
    }

    /// What the dreamer has of a session. A file that cannot be read is
    /// none: the session is reviewed again.
    pub(crate) fn remove_connection(&self) -> io::Result<()> {
        match fs::remove_file(self.dir.join("state.json")) {
            Err(error) if error.kind() != io::ErrorKind::NotFound => Err(error),
            _ => Ok(()),
        }
    }

    pub(crate) fn mined(&self, id: &str) -> Option<Mined> {
        read_json(&self.sessions_dir().join(format!("{id}.json")))
            .ok()
            .flatten()
    }

    pub(crate) fn save_mined(&self, id: &str, mined: &Mined) -> io::Result<()> {
        write_json(&self.sessions_dir().join(format!("{id}.json")), mined)
    }

    /// Every session the dreamer has, by id.
    pub(crate) fn all_mined(&self) -> io::Result<Vec<(String, Mined)>> {
        let entries = match fs::read_dir(self.sessions_dir()) {
            Ok(entries) => entries,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(error) => return Err(error),
        };
        let mut all = Vec::new();
        for entry in entries {
            let name = entry?.file_name().to_string_lossy().into_owned();
            let Some(id) = name.strip_suffix(".json") else {
                continue;
            };
            if let Some(mined) = self.mined(id) {
                all.push((id.to_owned(), mined));
            }
        }
        all.sort_by(|a, b| a.0.cmp(&b.0));
        Ok(all)
    }

    /// Held while `archestra dreamer mine` runs; none when another run
    /// holds it. The OS frees it when the process ends.
    pub(crate) fn lock_mining(&self) -> io::Result<Option<fs::File>> {
        fs::create_dir_all(&self.dir)?;
        let file = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(self.dir.join("mine.lock"))?;
        match file.try_lock() {
            Ok(()) => Ok(Some(file)),
            Err(fs::TryLockError::WouldBlock) => Ok(None),
            Err(fs::TryLockError::Error(error)) => Err(error),
        }
    }
}

fn read_json<T: serde::de::DeserializeOwned>(path: &Path) -> io::Result<Option<T>> {
    match fs::read_to_string(path) {
        Ok(text) => serde_json::from_str(&text)
            .map(Some)
            .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error)),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(None),
        Err(error) => Err(error),
    }
}

fn write_json<T: Serialize>(path: &Path, value: &T) -> io::Result<()> {
    let text = serde_json::to_string_pretty(value).map_err(io::Error::other)?;
    replace_file(path, |temporary| write_private(temporary, text.as_bytes()))
}

#[cfg(test)]
mod tests {
    use dreamer_core::{Event, Role};

    use super::*;

    /// A session of `prompts` typed prompts over an hour, with made-up text.
    fn session(prompts: usize) -> Session {
        Session {
            id: "s1".into(),
            cwd: "/w/demo".into(),
            start: Some("2026-01-02T10:00:00Z".into()),
            end: Some("2026-01-02T11:00:00Z".into()),
            prompts,
            events: (0..prompts)
                .map(|n| Event {
                    role: Role::User,
                    text: format!("prompt {n}"),
                    tool: String::new(),
                })
                .collect(),
            ..Session::default()
        }
    }

    fn mined(reviewed: usize) -> Mined {
        Mined {
            cwd: "/w/demo".into(),
            reviewed,
            record: None,
            skipped: None,
            body: Some(RecordBody {
                session_id: "s1".into(),
                repo: String::new(),
                project: "no repo".into(),
                day: "2026-01-02".into(),
                title: String::new(),
                prompts_reviewed: reviewed,
                miner_version: "v".into(),
                tasks: Vec::new(),
                problems: Vec::new(),
            }),
            sent_to: String::new(),
        }
    }

    #[test]
    fn a_new_session_is_reviewed_from_its_first_prompt() {
        assert_eq!(
            to_review(&session(12), None),
            [Part { done: 0, upto: 10 }, Part { done: 10, upto: 12 }]
        );
        // Too short for a record.
        assert_eq!(to_review(&session(1), None), []);
    }

    #[test]
    fn a_grown_session_is_reviewed_from_its_first_new_prompt() {
        let before = mined(12);
        assert_eq!(
            to_review(&session(25), Some(&before)),
            [Part { done: 12, upto: 20 }, Part { done: 20, upto: 25 }]
        );
        assert_eq!(to_review(&session(12), Some(&before)), []);
    }

    #[test]
    fn a_private_session_is_never_reviewed_again() {
        let private = Mined::private(12, SkipReason::Medical);
        assert_eq!(to_review(&session(40), Some(&private)), []);
    }

    #[test]
    fn the_files_are_kept_between_runs_and_are_private() {
        let home = tempfile::tempdir().unwrap();
        let store = Store::new(home.path());
        assert_eq!(store.connection().unwrap(), None);
        assert_eq!(store.all_mined().unwrap(), []);

        let connection = Connection {
            url: "https://archestra.example.com".into(),
            key: "key".into(),
            login: false,
        };
        store.save_connection(&connection).unwrap();
        store.save_mined("s1", &mined(12)).unwrap();
        fs::write(store.sessions_dir().join("broken.json"), "{").unwrap();

        let store = Store::new(home.path());
        assert_eq!(store.connection().unwrap(), Some(connection));
        assert_eq!(store.mined("s1"), Some(mined(12)));
        // A file that cannot be read: the session is reviewed again.
        assert_eq!(store.mined("broken"), None);
        assert_eq!(store.all_mined().unwrap(), [("s1".to_owned(), mined(12))]);
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            for path in [
                store.dir.join("state.json"),
                store.sessions_dir().join("s1.json"),
            ] {
                let mode = fs::metadata(path).unwrap().permissions().mode();
                assert_eq!(mode & 0o777, 0o600);
            }
        }
    }

    #[test]
    fn one_run_of_mine_at_a_time() {
        let home = tempfile::tempdir().unwrap();
        let store = Store::new(home.path());
        let held = store.lock_mining().unwrap();
        assert!(held.is_some());
        assert!(store.lock_mining().unwrap().is_none());
        drop(held);
        assert!(store.lock_mining().unwrap().is_some());
    }

    #[test]
    fn only_a_plain_session_id_names_a_file() {
        assert!(is_file_name("0a1b2c3d-4e5f-6789-abcd-ef0123456789"));
        for bad in ["", "..", ".hidden", "a/b", "a\\b"] {
            assert!(!is_file_name(bad), "{bad}");
        }
    }
}
