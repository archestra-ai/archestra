//! `archestra sessions review` on the terminal: the first two steps of the
//! review wizard ([`super::review`]), read with the keys of the startup
//! check, so it works in a Windows console as on macOS. The upload, the
//! third step, prints its progress after it.

use std::io;
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, TryRecvError};
use std::time::Duration;

use super::preview::{Look, Preview};
use super::progress::{plural, size};
use super::review::{LIMITS, Limit, ProjectRow, Review, ReviewRow};
use super::search::SearchResult;
use crate::startup_check::screen::{Key, Palette, Renderer, Terminal};

/// Lines above the rows: the heading, the hint, the search, the limit or
/// a blank line, and a blank line.
const HEAD_LINES: usize = 5;
/// Lines under the rows: a blank line, the totals, the setup or the text
/// found, the keys.
const FOOT_LINES: usize = 4;
const PROJECT_CHARS: usize = 18;
const PROJECT_NAME_CHARS: usize = 32;
/// How often the screen looks for the result of a search that runs.
const SEARCH_POLL: Duration = Duration::from_millis(150);

/// A word of the search in the preview: dark text on yellow.
const MARK: &str = "\x1b[30;43m";

/// How the wizard ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum Ended {
    /// Enter on the sessions: the person confirmed the review.
    Confirmed,
    /// Esc, Q or Ctrl-C: nothing changes.
    Canceled,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Step {
    Projects,
    Sessions,
}

/// A search or a preview on its own thread.
struct Running<T> {
    cancel: Arc<AtomicBool>,
    result: Receiver<Option<T>>,
}

impl<T> Drop for Running<T> {
    fn drop(&mut self) {
        self.cancel.store(true, Ordering::Relaxed);
    }
}

/// The preview of one session on the whole screen (V on the sessions).
struct Viewing {
    title: String,
    /// The read, while it runs.
    reading: Option<Running<Preview>>,
    preview: Option<Preview>,
    /// The first line on the screen.
    top: usize,
}

struct Wizard<'a> {
    review: &'a mut Review,
    /// The name of the Archestra the sessions go to.
    target: &'a str,
    palette: Palette,
    step: Step,
    /// The cursor and the first row on the screen, of each step.
    cursor: [usize; 2],
    top: [usize; 2],
    query: String,
    /// The person types the search.
    editing: bool,
    running: Option<Running<SearchResult>>,
    viewing: Option<Viewing>,
}

/// Shows the first two steps of the review until the person confirms or
/// cancels it.
pub(crate) fn run(
    terminal: &mut dyn Terminal,
    review: &mut Review,
    target: &str,
    palette: Palette,
) -> io::Result<Ended> {
    let mut wizard = Wizard {
        review,
        target,
        palette,
        step: Step::Projects,
        cursor: [0; 2],
        top: [0; 2],
        query: String::new(),
        editing: false,
        running: None,
        viewing: None,
    };
    let mut renderer = Renderer::default();
    terminal.drop_typed_ahead();
    loop {
        wizard.take_search_result();
        wizard.take_preview();
        let (height, width) = terminal.size();
        let page = height.saturating_sub(HEAD_LINES + FOOT_LINES).max(1);
        wizard.scroll(page);
        let lines = match &wizard.viewing {
            Some(viewing) => view_lines(viewing, &wizard.palette, height, width),
            None => wizard.lines(page, width),
        };
        terminal.write(&renderer.draw(&lines, height, width));
        let reading = wizard
            .viewing
            .as_ref()
            .is_some_and(|viewing| viewing.reading.is_some());
        let timeout = (wizard.running.is_some() || reading).then_some(SEARCH_POLL);
        let Some(key) = terminal.read_key(timeout)? else {
            continue;
        };
        if let Some(ended) = wizard.key(key, page) {
            return Ok(ended);
        }
    }
}

