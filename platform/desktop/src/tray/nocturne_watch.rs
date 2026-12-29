//! The Nocturne proposals whose Apply button was clicked on their page: a
//! long poll that Archestra answers as soon as one waits for this computer,
//! as the MCP bridge waits for its MCP messages. Each is written to the
//! files here at once ([`crate::nocturne::apply_waiting`]), and then
//! `changed` brings the menu up to date.
//!
//! The polls carry the device key, which is in the credential store of the
//! system: the tray icon does not read it (on macOS its app is another
//! program than `archestra` for the Keychain, which would ask the person for
//! their password). So `archestra nocturne watch` polls, as a child of the
//! tray icon, and prints a line for each apply. Its stdin is a pipe that
//! ends with the tray icon, and so does it.
//!
//! An agent with the local API that says that it waits for the proposals
//! ([`crate::agent::api::takes_the_proposals`]) applies them itself: the
//! tray icon starts no watch then, and a watch that runs ends when it sees
//! one. So the watch runs only with no agent, next to the agent of an
//! older program, or next to one that cannot reach Archestra or read the
//! device key where this session can (a proxy or a credential store that
//! only the session has).

use std::io::{BufRead, BufReader};
use std::path::Path;
use std::process::{Command, Stdio};
use std::time::Duration;

/// The pause before the watch starts again after it ended.
const RESTART: Duration = Duration::from_secs(15);

/// Starts the watch where no agent waits for the proposals, and starts it
/// again whenever it ended and none does.
pub fn start(home: &Path, changed: impl Fn() + Send + 'static) {
    let home = home.to_owned();
    std::thread::spawn(move || {
        loop {
            if !crate::agent::api::takes_the_proposals(&home)
                && let Err(error) = watch(&home, &changed)
            {
                tracing::warn!(%error, "the tray icon cannot wait for Nocturne proposals");
            }
            std::thread::sleep(RESTART);
        }
    });
}

/// One run of `archestra nocturne watch`, until it ends.
fn watch(home: &Path, changed: &impl Fn()) -> std::io::Result<()> {
    let mut command = Command::new(super::program_to_start(home));
    command
        .args(["nocturne", "watch"])
        // Held until the watch ends: the pipe ends with the tray icon.
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(windows)]
    {
        use std::os::windows::process::CommandExt;
        // A run from the tray icon never opens a console window.
        command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
    }
    let mut child = command.spawn()?;
    let _stdin = child.stdin.take();
    if let Some(stdout) = child.stdout.take() {
        for line in BufReader::new(stdout).lines() {
            if line?.trim() == "applied" {
                changed();
            }
        }
    }
    let status = child.wait()?;
    tracing::debug!(%status, "the watch of the Nocturne proposals ended");
    Ok(())
}
