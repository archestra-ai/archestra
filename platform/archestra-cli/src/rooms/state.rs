//! What the program keeps of rooms on this device, in
//! `~/.archestra/rooms/state.json`: the connection to Archestra, and for
//! each session the rooms it joined. The rooms, their
//! messages and files are in Archestra and are never kept here.
//!
//! Each command is a process of its own, so the
//! file has a lock beside it. The lock is never held while Archestra is
//! asked.

use std::collections::{BTreeMap, BTreeSet};
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::time::{SystemTime, UNIX_EPOCH};

use serde::{Deserialize, Serialize};

use crate::bridge::files::replace_file;

/// Seconds after its last command that a session is forgotten: 30 days.
const SESSION_SECONDS: u64 = 30 * 24 * 60 * 60;

/// The Archestra the rooms are in.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Connection {
    pub url: String,
    pub key: String,
    /// The person's name there.
    pub user: String,
}

/// A session that joined a room.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct Session {
    /// The folder it was first seen in: it attaches only files in it.
    pub folder: String,
    /// When it was last seen, in seconds since 1970.
    pub seen: u64,
    /// What runs it, as `Harness::word` gives it.
    pub harness: String,
    /// The word it named itself with; "" until it does.
    pub name: String,
    /// The names it had before: a mention of one of them is still for it.
    pub was: Vec<String>,
    /// Room id -> the seq of the message that says it joined.
    pub joined: BTreeMap<String, u64>,
    /// Room id -> the name the room had when the session joined: a
    /// session names a room it joined by it.
    pub names: BTreeMap<String, String>,
    /// Room id -> the seq of the last message the hook gave the session.
    pub shown: BTreeMap<String, u64>,
    /// The rooms the hook asked the session to join: each is asked once.
    pub asked: BTreeSet<String>,
    /// The hook that waits after the session's last turn: an older one
    /// sees that it is not this one, and ends.
    pub waiter: String,
}

/// Everything `state.json` holds.
#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(default)]
pub(crate) struct State {
    pub connection: Option<Connection>,
    /// By session id.
    pub sessions: BTreeMap<String, Session>,
}

impl State {
    /// The session, noted when it is new. Sessions not seen for 30 days are
    /// forgotten then.
    pub(crate) fn session(&mut self, id: &str, folder: &str, harness: &str) -> &mut Session {
        let now = now();
        if !self.sessions.contains_key(id) {
            self.sessions
                .retain(|_, session| now.saturating_sub(session.seen) < SESSION_SECONDS);
        }
        let session = self
            .sessions
            .entry(id.to_owned())
            .or_insert_with(|| Session {
                folder: folder.to_owned(),
                seen: now,
                harness: harness.to_owned(),
                ..Session::default()
            });
        if now.saturating_sub(session.seen) > 600 {
            session.seen = now;
        }
        session
    }
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|since| since.as_secs())
        .unwrap_or(0)
}

/// The folder of the rooms' files.
pub(crate) struct Store {
    dir: PathBuf,
}

impl Store {
    pub(crate) fn new(home: &Path) -> Self {
        Self {
            dir: crate::layout::rooms_dir(home),
        }
    }

    fn state_path(&self) -> PathBuf {
        self.dir.join("state.json")
    }

    fn read(&self) -> io::Result<State> {
        match fs::read_to_string(self.state_path()) {
            Ok(text) => serde_json::from_str(&text)
                .map_err(|error| io::Error::new(io::ErrorKind::InvalidData, error)),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(State::default()),
            Err(error) => Err(error),
        }
    }

    /// The current state. No file is the empty state, and makes no file.
    pub(crate) fn load(&self) -> io::Result<State> {
        if !self.dir.exists() {
            return Ok(State::default());
        }
        let _lock = self.lock()?;
        self.read()
    }

    /// Loads the state, applies `change` and saves it when it changed.
    pub(crate) fn update<R>(&self, change: impl FnOnce(&mut State) -> R) -> io::Result<R> {
        let _lock = self.lock()?;
        let mut state = self.read()?;
        let before = state.clone();
        let result = change(&mut state);
        if state != before {
            let text = serde_json::to_string_pretty(&state).map_err(io::Error::other)?;
            replace_file(&self.state_path(), |temporary| {
                write_private(temporary, text.as_bytes())
            })?;
        }
        Ok(result)
    }

    /// Deletes the folder with all that is in it. No folder is not an error.
    pub(crate) fn remove(&self) -> io::Result<bool> {
        match fs::remove_dir_all(&self.dir) {
            Ok(()) => Ok(true),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(false),
            Err(error) => Err(error),
        }
    }

    /// Held while the state is read and written. The OS frees it when the
    /// file closes, also when the process ends in the middle.
    fn lock(&self) -> io::Result<fs::File> {
        fs::create_dir_all(&self.dir)?;
        let file = fs::OpenOptions::new()
            .create(true)
            .truncate(false)
            .write(true)
            .open(self.dir.join("state.lock"))?;
        file.lock()?;
        Ok(file)
    }
}

/// Writes a file that only the user reads: it holds the API key.
fn write_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    let mut options = fs::OpenOptions::new();
    options.write(true).create(true).truncate(true);
    #[cfg(unix)]
    {
        use std::os::unix::fs::OpenOptionsExt;
        options.mode(0o600);
    }
    io::Write::write_all(&mut options.open(path)?, bytes)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_state_is_kept_between_two_processes_and_is_private() {
        let home = tempfile::tempdir().unwrap();
        // Nothing kept yet: nothing is made.
        assert_eq!(Store::new(home.path()).load().unwrap(), State::default());
        assert!(!crate::layout::rooms_dir(home.path()).exists());

        Store::new(home.path())
            .update(|state| {
                state
                    .session("s1", "/w/blog", "claude")
                    .joined
                    .insert("r1".into(), 4);
            })
            .unwrap();
        let state = Store::new(home.path()).load().unwrap();
        assert_eq!(state.sessions["s1"].joined["r1"], 4);
        assert_eq!(state.sessions["s1"].folder, "/w/blog");
        #[cfg(unix)]
        {
            use std::os::unix::fs::PermissionsExt;
            let path = crate::layout::rooms_dir(home.path()).join("state.json");
            assert_eq!(
                fs::metadata(path).unwrap().permissions().mode() & 0o777,
                0o600
            );
        }

        assert!(Store::new(home.path()).remove().unwrap());
        assert!(!Store::new(home.path()).remove().unwrap());
    }

    #[test]
    fn a_session_keeps_its_folder_and_old_sessions_are_forgotten() {
        let mut state = State::default();
        state.session("old", "/w/old", "codex").seen = 1;
        state.session("s1", "/w/blog", "claude");
        assert!(!state.sessions.contains_key("old"));
        // Seen again from another folder: it is the session of the first.
        assert_eq!(state.session("s1", "/w/other", "codex").folder, "/w/blog");
        assert_eq!(state.sessions["s1"].harness, "claude");
    }
}
