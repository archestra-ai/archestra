//! The rule files a session's agent had in its context, read from the session file itself, as an
//! outline: the Miner is told which sections there were, never their text. A section is known by
//! the hash of its text, so what is counted for it is never counted for another version of it.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use crate::fit::estimate_tokens;
use crate::hash::sha256_hex;
use crate::text::head;

/// The first characters of the hash of a section's text, its whitespace runs read as one space.
/// Short, as the Miner copies it back.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(transparent)]
pub struct SectionId(pub String);

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct RuleSection {
    pub id: SectionId,
    pub tokens: u32,
    /// How it opens: its heading and first words.
    pub opens: String,
}

/// A rule file, or the part of one, that came into the context.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct LoadedRules {
    /// The index of the first event after it.
    pub at: usize,
    pub path: String,
    pub sections: Vec<RuleSection>,
}

const SECTION_ID_CHARS: usize = 6;
const OPENS_CHARS: usize = 90;
/// A section below this is a bare heading: nothing to follow or to cut.
const MIN_SECTION_TOKENS: u32 = 10;

/// The sections of a rule file: each starts at a heading, or at a line that opens in bold, which
/// rule files use as one.
pub(crate) fn sections(text: &str) -> Vec<RuleSection> {
    let mut out: Vec<String> = vec![String::new()];
    let mut fenced = false;
    for line in text.lines() {
        fenced ^= line.trim_start().starts_with("```");
        let heading = line.trim_start_matches('#');
        let opens =
            (heading.len() < line.len() && heading.starts_with(' ')) || line.starts_with("**");
        if opens && !fenced {
            out.push(String::new());
        }
        if let Some(section) = out.last_mut() {
            section.push_str(line);
            section.push('\n');
        }
    }
    let mut seen = BTreeSet::new();
    out.iter()
        .map(|text| text.split_whitespace().collect::<Vec<_>>().join(" "))
        .map(|text| RuleSection {
            id: SectionId(sha256_hex(text.as_bytes())[..SECTION_ID_CHARS].to_owned()),
            tokens: estimate_tokens(&text),
            opens: head(&text, OPENS_CHARS).to_owned(),
        })
        .filter(|s| s.tokens >= MIN_SECTION_TOKENS && seen.insert(s.id.clone()))
        .collect()
}

/// Whether `path` is a rule file of a project; the person's own, in `~/.claude`, is not.
pub(crate) fn is_project_rules(path: &str) -> bool {
    let (folder, name) = path.rsplit_once('/').unwrap_or(("", path));
    matches!(name, "AGENTS.md" | "CLAUDE.md") && !folder.ends_with("/.claude")
}

/// The rule file a tool call opens, when that is all it does: a command that does more, or shows
/// more than one file, prints text that is not the file's.
pub(crate) fn opened_by(tool: &str, summary: &str) -> Option<String> {
    let path = match tool {
        "Read" => summary,
        "Bash" => {
            let command = summary.trim();
            if command.contains([';', '|', '&', '<', '>', '`', '$', '\n']) {
                return None;
            }
            let mut words = command.split_whitespace();
            if !matches!(words.next()?, "cat" | "head" | "sed" | "tail") {
                return None;
            }
            let mut paths = words.filter(|w| w.contains(['/', '.']));
            let path = paths.next()?;
            if paths.next().is_some() {
                return None;
            }
            path.trim_matches(['"', '\''])
        }
        _ => return None,
    };
    is_project_rules(path).then(|| path.to_owned())
}

/// A file as the Read tool shows it, without the line numbers.
pub(crate) fn unnumbered(text: &str) -> String {
    let line = |l: &str| {
        let rest = l
            .trim_start()
            .trim_start_matches(|c: char| c.is_ascii_digit());
        match rest.strip_prefix(['\t', '→']) {
            Some(rest) => rest.to_owned(),
            None => l.to_owned(),
        }
    };
    text.lines().map(line).collect::<Vec<_>>().join("\n")
}

/// The files of `loaded`, each section once: a worktree's copy of a file says the same.
pub(crate) fn outline(loaded: &[LoadedRules]) -> String {
    let mut seen = BTreeSet::new();
    let mut out = String::new();
    for file in loaded {
        let new: Vec<&RuleSection> = (file.sections.iter())
            .filter(|s| seen.insert(&s.id))
            .collect();
        if new.is_empty() {
            continue;
        }
        out += &format!("{}\n", file.path);
        for s in new {
            out += &format!("- {} | {} tokens | {}\n", s.id.0, s.tokens, s.opens);
        }
    }
    out
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn a_section_is_the_same_however_it_was_read_and_another_once_its_text_changes() {
        let file = "# Rules\n\n## Tests\nRun the focused tests of the package you changed.\n```\n# not a heading, a comment of the code block\n```\n**Billing**: never round an amount before the last step.\n";
        let numbered: String = (file.lines().enumerate())
            .map(|(n, l)| format!("{:>6}\t{l}\n", n + 1))
            .collect();
        let whole = sections(file);
        assert_eq!(whole.len(), 2, "{whole:?}");
        assert_eq!(sections(&unnumbered(&numbered)), whole);

        let edited = sections(&file.replace("last step", "very last step"));
        assert_eq!(edited[0], whole[0]);
        assert_ne!(edited[1].id, whole[1].id);
    }

    #[test]
    fn only_a_call_that_opens_a_projects_rule_file_loads_it() {
        let opened = |tool, call| opened_by(tool, call);
        assert_eq!(
            opened("Bash", "sed -n 1,80p web/AGENTS.md"),
            Some("web/AGENTS.md".into())
        );
        assert_eq!(opened("Bash", "cat web/AGENTS.md api/AGENTS.md"), None);
        assert_eq!(opened("Bash", "cat web/AGENTS.md | grep -c rule"), None);
        assert_eq!(opened("Bash", "python3 check.py web/AGENTS.md"), None);
        assert_eq!(opened("Read", "/w/CLAUDE.md"), Some("/w/CLAUDE.md".into()));
        assert_eq!(opened("Read", "/Users/ann/.claude/CLAUDE.md"), None);
        assert_eq!(opened("Edit", "/w/CLAUDE.md"), None);
    }
}
