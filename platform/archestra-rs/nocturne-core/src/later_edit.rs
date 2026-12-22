//! Later-edit protection: a proposal must not rewrite repository lines that someone changed after
//! the newest failure it cites, since that change may already answer the evidence. The host runs
//! `git blame --line-porcelain` on the lines [`plan`] names and hands the output to [`check`];
//! the core decides, so the hosted and the local Curator agree.
//!
//! The order is known only from commit dates on whole UTC days: a line whose commit is on the
//! evidence's day, at a shallow clone's boundary (its real date is that of an older change), or
//! that blame could not read, is unknown, and unknown never rejects.

use std::collections::BTreeSet;

use serde::{Deserialize, Serialize};

use crate::corpus::Day;
use crate::fit::{FitRejection, LineRange, changed_line_ranges};
use crate::sink::{BatchContext, ChangeKind, Destination, Rejected, RepoPath, Routed};

/// What blame must answer for one routed proposal: the lines it rewrites of each repository file,
/// and the day of the newest failure it cites.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct BlamePlan {
    pub evidence_day: Day,
    /// Each file with at least one changed line, in the proposal's order.
    pub files: Vec<BlameFile>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct BlameFile {
    pub path: RepoPath,
    pub ranges: Vec<LineRange>,
}

/// A commit as blame names it: 40 (SHA-1) or 64 (SHA-256) lowercase hex digits.
#[derive(Clone, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(try_from = "String", into = "String")]
#[cfg_attr(feature = "ts", ts(as = "String"))]
pub struct CommitId(String);

impl CommitId {
    pub fn parse(raw: &str) -> Option<Self> {
        let hex = raw.bytes().all(|b| matches!(b, b'0'..=b'9' | b'a'..=b'f'));
        (hex && matches!(raw.len(), 40 | 64)).then(|| Self(raw.to_owned()))
    }
}

impl TryFrom<String> for CommitId {
    type Error = String;

    fn try_from(raw: String) -> Result<Self, Self::Error> {
        Self::parse(&raw).ok_or_else(|| format!("not a commit id: {raw:?}"))
    }
}

impl From<CommitId> for String {
    fn from(id: CommitId) -> Self {
        id.0
    }
}

/// What blame said of one range of one file: its porcelain, or nothing when it could not run
/// (a missing object, a timeout, output over its bound), which leaves those lines unknown.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct RangeBlame {
    pub path: RepoPath,
    pub porcelain: Option<String>,
}

/// [`check`]'s input: the plan's evidence day, the commits at the clone's shallow boundary, and
/// blame's answer for each range of the plan.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct BlameCheck {
    pub evidence_day: Day,
    pub shallow: Vec<CommitId>,
    pub blames: Vec<RangeBlame>,
}

/// The lines a routed proposal rewrites in repository files, with the newest day of the problem
/// pieces it cites; `None` when it cites no problem (the order is unknown) or rewrites no line of
/// an existing repository file. Appends and new files change no line.
pub fn plan(routed: &Routed, ctx: &BatchContext) -> Result<Option<BlamePlan>, FitRejection> {
    let problems: BTreeSet<_> = routed
        .insight_ids
        .iter()
        .filter_map(|id| ctx.insight_problems.get(id))
        .flatten()
        .collect();
    let Some(evidence_day) = routed
        .citations
        .iter()
        .filter(|c| problems.contains(&c.piece_key))
        .map(|c| c.day)
        .max()
    else {
        return Ok(None);
    };
    // Guidance a rule or a skill change takes text out of answers to no failure: a later edit of
    // it says nothing of one.
    let others = match routed.change {
        ChangeKind::Setup => routed.additional_files.as_slice(),
        ChangeKind::Rule | ChangeKind::SkillEdit | ChangeKind::NewSkill | ChangeKind::Handoff => {
            &[]
        }
    };
    let edited = std::iter::once((&routed.destination, &routed.edits))
        .chain(others.iter().map(|file| (&file.destination, &file.edits)));
    let mut files = Vec::new();
    for (destination, edits) in edited {
        let Destination::Repo { path, .. } = destination else {
            continue;
        };
        let Some(base) = ctx.frozen.iter().find(|f| &f.destination == destination) else {
            continue;
        };
        let ranges = changed_line_ranges(&base.text, edits)?;
        if !ranges.is_empty() {
            files.push(BlameFile {
                path: path.clone(),
                ranges,
            });
        }
    }
    Ok((!files.is_empty()).then_some(BlamePlan {
        evidence_day,
        files,
    }))
}

/// Rejects when a known line's commit is on a day after the evidence; unknown lines pass.
pub fn check(input: &BlameCheck) -> Result<(), Rejected> {
    let shallow: BTreeSet<&CommitId> = input.shallow.iter().collect();
    for blame in &input.blames {
        let Some(porcelain) = &blame.porcelain else {
            continue;
        };
        let later = parse_porcelain(porcelain)
            .into_iter()
            .filter(|line| !line.boundary && !shallow.contains(&line.commit))
            .filter(|line| line.committed > input.evidence_day)
            .max_by_key(|line| line.committed);
        if let Some(line) = later {
            return Err(Rejected::TouchedLinesEditedAfterEvidence {
                file: blame.path.as_str().to_owned(),
                commit: line.commit.into(),
                committed: line.committed,
                evidence: input.evidence_day,
            });
        }
    }
    Ok(())
}

