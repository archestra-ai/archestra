//! The real [`Program`]: the program itself, as a child process with no
//! window, its output read line by line as it comes.

use std::io::{BufRead, BufReader, Read, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::mpsc::{self, RecvTimeoutError};
use std::time::{Duration, Instant};

use super::actions::{Cancel, Line, Program, Ran};
use crate::connect::cancel::CANCEL_LINE;

/// How often a run is looked at, for its end and for a cancel.
const POLL_INTERVAL: Duration = Duration::from_millis(100);
/// How long the output of a run that ended may take to come. A process that
/// the run started and that got its output streams keeps them open: the
/// lines up to here are the run's.
const DRAIN: Duration = Duration::from_secs(1);
/// How long a run that was asked to cancel may take to put back what it
/// changed. After it, the run is ended where it stands.
const TAKE_BACK_LIMIT: Duration = Duration::from_secs(300);

/// Runs `program` with the arguments of a command.
#[derive(Debug, Clone)]
pub struct ChildProgram {
    program: PathBuf,
}

impl ChildProgram {
    pub fn new(program: PathBuf) -> Self {
        Self { program }
    }
}

enum Event {
    Line(Line),
    Closed,
}

impl Program for ChildProgram {
    fn run(&self, arguments: &[String], cancel: &Cancel) -> Ran {
        self.run_watched(arguments, cancel, &mut |_| {})
    }

    fn answers(&self, base_url: &str) -> Option<bool> {
        Some(super::snapshot::answers(base_url))
    }

    fn offers_credential(&self, base_url: &str) -> Option<bool> {
        super::snapshot::offers_credential(base_url)
    }

    /// `archestra app`, with what it says in the tray's log.
    #[cfg(target_os = "macos")]
    fn start_app_window(&self) -> std::io::Result<()> {
        let log = std::env::home_dir()
            .and_then(|home| {
                std::fs::OpenOptions::new()
                    .append(true)
                    .open(crate::layout::tray_log_path(&home))
                    .ok()
            })
            .map_or_else(Stdio::null, Stdio::from);
        crate::local::start_window_of(&self.program, log)
    }

    fn run_watched(
        &self,
        arguments: &[String],
        cancel: &Cancel,
        each: &mut dyn FnMut(&Line),
    ) -> Ran {
        let mut command = Command::new(&self.program);
        command
            .args(arguments)
            // A run that Cancel asks first hears it on its stdin.
            .stdin(if cancel.asks_first() {
                Stdio::piped()
            } else {
                Stdio::null()
            })
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        // The run finds the apps' commands where a terminal does.
        if let Some(path) = crate::user_path::path() {
            command.env("PATH", path);
        }
        // And Codex's settings where Codex in a terminal reads them.
        if let Some(folder) = crate::user_path::codex_home() {
            command.env(crate::connect::paths::CODEX_HOME, folder);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // A run from the tray icon never opens a console window.
            command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
        }
        let mut child = match command.spawn() {
            Ok(child) => child,
            Err(error) => {
                let line = Line {
                    text: format!("archestra could not start: {error}."),
                    error: true,
                };
                each(&line);
                return Ran {
                    code: None,
                    lines: vec![line],
                    cancelled: false,
                };
            }
        };
        let (sender, events) = mpsc::channel();
        if let Some(stdout) = child.stdout.take() {
            read_lines(stdout, false, sender.clone());
        }
        if let Some(stderr) = child.stderr.take() {
            read_lines(stderr, true, sender);
        }

        let mut lines = Vec::new();
        let mut open = 2;
        let mut take = |event: Event, lines: &mut Vec<Line>, open: &mut i32| match event {
            Event::Line(line) => {
                each(&line);
                lines.push(line);
            }
            Event::Closed => *open -= 1,
        };
        let mut stdin = child.stdin.take();
        // When the run was asked to cancel.
        let mut asked: Option<Instant> = None;
        let mut cancelled = false;
        let code = loop {
            // The lines as they come; the end and a cancel at least at each
            // interval.
            if open > 0 {
                match events.recv_timeout(POLL_INTERVAL) {
                    Ok(event) => take(event, &mut lines, &mut open),
                    Err(RecvTimeoutError::Timeout) => {}
                    Err(RecvTimeoutError::Disconnected) => open = 0,
                }
            } else {
                std::thread::sleep(POLL_INTERVAL);
            }
            match child.try_wait() {
                Ok(Some(status)) => {
                    // A run that ended well did all its work before it
                    // heard the cancel.
                    cancelled = asked.is_some() && !status.success();
                    break status.code();
                }
                Ok(None) if cancel.is_cancelled() => {
                    // Asked once: the run takes back what it did, and ends
                    // by itself.
                    if cancel.asks_first() && asked.is_none() {
                        let heard = stdin.as_mut().is_some_and(|stdin| {
                            writeln!(stdin, "{CANCEL_LINE}")
                                .and_then(|()| stdin.flush())
                                .is_ok()
                        });
                        if heard {
                            asked = Some(Instant::now());
                            continue;
                        }
                    }
                    if asked.is_some_and(|at| at.elapsed() < TAKE_BACK_LIMIT) {
                        continue;
                    }
                    let _ = child.kill();
                    let _ = child.wait();
                    cancelled = true;
                    break None;
                }
                Ok(None) => {}
                Err(error) => {
                    tracing::warn!(%error, "a run of the tray icon cannot be waited for");
                    let _ = child.kill();
                    break None;
                }
            }
        };

        let deadline = Instant::now() + DRAIN;
        while open > 0 {
            match events.recv_timeout(deadline.saturating_duration_since(Instant::now())) {
                Ok(event) => take(event, &mut lines, &mut open),
                Err(_) => break,
            }
        }
        Ran {
            code,
            lines,
            cancelled,
        }
    }
}

/// Sends each line of `stream` to `sender`, then [`Event::Closed`].
fn read_lines(stream: impl Read + Send + 'static, error: bool, sender: mpsc::Sender<Event>) {
    std::thread::spawn(move || {
        let mut reader = BufReader::new(stream);
        let mut bytes = Vec::new();
        loop {
            bytes.clear();
            match reader.read_until(b'\n', &mut bytes) {
                Ok(0) | Err(_) => break,
                Ok(_) => {
                    let text = String::from_utf8_lossy(&bytes)
                        .trim_end_matches(['\r', '\n'])
                        .to_owned();
                    if sender.send(Event::Line(Line { text, error })).is_err() {
                        return;
                    }
                }
            }
        }
        let _ = sender.send(Event::Closed);
    });
}

#[cfg(all(test, unix))]
mod tests {
    use super::*;

    fn shell(script: &str, cancel: &Cancel) -> Ran {
        ChildProgram::new(PathBuf::from("/bin/sh"))
            .run(&["-c".to_owned(), script.to_owned()], cancel)
    }

    /// A run that Cancel asks first hears the line on its stdin, does what
    /// it has to do, and ends by itself.
    #[test]
    fn a_run_that_is_asked_to_cancel_ends_by_itself() {
        let cancel = Cancel::asking();
        let asks = cancel.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(300));
            asks.cancel();
        });
        let ran = shell(
            "read line; echo \"heard $line\"; sleep 0.3; echo 'put back'; exit 1",
            &cancel,
        );
        assert!(ran.cancelled);
        assert_eq!(ran.code, Some(1));
        let said: Vec<&str> = ran.lines.iter().map(|line| line.text.as_str()).collect();
        assert_eq!(said, ["heard cancel", "put back"]);
    }

    /// A run that ended well before it heard the cancel did its work.
    #[test]
    fn a_run_that_ends_well_was_not_cancelled() {
        let cancel = Cancel::asking();
        let asks = cancel.clone();
        std::thread::spawn(move || {
            std::thread::sleep(Duration::from_millis(200));
            asks.cancel();
        });
        let ran = shell("sleep 0.6; echo done", &cancel);
        assert!(!ran.cancelled);
        assert_eq!(ran.code, Some(0));
    }

    #[test]
    fn a_run_gives_its_code_and_its_lines() {
        let ran = shell(
            "echo one; echo two >&2; echo three; exit 3",
            &Cancel::default(),
        );
        assert_eq!(ran.code, Some(3));
        assert!(!ran.cancelled);
        let of = |error: bool| -> Vec<&str> {
            ran.lines
                .iter()
                .filter(|line| line.error == error)
                .map(|line| line.text.as_str())
                .collect()
        };
        assert_eq!(of(false), ["one", "three"]);
        assert_eq!(of(true), ["two"]);
    }

    #[test]
    fn a_cancel_ends_the_run() {
        let started = Instant::now();
        let ran = shell(
            "echo waiting; exec sleep 30",
            &Cancel::after(Duration::from_millis(300)),
        );
        assert!(ran.cancelled);
        assert_eq!(ran.code, None);
        assert!(started.elapsed() < Duration::from_secs(10));
    }

    #[test]
    fn each_line_comes_while_the_run_goes_on() {
        let started = Instant::now();
        let mut seen = Vec::new();
        let ran = ChildProgram::new(PathBuf::from("/bin/sh")).run_watched(
            &["-c".to_owned(), "echo one; sleep 2; echo two".to_owned()],
            &Cancel::default(),
            &mut |line| seen.push((line.text.clone(), started.elapsed())),
        );
        assert_eq!(ran.code, Some(0));
        assert_eq!(
            seen.iter()
                .map(|(text, _)| text.as_str())
                .collect::<Vec<_>>(),
            ["one", "two"]
        );
        assert!(seen[0].1 < Duration::from_millis(1500), "before the end");
        assert_eq!(ran.lines.len(), 2);
    }

    #[test]
    fn a_program_that_is_not_there_is_a_failure_with_a_line() {
        let ran = ChildProgram::new(PathBuf::from("/nonexistent/archestra"))
            .run(&["update".to_owned()], &Cancel::default());
        assert_eq!(ran.code, None);
        assert!(ran.lines[0].text.starts_with("archestra could not start: "));
    }
}