impl Wizard<'_> {
    fn slot(&self) -> usize {
        match self.step {
            Step::Projects => 0,
            Step::Sessions => 1,
        }
    }

    /// The rows of the step: projects, or the sessions the list shows.
    fn row_count(&self) -> usize {
        match self.step {
            Step::Projects => self.review.projects.len(),
            Step::Sessions => self.review.shown().len(),
        }
    }

    fn key(&mut self, key: Key, page: usize) -> Option<Ended> {
        if key == Key::Interrupt {
            return Some(Ended::Canceled);
        }
        if self.editing {
            self.edit(key);
            return None;
        }
        if self.viewing.is_some() {
            self.view_key(key, page);
            return None;
        }
        let slot = self.slot();
        let last = self.row_count().saturating_sub(1);
        let cursor = &mut self.cursor[slot];
        match key {
            Key::Up => *cursor = cursor.saturating_sub(1),
            Key::Down => *cursor = (*cursor + 1).min(last),
            Key::PageUp => *cursor = cursor.saturating_sub(page),
            Key::PageDown => *cursor = (*cursor + page).min(last),
            Key::Home => *cursor = 0,
            Key::End => *cursor = last,
            Key::Space => self.toggle(),
            Key::A => self.select(true),
            Key::N => self.select(false),
            Key::Char('/') => self.editing = true,
            Key::Char('x' | 'X') => {
                self.review.exclude_hits();
            }
            Key::Char('l' | 'L') if self.step == Step::Projects => self.next_limit(),
            Key::Char('v' | 'V') if self.step == Step::Sessions => self.view(),
            Key::Backspace | Key::Tab if self.step == Step::Sessions => {
                self.step = Step::Projects;
            }
            Key::Tab => self.step = Step::Sessions,
            Key::Enter => match self.step {
                Step::Projects => self.step = Step::Sessions,
                Step::Sessions => return Some(Ended::Confirmed),
            },
            Key::Esc | Key::Q => return Some(Ended::Canceled),
            _ => {}
        }
        self.clamp();
        None
    }

    /// A key while the person types the search. The letters that are keys
    /// of their own type themselves; the search takes no case.
    fn edit(&mut self, key: Key) {
        let typed = match key {
            Key::Char(character) => Some(character),
            Key::Space => Some(' '),
            Key::A => Some('a'),
            Key::D => Some('d'),
            Key::N => Some('n'),
            Key::P => Some('p'),
            Key::Q => Some('q'),
            Key::Y => Some('y'),
            _ => None,
        };
        match (typed, key) {
            (Some(character), _) => self.query.push(character),
            (None, Key::Backspace) => {
                self.query.pop();
            }
            (None, Key::Enter | Key::Tab | Key::Up | Key::Down) => {
                self.editing = false;
                return;
            }
            (None, Key::Esc) => {
                self.editing = false;
                self.query.clear();
            }
            _ => return,
        }
        self.start_search();
    }

    /// Starts the search of the query now; the one that ran stops.
    fn start_search(&mut self) {
        self.running = None;
        let Some(job) = self.review.search_job(&self.query) else {
            self.review.set_search(None);
            self.clamp();
            return;
        };
        let cancel = Arc::new(AtomicBool::new(false));
        let (send, result) = mpsc::channel();
        let stop = Arc::clone(&cancel);
        std::thread::spawn(move || {
            let _ = send.send(job.run(&stop));
        });
        self.running = Some(Running { cancel, result });
    }

    /// Opens the preview of the session of the cursor.
    fn view(&mut self) {
        let Some(index) = self.review.shown().get(self.cursor[1]).copied() else {
            return;
        };
        let Some(job) = self.review.preview_job(index) else {
            return;
        };
        let cancel = Arc::new(AtomicBool::new(false));
        let (send, result) = mpsc::channel();
        let stop = Arc::clone(&cancel);
        std::thread::spawn(move || {
            let _ = send.send(job.run(&stop));
        });
        self.viewing = Some(Viewing {
            title: self.review.rows[index].title.clone(),
            reading: Some(Running { cancel, result }),
            preview: None,
            top: 0,
        });
    }

    fn take_preview(&mut self) {
        let Some(viewing) = &mut self.viewing else {
            return;
        };
        let Some(reading) = &viewing.reading else {
            return;
        };
        match reading.result.try_recv() {
            Ok(preview) => {
                viewing.reading = None;
                viewing.preview = preview;
            }
            Err(TryRecvError::Empty) => {}
            Err(TryRecvError::Disconnected) => viewing.reading = None,
        }
    }

    /// A key on the preview: it scrolls, or goes back to the sessions.
    fn view_key(&mut self, key: Key, page: usize) {
        let Some(viewing) = &mut self.viewing else {
            return;
        };
        let top = &mut viewing.top;
        match key {
            Key::Up => *top = top.saturating_sub(1),
            Key::Down => *top += 1,
            Key::PageUp => *top = top.saturating_sub(page),
            Key::PageDown | Key::Space => *top += page,
            Key::Home => *top = 0,
            Key::Esc | Key::Q | Key::Backspace | Key::Enter | Key::Char('v' | 'V') => {
                self.viewing = None;
            }
            _ => {}
        }
    }

    fn take_search_result(&mut self) {
        let Some(running) = &self.running else {
            return;
        };
        match running.result.try_recv() {
            Ok(result) => {
                self.running = None;
                if result.is_some() {
                    self.review.set_search(result);
                    self.clamp();
                }
            }
            Err(TryRecvError::Empty) => {}
            Err(TryRecvError::Disconnected) => self.running = None,
        }
    }

    fn toggle(&mut self) {
        let cursor = self.cursor[self.slot()];
        match self.step {
            Step::Projects => self.review.toggle_project(cursor),
            Step::Sessions => {
                if let Some(index) = self.review.shown().get(cursor) {
                    self.review.toggle(*index);
                }
            }
        }
    }

    fn select(&mut self, on: bool) {
        match self.step {
            Step::Projects => self.review.select_projects(on),
            Step::Sessions => self.review.select_shown(on),
        }
    }

    fn next_limit(&mut self) {
        let at = LIMITS
            .iter()
            .position(|limit| *limit == self.review.limit())
            .map_or(0, |at| (at + 1) % LIMITS.len());
        self.review.set_limit(LIMITS[at]);
    }

    /// Keeps each cursor on a row.
    fn clamp(&mut self) {
        let slot = self.slot();
        let last = self.row_count().saturating_sub(1);
        self.cursor[slot] = self.cursor[slot].min(last);
    }

    /// Keeps the row of the cursor on the screen.
    fn scroll(&mut self, page: usize) {
        let slot = self.slot();
        let (cursor, top) = (self.cursor[slot], &mut self.top[slot]);
        if cursor < *top {
            *top = cursor;
        } else if cursor >= *top + page {
            *top = cursor + 1 - page;
        }
    }

    fn lines(&self, page: usize, width: usize) -> Vec<String> {
        let palette = &self.palette;
        let dim = |text: &str| format!("{}{}{}", palette.dim, cut(text, width), palette.reset);
        let (heading, hint) = match self.step {
            Step::Projects => (
                format!(
                    "Step 1 of 3: choose the projects to upload to {}",
                    self.target
                ),
                "Leave out whole projects here. In the next step you can leave out single sessions.",
            ),
            Step::Sessions => (
                format!(
                    "Step 2 of 3: choose the sessions to upload to {}",
                    self.target
                ),
                "Nothing goes before you confirm. Leave out what Archestra must not have.",
            ),
        };
        let mut lines = vec![
            format!("{}{}{}", palette.title, cut(&heading, width), palette.reset),
            dim(hint),
            cut(&self.search_line(), width),
            match self.step {
                Step::Projects => cut(&limit_line(self.review.limit()), width),
                Step::Sessions => String::new(),
            },
            String::new(),
        ];
        let cursor = self.cursor[self.slot()];
        let top = self.top[self.slot()];
        let rows: Vec<(String, bool)> = match self.step {
            Step::Projects => self
                .review
                .projects
                .iter()
                .enumerate()
                .skip(top)
                .take(page)
                .map(|(index, project)| {
                    let hits = self
                        .review
                        .search()
                        .map(|_| self.review.project_hits(index));
                    (project_text(project, hits, index == cursor), true)
                })
                .collect(),
            Step::Sessions => self
                .review
                .shown()
                .into_iter()
                .enumerate()
                .skip(top)
                .take(page)
                .map(|(at, index)| {
                    let row = &self.review.rows[index];
                    (row_text(row, at == cursor), row.can_change())
                })
                .collect(),
        };
        if rows.is_empty() {
            lines.push(match (self.step, self.review.search()) {
                (Step::Projects, _) => "This computer has no Claude Code sessions.".to_owned(),
                (Step::Sessions, Some(_)) => {
                    "No proposed session has the words of the search.".to_owned()
                }
                (Step::Sessions, None) => "No session is proposed: select a project.".to_owned(),
            });
        }
        for (at, (text, can_change)) in rows.into_iter().enumerate() {
            let line = cut(&text, width);
            lines.push(if top + at == cursor {
                format!("{}{line}{}", palette.accent, palette.reset)
            } else if !can_change {
                format!("{}{line}{}", palette.dim, palette.reset)
            } else {
                line
            });
        }
        lines.push(String::new());
        lines.push(cut(
            &format!("To upload: {}.", self.review.totals().line()),
            width,
        ));
        lines.push(cut(&self.detail_line(cursor), width));
        lines.push(dim(&self.keys_line()));
        lines
    }

    fn search_line(&self) -> String {
        let field = if self.editing {
            format!("{}_", self.query)
        } else {
            self.query.clone()
        };
        let state = if self.running.is_some() {
            "Searching…".to_owned()
        } else if let Some(result) = self.review.search() {
            format!(
                "{} {} the words.",
                plural(result.hits.len(), "session"),
                if result.hits.len() == 1 {
                    "has"
                } else {
                    "have"
                }
            )
        } else if self.editing {
            "Type words to find. Quotes keep a phrase.".to_owned()
        } else {
            "Press / to find words in your messages and Claude's replies.".to_owned()
        };
        format!("Search: [{field}]  {state}")
    }

    /// On the sessions: the text the search found in the session of the
    /// cursor. Else the rule files and skills that go along.
    fn detail_line(&self, cursor: usize) -> String {
        if self.step == Step::Sessions
            && let Some(index) = self.review.shown().get(cursor)
            && let Some(hit) = self.review.hit(*index)
        {
            return format!("Found: {}  (V shows each place)", hit.excerpt);
        }
        self.review.setup_line()
    }

    fn keys_line(&self) -> String {
        if self.editing {
            return "Enter done  Esc clear the search".to_owned();
        }
        let exclude = if self.review.search().is_some() {
            "  X leave out what the search found"
        } else {
            ""
        };
        match self.step {
            Step::Projects => format!(
                "Space select  A all  N none  L limit  / search{exclude}  Enter next  Esc cancel"
            ),
            Step::Sessions => format!(
                "Space check  A all  N none  V view  / search{exclude}  Backspace back  Enter {}  Esc cancel",
                self.review.confirm_label()
            ),
        }
    }
}