/// One line as `git blame --line-porcelain` attributes it.
#[derive(Clone, Debug, PartialEq, Eq)]
struct BlamedLine {
    commit: CommitId,
    /// The UTC day of the commit's committer time.
    committed: Day,
    /// Blame stopped at this commit: it is not where the line came from.
    boundary: bool,
}

/// The lines of a `--line-porcelain` output. A record that does not read as one (no header, no
/// committer time) is left out: its lines are unknown. Each record is a header, its `key value`
/// lines, then the line's content after a tab, which may hold anything, so only lines outside
/// the content are read.
fn parse_porcelain(text: &str) -> Vec<BlamedLine> {
    let mut lines = Vec::new();
    let mut commit: Option<CommitId> = None;
    let mut committed: Option<Day> = None;
    let mut boundary = false;
    for line in text.lines() {
        if line.starts_with('\t') {
            if let (Some(commit), Some(committed)) = (commit.take(), committed.take()) {
                lines.push(BlamedLine {
                    commit,
                    committed,
                    boundary,
                });
            }
            boundary = false;
            continue;
        }
        let (key, value) = line.split_once(' ').unwrap_or((line, ""));
        match (key, &commit) {
            ("committer-time", Some(_)) => {
                committed = value.trim().parse().ok().map(Day::of_unix_seconds);
            }
            ("boundary", Some(_)) => boundary = true,
            (_, None) => commit = CommitId::parse(key),
            _ => {}
        }
    }
    lines
}

#[cfg(test)]
mod tests {
    use super::*;

    const A: &str = "1111111111111111111111111111111111111111";
    const B: &str = "2222222222222222222222222222222222222222";

    fn day(s: &str) -> Day {
        Day::try_from(s).unwrap()
    }

    /// A `--line-porcelain` record of one line, committed at `time`.
    fn record(commit: &str, time: i64, content: &str, boundary: bool) -> String {
        format!(
            "{commit} 1 1 1\nauthor A\nauthor-time {time}\ncommitter C\ncommitter-mail <c@x>\ncommitter-time {time}\ncommitter-tz +0200\nsummary s\n{}filename f\n\t{content}\n",
            if boundary { "boundary\n" } else { "" }
        )
    }

    fn checked(porcelain: String, shallow: &[&str], evidence: &str) -> Result<(), Rejected> {
        check(&BlameCheck {
            evidence_day: day(evidence),
            shallow: shallow
                .iter()
                .map(|c| CommitId::parse(c).unwrap())
                .collect(),
            blames: vec![RangeBlame {
                path: RepoPath::parse("AGENTS.md").unwrap(),
                porcelain: Some(porcelain),
            }],
        })
    }

    // 2026-03-02T00:30:00Z, which is still 2026-03-01 at -0100.
    const MARCH_2_EARLY: i64 = 1_772_411_400;

    #[test]
    fn the_day_is_the_committer_time_in_utc() {
        let lines = parse_porcelain(&record(A, MARCH_2_EARLY, "x", false));
        assert_eq!(lines[0].committed, day("2026-03-02"));
    }

    #[test]
    fn a_line_committed_after_the_evidence_day_rejects_and_the_same_day_does_not() {
        let porcelain = record(A, MARCH_2_EARLY, "rule", false);
        assert_eq!(
            checked(porcelain.clone(), &[], "2026-03-01"),
            Err(Rejected::TouchedLinesEditedAfterEvidence {
                file: "AGENTS.md".into(),
                commit: A.into(),
                committed: day("2026-03-02"),
                evidence: day("2026-03-01"),
            })
        );
        assert_eq!(checked(porcelain, &[], "2026-03-02"), Ok(()));
    }

    #[test]
    fn a_shallow_or_boundary_commit_and_unreadable_blame_are_unknown() {
        let later = record(A, MARCH_2_EARLY, "rule", false);
        assert_eq!(checked(later.clone(), &[A], "2026-01-01"), Ok(()));
        assert_eq!(
            checked(record(A, MARCH_2_EARLY, "rule", true), &[], "2026-01-01"),
            Ok(())
        );
        assert_eq!(
            checked("fatal: no such path".into(), &[], "2026-01-01"),
            Ok(())
        );
        let unread = check(&BlameCheck {
            evidence_day: day("2026-01-01"),
            shallow: Vec::new(),
            blames: vec![RangeBlame {
                path: RepoPath::parse("AGENTS.md").unwrap(),
                porcelain: None,
            }],
        });
        assert_eq!(unread, Ok(()));
        // Known lines still count next to unknown ones.
        let mixed =
            record(A, MARCH_2_EARLY, "old", false) + &record(B, MARCH_2_EARLY, "new", false);
        assert!(checked(mixed, &[A], "2026-01-01").is_err());
    }

    #[test]
    fn content_that_looks_like_a_header_is_content() {
        let tricky = format!("committer-time 1\n{B} 1 1 1\nboundary");
        let porcelain = record(A, MARCH_2_EARLY, &tricky.replace('\n', " "), false)
            + &format!(
                "{A} 2 2 1\ncommitter-time {MARCH_2_EARLY}\nfilename f\n\tcommitter-time 99999999999\n"
            );
        let lines = parse_porcelain(&porcelain);
        assert_eq!(lines.len(), 2);
        assert!(
            lines
                .iter()
                .all(|l| l.committed == day("2026-03-02") && !l.boundary)
        );
    }
}
