//! What the menu of the tray icon shows of the Claude Code sessions. A read
//! of the sessions can take a while (the first one hashes every file), so
//! it runs on a thread of its own: at the start, every few minutes, and
//! after each action of the menu. The menu takes the last read, with the
//! progress of an upload as it is now.
//!
//! After each read the tray icon may offer the review, once for each
//! context ([`crate::sessions::take_offer`]).

use std::path::{Path, PathBuf};
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, MutexGuard, PoisonError};
use std::time::Duration;

use super::model::Sessions;
use crate::contexts;
use crate::sessions::{self, Outcome, Overview, Progress};

/// How long a read stays the last one when nothing wakes the watch.
const READ_INTERVAL: Duration = Duration::from_secs(5 * 60);

/// The last read of the sessions of the current context.
pub struct Watch {
    home: PathBuf,
    read: Mutex<Option<Read>>,
    wake: Mutex<Sender<()>>,
}

struct Read {
    /// The id of the context that it read.
    context: String,
    /// `None`: the read failed.
    overview: Option<Overview>,
}

impl Watch {
    /// Starts the reads. `offer` runs on the thread of the reads when the
    /// review is to be offered.
    pub fn start(home: &Path, offer: impl Fn() + Send + 'static) -> Arc<Self> {
        let (wake, woken) = mpsc::channel();
        let watch = Arc::new(Self {
            home: home.to_owned(),
            read: Mutex::new(None),
            wake: Mutex::new(wake),
        });
        let reading = Arc::clone(&watch);
        std::thread::spawn(move || {
            loop {
                reading.read_now();
                if sessions::take_offer(&reading.home) {
                    offer();
                }
                match woken.recv_timeout(READ_INTERVAL) {
                    Ok(()) => while woken.try_recv().is_ok() {},
                    Err(RecvTimeoutError::Timeout) => {}
                    Err(RecvTimeoutError::Disconnected) => return,
                }
            }
        });
        watch
    }

    /// Reads the sessions again now: an action may have changed them, or
    /// the current context.
    pub fn wake(&self) {
        let _ = self
            .wake
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .send(());
    }

    /// The line of the menu now.
    pub fn line(&self) -> Sessions {
        let Some(context) = current_id(&self.home) else {
            return Sessions::Hidden;
        };
        let read = self.lock();
        match read.as_ref() {
            Some(read) if read.context == context => line_of(
                read.overview.as_ref(),
                sessions::current_progress(&self.home).as_ref(),
            ),
            // The first read, or the first after a switch, is in work.
            _ => Sessions::Reading,
        }
    }

    fn read_now(&self) {
        let Some(context) = current_id(&self.home) else {
            *self.lock() = None;
            return;
        };
        let overview = sessions::overview(&self.home)
            .inspect_err(|error| tracing::warn!(%error, "the sessions could not be read"))
            .ok();
        *self.lock() = Some(Read { context, overview });
    }

    fn lock(&self) -> MutexGuard<'_, Option<Read>> {
        self.read.lock().unwrap_or_else(PoisonError::into_inner)
    }
}

fn current_id(home: &Path) -> Option<String> {
    let contexts = contexts::load(home).ready().ok()?;
    Some(contexts.current()?.id.clone())
}

/// The line of a read and of the progress of the last upload. No line
/// when the read failed, and when this computer has no session. A computer
/// that is not signed in has the line too: the upload signs it in.
fn line_of(overview: Option<&Overview>, progress: Option<&Progress>) -> Sessions {
    let Some(overview) = overview else {
        return Sessions::Hidden;
    };
    let total = overview.new
        + overview.changed
        + overview.waiting
        + overview.uploaded
        + overview.excluded
        + overview.later;
    if total == 0 {
        return Sessions::Hidden;
    }
    let running = progress.filter(|progress| progress.is_running());
    Sessions::Ready {
        to_review: overview.new + overview.changed,
        waiting: overview.waiting,
        uploading: running.map(|progress| {
            (
                progress.sessions_done + progress.sessions_failed,
                progress.sessions_total,
            )
        }),
        failed: running.is_none()
            && progress.is_some_and(|progress| progress.outcome != Some(Outcome::Done)),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn overview() -> Overview {
        Overview {
            new: 2,
            changed: 1,
            waiting: 4,
            uploaded: 5,
            excluded: 1,
            later: 0,
            reviewed: true,
            signed_in: true,
        }
    }

    #[test]
    fn the_line_counts_what_waits_for_the_review_and_for_the_upload() {
        assert_eq!(
            line_of(Some(&overview()), None),
            Sessions::Ready {
                to_review: 3,
                waiting: 4,
                uploading: None,
                failed: false,
            }
        );
    }

    #[test]
    fn no_line_without_a_read_or_a_session() {
        assert_eq!(line_of(None, None), Sessions::Hidden);
        let not_signed_in = Overview {
            signed_in: false,
            ..overview()
        };
        assert!(matches!(
            line_of(Some(&not_signed_in), None),
            Sessions::Ready { .. }
        ));
        let none = Overview {
            signed_in: true,
            ..Overview::default()
        };
        assert_eq!(line_of(Some(&none), None), Sessions::Hidden);
    }

    #[test]
    fn an_upload_that_ended_without_sending_everything_shows_as_failed() {
        let ended = |outcome| Progress {
            finished_at: Some("2026-12-15T10:00:00Z".to_owned()),
            outcome,
            ..Progress::default()
        };
        let failed = |progress: &Progress| match line_of(Some(&overview()), Some(progress)) {
            Sessions::Ready { failed, .. } => failed,
            other => panic!("{other:?}"),
        };
        assert!(!failed(&ended(Some(Outcome::Done))));
        assert!(failed(&ended(Some(Outcome::SomeFailed))));
        assert!(failed(&ended(Some(Outcome::Stopped))));
    }

    #[test]
    fn a_running_upload_shows_how_far_it_is() {
        let running = Progress {
            pid: std::process::id(),
            sessions_total: 10,
            sessions_done: 3,
            sessions_failed: 1,
            ..Progress::default()
        };
        assert_eq!(
            line_of(Some(&overview()), Some(&running)),
            Sessions::Ready {
                to_review: 3,
                waiting: 4,
                uploading: Some((4, 10)),
                failed: false,
            }
        );
    }
}
