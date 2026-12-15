//! The search of the review: words in what the person typed and what Claude
//! answered, so that the person finds the sessions with private or
//! sensitive content and leaves them out. A session matches when every word
//! of the search is in its messages ([`content`]), in any case. Nothing
//! else is searched: not the record of each line (its folder, ids), not
//! what Claude Code wrote into a turn, not tool calls and their results.
//! Words in quotes are one phrase.
//!
//! A search reads every file of the sessions it covers, so it runs off the
//! window's thread and stops when the person changes the search.

use std::fs::File;
use std::io::{self, BufRead, BufReader};
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};

use super::content;

/// The most characters an excerpt shows.
const EXCERPT_CHARS: usize = 120;

/// What a search found in one session.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct Hit {
    /// The lines of its files with a word of the search.
    pub lines: usize,
    /// The text around the first word found, on one line.
    pub excerpt: String,
}

/// A search that the window runs on another thread.
#[derive(Debug, Clone)]
pub struct SearchJob {
    query: String,
    terms: Vec<String>,
    /// Each session: its index among the rows of the review, and its files.
    sessions: Vec<(usize, Vec<PathBuf>)>,
}

/// The sessions a search found, by their index among the rows.
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct SearchResult {
    pub query: String,
    pub hits: Vec<(usize, Hit)>,
}

/// The words of a search, in lower case, each once: words in quotes are one
/// phrase.
pub(crate) fn terms(query: &str) -> Vec<String> {
    let mut terms = Vec::new();
    let mut quoted = false;
    let mut word = String::new();
    for character in query.chars() {
        match character {
            '"' => {
                push_term(&mut terms, &mut word);
                quoted = !quoted;
            }
            character if character.is_whitespace() && !quoted => push_term(&mut terms, &mut word),
            character => word.push(character),
        }
    }
    push_term(&mut terms, &mut word);
    terms
}

fn push_term(terms: &mut Vec<String>, word: &mut String) {
    let term = word.trim().to_lowercase();
    if !term.is_empty() && !terms.contains(&term) {
        terms.push(term);
    }
    word.clear();
}

impl SearchJob {
    pub(crate) fn new(query: &str, sessions: Vec<(usize, Vec<PathBuf>)>) -> Option<Self> {
        let terms = terms(query);
        (!terms.is_empty()).then(|| Self {
            query: query.trim().to_owned(),
            terms,
            sessions,
        })
    }

    pub fn query(&self) -> &str {
        &self.query
    }

    /// Reads the files of the sessions. `None`: `cancel` stopped it. A file
    /// that cannot be read counts as a file with no match.
    pub fn run(self, cancel: &AtomicBool) -> Option<SearchResult> {
        let mut hits = Vec::new();
        for (index, paths) in &self.sessions {
            if let Some(hit) = search_session(paths, &self.terms, cancel)? {
                hits.push((*index, hit));
            }
        }
        Some(SearchResult {
            query: self.query,
            hits,
        })
    }
}

/// `Some(None)`: no match. `None`: canceled.
fn search_session(paths: &[PathBuf], terms: &[String], cancel: &AtomicBool) -> Option<Option<Hit>> {
    let mut found = vec![false; terms.len()];
    let mut lines = 0;
    let mut excerpt = None;
    for path in paths {
        let file = match search_file(path, terms, cancel, &mut found, &mut excerpt) {
            Ok(file) => file?,
            Err(_) => 0,
        };
        lines += file;
    }
    let hit = found.iter().all(|found| *found).then(|| Hit {
        lines,
        excerpt: excerpt.unwrap_or_default(),
    });
    Some(hit)
}

/// The lines of one file with a word. `Ok(None)`: canceled.
fn search_file(
    path: &PathBuf,
    terms: &[String],
    cancel: &AtomicBool,
    found: &mut [bool],
    excerpt: &mut Option<String>,
) -> io::Result<Option<usize>> {
    let mut reader = BufReader::with_capacity(256 * 1024, File::open(path)?);
    let mut line = Vec::new();
    let mut lines = 0;
    loop {
        if cancel.load(Ordering::Relaxed) {
            return Ok(None);
        }
        line.clear();
        if reader.read_until(b'\n', &mut line)? == 0 {
            return Ok(Some(lines));
        }
        let text = String::from_utf8_lossy(&line);
        // A quick look first: most lines have none of the words.
        let raw = text.to_lowercase();
        if !terms.iter().any(|term| raw.contains(term.as_str())) {
            continue;
        }
        // Then what the person typed and what Claude answered only
        // ([`content::texts`]).
        let texts: Vec<String> = content::texts(&text)
            .into_iter()
            .map(|(_, text)| text)
            .collect();
        let mut any = false;
        for text in &texts {
            let lower = text.to_lowercase();
            for (term, found) in terms.iter().zip(found.iter_mut()) {
                if let Some(at) = lower.find(term.as_str()) {
                    any = true;
                    *found = true;
                    if excerpt.is_none() {
                        *excerpt = Some(excerpt_of(&lower, text, at));
                    }
                }
            }
        }
        if any {
            lines += 1;
        }
    }
}

