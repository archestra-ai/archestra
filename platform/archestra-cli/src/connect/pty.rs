//! A pseudo-terminal that no person sees, for a command that runs only in
//! a terminal (Claude Code's `claude mcp login` refuses to start without
//! one). The command gets a terminal of its own: its input, output and
//! errors are on it, it is the command's controlling terminal, and it has a
//! size. This program reads what the command writes there and types
//! nothing into it.
//!
//! - Linux and macOS: a pseudo-terminal pair, with no echo. The command
//!   starts in a new session. On Linux the end of this program sends it
//!   SIGTERM, and the terminal is not its controlling terminal: a session
//!   leader with one hangs up its own process group when it ends, and that
//!   is where Claude Code starts the browser of its sign-in. macOS has no
//!   such signal: there the terminal is its controlling terminal, and the
//!   end of this program, which closes the main side, hangs it up (SIGHUP).
//! - Windows: a pseudo-console (ConPTY), which shows no window. The command
//!   is in a job object that ends it when this program ends; closing the
//!   pseudo-console ends the console processes that it started.
//!
//! The output carries terminal control sequences: [`LineCutter`] makes
//! plain lines of it.

use std::io;
use std::path::Path;
use std::sync::mpsc::{Receiver, RecvTimeoutError};
use std::time::{Duration, Instant};

use super::cancel::CancelRequest;
use super::command::{CommandEnv, Limited};
use super::plain_lines::LineCutter;

#[cfg(unix)]
mod unix;
#[cfg(windows)]
mod windows;

/// The size of the terminal: wide, so that an address the command prints
/// stays on one line.
pub const COLUMNS: u16 = 240;
pub const ROWS: u16 = 50;

/// How long the lines after the end of the command may take.
const LAST_LINES: Duration = Duration::from_secs(2);

/// How often the end of the command is checked.
const TICK: Duration = Duration::from_millis(50);

/// Runs `program` in a pseudo-terminal, as [`super::command::run_limited`]
/// runs it with none.
pub fn run(
    program: &Path,
    args: &[String],
    env: &CommandEnv,
    limit: Duration,
    cancel: &CancelRequest,
    line: &mut dyn FnMut(&str),
) -> io::Result<Limited> {
    #[cfg(unix)]
    let (mut child, lines) = unix::start(program, args, env)?;
    #[cfg(windows)]
    let (mut child, lines) = windows::start(program, args, env)?;
    wait(&mut child, &lines, limit, cancel, line)
}

/// A command that runs in a pseudo-terminal.
trait Running {
    /// `Some(success)`: it ended.
    fn ended(&mut self) -> io::Result<Option<bool>>;
    /// Ends it now.
    fn end(&mut self);
    /// Its end is known: the terminal goes, and with it the last of the
    /// output.
    fn close(&mut self);
}

/// Waits for the end of the command, for the time limit, or for the
/// request to cancel the run, and passes each line on as it comes.
fn wait(
    child: &mut dyn Running,
    lines: &Receiver<String>,
    limit: Duration,
    cancel: &CancelRequest,
    line: &mut dyn FnMut(&str),
) -> io::Result<Limited> {
    let deadline = Instant::now() + limit;
    let mut reading = true;
    let ended = loop {
        if let Some(success) = child.ended()? {
            break Limited::Ended(success);
        }
        if cancel.is_requested() {
            child.end();
            break Limited::Cancelled;
        }
        let now = Instant::now();
        if now >= deadline {
            child.end();
            break Limited::TimedOut;
        }
        let tick = TICK.min(deadline - now);
        if reading {
            match lines.recv_timeout(tick) {
                Ok(text) => line(&text),
                Err(RecvTimeoutError::Timeout) => {}
                Err(RecvTimeoutError::Disconnected) => reading = false,
            }
        } else {
            std::thread::sleep(tick);
        }
    };
    child.close();
    // The last lines, unless a process that the command started keeps the
    // terminal open.
    let until = Instant::now() + LAST_LINES;
    while let Ok(text) = lines.recv_timeout(until.saturating_duration_since(Instant::now())) {
        line(&text);
    }
    Ok(ended)
}

/// Sends the plain lines of what `read` gives until it gives nothing more.
/// `read` returns `Ok(None)` when there is nothing yet, to look at `stop`.
fn send_lines(
    mut read: impl FnMut(&mut [u8]) -> io::Result<Option<usize>>,
    sender: &std::sync::mpsc::Sender<String>,
    stop: &std::sync::atomic::AtomicBool,
) {
    use std::sync::atomic::Ordering;

    let mut cutter = LineCutter::new();
    let mut buffer = [0u8; 4096];
    // The same line twice in a row is a redraw of the screen.
    let mut last: Option<String> = None;
    let mut send = |text: String| {
        if last.as_ref() != Some(&text) {
            let _ = sender.send(text.clone());
            last = Some(text);
        }
    };
    while !stop.load(Ordering::Relaxed) {
        match read(&mut buffer) {
            Ok(None) => {}
            Ok(Some(0)) | Err(_) => break,
            Ok(Some(count)) => cutter
                .feed(&buffer[..count])
                .into_iter()
                .for_each(&mut send),
        }
    }
    if let Some(text) = cutter.finish() {
        send(text);
    }
}
