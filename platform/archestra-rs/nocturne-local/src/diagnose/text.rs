//! Plain-text helpers the diagnostics share: what of a prompt the person wrote themselves, and a
//! word-level form of text that ignores case, punctuation and whitespace.

/// Words that, just before a phrase, turn it around: "don't defer", "not a dead end".
const NEGATORS: &[&str] = &[
    "not", "dont", "never", "no", "doesnt", "shouldnt", "wont", "cant", "without", "isnt",
];
/// How far back a negator still reaches its phrase.
const NEGATION_REACH: usize = 4;

/// `text` with what the person did not write cut out: `<pasted_content>` elements, fenced code
/// blocks and `>` quoted lines. An unclosed block runs to the end, so nothing pasted leaks back.
pub fn own_words(text: &str) -> String {
    let mut kept = Vec::new();
    let mut pasted = false;
    // The open fence's character and length: only a line of at least as many closes it.
    let mut fence: Option<(char, usize)> = None;
    for line in text.lines() {
        let t = line.trim_start();
        match (pasted, fence) {
            (true, _) => pasted = !line.contains("</pasted_content>"),
            (false, Some((mark, len))) => {
                let t = t.trim_end();
                if t.len() >= len && t.chars().all(|c| c == mark) {
                    fence = None;
                }
            }
            (false, None) if t.starts_with("<pasted_content") => {
                pasted = !line.contains("</pasted_content>");
            }
            (false, None) if t.starts_with("```") || t.starts_with("~~~") => {
                let mark = if t.starts_with('`') { '`' } else { '~' };
                fence = Some((mark, t.chars().take_while(|c| *c == mark).count()));
            }
            (false, None) if t.starts_with('>') => {}
            (false, None) => kept.push(line),
        }
    }
    kept.join("\n")
}

/// Lowercase words, apostrophes dropped (`don't` → `dont`) and any other non-alphanumeric
/// character a separator.
pub fn words(text: &str) -> Vec<String> {
    text.chars()
        .filter(|c| !matches!(c, '\'' | '\u{2019}'))
        .map(|c| match c.is_alphanumeric() {
            true => c.to_ascii_lowercase(),
            false => ' ',
        })
        .collect::<String>()
        .split_whitespace()
        .map(str::to_owned)
        .collect()
}

/// Where `phrase` (already in [`words`] form) first starts in `haystack`.
pub fn find(haystack: &[String], phrase: &[String]) -> Option<usize> {
    match phrase.is_empty() {
        true => None,
        false => haystack.windows(phrase.len()).position(|w| w == phrase),
    }
}

/// Whether a negator comes shortly before word `at`.
pub fn negated(words: &[String], at: usize) -> bool {
    any_negator(&words[at.saturating_sub(NEGATION_REACH)..at])
}

pub fn any_negator(words: &[String]) -> bool {
    words.iter().any(|w| NEGATORS.contains(&w.as_str()))
}

/// A sentence of a text, and whether it asks rather than states.
pub struct Sentence<'a> {
    pub text: &'a str,
    pub question: bool,
}

pub fn sentences(text: &str) -> Vec<Sentence<'_>> {
    let mut out = Vec::new();
    let mut start = 0;
    for (i, c) in text.char_indices() {
        if matches!(c, '.' | '!' | '?' | '\n') {
            // A dot inside a word (`a.md`, `v1.2`) does not end the sentence.
            let next = text[i + c.len_utf8()..].chars().next();
            if c == '.' && next.is_some_and(|n| !n.is_whitespace()) {
                continue;
            }
            let s = text[start..i].trim();
            if !s.is_empty() {
                out.push(Sentence {
                    text: s,
                    question: c == '?',
                });
            }
            start = i + c.len_utf8();
        }
    }
    let rest = text[start..].trim();
    if !rest.is_empty() {
        out.push(Sentence {
            text: rest,
            question: false,
        });
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn pasted_fenced_and_quoted_text_is_not_the_persons_own() {
        let text = "mine\n<pasted_content>\nlater todo\n</pasted_content>\n```\ngive up\n```\n> defer\nalso mine";
        assert_eq!(own_words(text), "mine\nalso mine");
        assert_eq!(own_words("a\n<pasted_content>\nnever closed"), "a");
        let four = "mine\n````\n```\ndefer this\n```\n````\nalso mine";
        assert_eq!(own_words(four), "mine\nalso mine");
    }

    #[test]
    fn words_fold_case_and_apostrophes() {
        assert_eq!(words("Don't  DEFER-it."), ["dont", "defer", "it"]);
        let w = words("we should not do this later");
        let at = find(&w, &words("later")).unwrap();
        assert!(negated(&w, at));
    }

    #[test]
    fn sentences_keep_file_names_whole() {
        let s = sentences("fix a.md later. Why?");
        assert_eq!(s.len(), 2);
        assert_eq!(s[0].text, "fix a.md later");
        assert!(s[1].question);
    }
}
