//! BM25 over the entries that are in no insight, so the Grouper can show the earlier entries
//! closest to the new ones.

use std::collections::{BTreeMap, BTreeSet};

const STOP: &[&str] = &[
    "the", "a", "an", "of", "to", "in", "on", "for", "and", "or", "it", "its", "is", "was", "were",
    "be", "been", "that", "this", "with", "as", "at", "by", "from", "not", "did", "had", "has",
    "have", "agent", "user", "asked", "said", "so", "then", "when", "which", "while", "after",
    "before", "into", "than", "but", "also", "only",
];

/// The words of `s` for the search: lowercase runs of `[a-z0-9_]`, without stop words, with one
/// of the endings "ing", "ed", "es", "s" cut from a word that stays over three letters.
pub(crate) fn tokens(s: &str) -> Vec<String> {
    let lower = s.to_lowercase();
    let mut out = Vec::new();
    let mut word = String::new();
    for c in lower.chars().chain(std::iter::once(' ')) {
        if c.is_ascii_lowercase() || c.is_ascii_digit() || c == '_' {
            word.push(c);
            continue;
        }
        if word.is_empty() || STOP.contains(&word.as_str()) {
            word.clear();
            continue;
        }
        for suffix in ["ing", "ed", "es", "s"] {
            if word.len() > suffix.len() + 3 && word.ends_with(suffix) {
                word.truncate(word.len() - suffix.len());
                break;
            }
        }
        out.push(std::mem::take(&mut word));
    }
    out
}

/// BM25 with k1 = 1.2 and b = 0.75 over texts added by id.
#[derive(Clone, Debug, Default)]
pub(crate) struct Search {
    docs: BTreeMap<String, BTreeMap<String, usize>>,
}

impl Search {
    pub(crate) fn new() -> Self {
        Self::default()
    }

    pub(crate) fn add(&mut self, id: &str, text: &str) {
        let mut counts = BTreeMap::new();
        for w in tokens(text) {
            *counts.entry(w).or_insert(0) += 1;
        }
        self.docs.insert(id.to_owned(), counts);
    }

    /// The ids of the `k` texts closest to `text`, the closest first; a text with no word of
    /// `text` is never returned.
    pub(crate) fn top(&self, text: &str, k: usize) -> Vec<String> {
        if self.docs.is_empty() {
            return Vec::new();
        }
        let n = self.docs.len() as f64;
        let mut df: BTreeMap<&str, usize> = BTreeMap::new();
        for d in self.docs.values() {
            for w in d.keys() {
                *df.entry(w.as_str()).or_insert(0) += 1;
            }
        }
        let length = |d: &BTreeMap<String, usize>| d.values().sum::<usize>() as f64;
        let avg = self.docs.values().map(length).sum::<f64>() / n;
        let q: BTreeSet<String> = tokens(text).into_iter().collect();
        let mut scores: Vec<(f64, &str)> = Vec::new();
        for (id, d) in &self.docs {
            let ln = length(d);
            let mut s = 0.0;
            for w in &q {
                let Some(&tf) = d.get(w) else {
                    continue;
                };
                let df = df[w.as_str()] as f64;
                let idf = (1.0 + (n - df + 0.5) / (df + 0.5)).ln();
                let tf = tf as f64;
                s += idf * tf * 2.2 / (tf + 1.2 * (0.25 + 0.75 * ln / avg));
            }
            if s > 0.0 {
                scores.push((s, id));
            }
        }
        // As Python sorts (score, id) pairs in reverse: equal scores go by id, the larger first.
        scores.sort_by(|a, b| b.0.total_cmp(&a.0).then_with(|| b.1.cmp(a.1)));
        scores
            .into_iter()
            .take(k)
            .map(|(_, id)| id.to_owned())
            .collect()
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn tokens_drop_stop_words_and_endings() {
        assert_eq!(
            tokens("The agent was Running the failing tests, and pushed it_s 2 BRANCHES"),
            ["runn", "fail", "test", "push", "it_s", "2", "branch"]
        );
    }

    #[test]
    fn the_closer_text_ranks_first() {
        let mut search = Search::new();
        search.add("far", "updated the release notes for the docs site");
        search.add(
            "close",
            "the release workflow failed on the docker login step",
        );
        search.add("none", "renamed a variable");

        assert_eq!(
            search.top("docker login failed in the release workflow", 5),
            ["close", "far"]
        );
        assert_eq!(search.top("docker login", 5), ["close"]);
    }
}
