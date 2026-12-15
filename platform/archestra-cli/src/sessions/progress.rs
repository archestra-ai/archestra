//! `progress.json`: how the upload that runs, or ran last, stands. The
//! upload writes it as it goes; `archestra sessions status` and the tray
//! icon read it, whichever of them started the upload.

use std::path::Path;
use std::time::SystemTime;

use serde::{Deserialize, Serialize};

use super::store::{Store, read_json, write_json};
use crate::bridge::timestamp;

/// How an upload ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub enum Outcome {
    /// Every session it had to send is on Archestra.
    Done,
    /// Some sessions were not taken; the others are on Archestra.
    SomeFailed,
    /// Archestra did not answer, or took no token: the next upload goes on.
    Stopped,
}

#[derive(Debug, Clone, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Progress {
    /// The process of the upload.
    pub pid: u32,
    pub started_at: String,
    /// None while it runs.
    #[serde(default)]
    pub finished_at: Option<String>,
    pub sessions_total: usize,
    pub sessions_done: usize,
    #[serde(default)]
    pub sessions_failed: usize,
    pub bytes_total: u64,
    pub bytes_done: u64,
    /// The title of the session it sends now.
    #[serde(default)]
    pub current: Option<String>,
    /// Why the last session or call that failed did.
    #[serde(default)]
    pub last_error: Option<String>,
    #[serde(default)]
    pub outcome: Option<Outcome>,
}

impl Progress {
    pub(crate) fn start() -> Self {
        Self {
            pid: std::process::id(),
            started_at: timestamp::format(SystemTime::now()),
            ..Self::default()
        }
    }

    /// The upload still runs: it did not end, and its process is there.
    pub fn is_running(&self) -> bool {
        self.finished_at.is_none() && crate::connect::files::is_running(self.pid)
    }

    pub(crate) fn finish(&mut self, outcome: Outcome) {
        self.current = None;
        self.outcome = Some(outcome);
        self.finished_at = Some(timestamp::format(SystemTime::now()));
    }

    /// One line for a person: how far it is, or how it ended.
    pub fn line(&self) -> String {
        let sessions = |n: usize| plural(n, "session");
        if self.is_running() {
            let mut line = format!(
                "Uploading {} of {}: {} of {}.",
                self.sessions_done,
                sessions(self.sessions_total),
                size(self.bytes_done),
                size(self.bytes_total)
            );
            if let Some(title) = &self.current {
                line += &format!(" Now: {title}.");
            }
            return line;
        }
        let when = self
            .finished_at
            .as_deref()
            .map(shown_time)
            .unwrap_or_default();
        match self.outcome {
            Some(Outcome::Done) => format!(
                "The last upload sent {} at {when}.",
                sessions(self.sessions_done)
            ),
            Some(Outcome::SomeFailed) => {
                let mut line = format!(
                    "The last upload sent {} at {when}.",
                    sessions(self.sessions_done)
                );
                if self.sessions_failed > 0 {
                    line += &format!(" {} did not go.", sessions(self.sessions_failed));
                }
                if let Some(error) = &self.last_error {
                    line += &format!(" {error}");
                }
                line
            }
            Some(Outcome::Stopped) | None => format!(
                "The last upload stopped after {}: {}",
                sessions(self.sessions_done),
                self.last_error
                    .as_deref()
                    .unwrap_or("the program ended before the upload did.")
            ),
        }
    }
}

/// The progress of the upload of a context, if one ran.
pub(crate) fn read(store: &Store) -> Option<Progress> {
    read_json(&store.progress_path()).ok().flatten()
}

pub(crate) fn write(store: &Store, progress: &Progress) {
    // The upload goes on when its progress cannot be written.
    if let Err(error) = write_json(&store.progress_path(), progress) {
        tracing::warn!(%error, "the progress of the upload was not written");
    }
}

/// "1 session", "3 sessions".
pub(crate) fn plural(count: usize, word: &str) -> String {
    if count == 1 {
        format!("1 {word}")
    } else {
        format!("{count} {word}s")
    }
}

/// A size in bytes as a person reads it: `512 KB`, `12.3 MB`, `1.2 GB`.
pub(crate) fn size(bytes: u64) -> String {
    const KB: f64 = 1000.0;
    let bytes = bytes as f64;
    if bytes < KB * KB {
        format!("{} KB", (bytes / KB).ceil())
    } else if bytes < KB * KB * KB {
        format!("{:.1} MB", bytes / (KB * KB))
    } else {
        format!("{:.1} GB", bytes / (KB * KB * KB))
    }
}

/// `2026-01-02T11:00:00Z` as `2026-01-02 11:00`.
pub(crate) fn shown_time(text: &str) -> String {
    let short: String = text.chars().take(16).collect();
    short.replacen('T', " ", 1)
}

/// The progress of `home`'s current context, for the tray icon.
pub fn of_current(home: &Path) -> Option<Progress> {
    let contexts = crate::contexts::load(home).ready().ok()?;
    let context = contexts.current()?;
    read(&Store::of(home, context))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sizes_and_counts_read_as_words() {
        assert_eq!(size(0), "0 KB");
        assert_eq!(size(1), "1 KB");
        assert_eq!(size(12_300_000), "12.3 MB");
        assert_eq!(size(1_200_000_000), "1.2 GB");
        assert_eq!(plural(1, "session"), "1 session");
        assert_eq!(plural(0, "session"), "0 sessions");
        assert_eq!(shown_time("2026-01-02T11:00:00Z"), "2026-01-02 11:00");
    }

    #[test]
    fn the_line_says_how_far_it_is_or_how_it_ended() {
        let mut progress = Progress {
            sessions_total: 3,
            sessions_done: 1,
            bytes_total: 3_000_000,
            bytes_done: 1_000_000,
            current: Some("Fix the build".into()),
            ..Progress::start()
        };
        assert_eq!(
            progress.line(),
            "Uploading 1 of 3 sessions: 1.0 MB of 3.0 MB. Now: Fix the build."
        );
        progress.sessions_done = 3;
        progress.finish(Outcome::Done);
        progress.finished_at = Some("2026-01-02T11:00:00Z".into());
        assert_eq!(
            progress.line(),
            "The last upload sent 3 sessions at 2026-01-02 11:00."
        );
        progress.outcome = Some(Outcome::Stopped);
        progress.last_error = Some("https://a.example did not answer.".into());
        assert_eq!(
            progress.line(),
            "The last upload stopped after 3 sessions: https://a.example did not answer."
        );
    }
}
