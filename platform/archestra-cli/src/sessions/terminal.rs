//! `archestra sessions review` on the terminal: the review as a checklist,
//! read with the keys of the startup check, so it works in a Windows
//! console as on macOS.

use std::io;

use super::progress::size;
use super::review::{Review, ReviewRow};
use super::store::SessionState;
use crate::startup_check::screen::{Key, Palette, Renderer, Terminal};

/// Lines above the rows: the heading, a line, a blank line.
const HEAD_LINES: usize = 3;
/// Lines under the rows: a blank line, the count, the keys.
const FOOT_LINES: usize = 3;
const PROJECT_CHARS: usize = 18;

/// How the checklist ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Ended {
    /// Enter: the person confirmed the review.
    Confirmed,
    /// Esc, Q or Ctrl-C: nothing changes.
    Canceled,
}

struct Checklist<'a> {
    review: &'a mut Review,
    heading: &'a str,
    palette: Palette,
    cursor: usize,
    top: usize,
}

/// Shows `review` until the person confirms or cancels it.
pub(crate) fn run(
    terminal: &mut dyn Terminal,
    review: &mut Review,
    heading: &str,
    palette: Palette,
) -> io::Result<Ended> {
    let mut checklist = Checklist {
        review,
        heading,
        palette,
        cursor: 0,
        top: 0,
    };
    let mut renderer = Renderer::default();
    terminal.drop_typed_ahead();
    loop {
        let (height, width) = terminal.size();
        let page = height.saturating_sub(HEAD_LINES + FOOT_LINES).max(1);
        checklist.scroll(page);
        let lines = checklist.lines(page, width);
        terminal.write(&renderer.draw(&lines, height, width));
        let Some(key) = terminal.read_key(None)? else {
            continue;
        };
        let last = checklist.review.rows.len().saturating_sub(1);
        match key {
            Key::Up => checklist.cursor = checklist.cursor.saturating_sub(1),
            Key::Down => checklist.cursor = (checklist.cursor + 1).min(last),
            Key::PageUp => checklist.cursor = checklist.cursor.saturating_sub(page),
            Key::PageDown => checklist.cursor = (checklist.cursor + page).min(last),
            Key::Home => checklist.cursor = 0,
            Key::End => checklist.cursor = last,
            Key::Space => checklist.review.toggle(checklist.cursor),
            Key::A => checklist.review.select_all(),
            Key::N => checklist.review.select_none(),
            Key::P => {
                if let Some(row) = checklist.review.rows.get(checklist.cursor) {
                    let project = row.project.clone();
                    checklist.review.exclude_project(&project);
                }
            }
            Key::Enter => return Ok(Ended::Confirmed),
            Key::Esc | Key::Q | Key::Interrupt => return Ok(Ended::Canceled),
            Key::D | Key::Y | Key::Other => {}
        }
    }
}

impl Checklist<'_> {
    /// Keeps the row of the cursor on the screen.
    fn scroll(&mut self, page: usize) {
        if self.cursor < self.top {
            self.top = self.cursor;
        } else if self.cursor >= self.top + page {
            self.top = self.cursor + 1 - page;
        }
    }

    fn lines(&self, page: usize, width: usize) -> Vec<String> {
        let palette = &self.palette;
        let mut lines = vec![
            format!("{}{}{}", palette.title, self.heading, palette.reset),
            format!(
                "{}Nothing goes before you confirm. Leave out what Archestra must not have.{}",
                palette.dim, palette.reset
            ),
            String::new(),
        ];
        if self.review.rows.is_empty() {
            lines.push("This computer has no Claude Code sessions.".to_owned());
        }
        for (index, row) in self
            .review
            .rows
            .iter()
            .enumerate()
            .skip(self.top)
            .take(page)
        {
            let line = cut(&row_text(row, index == self.cursor), width);
            lines.push(if index == self.cursor {
                format!("{}{line}{}", palette.accent, palette.reset)
            } else if !row.can_change() {
                format!("{}{line}{}", palette.dim, palette.reset)
            } else {
                line
            });
        }
        lines.push(String::new());
        lines.push(cut(
            &format!(
                "{} of {} checked. {}",
                self.review.to_upload(),
                self.review.rows.len(),
                self.review.setup_line()
            ),
            width,
        ));
        lines.push(format!(
            "{}{}{}",
            palette.dim,
            cut(
                &format!(
                    "Space check  A all  N none  P leave out the project  Enter {}  Esc cancel",
                    self.review.confirm_label()
                ),
                width
            ),
            palette.reset
        ));
        lines
    }
}

fn row_text(row: &ReviewRow, at_cursor: bool) -> String {
    let pointer = if at_cursor { '>' } else { ' ' };
    let mark = if row.checked { 'x' } else { ' ' };
    let activity = match row.shown_activity() {
        shown if shown.is_empty() => " ".repeat(16),
        shown => shown,
    };
    format!(
        "{pointer} [{mark}] {activity}  {:<PROJECT_CHARS$}  {:>8}  {:<9}  {}",
        cut(&row.project, PROJECT_CHARS),
        size(row.size),
        state_label(row),
        row.title
    )
}

