//! How a search matches a text: by words, as a full-text search does, with
//! room for typos. The search of the sessions, the search of the rule files
//! and skills, and the marks of the preview all match this way.
//!
//! - A text is its words: the runs of letters and digits, in any case.
//!   Everything else separates them.
//! - A word of the search matches a word of the text that is the same, that
//!   starts with it (`pass` finds `password`), or that is a typo or two away
//!   from it (`bsh` finds `bash`, `pasword` finds `password`): one typo for
//!   a word of 3 to 7 characters, two for a longer one, none for a shorter
//!   one. A typo is a character more, less, another, or two swapped. A word
//!   of 5 characters or more also finds a longer word whose start is that
//!   close to it (`pasword` finds `passwords`).
//! - Words in quotes, or joined by other characters (`api_key`,
//!   `me@example.com`), match those words one after another.
//!
//! A word inside another word does not match: `bsh` does not find
//! `subshell`.

/// How well a text matched a word of the search, the best first.
pub(crate) const EXACT: u8 = 0;
pub(crate) const PREFIX: u8 = 1;
pub(crate) const FUZZY: u8 = 2;

/// Longer words are matched by their start only: a typo in them is not
/// looked for. Hashes and encoded data make such words.
const FUZZY_WORD_CHARS: usize = 48;

/// One word of a term of the search, in lower case, with the typos it
/// allows.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Token {
    chars: Vec<char>,
    typos: usize,
}

/// The terms of a search, each as its words.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub(crate) struct Matcher {
    terms: Vec<Vec<Token>>,
}

/// A place in a text where a term matched: its characters, from `start` to
/// `end`, and how well.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) struct Match {
    pub term: usize,
    pub start: usize,
    pub end: usize,
    pub quality: u8,
}

/// A word of a text: its characters from `start` to `end`, and the word in
/// lower case.
struct Word {
    start: usize,
    end: usize,
    lower: Vec<char>,
}

impl Matcher {
    /// The matcher of the terms of a search ([`super::search::terms`]). A
    /// term with no letter or digit has no word to match, and is left out.
    pub(crate) fn new(terms: &[String]) -> Self {
        let terms = terms
            .iter()
            .map(|term| {
                words(term)
                    .into_iter()
                    .map(|word| Token {
                        typos: typos(word.lower.len()),
                        chars: word.lower,
                    })
                    .collect::<Vec<_>>()
            })
            .filter(|tokens| !tokens.is_empty())
            .collect();
        Self { terms }
    }

    pub(crate) fn is_empty(&self) -> bool {
        self.terms.is_empty()
    }

    /// How many terms the search has: a text that has them all has each
    /// `term` of [`Matcher::matches`].
    pub(crate) fn len(&self) -> usize {
        self.terms.len()
    }

    /// Every place in `text` where a term matched, in order.
    pub(crate) fn matches(&self, text: &str) -> Vec<Match> {
        let words = words(text);
        let mut found = Vec::new();
        for (term, tokens) in self.terms.iter().enumerate() {
            for at in 0..words.len() {
                if at + tokens.len() > words.len() {
                    break;
                }
                let quality = tokens
                    .iter()
                    .zip(&words[at..])
                    .map(|(token, word)| token_quality(token, &word.lower))
                    .try_fold(EXACT, |worst, quality| Some(worst.max(quality?)));
                if let Some(quality) = quality {
                    found.push(Match {
                        term,
                        start: words[at].start,
                        end: words[at + tokens.len() - 1].end,
                        quality,
                    });
                }
            }
        }
        found.sort_by_key(|found| (found.start, found.end));
        found
    }

    /// A quick look at a raw line, in lower case, before it is read as JSON:
    /// `false` when no term can match it. A word with `k` typos split into
    /// `k + 1` pieces keeps one of them as it is, so a line with none of
    /// the pieces of any word of a term cannot match that term.
    pub(crate) fn may_match(&self, lower: &str) -> bool {
        self.terms.iter().any(|tokens| {
            tokens.iter().all(|token| {
                pieces(token)
                    .iter()
                    .any(|piece| lower.contains(piece.as_str()))
            })
        })
    }
}

/// The pieces of a word that [`Matcher::may_match`] looks for.
fn pieces(token: &Token) -> Vec<String> {
    let count = token.typos + 1;
    let length = token.chars.len();
    (0..count)
        .map(|index| {
            let start = index * length / count;
            let end = (index + 1) * length / count;
            token.chars[start..end].iter().collect()
        })
        .collect()
}

/// The typos that a word of the search of `length` characters allows.
fn typos(length: usize) -> usize {
    match length {
        0..=2 => 0,
        3..=7 => 1,
        _ => 2,
    }
}

