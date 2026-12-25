//! Entries: the tasks and problems of all records.

use serde::{Deserialize, Serialize};

use crate::grouper::NEEDED_CHARS;
use crate::repo::CanonicalRepo;
use crate::sink::ContentHash;
use crate::text::{flat, head};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum EntryKind {
    Task,
    Problem,
}

/// A task or a problem of one session's record.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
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
    /// another piece of evidence.
    pub content_hash: ContentHash,
    /// The positions in the session of the prompts it comes from; none when unknown.
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    pub prompts: Vec<u32>,
}

/// Where a record comes from: what its entries carry besides their text.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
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

/// The text an entry is embedded by: what was done or went wrong, and its steps or what it
/// needs; never the person's own words.
pub(crate) fn embedding_text(e: &Entry) -> String {
    format!("{} {}", flat(&e.text), head(&flat(&e.needed), NEEDED_CHARS))
        .trim_end()
        .to_owned()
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