/// The preview of a session on the whole screen: its title, its lines from
/// `viewing.top`, and the keys.
fn view_lines(viewing: &Viewing, palette: &Palette, height: usize, width: usize) -> Vec<String> {
    let mut lines = vec![
        format!(
            "{}{}{}",
            palette.title,
            cut(&format!("Session: {}", viewing.title), width),
            palette.reset
        ),
        String::new(),
    ];
    let body = match &viewing.preview {
        Some(preview) => preview_lines(&preview.parts(), width, palette),
        None if viewing.reading.is_some() => vec!["Reading the session…".to_owned()],
        None => vec!["The session could not be read.".to_owned()],
    };
    let room = height.saturating_sub(4).max(1);
    let top = viewing.top.min(body.len().saturating_sub(room));
    lines.extend(body.into_iter().skip(top).take(room));
    while lines.len() < height.saturating_sub(1) {
        lines.push(String::new());
    }
    lines.push(format!(
        "{}{}{}",
        palette.dim,
        cut(
            "Up/Down scroll  PgUp/PgDn page  Esc back to the sessions",
            width
        ),
        palette.reset
    ));
    lines
}

/// The parts of a preview as lines of the screen, cut at `width`, each part
/// in its colours: the words of the search stand out (in brackets with no
/// colours).
fn preview_lines(parts: &[(String, Look)], width: usize, palette: &Palette) -> Vec<String> {
    let width = width.max(1);
    let colours = !palette.reset.is_empty();
    let mut lines = Vec::new();
    let mut line = String::new();
    let mut column = 0;
    for (text, look) in parts {
        let (open, close) = match look {
            Look::Text => ("", ""),
            Look::Label => (palette.title, palette.reset),
            Look::Note => (palette.dim, palette.reset),
            Look::Mark if colours => (MARK, palette.reset),
            Look::Mark => ("[", "]"),
        };
        let styled = colours && !open.is_empty();
        if !colours && *look == Look::Mark {
            line.push_str(open);
            column += 1;
        } else if styled {
            line.push_str(open);
        }
        for character in text.chars() {
            if character == '\n' {
                if styled {
                    line.push_str(close);
                }
                lines.push(std::mem::take(&mut line));
                column = 0;
                if styled {
                    line.push_str(open);
                }
                continue;
            }
            if column == width {
                if styled {
                    line.push_str(close);
                }
                lines.push(std::mem::take(&mut line));
                column = 0;
                if styled {
                    line.push_str(open);
                }
            }
            line.push(character);
            column += 1;
        }
        if !colours && *look == Look::Mark {
            line.push_str(close);
            column += 1;
        } else if styled {
            line.push_str(close);
        }
    }
    if !line.is_empty() {
        lines.push(line);
    }
    lines
}