/// The text around byte `at` of `lower`, as `text` has it, on one line.
fn excerpt_of(lower: &str, text: &str, at: usize) -> String {
    // Lower case can change the length of a character: the excerpt is
    // taken by characters, which stay in the same order.
    let position = lower[..at].chars().count();
    let characters: Vec<char> = text.chars().collect();
    let start = position.saturating_sub(EXCERPT_CHARS / 3);
    let end = (start + EXCERPT_CHARS).min(characters.len());
    let start = start.min(end);
    let raw: String = characters[start..end].iter().collect();
    let mut words = raw.split_whitespace().collect::<Vec<_>>().join(" ");
    if start > 0 {
        words.insert(0, '…');
    }
    if end < characters.len() {
        words.push('…');
    }
    words
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    #[test]
    fn quoted_words_are_one_phrase_and_case_does_not_count() {
        assert_eq!(
            terms(r#"  API_key "Private Notes" api_KEY "#),
            ["api_key", "private notes"]
        );
        assert!(terms("  \"\" ").is_empty());
        assert!(SearchJob::new("   ", Vec::new()).is_none());
    }

    #[test]
    fn a_session_matches_when_its_messages_have_every_word() {
        let dir = tempfile::tempdir().unwrap();
        let main = dir.path().join("a.jsonl");
        let tool = dir.path().join("a-tool.txt");
        let said = |text: &str| {
            serde_json::json!({"type": "user", "cwd": "C:\\Users\\mark",
                "message": {"role": "user", "content": text}})
            .to_string()
        };
        let answered = serde_json::json!({"type": "assistant",
            "message": {"role": "assistant", "content": [{"type": "text", "text": "Customer ACME contract"}]}})
        .to_string();
        fs::write(
            &main,
            format!(
                "{}\n{}\n{answered}\n",
                said("the password is \"hunter2\"\nnext"),
                said("nothing")
            ),
        )
        .unwrap();
        // The output of a tool is not searched.
        fs::write(&tool, "toolsecret\n").unwrap();
        let other = dir.path().join("b.jsonl");
        fs::write(&other, format!("{}\n", said("PASSWORD only"))).unwrap();
        let sessions = vec![
            (0, vec![main.clone(), tool.clone()]),
            (1, vec![other.clone()]),
            (2, vec![dir.path().join("gone.jsonl")]),
        ];

        let job = SearchJob::new("Password acme", sessions.clone()).unwrap();
        let result = job.run(&AtomicBool::new(false)).unwrap();
        assert_eq!(result.query, "Password acme");
        assert_eq!(result.hits.len(), 1);
        let (index, hit) = &result.hits[0];
        assert_eq!(*index, 0);
        assert_eq!(hit.lines, 2);
        assert_eq!(hit.excerpt, "the password is \"hunter2\" next");

        let one = SearchJob::new("password", sessions).unwrap();
        let found: Vec<usize> = one
            .run(&AtomicBool::new(false))
            .unwrap()
            .hits
            .iter()
            .map(|(index, _)| *index)
            .collect();
        assert_eq!(found, [0, 1]);

        // The folder of every line is the record, not the content.
        let name = SearchJob::new("mark", vec![(0, vec![main]), (1, vec![other])]).unwrap();
        assert!(name.run(&AtomicBool::new(false)).unwrap().hits.is_empty());
        let tool_output = SearchJob::new("toolsecret", vec![(0, vec![tool])]).unwrap();
        assert!(
            tool_output
                .run(&AtomicBool::new(false))
                .unwrap()
                .hits
                .is_empty()
        );
    }

    #[test]
    fn a_canceled_search_has_no_result() {
        let dir = tempfile::tempdir().unwrap();
        let main = dir.path().join("a.jsonl");
        fs::write(&main, "secret\n").unwrap();
        let job = SearchJob::new("secret", vec![(0, vec![main])]).unwrap();
        assert!(job.run(&AtomicBool::new(true)).is_none());
    }

    #[test]
    fn a_long_line_gives_a_short_excerpt_around_the_word() {
        let text = format!("{}needle{}", "a".repeat(300), "b".repeat(300));
        let excerpt = excerpt_of(&text.to_lowercase(), &text, 300);
        assert!(excerpt.starts_with('…') && excerpt.ends_with('…'));
        assert!(excerpt.contains("needle"));
        assert!(excerpt.chars().count() <= EXCERPT_CHARS + 2);
    }
}