/// How well `word` matches `token`, or `None`.
fn token_quality(token: &Token, word: &[char]) -> Option<u8> {
    let wanted = &token.chars[..];
    if word == wanted {
        return Some(EXACT);
    }
    if word.starts_with(wanted) {
        return Some(PREFIX);
    }
    let typos = token.typos;
    if typos == 0 || word.len() > FUZZY_WORD_CHARS {
        return None;
    }
    // A short word of the search matches a whole word only.
    let by_start = wanted.len() >= 5;
    if !by_start && word.len().abs_diff(wanted.len()) > typos {
        return None;
    }
    let row = distances(wanted, word);
    let whole = row[word.len()] <= typos;
    let start = by_start
        && (wanted.len().saturating_sub(typos)..=(wanted.len() + typos).min(word.len()))
            .any(|length| row[length] <= typos);
    (whole || start).then_some(FUZZY)
}

/// The typos from `wanted` to each start of `word`: the entry `n` is the
/// distance to the first `n` characters (optimal string alignment: a
/// character more, less, another, or two swapped).
fn distances(wanted: &[char], word: &[char]) -> Vec<usize> {
    let columns = word.len() + 1;
    let mut before: Vec<usize> = Vec::new();
    let mut last: Vec<usize> = (0..columns).collect();
    for (row, wanted_char) in wanted.iter().enumerate() {
        let mut now = vec![row + 1; columns];
        for (column, word_char) in word.iter().enumerate() {
            let cost = usize::from(wanted_char != word_char);
            let mut best = (last[column] + cost)
                .min(last[column + 1] + 1)
                .min(now[column] + 1);
            if row > 0
                && column > 0
                && *wanted_char == word[column - 1]
                && wanted[row - 1] == *word_char
            {
                best = best.min(before[column - 1] + 1);
            }
            now[column + 1] = best;
        }
        before = std::mem::replace(&mut last, now);
    }
    last
}

/// The words of a text, with the places of their characters.
fn words(text: &str) -> Vec<Word> {
    let mut words = Vec::new();
    let mut current: Option<Word> = None;
    for (at, character) in text.chars().enumerate() {
        if character.is_alphanumeric() {
            let lower = character.to_lowercase().next().unwrap_or(character);
            match &mut current {
                Some(word) => {
                    word.end = at + 1;
                    word.lower.push(lower);
                }
                None => {
                    current = Some(Word {
                        start: at,
                        end: at + 1,
                        lower: vec![lower],
                    })
                }
            }
        } else if let Some(word) = current.take() {
            words.push(word);
        }
    }
    words.extend(current);
    words
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::sessions::search::terms;

    fn matcher(query: &str) -> Matcher {
        Matcher::new(&terms(query))
    }

    /// The words of `text` that `query` found, with how well.
    fn found(query: &str, text: &str) -> Vec<(String, u8)> {
        let characters: Vec<char> = text.chars().collect();
        matcher(query)
            .matches(text)
            .iter()
            .map(|found| {
                (
                    characters[found.start..found.end].iter().collect(),
                    found.quality,
                )
            })
            .collect()
    }

    #[test]
    fn a_word_matches_whole_words_and_their_starts_not_their_middle() {
        assert_eq!(
            found("bsh", "bash zsh -i in a subshell"),
            [("bash".to_owned(), FUZZY), ("zsh".to_owned(), FUZZY)]
        );
        assert_eq!(
            found("Pass", "The PASSWORD is a pass, not a bypass"),
            [("PASSWORD".to_owned(), PREFIX), ("pass".to_owned(), EXACT)]
        );
        assert!(found("shell", "a subshell").is_empty());
    }

    #[test]
    fn longer_words_allow_more_typos_and_short_ones_none() {
        assert_eq!(found("pasword", "passwords")[0].1, FUZZY);
        assert!(found("secret", "select").is_empty());
        assert_eq!(found("credentails", "credentials")[0].1, FUZZY);
        assert_eq!(found("pswrd", "password").len(), 0);
        assert_eq!(found("teh", "the")[0].1, FUZZY, "two swapped");
        assert!(found("ab", "ac").is_empty());
        assert_eq!(found("ab", "abc")[0].1, PREFIX);
        // A short word finds a whole word only, not a start that is close.
        assert!(found("bsh", "bushes").is_empty());
    }

    #[test]
    fn quoted_and_joined_words_match_one_after_another() {
        assert_eq!(
            found("\"private notes\"", "my private notes, private and notes"),
            [("private notes".to_owned(), EXACT)]
        );
        assert_eq!(
            found("api_key", "set API-KEY here, not api or key"),
            [("API-KEY".to_owned(), EXACT)]
        );
        assert_eq!(
            found("me@example.com", "write to me@example.com")[0].0,
            "me@example.com"
        );
    }

    #[test]
    fn the_quick_look_never_drops_a_line_that_matches() {
        let cases = [
            ("bsh", "run bash"),
            ("credentails", "the credentials"),
            ("pasword", "\"text\":\"the password\""),
            ("teh", "the"),
            ("api_key", "api_key"),
        ];
        for (query, line) in cases {
            let matcher = matcher(query);
            assert!(!matcher.matches(line).is_empty(), "{query} in {line}");
            assert!(matcher.may_match(&line.to_lowercase()), "{query} in {line}");
        }
        assert!(!matcher("password").may_match("nothing here"));
    }

    #[test]
    fn a_term_with_no_word_is_left_out() {
        assert!(matcher("  -- ").is_empty());
        assert_eq!(matcher("a -- b").len(), 2);
    }
}
