//! What `archestra connect` and `archestra disconnect` say and ask. The
//! commands talk through [`Terminal`], so a test can answer for a person.

use std::io::{BufRead, IsTerminal, Write};

use super::progress::{Line, Progress};

/// One row of a checklist.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Choice {
    pub label: String,
    /// What the row says after the label: the status of the app.
    pub detail: String,
    pub ticked: bool,
}

/// The last line of a run in a terminal window of its own: the window
/// stays until the person read it.
pub const PRESS_ENTER: &str = "Press Enter to close this window.";

pub trait Terminal {
    /// A person is at the terminal: questions can be asked.
    fn is_interactive(&self) -> bool;
    /// A line for the person.
    fn say(&mut self, line: &str);
    /// A line about something that went wrong.
    fn warn(&mut self, line: &str);
    /// Lets the person tick and untick the rows. `false`: the person quit.
    fn choose(&mut self, choices: &mut [Choice], action: &str) -> bool;
    /// A yes-or-no question. No answer is `default_yes`.
    fn confirm(&mut self, question: &str, default_yes: bool) -> bool;
    /// A question with a typed answer. None: no answer.
    fn ask(&mut self, question: &str) -> Option<String>;
    /// The end of a run that the OS started for a link or a double-click:
    /// the person reads it before it goes. A terminal window of its own
    /// waits for Enter; a run with no person there has nothing to wait for.
    fn end_of_window(&mut self) {
        if self.is_interactive() {
            self.say("");
            let _ = self.ask(PRESS_ENTER);
        }
    }
}

/// The terminal of this process: lines on stdout, problems on stderr,
/// answers from stdin.
pub struct StdTerminal;

impl StdTerminal {
    fn read_line() -> Option<String> {
        let mut line = String::new();
        match std::io::stdin().lock().read_line(&mut line) {
            Ok(0) | Err(_) => None,
            Ok(_) => Some(line.trim().to_owned()),
        }
    }

    fn prompt(text: &str) {
        print!("{text}");
        let _ = std::io::stdout().flush();
    }
}

impl Terminal for StdTerminal {
    fn is_interactive(&self) -> bool {
        std::io::stdin().is_terminal() && std::io::stdout().is_terminal()
    }

    fn say(&mut self, line: &str) {
        println!("{line}");
    }

    fn warn(&mut self, line: &str) {
        eprintln!("{line}");
    }

    fn choose(&mut self, choices: &mut [Choice], action: &str) -> bool {
        loop {
            for line in checklist_lines(choices) {
                println!("{line}");
            }
            println!();
            Self::prompt(&format!(
                "Type a number to tick or untick an app. Press Enter to {action}, or type q to quit: "
            ));
            let Some(answer) = Self::read_line() else {
                return false;
            };
            match read_answer(&answer, choices.len()) {
                Answer::Done => return true,
                Answer::Quit => return false,
                Answer::Toggle(rows) => {
                    for row in rows {
                        choices[row].ticked = !choices[row].ticked;
                    }
                }
                Answer::Unclear => println!("Type a number from 1 to {}.", choices.len()),
            }
            println!();
        }
    }

    fn confirm(&mut self, question: &str, default_yes: bool) -> bool {
        let hint = if default_yes { "[Y/n]" } else { "[y/N]" };
        Self::prompt(&format!("{question} {hint} "));
        match Self::read_line().as_deref().map(str::to_ascii_lowercase) {
            Some(answer) if answer == "y" || answer == "yes" => true,
            Some(answer) if answer == "n" || answer == "no" => false,
            Some(answer) if answer.is_empty() => default_yes,
            _ => false,
        }
    }

    fn ask(&mut self, question: &str) -> Option<String> {
        Self::prompt(&format!("{question} "));
        Self::read_line().filter(|answer| !answer.is_empty())
    }
}

/// The lines of a run of the engine, under the name of the app they are
/// for.
pub struct StdProgress;

impl Progress for StdProgress {
    fn line(&self, line: Line) {
        println!("{}", progress_line(&line));
    }
}

fn progress_line(line: &Line) -> String {
    match line {
        Line::Say(text) | Line::Ok(text) | Line::Info(text) => format!("  {text}"),
        Line::Warn(text) => format!("  Warning: {text}"),
        // What a command of the app printed.
        Line::Output(text) => format!("    {text}"),
    }
}

/// The rows of a checklist, numbered from 1, with the details in a column.
pub fn checklist_lines(choices: &[Choice]) -> Vec<String> {
    let width = choices
        .iter()
        .map(|choice| choice.label.chars().count())
        .max()
        .unwrap_or(0);
    choices
        .iter()
        .enumerate()
        .map(|(index, choice)| {
            let tick = if choice.ticked { "x" } else { " " };
            let gap = " ".repeat(width - choice.label.chars().count());
            format!(
                "  [{tick}] {:>2}  {}{gap}   {}",
                index + 1,
                choice.label,
                choice.detail
            )
            .trim_end()
            .to_owned()
        })
        .collect()
}

#[derive(Debug, PartialEq, Eq)]
enum Answer {
    Done,
    Quit,
    /// Rows to tick or untick, from 0.
    Toggle(Vec<usize>),
    Unclear,
}

/// Reads the answer to a checklist: nothing, `q`, or row numbers with
/// spaces or commas between them.
fn read_answer(answer: &str, rows: usize) -> Answer {
    let answer = answer.trim();
    if answer.is_empty() {
        return Answer::Done;
    }
    if answer.eq_ignore_ascii_case("q") || answer.eq_ignore_ascii_case("quit") {
        return Answer::Quit;
    }
    let numbers: Option<Vec<usize>> = answer
        .split([' ', ','])
        .filter(|word| !word.is_empty())
        .map(|word| {
            word.parse::<usize>()
                .ok()
                .filter(|number| (1..=rows).contains(number))
                .map(|number| number - 1)
        })
        .collect();
    match numbers {
        Some(numbers) if !numbers.is_empty() => Answer::Toggle(numbers),
        _ => Answer::Unclear,
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_checklist_has_numbers_and_a_column_of_details() {
        let choices = [
            Choice {
                label: "Claude Code".into(),
                detail: "Not connected".into(),
                ticked: true,
            },
            Choice {
                label: "Codex".into(),
                detail: "Connected".into(),
                ticked: false,
            },
        ];
        assert_eq!(
            checklist_lines(&choices),
            [
                "  [x]  1  Claude Code   Not connected",
                "  [ ]  2  Codex         Connected",
            ]
        );
    }

    #[test]
    fn an_answer_ticks_rows_or_ends_the_list() {
        assert_eq!(read_answer("", 3), Answer::Done);
        assert_eq!(read_answer("  ", 3), Answer::Done);
        assert_eq!(read_answer("q", 3), Answer::Quit);
        assert_eq!(read_answer("Q", 3), Answer::Quit);
        assert_eq!(read_answer("2", 3), Answer::Toggle(vec![1]));
        assert_eq!(read_answer("1, 3", 3), Answer::Toggle(vec![0, 2]));
        assert_eq!(read_answer("4", 3), Answer::Unclear);
        assert_eq!(read_answer("0", 3), Answer::Unclear);
        assert_eq!(read_answer("yes", 3), Answer::Unclear);
    }
}
