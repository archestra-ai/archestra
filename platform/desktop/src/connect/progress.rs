//! Where the lines of a run go: the `say` line of each step, notes,
//! warnings and the output of commands. The command line prints them; a
//! test keeps them with [`Recorder`]. The events of a run ([`Event`]: the
//! approval, each part of a setup, the sign-in) go the same way: only
//! `--events` prints them.

use std::sync::Mutex;

use super::events::Event;

/// One line for the terminal. Secrets are already replaced.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Line {
    /// What a step is about to do.
    Say(String),
    /// Something that went well.
    Ok(String),
    /// Something to know.
    Info(String),
    /// Something that did not work; the run goes on.
    Warn(String),
    /// A line of a command's output.
    Output(String),
}

impl Line {
    pub fn text(&self) -> &str {
        match self {
            Self::Say(text)
            | Self::Ok(text)
            | Self::Info(text)
            | Self::Warn(text)
            | Self::Output(text) => text,
        }
    }
}

pub trait Progress: Send + Sync {
    fn line(&self, line: Line);
    /// An event of the run. The lines of a person's terminal have none.
    fn event(&self, _event: &Event) {}
}

/// Shows nothing.
pub struct Quiet;

impl Progress for Quiet {
    fn line(&self, _line: Line) {}
}

/// Keeps every line, for tests.
#[derive(Default)]
pub struct Recorder {
    lines: Mutex<Vec<Line>>,
    events: Mutex<Vec<Event>>,
}

impl Recorder {
    pub fn lines(&self) -> Vec<Line> {
        self.lines
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    /// The events, in order.
    pub fn events(&self) -> Vec<Event> {
        self.events
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .clone()
    }

    /// The lines as one text, one per line.
    pub fn text(&self) -> String {
        self.lines()
            .iter()
            .map(Line::text)
            .collect::<Vec<_>>()
            .join("\n")
    }
}

impl Progress for Recorder {
    fn line(&self, line: Line) {
        self.lines
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .push(line);
    }

    fn event(&self, event: &Event) {
        self.events
            .lock()
            .unwrap_or_else(std::sync::PoisonError::into_inner)
            .push(event.clone());
    }
}
