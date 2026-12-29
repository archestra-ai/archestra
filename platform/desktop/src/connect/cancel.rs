//! The cancel of a connect or a disconnect: `archestra connect`, `archestra
//! disconnect`, and `archestra context use`, `connect` and `disconnect`.
//!
//! The person asks for it: with Cancel in the window of the tray icon,
//! which writes the line `cancel` to the run's stdin (`--cancel-on-stdin`),
//! or with Ctrl+C in a terminal for `archestra connect --all` and
//! `--again`. The run does not end where it stands: it finishes the client
//! it works on, takes back what it did, and then ends. A second Ctrl+C ends
//! it at once.

use std::io::BufRead;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};

/// The line on stdin that asks the run to cancel.
pub const CANCEL_LINE: &str = "cancel";

/// The option of those commands that makes the run read stdin for it.
pub const CANCEL_OPTION: &str = "--cancel-on-stdin";

/// The exit code of a run that a second Ctrl+C ended, as a shell gives it.
const INTERRUPTED: i32 = 130;

/// The person asked the run to cancel, or did not. A clone is the same
/// request.
#[derive(Debug, Clone, Default)]
pub struct CancelRequest {
    asked: Arc<AtomicBool>,
}

impl CancelRequest {
    pub fn request(&self) {
        self.asked.store(true, Ordering::SeqCst);
    }

    pub fn is_requested(&self) -> bool {
        self.asked.load(Ordering::SeqCst)
    }

    /// Reads stdin from a thread until the line [`CANCEL_LINE`] comes: that
    /// is the request. The end of stdin is none.
    pub fn listen_on_stdin(&self) {
        let request = self.clone();
        let listen = move || {
            for line in std::io::stdin().lock().lines() {
                match line {
                    Ok(line) if line.trim() == CANCEL_LINE => return request.request(),
                    Ok(_) => {}
                    Err(_) => return,
                }
            }
        };
        if let Err(error) = std::thread::Builder::new()
            .name("cancel".to_owned())
            .spawn(listen)
        {
            tracing::warn!(%error, "the run cannot listen for a cancel");
        }
    }

    /// Ctrl+C is the request. A second one ends the program at once.
    pub fn listen_for_interrupt(&self) {
        let request = self.clone();
        let listen = move || {
            let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
                .enable_all()
                .build()
            else {
                return;
            };
            runtime.block_on(async {
                if tokio::signal::ctrl_c().await.is_err() {
                    return;
                }
                request.request();
                if tokio::signal::ctrl_c().await.is_ok() {
                    std::process::exit(INTERRUPTED);
                }
            });
        };
        if let Err(error) = std::thread::Builder::new()
            .name("interrupt".to_owned())
            .spawn(listen)
        {
            tracing::warn!(%error, "the run cannot listen for Ctrl+C");
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_clone_is_the_same_request() {
        let request = CancelRequest::default();
        let other = request.clone();
        assert!(!request.is_requested() && !other.is_requested());
        other.request();
        assert!(request.is_requested());
    }
}