fn limit_line(limit: Limit) -> String {
    let proposed = match limit {
        Limit::Last(count) => format!("Propose the last {count} sessions"),
        Limit::All => "Propose all sessions".to_owned(),
    };
    format!("{proposed} of the selected projects. L changes it.")
}

fn project_text(project: &ProjectRow, hits: Option<usize>, at_cursor: bool) -> String {
    let pointer = if at_cursor { '>' } else { ' ' };
    let mark = if project.selected { 'x' } else { ' ' };
    let activity = match project.shown_activity() {
        shown if shown.is_empty() => " ".repeat(16),
        shown => shown,
    };
    let found = match hits {
        Some(0) | None => String::new(),
        Some(hits) => format!("  {} found", plural(hits, "session")),
    };
    format!(
        "{pointer} [{mark}] {:<PROJECT_NAME_CHARS$}  {:>13}  {:>8}  {activity}{found}",
        cut(&project.name, PROJECT_NAME_CHARS),
        plural(project.open.sessions, "session"),
        size(project.open.bytes),
    )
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
        row.state_label(),
        row.title
    )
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
    use std::fs;
    use std::path::Path;

    use super::*;
    use crate::sessions::scan::Found;
    use crate::sessions::store::tests::file;
    use crate::sessions::store::{Decision, Entry, Scanned, StoreState};

    /// Keys, and `None` for a pause with no key.
    struct Scripted {
        keys: VecDeque<Option<Key>>,
        written: Vec<u8>,
    }

    impl Terminal for Scripted {
        fn read_key(&mut self, timeout: Option<Duration>) -> io::Result<Option<Key>> {
            match self.keys.pop_front() {
                Some(Some(key)) => Ok(Some(key)),
                Some(None) => {
                    std::thread::sleep(timeout.unwrap_or(SEARCH_POLL));
                    Ok(None)
                }
                None => Err(io::Error::other("the terminal went away")),
            }
        }

        fn drop_typed_ahead(&mut self) {}

        fn write(&mut self, bytes: &[u8]) {
            self.written.extend_from_slice(bytes);
        }

        fn size(&self) -> (usize, usize) {
            (14, 140)
        }
    }

    /// `count` sessions, by turns of "demo" and "other"; the files of
    /// every third say "secret".
    fn review(dir: &Path, count: usize) -> Review {
        let found: Vec<Found> = (0..count)
            .map(|n| {
                let path = dir.join(format!("s{n}.jsonl"));
                let text = if n % 3 == 0 { "a secret here" } else { "plain" };
                let line = serde_json::json!({"type": "user", "message": {"role": "user", "content": text}});
                fs::write(&path, format!("{line}\n")).unwrap();
                Found {
                    id: format!("s{n}"),
                    entry: Entry {
                        scanned: Scanned {
                            cwd: format!("/w/{n}"),
                            title: format!("Session number {n}"),
                            project: if n % 2 == 0 { "demo" } else { "other" }.to_owned(),
                            ended_at: Some("2026-01-02T11:00:00Z".into()),
                            files: vec![file(&format!("s{n}.jsonl"), "aa")],
                            ..Scanned::default()
                        },
                        decision: Decision::None,
                        uploaded: Vec::new(),
                    },
                    paths: vec![(format!("s{n}.jsonl"), path)],
                }
            })
            .collect();
        Review::of(
            &found,
            false,
            Path::new("/home/me"),
            &StoreState::default(),
            |_, _| Vec::new(),
        )
    }

    fn play(review: &mut Review, keys: &[Option<Key>]) -> (io::Result<Ended>, String) {
        let mut terminal = Scripted {
            keys: keys.iter().copied().collect(),
            written: Vec::new(),
        };
        let ended = run(&mut terminal, review, "Archestra", Palette::PLAIN);
        (
            ended,
            String::from_utf8_lossy(&terminal.written).into_owned(),
        )
    }

    fn keys(keys: &[Key]) -> Vec<Option<Key>> {
        keys.iter().copied().map(Some).collect()
    }

    fn checked(review: &Review) -> Vec<&str> {
        review
            .proposed()
            .into_iter()
            .map(|index| &review.rows[index])
            .filter(|row| row.checked)
            .map(|row| row.session_id.as_str())
            .collect()
    }

    #[test]
    fn the_projects_come_first_then_the_sessions_of_those_selected() {
        let dir = tempfile::tempdir().unwrap();
        let mut review = review(dir.path(), 4);
        let (ended, screen) = play(
            &mut review,
            &keys(&[
                Key::Down,
                Key::Space,
                Key::Enter,
                Key::Down,
                Key::Space,
                Key::Enter,
            ]),
        );
        assert_eq!(ended.unwrap(), Ended::Confirmed);
        assert_eq!(checked(&review), ["s0"]);
        assert_eq!(review.proposed().len(), 2);
        assert!(screen.contains("Step 1 of 3: choose the projects to upload to Archestra"));
        assert!(screen.contains("In the next step you can leave out single sessions."));
        assert!(screen.contains("> [ ] other"), "{screen}");
        assert!(screen.contains("Step 2 of 3: choose the sessions to upload to Archestra"));
        assert!(screen.contains("> [x] 2026-01-02 11:00  demo"), "{screen}");
        assert!(screen.contains("To upload: 1 session, 1 KB."));
        assert!(screen.contains("Enter Upload 1 session"));
    }

    #[test]
    fn the_limit_turns_through_its_values_and_back_goes_to_the_projects() {
        let dir = tempfile::tempdir().unwrap();
        let mut review = review(dir.path(), 3);
        let (ended, screen) = play(
            &mut review,
            &keys(&[
                Key::Char('l'),
                Key::Char('L'),
                Key::Enter,
                Key::Backspace,
                Key::Char('l'),
                Key::Esc,
            ]),
        );
        assert_eq!(ended.unwrap(), Ended::Canceled);
        assert_eq!(review.limit(), Limit::Last(100));
        assert!(screen.contains("Propose the last 500 sessions of the selected projects."));
        assert!(screen.contains("Propose all sessions of the selected projects."));
        assert!(screen.contains("Propose the last 10 sessions"));
    }

    #[test]
    fn a_search_finds_the_sessions_with_the_words_and_leaves_them_out() {
        let dir = tempfile::tempdir().unwrap();
        let mut review = review(dir.path(), 6);
        let mut script = keys(&[Key::Enter, Key::Char('/'), Key::Char('S')]);
        script.extend(keys(&[Key::Char('e'), Key::Char('c')]));
        script.extend(keys(&[Key::Char('r'), Key::Char('e'), Key::Char('t')]));
        script.extend([None, None, None, None]);
        script.extend(keys(&[Key::Enter, Key::Char('x'), Key::Interrupt]));
        let (ended, screen) = play(&mut review, &script);
        assert_eq!(ended.unwrap(), Ended::Canceled);
        assert!(screen.contains("Search: [Secret_]"), "{screen}");
        assert!(screen.contains("2 sessions have the words."), "{screen}");
        assert!(screen.contains("Found: a secret here"), "{screen}");
        assert!(screen.contains("X leave out what the search found"));
        assert_eq!(checked(&review), ["s1", "s2", "s4", "s5"]);
        // Esc clears the search: all the sessions show again.
        let (_, screen) = play(&mut review, &keys(&[Key::Char('/'), Key::Esc, Key::Q]));
        assert!(screen.contains("Press / to find words"), "{screen}");
        assert!(review.search().is_none());
    }

    #[test]
    fn v_shows_the_places_of_the_search_in_the_session_of_the_cursor() {
        let dir = tempfile::tempdir().unwrap();
        let mut review = review(dir.path(), 6);
        let mut script = keys(&[Key::Enter, Key::Char('/'), Key::Char('s')]);
        script.extend(keys(&[Key::Char('e'), Key::Char('c'), Key::Char('r')]));
        script.extend([None, None, None, None]);
        script.extend(keys(&[Key::Enter, Key::Char('v')]));
        script.extend([None, None, None, None]);
        script.extend(keys(&[Key::Esc, Key::Interrupt]));
        let (ended, screen) = play(&mut review, &script);
        assert_eq!(ended.unwrap(), Ended::Canceled);
        assert!(screen.contains("Session: Session number 0"), "{screen}");
        assert!(
            screen.contains("“secr”: 1 place in this session."),
            "{screen}"
        );
        assert!(screen.contains("You"), "{screen}");
        // The word that starts with the search is marked whole.
        assert!(screen.contains("a [secret] here"), "{screen}");
        assert!(screen.contains("Esc back to the sessions"), "{screen}");
    }

    #[test]
    fn preview_lines_are_cut_at_the_width_and_keep_the_colour_of_a_mark() {
        let parts = vec![
            ("ab".to_owned(), Look::Text),
            ("cdef".to_owned(), Look::Mark),
            ("\ng".to_owned(), Look::Text),
        ];
        assert_eq!(
            preview_lines(&parts, 3, &Palette::PLAIN),
            ["ab[", "cde", "f]", "g"]
        );
        let lines = preview_lines(&parts, 4, &Palette::COLOR);
        assert_eq!(lines[0], format!("ab{MARK}cd\x1b[0m"));
        assert_eq!(lines[1], format!("{MARK}ef\x1b[0m"));
    }

    #[test]
    fn letters_that_are_keys_type_themselves_in_the_search() {
        let dir = tempfile::tempdir().unwrap();
        let mut review = review(dir.path(), 1);
        let (_, screen) = play(
            &mut review,
            &keys(&[Key::Char('/'), Key::A, Key::N, Key::Space, Key::Q, Key::Y]),
        );
        assert!(screen.contains("Search: [an qy_]"), "{screen}");
    }

    #[test]
    fn long_text_is_cut() {
        assert_eq!(cut("abcdef", 4), "abc…");
        assert_eq!(cut("abc", 4), "abc");
        assert_eq!(cut("abc", 0), "");
    }
}
