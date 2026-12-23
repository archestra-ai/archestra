//! The journal of an app's run: `~/.archestra/connect/journal/<clientId>.json`,
//! mode 0600. It exists only while the app is `applying`, or after an undo
//! failed (`undo_failed`). Each step writes its undo entry here before it
//! changes anything, so that a run that dies can be undone by the next one.
//!
//! Each write is a temporary file, a sync and a rename.

use std::fs;
use std::io;
use std::path::{Path, PathBuf};

use serde::{Deserialize, Serialize};
use serde_json::Value;
use thiserror::Error;

use super::paths::Paths;
use super::plan::PROGRAM_VERSION;
use super::undo::UndoEntry;

pub const JOURNAL_FORMAT: u64 = 1;

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Journal {
    pub format: u64,
    pub client_id: String,
    pub mode: JournalMode,
    pub state: JournalState,
    pub started_at: String,
    pub base_url: String,
    pub setup_id: Option<String>,
    /// What a recovery reports the failed run with.
    pub revoke_token: Option<String>,
    /// The resolved paths of the run, for the commands of an undo.
    pub paths: Paths,
    /// The SHA-256 of the receipt a connect is about to write. When the
    /// receipt file has it, the run committed and is not undone.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub commit: Option<String>,
    pub entries: Vec<JournalEntry>,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum JournalMode {
    Connect,
    Disconnect,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum JournalState {
    #[serde(rename = "applying")]
    Applying,
    #[serde(rename = "undo_failed")]
    UndoFailed,
}

/// One change of a run. `before` puts back the state from right before
/// this run's change (a rollback replays it); `entry` is what the receipt
/// keeps. `before` is `None` when this run changed nothing for the entry
/// (it took over an earlier setup's entry as it was, or the file already
/// had the result).
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct JournalEntry {
    pub step_id: String,
    pub before: Option<UndoEntry>,
    /// `None`: the receipt keeps nothing for this change, because a
    /// disconnect has nothing to undo (the value in place is the user's
    /// own, or an earlier setup's that a disconnect leaves gone).
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub entry: Option<UndoEntry>,
    /// An entry of the earlier setup that this step settled in place: it
    /// put back the value that entry had replaced. The update does not
    /// treat that entry as left over.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub settled: Option<UndoEntry>,
}

impl JournalEntry {
    /// The entry that puts this change back, or else the change itself:
    /// how a message names it.
    pub(crate) fn name(&self) -> Option<String> {
        self.before
            .as_ref()
            .or(self.entry.as_ref())
            .map(ToString::to_string)
    }
}

/// Why the journal of an earlier run cannot be used. The journal holds
/// what that run changed, so nothing is changed until it can be read.
#[derive(Debug, Error)]
pub enum JournalError {
    #[error(
        "An earlier archestra run on {client_id} left its journal {} in format {found}, and this archestra ({PROGRAM_VERSION}) reads format {JOURNAL_FORMAT}. Run `archestra update`, then try again. Nothing was changed.",
        path.display()
    )]
    Newer {
        client_id: String,
        path: PathBuf,
        found: u64,
    },
    #[error(
        "The journal {} of an earlier archestra run on {client_id} could not be read ({reason}). It lists what that run changed, so archestra changes nothing on {client_id} for now. Run `archestra update`, then try again. If the file stays unreadable, move it away to go on: the changes of that run then stay as they are.",
        path.display()
    )]
    Invalid {
        client_id: String,
        path: PathBuf,
        reason: String,
    },
    #[error("The journal {} could not be read: {source}", path.display())]
    Io { path: PathBuf, source: io::Error },
}

pub fn journal_path(home: &Path, client_id: &str) -> PathBuf {
    crate::layout::connect_dir(home)
        .join("journal")
        .join(format!("{client_id}.json"))
}

/// The journal of an app, if one is there.
pub(crate) fn load(home: &Path, client_id: &str) -> Result<Option<Journal>, JournalError> {
    let path = journal_path(home, client_id);
    let text = match fs::read_to_string(&path) {
        Ok(text) => text,
        Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(None),
        Err(source) => return Err(JournalError::Io { path, source }),
    };
    let invalid = |reason: String| JournalError::Invalid {
        client_id: client_id.to_owned(),
        path: path.clone(),
        reason,
    };
    let value: Value = serde_json::from_str(&text).map_err(|error| invalid(error.to_string()))?;
    let found = value.get("format").and_then(Value::as_u64).unwrap_or(0);
    if found > JOURNAL_FORMAT {
        return Err(JournalError::Newer {
            client_id: client_id.to_owned(),
            path,
            found,
        });
    }
    if found != JOURNAL_FORMAT {
        return Err(invalid(format!("its format is {found}")));
    }
    serde_json::from_value(value)
        .map(Some)
        .map_err(|error| invalid(error.to_string()))
}

impl Journal {
    /// Whether a rollback of this journal edits `file`. A command, and the
    /// undo of one, may leave a file as it is.
    pub(crate) fn puts_back(&self, file: &Path) -> bool {
        self.entries
            .iter()
            .filter_map(|entry| entry.before.as_ref())
            .any(|before| !before.is_command() && before.files().iter().any(|named| named == file))
    }

    pub(crate) fn save(&self, home: &Path) -> io::Result<()> {
        let path = journal_path(home, &self.client_id);
        let text = serde_json::to_string_pretty(self).map_err(io::Error::other)?;
        super::files::write_private(&path, text.as_bytes())
    }
}

/// Removes an app's journal. No journal is not an error.
pub(crate) fn remove(home: &Path, client_id: &str) -> io::Result<()> {
    match fs::remove_file(journal_path(home, client_id)) {
        Ok(()) => Ok(()),
        Err(error) if error.kind() == io::ErrorKind::NotFound => Ok(()),
        Err(error) => Err(error),
    }
}

/// A journal being written: the entries of each step (or each undone
/// entry) by index, saved as one list after each change.
pub(crate) struct JournalWriter<'a> {
    home: &'a Path,
    pub journal: Journal,
    slots: Vec<Vec<JournalEntry>>,
}

impl<'a> JournalWriter<'a> {
    /// Starts a journal and writes it.
    pub fn start(home: &'a Path, journal: Journal, slots: usize) -> io::Result<Self> {
        let writer = Self {
            home,
            journal,
            slots: vec![Vec::new(); slots],
        };
        writer.journal.save(home)?;
        Ok(writer)
    }

    /// Sets the entries of one slot, and saves.
    pub fn set(&mut self, slot: usize, entries: Vec<JournalEntry>) -> io::Result<()> {
        if self.slots.len() <= slot {
            self.slots.resize(slot + 1, Vec::new());
        }
        if self.slots[slot] == entries {
            return Ok(());
        }
        self.slots[slot] = entries;
        self.journal.entries = self.slots.iter().flatten().cloned().collect();
        self.journal.save(self.home)
    }

    /// The entries of one slot.
    pub fn slot(&self, slot: usize) -> &[JournalEntry] {
        self.slots.get(slot).map_or(&[], Vec::as_slice)
    }

    /// All entries, in order.
    pub fn entries(&self) -> Vec<JournalEntry> {
        self.slots.iter().flatten().cloned().collect()
    }

    pub fn save(&self) -> io::Result<()> {
        self.journal.save(self.home)
    }
}
