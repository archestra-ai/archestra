//! The offer of the review of the Claude Code sessions: once for each
//! context ([`crate::sessions::take_offer`]). The check looks for the
//! session files, so it runs on a thread of its own: at the start, every
//! few minutes, and after each action of the menu, which may have added a
//! context.

use std::path::Path;
use std::sync::mpsc::{self, RecvTimeoutError, Sender};
use std::sync::{Arc, Mutex, PoisonError};
use std::time::Duration;

use crate::sessions;

/// How long the watch waits when nothing wakes it.
const CHECK_INTERVAL: Duration = Duration::from_secs(5 * 60);

pub struct Watch {
    wake: Mutex<Sender<()>>,
}

impl Watch {
    /// Starts the checks. `offer` runs on the thread of the checks when the
    /// review is to be offered.
    pub fn start(home: &Path, offer: impl Fn() + Send + 'static) -> Arc<Self> {
        let (wake, woken) = mpsc::channel();
        let home = home.to_owned();
        std::thread::spawn(move || {
            loop {
                if sessions::take_offer(&home) {
                    offer();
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

    /// Checks again now: an action may have added a context.
    pub fn wake(&self) {
        let _ = self
            .wake
            .lock()
            .unwrap_or_else(PoisonError::into_inner)
            .send(());
    }
}
