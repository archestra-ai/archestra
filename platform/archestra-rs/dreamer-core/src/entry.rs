//! Entries, the tasks and problems of all records, and insights, the entries that repeat.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use crate::grouper::NEEDED_CHARS;
use crate::repo::CanonicalRepo;
use crate::sink::ContentHash;
use crate::text::{flat, head};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EntryKind {
    Task,
    Problem,
}

/// A task or a problem of one session's record.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Entry {
    /// `<first 8 characters of the session id>:<id in the record>`, such as `0a1b2c3d:p0`.
    pub id: String,
    pub kind: EntryKind,
    pub session: String,
    pub day: String,
    /// The git remote of the session's folder, or "".
    pub repo: String,
    /// `repo` as `host/owner/repo`, when it names one.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canonical_repo: Option<CanonicalRepo>,
    /// The repo's name, or "no repo".
    pub project: String,
    pub person: String,
    /// What was done (a task) or what went wrong (a problem).
    pub text: String,
    /// The person's words, for a problem.
    pub quote: String,
    /// The steps of a task, or what a problem needs.
    pub needed: String,
    pub skill: String,
    /// The hash of the record entry's normalized text: a re-mined entry with other text is
    /// another piece of evidence. Left out by entries made before it existed.
    #[serde(default)]
    pub content_hash: ContentHash,
}

/// Where a record comes from: what its entries carry besides their text.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct EntryOrigin {
    pub session: String,
    /// The date of the session's last message, `YYYY-MM-DD`.
    pub day: String,
    /// The git remote of the session's folder, or "".
    pub repo: String,
    /// `repo` as `host/owner/repo`; the entries derive it from `repo` when it is left out.
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub canonical_repo: Option<CanonicalRepo>,
    pub person: String,
}

/// Entries from different sessions that show the same thing.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
pub struct Insight {
    /// `I001`, `I002`, …; kept from run to run.
    pub id: String,
    pub what: String,
    /// The ids of its entries.
    pub entries: Vec<String>,
    /// Counted again by every step that reads insights.
    #[serde(default)]
    pub count: InsightCount,
}

#[derive(Clone, Debug, Default, PartialEq, Serialize, Deserialize)]
pub struct InsightCount {
    pub sessions: usize,
    /// The sessions with a record, in all.
    pub of_sessions: usize,
    pub days: usize,
    /// How many of the entries each person has, the most first.
    pub people: Vec<Share>,
    /// How many of the entries each repo has, the most first.
    pub repos: Vec<Share>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
pub struct Share {
    pub name: String,
    pub entries: usize,
}

/// The name of a repo from its remote: `git@host:org/demo.git` is `demo`.
pub fn project(repo: &str) -> String {
    let last = repo
        .trim_end_matches('/')
        .rsplit('/')
        .next()
        .unwrap_or_default();
    let name = last.rsplit(':').next().unwrap_or_default();
    match name.strip_suffix(".git") {
        Some(stem) => stem.to_owned(),
        None if name.is_empty() => "no repo".to_owned(),
        None => name.to_owned(),
    }
}

/// The counts of an insight over the entries of `ids` that `by` holds.
pub(crate) fn count(ids: &[String], by: &BTreeMap<String, Entry>, total: usize) -> InsightCount {
    let es: Vec<&Entry> = ids.iter().filter_map(|i| by.get(i)).collect();
    let most = |key: fn(&Entry) -> &str| {
        let mut shares: Vec<Share> = Vec::new();
        for e in &es {
            match shares.iter_mut().find(|s| s.name == key(e)) {
                Some(s) => s.entries += 1,
                None => shares.push(Share {
                    name: key(e).to_owned(),
                    entries: 1,
                }),
            }
        }
        shares.sort_by_key(|s| std::cmp::Reverse(s.entries));
        shares
    };
    InsightCount {
        sessions: es.iter().map(|e| &e.session).collect::<BTreeSet<_>>().len(),
        of_sessions: total,
        days: es.iter().map(|e| &e.day).collect::<BTreeSet<_>>().len(),
        people: most(|e| &e.person),
        repos: most(|e| &e.project),
    }
}

/// An entry as the Grouper's prompt shows it.
pub(crate) fn line(e: &Entry) -> String {
    let mut s = format!("- {} | {} | {} | {}", e.id, e.day, e.project, flat(&e.text));
    if e.kind == EntryKind::Problem && !e.quote.is_empty() {
        s += &format!(" | the person: \"{}\"", head(&flat(&e.quote), 200));
    }
    if e.kind == EntryKind::Task && !e.needed.is_empty() {
        s += &format!(" | steps: {}", head(&flat(&e.needed), NEEDED_CHARS));
    }
    if !e.skill.is_empty() {
        s += &format!(" | skill: {}", e.skill);
    }
    s
}

/// The text the Grouper's search finds an entry by.
pub(crate) fn words(e: &Entry) -> String {
    let more = match e.kind {
        EntryKind::Task => head(&e.needed, NEEDED_CHARS),
        EntryKind::Problem => &e.quote,
    };
    format!("{} {more}", e.text)
}

/// An entry as the Curator's prompts show it; `full` keeps the quote and the steps whole.
pub(crate) fn case_line(e: &Entry, full: bool) -> String {
    let cut = |s: &str, n: usize| {
        let s = flat(s);
        if full { s } else { head(&s, n).to_owned() }
    };
    let (kind, more) = match e.kind {
        EntryKind::Task => ("task", "steps"),
        EntryKind::Problem => ("problem", "needed"),
    };
    let mut s = format!(
        "- {} | {} | {} | {} | {kind}",
        e.id, e.day, e.project, e.person
    );
    if !e.skill.is_empty() {
        s += &format!(" (skill {})", e.skill);
    }
    s += &format!(": {}", flat(&e.text));
    if !e.quote.is_empty() {
        s += &format!(" | the person: \"{}\"", cut(&e.quote, 300));
    }
    if !e.needed.is_empty() {
        s += &format!(" | {more}: {}", cut(&e.needed, NEEDED_CHARS));
    }
    s
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_project_is_named_after_its_remote() {
        assert_eq!(project("git@example.com:org/demo.git"), "demo");
        assert_eq!(project("https://example.com/org/demo/"), "demo");
        assert_eq!(project(""), "no repo");
    }
}
