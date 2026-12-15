//! A run that the OS started with no terminal: for an `archestra://` link or
//! a double-click on the downloaded program, on Windows. No terminal window
//! opens for it. The tray icon takes the link, or the setup's connect, and
//! shows it; this is what such a run has where the tray icon does not
//! start. It asks nothing, keeps its lines, and says its end in a dialog.

use crate::connect::terminal::{Choice, Terminal};

/// Closes the console that Windows made for this process alone (Windows
/// before 11 version 24H2 makes one for every start with no terminal). A
/// console that a terminal shares stays.
#[cfg(windows)]
pub fn close_own_console() {
    crate::bridge::win32::close_own_console();
}

/// For a command that a person reads in a terminal: started with no
/// console (the Run dialog, a shortcut), it gets a console window, as every
/// console program did before Windows left it out.
#[cfg(windows)]
pub fn open_console_for_a_person() {
    crate::bridge::win32::open_console_for_a_person();
}

/// The end of a run with no terminal, for a dialog.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct End {
    /// What went wrong, or the last line of the run.
    pub text: String,
    /// Every line of the run, when there is more than the text.
    pub details: Vec<String>,
}

/// The terminal of a run with no terminal. `show` shows its end, once.
pub struct WindowlessTerminal<S: FnMut(&End)> {
    /// The lines in their order; `true`: about something that went wrong.
    lines: Vec<(bool, String)>,
    shown: bool,
    show: S,
}

impl<S: FnMut(&End)> WindowlessTerminal<S> {
    pub fn new(show: S) -> Self {
        Self {
            lines: Vec::new(),
            shown: false,
            show,
        }
    }

    /// After the run: a run that failed says why, also when it ended
    /// before it came to its end.
    pub fn finish(&mut self, failed: bool) {
        if failed {
            self.end_of_window();
        }
    }

    fn end(&self) -> Option<End> {
        let warned: Vec<&str> = self
            .lines
            .iter()
            .filter(|(warn, _)| *warn)
            .map(|(_, line)| line.as_str())
            .collect();
        let text = if warned.is_empty() {
            self.lines.last()?.1.clone()
        } else {
            warned.join("\n")
        };
        let details = if self.lines.len() > 1 {
            self.lines.iter().map(|(_, line)| line.clone()).collect()
        } else {
            Vec::new()
        };
        Some(End { text, details })
    }
}

impl<S: FnMut(&End)> Terminal for WindowlessTerminal<S> {
    /// No person answers here: a run that must ask stops and says so.
    fn is_interactive(&self) -> bool {
        false
    }

    fn say(&mut self, line: &str) {
        if !line.is_empty() {
            tracing::info!("{line}");
            self.lines.push((false, line.to_owned()));
        }
    }

    fn warn(&mut self, line: &str) {
        tracing::warn!("{line}");
        self.lines.push((true, line.to_owned()));
    }

    fn choose(&mut self, _choices: &mut [Choice], _action: &str) -> bool {
        false
    }

    fn confirm(&mut self, _question: &str, _default_yes: bool) -> bool {
        false
    }

    fn ask(&mut self, _question: &str) -> Option<String> {
        None
    }

    fn end_of_window(&mut self) {
        if self.shown {
            return;
        }
        if let Some(end) = self.end() {
            self.shown = true;
            (self.show)(&end);
        }
    }
}

#[cfg(test)]
mod tests {
    use std::cell::RefCell;

    use super::*;

    fn run(lines: impl FnOnce(&mut dyn Terminal), failed: bool) -> Vec<End> {
        let shown = RefCell::new(Vec::new());
        let mut terminal =
            WindowlessTerminal::new(|end: &End| shown.borrow_mut().push(end.clone()));
        lines(&mut terminal);
        terminal.finish(failed);
        drop(terminal);
        shown.into_inner()
    }

    #[test]
    fn the_end_is_the_last_line_with_the_run_under_it() {
        let shown = run(
            |terminal| {
                terminal.say("archestra is installed.");
                terminal.say("");
                terminal.say("Archestra is set up on this computer.");
                terminal.end_of_window();
            },
            false,
        );
        assert_eq!(
            shown,
            [End {
                text: "Archestra is set up on this computer.".to_owned(),
                details: vec![
                    "archestra is installed.".to_owned(),
                    "Archestra is set up on this computer.".to_owned(),
                ],
            }]
        );
    }

    #[test]
    fn what_went_wrong_is_the_text() {
        let shown = run(
            |terminal| {
                terminal.say("Connecting Claude Code.");
                terminal.warn("archestra could not reach Archestra.");
                terminal.say("Nothing was changed.");
                terminal.end_of_window();
            },
            true,
        );
        // Once: the end of the run showed it already.
        assert_eq!(shown.len(), 1);
        assert_eq!(shown[0].text, "archestra could not reach Archestra.");
        assert_eq!(shown[0].details.len(), 3);
    }

    #[test]
    fn one_line_has_no_details() {
        let shown = run(
            |terminal| {
                terminal.warn("archestra cannot open this link.");
                terminal.end_of_window();
            },
            true,
        );
        assert_eq!(
            shown,
            [End {
                text: "archestra cannot open this link.".to_owned(),
                details: Vec::new(),
            }]
        );
    }

    #[test]
    fn a_run_that_failed_before_its_end_says_why() {
        let shown = run(
            |terminal| terminal.warn("archestra could not install itself."),
            true,
        );
        assert_eq!(shown.len(), 1);
        assert_eq!(shown[0].text, "archestra could not install itself.");
    }

    #[test]
    fn a_run_that_the_tray_icon_took_shows_nothing() {
        // No end of a window, no failure: the tray icon shows the run.
        let shown = run(
            |terminal| terminal.say("The tray icon took the link."),
            false,
        );
        assert!(shown.is_empty());
        // And a run with no line has nothing to show.
        assert!(run(|terminal| terminal.end_of_window(), true).is_empty());
    }

    #[test]
    fn it_asks_nothing() {
        let mut terminal = WindowlessTerminal::new(|_: &End| {});
        assert!(!terminal.is_interactive());
        assert!(!terminal.confirm("Add it?", true));
        assert_eq!(terminal.ask("Which?"), None);
        assert!(!terminal.choose(&mut [], "connect"));
    }
}
