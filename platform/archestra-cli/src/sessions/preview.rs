//! What the review shows of one session, so that the person reads what the
//! search found before they decide: each place with a word of the search,
//! as readable text with the words marked, and who wrote it. With no
//! search it shows the start of the conversation. A rule file or a skill
//! shows the same way: its lines with the words, or its start.
//!
//! It reads every file of the session, so the window runs it off its
//! thread, as the search.

use std::collections::HashMap;
use std::fs::File;
use std::io::{self, BufRead, BufReader};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, Ordering};

use serde_json::Value;

use super::content::{self, CLAUDE, YOU};
use super::progress;
use super::search::terms;

/// The most places a preview lists; it counts the others.
const MOST_PLACES: usize = 300;
/// The messages of the start of a conversation that a preview shows.
const START_MESSAGES: usize = 40;
/// The characters of a message of the start that it shows.
const START_CHARS: usize = 600;
/// The characters it shows on each side of a word it found.
const CONTEXT_CHARS: usize = 160;
/// The characters of the start of a rule file or a skill that it shows.
const FILE_START_CHARS: usize = 6000;

/// A part of the text of a preview, and how to show it.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Look {
    /// What a place is and when: "You · 2026-12-11 19:25".
    Label,
    /// The text of a place.
    Text,
    /// A word of the search in the text.
    Mark,
    /// A note on the preview: how many places, what it left out.
    Note,
}

/// One place of a session: a message of the person or an answer of Claude.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Place {
    /// Who wrote it: "You" or "Claude".
    pub kind: String,
    /// When, as the person reads it, or "".
    pub time: String,
    /// The text: with a search, the parts around the words it found.
    pub text: String,
    /// The words of the search in `text`, as ranges of characters.
    pub marks: Vec<(usize, usize)>,
    /// The lines with this same text: data such as the folder repeats on
    /// every line.
    pub times: usize,
}

/// What a preview shows of one session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Preview {
    /// The search it shows, or "" for the start of the conversation.
    pub query: String,
    /// What it shows: "session", or "file" for a rule file or a skill.
    pub subject: &'static str,
    pub places: Vec<Place>,
    /// Places it found and does not list.
    pub more: usize,
}

/// A preview that the window runs on another thread.
#[derive(Debug, Clone)]
pub struct PreviewJob {
    /// The row of the review it is for.
    pub index: usize,
    query: String,
    terms: Vec<String>,
    paths: Vec<PathBuf>,
}

impl PreviewJob {
    pub(crate) fn new(index: usize, query: &str, paths: Vec<PathBuf>) -> Self {
        Self {
            index,
            query: query.trim().to_owned(),
            terms: terms(query),
            paths,
        }
    }

    /// Reads the files of the session. `None`: `cancel` stopped it. A file
    /// that cannot be read shows nothing.
    pub fn run(self, cancel: &AtomicBool) -> Option<Preview> {
        let mut found = Found::new(self.terms.is_empty());
        for path in &self.paths {
            // A file that cannot be read shows nothing.
            if let Ok(None) = read_file(path, &self.terms, cancel, &mut found) {
                return None;
            }
            if found.is_full_start() {
                break;
            }
        }
        let query = if self.terms.is_empty() {
            String::new()
        } else {
            self.query
        };
        Some(found.into_preview(query))
    }
}

impl Preview {
    /// What a rule file or a skill says: each line with a word of `query`,
    /// or with none, the start of the file as it is.
    pub(crate) fn of_file(query: &str, text: &str) -> Self {
        let terms = terms(query);
        if terms.is_empty() {
            let mut start: String = text.chars().take(FILE_START_CHARS).collect();
            if start.len() < text.len() {
                start.push('…');
            }
            let places = (!start.trim().is_empty())
                .then(|| Place {
                    kind: "The file".to_owned(),
                    time: String::new(),
                    text: start.trim_end().to_owned(),
                    marks: Vec::new(),
                    times: 1,
                })
                .into_iter()
                .collect();
            return Self {
                query: String::new(),
                subject: "file",
                places,
                more: 0,
            };
        }
        let mut found = Found::new(false);
        for (number, line) in text.lines().enumerate() {
            found.line = number + 1;
            if let Some(place) =
                place_of(format!("Line {}", number + 1), String::new(), line, &terms)
            {
                found.add(place);
            }
        }
        Self {
            subject: "file",
            ..found.into_preview(query.trim().to_owned())
        }
    }

