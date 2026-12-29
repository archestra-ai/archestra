//! The Claude Code sessions, off the main thread: the watch counts the
//! sessions the next upload sends, for the menu
//! ([`crate::sessions::refresh_waiting`]), and starts the periodic upload
//! when it is on and 12 hours passed ([`crate::sessions::take_periodic`]).
//! It reads the session files, so it runs on a thread of its own: at the
//! start, every few minutes, and after each action of the menu.

use std::path::Path;
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::{Duration, SystemTime};

use tracing::warn;

use crate::sessions;

/// How long the watch waits when nothing wakes it.
const CHECK_INTERVAL: Duration = Duration::from_secs(5 * 60);

pub struct Watch {
    wake: Mutex<Sender<()>>,
}

impl Watch {
    /// Starts the checks. `periodic` runs on the thread of the checks when
    /// the periodic upload is due ([`super::actions::sessions::periodic`]).
    pub fn start(home: &Path, periodic: impl Fn() + Send + 'static) -> Arc<Self> {
        let (wake, woken) = mpsc::channel();
        let home = home.to_owned();
        std::thread::spawn(move || {
            loop {
                if let Err(error) = sessions::refresh_waiting(&home) {
                    warn!(%error, "archestra could not count the sessions to upload");
                }
                if sessions::take_periodic(&home, SystemTime::now()) {
                    periodic();
                }
                match woken.recv_timeout(CHECK_INTERVAL) {
                    Ok(()) => while woken.try_recv().is_ok() {},
                    Err(RecvTimeoutError::Timeout) => {}
                    Err(RecvTimeoutError::Disconnected) => return,
                }
            }
        });
        Arc::new(Self {
            wake: Mutex::new(wake),
        })
    }

    /// Checks again now: an action may have uploaded sessions or added a
    /// context.
    pub fn wake(&self) {
        let _ = self
            .wake
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .send(());
    }
}
