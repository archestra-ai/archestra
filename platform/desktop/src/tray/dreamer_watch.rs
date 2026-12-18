//! The Dreamer proposals whose Apply button was clicked on their page: a
//! long poll that Archestra answers as soon as one waits for this computer,
//! as the MCP bridge waits for its MCP messages. Each is written to the
//! files here at once ([`crate::dreamer::apply_waiting`]), and then
//! `changed` brings the menu up to date. It runs on a thread of its own for
//! as long as the tray icon runs, with the current context of each turn.

use std::path::Path;
use std::time::Duration;

use crate::contexts;
use crate::dreamer::Handled;
use crate::sessions::api::Api;

/// The wait each poll asks for; Archestra holds it for less, below the
/// timeout of its load balancer.
const WAIT: Duration = Duration::from_secs(30);
/// The pause before the next poll when there is nothing to poll, or the
/// poll or a report failed.
const PAUSE: Duration = Duration::from_secs(15);

/// Starts the polls.
pub fn start(home: &Path, changed: impl Fn() + Send + 'static) {
    let home = home.to_owned();
    std::thread::spawn(move || {
        let Ok(runtime) = tokio::runtime::Builder::new_current_thread()
            .enable_all()
            .build()
        else {
            tracing::warn!("the tray icon cannot wait for Dreamer proposals");
            return;
        };
        let mut handled = Handled::default();
        loop {
            match runtime.block_on(poll_once(&home, &mut handled)) {
                Polled::Applied => changed(),
                Polled::Nothing => {}
                Polled::Pause => std::thread::sleep(PAUSE),
            }
        }
    });
}

enum Polled {
    /// Proposals came and were applied (or failed), and reported.
    Applied,
    /// The wait ended with none.
    Nothing,
    /// No signed-in context, or the poll or a report failed.
    Pause,
}

async fn poll_once(home: &Path, handled: &mut Handled) -> Polled {
    let Some(context) = contexts::load(home)
        .ready()
        .ok()
        .and_then(|contexts| contexts.current().cloned())
    else {
        return Polled::Pause;
    };
    let Ok(api) = Api::new(home, &context) else {
        return Polled::Pause;
    };
    if !api.is_signed_in() {
        return Polled::Pause;
    }
    match api.dreamer_waiting(WAIT).await {
        Ok(proposals) if proposals.is_empty() => Polled::Nothing,
        Ok(proposals) => {
            if crate::dreamer::apply_waiting(home, &api, &proposals, handled).await {
                Polled::Applied
            } else {
                Polled::Pause
            }
        }
        Err(error) => {
            tracing::debug!(%error, "the tray icon could not wait for Dreamer proposals");
            Polled::Pause
        }
    }
}