    /// The preview as parts of text to draw one after another, with a line
    /// break as "\n".
    pub fn parts(&self) -> Vec<(String, Look)> {
        let mut parts = Vec::new();
        let total = self.places.len() + self.more;
        let subject = self.subject;
        let head = if self.query.is_empty() {
            format!("The start of the {subject}. Search to see where it has the words.")
        } else if total == 0 {
            format!("“{}” is not in the text of this {subject}.", self.query)
        } else {
            format!(
                "“{}”: {} in this {subject}.",
                self.query,
                progress::plural(total, "place")
            )
        };
        parts.push((head + "\n", Look::Note));
        for place in &self.places {
            parts.push(("\n".to_owned(), Look::Text));
            let mut label = place.kind.clone();
            if !place.time.is_empty() {
                label.push_str(" · ");
                label.push_str(&place.time);
            }
            if place.times > 1 {
                label.push_str(&format!(" · on {} lines", place.times));
            }
            parts.push((label + "\n", Look::Label));
            let characters: Vec<char> = place.text.chars().collect();
            let mut at = 0;
            for (start, end) in &place.marks {
                if *start > at {
                    parts.push((characters[at..*start].iter().collect(), Look::Text));
                }
                parts.push((characters[*start..*end].iter().collect(), Look::Mark));
                at = *end;
            }
            if at < characters.len() {
                parts.push((characters[at..].iter().collect(), Look::Text));
            }
            parts.push(("\n".to_owned(), Look::Text));
        }
        if self.more > 0 {
            let noun = if self.more == 1 { "place" } else { "places" };
            parts.push((format!("\nAnd {} more {noun}.\n", self.more), Look::Note));
        }
        parts
    }
}

/// The places a read found so far.
struct Found {
    start: bool,
    places: Vec<Place>,
    /// Each place listed, by what it is and its text, with the last line
    /// it was on: a repeat on another line counts there.
    seen: HashMap<(String, String), (usize, usize)>,
    /// The lines read, of every file.
    line: usize,
    more: usize,
}

impl Found {
    fn new(start: bool) -> Self {
        Self {
            start,
            places: Vec::new(),
            seen: HashMap::new(),
            line: 0,
            more: 0,
        }
    }

    fn is_full_start(&self) -> bool {
        self.start && self.places.len() >= START_MESSAGES
    }

    fn add(&mut self, place: Place) {
        let key = (place.kind.clone(), place.text.clone());
        if let Some((index, line)) = self.seen.get_mut(&key) {
            // The same text twice on one line (a tool result is in the
            // message and in its record) is one line.
            if *line != self.line {
                *line = self.line;
                self.places[*index].times += 1;
            }
        } else if self.places.len() < MOST_PLACES {
            self.seen.insert(key, (self.places.len(), self.line));
            self.places.push(place);
        } else {
            self.more += 1;
        }
    }

    fn into_preview(self, query: String) -> Preview {
        Preview {
            query,
            subject: "session",
            places: self.places,
            more: self.more,
        }
    }
}

/// `Ok(None)`: canceled.
fn read_file(
    path: &Path,
    terms: &[String],
    cancel: &AtomicBool,
    found: &mut Found,
) -> io::Result<Option<()>> {
    let mut reader = BufReader::with_capacity(256 * 1024, File::open(path)?);
    let mut line = Vec::new();
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Ok(None);
        }
        if found.is_full_start() {
            return Ok(Some(()));
        }
        line.clear();
        if reader.read_until(b'\n', &mut line)? == 0 {
            return Ok(Some(()));
        }
        found.line += 1;
        let text = String::from_utf8_lossy(&line);
        if !terms.is_empty() && !contains_any(&text, terms) {
            continue;
        }
        let texts = content::texts(&text);
        if !texts.is_empty() {
            read_line(&text, texts, terms, found);
        }
    }
}

/// The line has a word of the search somewhere, maybe only in its record:
/// a quick look before it is read as JSON.
fn contains_any(text: &str, terms: &[String]) -> bool {
    let lower: String = lower(text).into_iter().collect();
    terms.iter().any(|term| lower.contains(term.as_str()))
}

/// The places of one line of a transcript.
fn read_line(line: &str, texts: Vec<(String, String)>, terms: &[String], found: &mut Found) {
    let time = serde_json::from_str::<Value>(line.trim())
        .ok()
        .and_then(|value| {
            value
                .get("timestamp")
                .and_then(Value::as_str)
                .map(progress::shown_time)
        })
        .unwrap_or_default();
    for (kind, text) in texts {
        if found.start && !(kind == YOU || kind == CLAUDE) {
            continue;
        }
        if found.is_full_start() {
            return;
        }
        if let Some(place) = place_of(kind, time.clone(), &text, terms) {
            found.add(place);
        }
    }
}