fn state_label(row: &ReviewRow) -> &'static str {
    match row.state {
        SessionState::New => "New",
        SessionState::Changed => "Changed",
        SessionState::Uploaded if row.checked => "Again",
        SessionState::Uploaded => "Uploaded",
        SessionState::Waiting => "Waiting",
        SessionState::Excluded => "Excluded",
        SessionState::Uploading => "Uploading",
    }
}

/// At most `width` characters.
fn cut(text: &str, width: usize) -> String {
    let mut chars = text.chars();
    let cut: String = chars.by_ref().take(width).collect();
    if chars.next().is_some() && width > 0 {
        let mut cut: String = cut.chars().take(width - 1).collect();
        cut.push('…');
        return cut;
    }
    cut
}

#[cfg(test)]
mod tests {
    use std::collections::VecDeque;
    use std::path::PathBuf;
    use std::time::Duration;

    use super::*;
    use crate::sessions::scan::Found;
    use crate::sessions::store::tests::file;
    use crate::sessions::store::{Decision, Entry, Scanned};

    struct Scripted {
        keys: VecDeque<Key>,
        written: Vec<u8>,
    }

    impl Terminal for Scripted {
        fn read_key(&mut self, _: Option<Duration>) -> io::Result<Option<Key>> {
            self.keys
                .pop_front()
                .map(Some)
                .ok_or_else(|| io::Error::other("the terminal went away"))
        }

        fn drop_typed_ahead(&mut self) {}

        fn write(&mut self, bytes: &[u8]) {
            self.written.extend_from_slice(bytes);
        }

        fn size(&self) -> (usize, usize) {
            (10, 120)
        }
    }

    fn review(count: usize) -> Review {
        let found: Vec<Found> = (0..count)
            .map(|n| Found {
                id: format!("s{n}"),
                entry: Entry {
                    scanned: Scanned {
                        title: format!("Session number {n}"),
                        project: if n % 2 == 0 { "demo" } else { "other" }.to_owned(),
                        ended_at: Some("2026-01-02T11:00:00Z".into()),
                        files: vec![file(&format!("s{n}.jsonl"), "aa")],
                        ..Scanned::default()
                    },
                    decision: Decision::None,
                    uploaded: Vec::new(),
                },
                paths: vec![(format!("s{n}.jsonl"), PathBuf::from("/x"))],
            })
            .collect();
        Review::of(&found, false, |_, _| Vec::new())
    }

    fn play(review: &mut Review, keys: &[Key]) -> (io::Result<Ended>, String) {
        let mut terminal = Scripted {
            keys: keys.iter().copied().collect(),
            written: Vec::new(),
        };
        let ended = run(&mut terminal, review, "Review", Palette::PLAIN);
        (
            ended,
            String::from_utf8_lossy(&terminal.written).into_owned(),
        )
    }

    fn checked(review: &Review) -> Vec<&str> {
        review
            .rows
            .iter()
            .filter(|row| row.checked)
            .map(|row| row.session_id.as_str())
            .collect()
    }

    #[test]
    fn the_keys_check_rows_and_enter_confirms() {
        let mut review = review(3);
        let (ended, screen) = play(&mut review, &[Key::Down, Key::Space, Key::Enter]);
        assert_eq!(ended.unwrap(), Ended::Confirmed);
        assert_eq!(checked(&review), ["s0", "s2"]);
        assert!(screen.contains("> [x] 2026-01-02 11:00  demo"), "{screen}");
        assert!(screen.contains("Session number 0"));
        assert!(screen.contains("Enter Upload 2 sessions"));
    }

    #[test]
    fn a_project_is_left_out_and_esc_cancels() {
        let mut review = review(4);
        let (ended, _) = play(&mut review, &[Key::P, Key::Esc]);
        assert_eq!(ended.unwrap(), Ended::Canceled);
        assert_eq!(checked(&review), ["s1", "s3"]);
        let (ended, _) = play(&mut review, &[Key::N, Key::A, Key::Interrupt]);
        assert_eq!(ended.unwrap(), Ended::Canceled);
        assert_eq!(checked(&review).len(), 4);
    }

    #[test]
    fn the_rows_scroll_with_the_cursor() {
        // 10 lines leave room for 4 rows.
        let mut review = review(9);
        let (_, screen) = play(&mut review, &[Key::End, Key::Space, Key::Q]);
        assert!(screen.contains("> [ ] 2026-01-02 11:00  demo"), "{screen}");
        assert!(screen.contains("Session number 8"));
        assert_eq!(checked(&review).len(), 8);
        let (ended, _) = play(&mut review, &[Key::PageUp, Key::Home, Key::Space]);
        assert!(ended.is_err(), "the terminal went away");
        assert_eq!(checked(&review).len(), 7);
    }

    #[test]
    fn long_text_is_cut() {
        assert_eq!(cut("abcdef", 4), "abc…");
        assert_eq!(cut("abc", 4), "abc");
        assert_eq!(cut("abc", 0), "");
    }
}