/// A place for a text: with a search, the parts around its words, or none
/// when it has none of them; with none, its start.
fn place_of(kind: String, time: String, text: &str, terms: &[String]) -> Option<Place> {
    let characters: Vec<char> = text.chars().collect();
    if terms.is_empty() {
        let shown: String = characters.iter().take(START_CHARS).collect();
        let mut shown = shown.split_whitespace().collect::<Vec<_>>().join(" ");
        if shown.is_empty() {
            return None;
        }
        if characters.len() > START_CHARS {
            shown.push('…');
        }
        return Some(Place {
            kind,
            time,
            text: shown,
            marks: Vec::new(),
            times: 1,
        });
    }
    let marks = marks_in(&characters, terms);
    if marks.is_empty() {
        return None;
    }
    let (text, marks) = around(&characters, &marks);
    Some(Place {
        kind,
        time,
        text,
        marks,
        times: 1,
    })
}

/// Each character in lower case, one for one: the ranges it finds are
/// ranges of the text.
fn lower(text: &str) -> Vec<char> {
    text.chars()
        .map(|character| character.to_lowercase().next().unwrap_or(character))
        .collect()
}

/// Every place of a word of the search, in order, the ones that overlap
/// joined.
fn marks_in(characters: &[char], terms: &[String]) -> Vec<(usize, usize)> {
    let lower: Vec<char> = characters
        .iter()
        .map(|character| character.to_lowercase().next().unwrap_or(*character))
        .collect();
    let mut marks = Vec::new();
    for term in terms {
        let term = lower_of(term);
        if term.is_empty() || term.len() > lower.len() {
            continue;
        }
        let mut at = 0;
        while at + term.len() <= lower.len() {
            if lower[at..at + term.len()] == term[..] {
                marks.push((at, at + term.len()));
                at += term.len();
            } else {
                at += 1;
            }
        }
    }
    marks.sort_unstable();
    let mut joined: Vec<(usize, usize)> = Vec::new();
    for (start, end) in marks {
        match joined.last_mut() {
            Some(last) if start <= last.1 => last.1 = last.1.max(end),
            _ => joined.push((start, end)),
        }
    }
    joined
}

fn lower_of(term: &str) -> Vec<char> {
    lower(term)
}

/// The text around the marks, on one line, with "…" where it leaves text
/// out, and the marks in it.
fn around(characters: &[char], marks: &[(usize, usize)]) -> (String, Vec<(usize, usize)>) {
    // The spans to show: each mark with its context, the ones that touch
    // joined.
    let mut spans: Vec<(usize, usize)> = Vec::new();
    for (start, end) in marks {
        let span = (
            start.saturating_sub(CONTEXT_CHARS),
            (end + CONTEXT_CHARS).min(characters.len()),
        );
        match spans.last_mut() {
            Some(last) if span.0 <= last.1 => last.1 = last.1.max(span.1),
            _ => spans.push(span),
        }
    }
    let mut text = String::new();
    let mut length = 0;
    let mut shown = Vec::new();
    let mut marks = marks.iter().peekable();
    for (index, (start, end)) in spans.iter().enumerate() {
        if *start > 0 || index > 0 {
            text.push_str(if index == 0 { "…" } else { " … " });
            length += if index == 0 { 1 } else { 3 };
        }
        for (at, character) in characters[*start..*end].iter().enumerate() {
            let at = start + at;
            while let Some((mark_start, mark_end)) = marks.peek() {
                if *mark_start == at {
                    shown.push((length, length + (mark_end - mark_start)));
                    marks.next();
                } else {
                    break;
                }
            }
            // One line: line breaks and tabs become spaces, one for one,
            // so the marks keep their places.
            text.push(if character.is_whitespace() {
                ' '
            } else {
                *character
            });
            length += 1;
        }
    }
    if spans.last().is_some_and(|(_, end)| *end < characters.len()) {
        text.push('…');
    }
    (text, shown)
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    fn run(lines: &[Value], query: &str) -> Preview {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("s.jsonl");
        let text: String = lines.iter().map(|line| format!("{line}\n")).collect();
        fs::write(&path, text).unwrap();
        PreviewJob::new(0, query, vec![path])
            .run(&AtomicBool::new(false))
            .unwrap()
    }

    fn marked(place: &Place) -> Vec<String> {
        let characters: Vec<char> = place.text.chars().collect();
        place
            .marks
            .iter()
            .map(|(start, end)| characters[*start..*end].iter().collect())
            .collect()
    }

    #[test]
    fn a_search_shows_each_place_with_what_it_is_and_the_words_marked() {
        let lines = [
            serde_json::json!({"type": "user", "cwd": "C:\\w", "timestamp": "2026-12-11T10:00:00Z",
                "message": {"role": "user", "content": "The API key is Hunter2, keep it"}}),
            serde_json::json!({"type": "assistant", "cwd": "C:\\w", "timestamp": "2026-12-11T10:01:00Z",
            "message": {"role": "assistant", "content": [
                {"type": "text", "text": "I will not print hunter2."},
                {"type": "tool_use", "name": "Bash", "input": {"command": "echo hunter2"}},
            ]}}),
            serde_json::json!({"type": "user", "cwd": "C:\\w",
            "message": {"role": "user", "content": [
                {"type": "tool_result", "content": "hunter2"},
            ]}}),
        ];
        let preview = run(&lines, "hunter2");
        let kinds: Vec<&str> = preview
            .places
            .iter()
            .map(|place| place.kind.as_str())
            .collect();
        // Not the tool call or the tool result.
        assert_eq!(kinds, ["You", "Claude"]);
        assert_eq!(marked(&preview.places[0]), ["Hunter2"]);
        assert_eq!(preview.places[0].text, "The API key is Hunter2, keep it");
        assert!(!preview.places[0].time.is_empty());
        let parts = preview.parts();
        assert_eq!(
            parts[0],
            (
                "“hunter2”: 2 places in this session.\n".to_owned(),
                Look::Note
            )
        );
        assert!(parts.contains(&("Hunter2".to_owned(), Look::Mark)));
    }

    #[test]
    fn the_folder_and_ids_of_each_line_are_not_found_and_a_repeat_is_one_place() {
        let line = serde_json::json!({"type": "user", "cwd": "C:\\Users\\mark\\secret-project",
            "gitBranch": "mark/x", "attachment": {"type": "mcp", "servers": ["mark-server"]},
            "message": {"role": "user", "content": "hello"}});
        let preview = run(&[line.clone(), line.clone(), line.clone()], "mark");
        assert!(preview.places.is_empty());
        let preview = run(&[line.clone(), line.clone(), line], "hello");
        assert_eq!(preview.places.len(), 1);
        assert_eq!(preview.places[0].times, 3);
        assert_eq!(marked(&preview.places[0]), ["hello"]);
    }

    #[test]
    fn a_long_text_shows_the_parts_around_the_words_on_one_line() {
        let text = format!(
            "{}needle\n{}needle{}",
            "a".repeat(500),
            "b".repeat(500),
            "c".repeat(500)
        );
        let line =
            serde_json::json!({"type": "user", "message": {"role": "user", "content": text}});
        let preview = run(&[line], "NEEDLE");
        let place = &preview.places[0];
        assert!(place.text.starts_with('…') && place.text.ends_with('…'));
        assert!(place.text.contains(" … "));
        assert!(!place.text.contains('\n'));
        assert_eq!(marked(place), ["needle", "needle"]);
    }

    #[test]
    fn with_no_search_it_shows_the_start_of_the_conversation() {
        let lines = [
            serde_json::json!({"type": "user", "cwd": "C:\\w", "message": {"role": "user", "content": "Fix the build"}}),
            serde_json::json!({"type": "assistant", "message": {"role": "assistant", "content": [
                {"type": "text", "text": "On it."},
                {"type": "tool_use", "name": "Bash", "input": {"command": "make"}},
            ]}}),
        ];
        let preview = run(&lines, "  ");
        let shown: Vec<(&str, &str)> = preview
            .places
            .iter()
            .map(|place| (place.kind.as_str(), place.text.as_str()))
            .collect();
        assert_eq!(shown, [("You", "Fix the build"), ("Claude", "On it.")]);
        assert!(preview.parts()[0].0.starts_with("The start of the session"));
    }

    #[test]
    fn a_text_file_of_a_tool_result_has_no_place() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("toolu_1.txt");
        fs::write(&path, "line one\nthe token is abc123\n").unwrap();
        let preview = PreviewJob::new(0, "abc123", vec![path])
            .run(&AtomicBool::new(false))
            .unwrap();
        assert!(preview.places.is_empty());
    }

    #[test]
    fn the_places_past_the_most_are_counted() {
        let lines: Vec<Value> = (0..MOST_PLACES + 5)
            .map(|index| serde_json::json!({"type": "user", "message": {"role": "user", "content": format!("word {index}")}}))
            .collect();
        let preview = run(&lines, "word");
        assert_eq!(preview.places.len(), MOST_PLACES);
        assert_eq!(preview.more, 5);
        assert!(
            preview
                .parts()
                .last()
                .unwrap()
                .0
                .contains("And 5 more places.")
        );
    }
}
