//! Whether a proposal's edits fit its line budget. All edits of a batch are anchored against the
//! target text frozen at batch start; one `TargetLedger` per target file accounts for them:
//!
//! ```text
//! L              = lines of the frozen base
//! E              = the context ceiling of the file, or none (a script, a config)
//! allowed_growth = B                                   if no E
//!                = 0                                   if L >= E
//!                = min(E - L, B * (E - L) / E)         else (integer division, multiply first)
//! changed_lines  = inserted + replaced lines           // blank lines count; deletions are 0
//! net_lines      = final_lines - L                     // over all edits of the proposal
//! accept iff changed_lines <= B AND max(0, net_lines) <= allowed_growth
//! ```
//!
//! A proposal's deletions pay for its own growth only: separate proposals become separate pull
//! requests, so the batch sums each proposal's positive growth, never a signed net.

use std::collections::BTreeSet;
use std::ops::RangeInclusive;

use serde::{Deserialize, Serialize};

use crate::weight::LineBudget;

/// The ceiling `E` a file's growth answers to: `None` for a file no agent loads into its
/// context (a script, a CI workflow, a settings file, a reference file read on demand).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(transparent)]
pub struct ContextCap(pub Option<u32>);

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum Edit {
    /// Replace `anchor`, which occurs exactly once in the frozen base, by `with`.
    Replace { anchor: String, with: String },
    /// Add `text` at the end of the file; a new file is an empty base plus an append.
    Append { text: String },
}

/// What one proposal does to one file, against its budget.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct FitOutcome {
    pub changed_lines: u32,
    pub positive_net: u32,
    pub net_lines: i32,
    pub allowed_growth: u32,
    pub base_lines: u32,
    pub context_cap: Option<u32>,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum FitRejection {
    #[error("the proposal has no edits")]
    NoEdits,
    #[error("edit {edit} has an empty anchor")]
    EmptyAnchor { edit: usize },
    #[error("edit {edit} changes nothing")]
    NoOpEdit { edit: usize },
    #[error("the anchor of edit {edit} is not in the base: stale or invented")]
    StaleAnchor { edit: usize },
    #[error("the anchor of edit {edit} occurs more than once")]
    AmbiguousAnchor { edit: usize },
    #[error("edits {first} and {second} touch the same lines")]
    OverlappingEdits { first: usize, second: usize },
    #[error("edit {edit} touches lines an accepted proposal already changed")]
    OverlapsAccepted { edit: usize },
    #[error("edit {edit} deletes or rewrites a protected procedure")]
    DeletesProtected { edit: usize },
    #[error("edit {edit} rewrites too large a region to compare: split it into smaller edits")]
    EditTooLarge { edit: usize },
    #[error("{changed} changed lines, the cap is {cap}")]
    ChangedOverCap { changed: u32, cap: u32 },
    #[error(
        "the file grows by {net} lines, {allowed} allowed: trim stale or redundant lines in the same edit"
    )]
    GrowthOverCap { net: u32, allowed: u32 },
    #[error("the batch changes {changed} lines of this file, the cap is {cap}")]
    BatchChangedOverCap { changed: u32, cap: u32 },
    #[error("the batch grows this file by {net} lines, {allowed} allowed")]
    BatchGrowthOverCap { net: u32, allowed: u32 },
}

/// The edits accepted so far on one target file of a batch.
#[derive(Clone, Debug)]
pub struct TargetLedger {
    base: String,
    /// Byte offset where each line of the base starts.
    line_starts: Vec<usize>,
    protected: BTreeSet<usize>,
    context_cap: ContextCap,
    /// `max(B)` over the insights of the batch.
    batch_budget: LineBudget,
    accepted: Vec<RangeInclusive<usize>>,
    changed: u32,
    /// The sum of each accepted proposal's own positive growth.
    grown: u32,
}

/// One edit, resolved against the base.
struct Resolved {
    /// Lines of the base it rewrites; `None` for an append.
    span: Option<RangeInclusive<usize>>,
    changed: usize,
    delta: i64,
}

/// At most this many line pairs are compared for one edit; a larger rewrite fails fast instead
/// of spending quadratic time.
const MAX_DIFF_CELLS: usize = 4_000_000;

impl TargetLedger {
    /// `protected` are passages of known-good procedures; edits may add to them but not delete
    /// or rewrite their lines. A passage not in the base protects nothing.
    pub fn new(
        base: String,
        protected: &[String],
        context_cap: ContextCap,
        batch_budget: LineBudget,
    ) -> Self {
        let line_starts = std::iter::once(0)
            .chain(base.match_indices('\n').map(|(i, _)| i + 1))
            .filter(|&i| i < base.len())
            .collect();
        let mut ledger = Self {
            base,
            line_starts,
            protected: BTreeSet::new(),
            context_cap,
            batch_budget,
            accepted: Vec::new(),
            changed: 0,
            grown: 0,
        };
        let protected = protected
            .iter()
            .filter(|p| !p.is_empty())
            .flat_map(|p| {
                ledger
                    .base
                    .match_indices(p.as_str())
                    .map(|(start, p)| ledger.line_of(start)..=ledger.line_of(start + p.len() - 1))
                    .collect::<Vec<_>>()
            })
            .flatten()
            .collect();
        ledger.protected = protected;
        ledger
    }

    pub fn base_lines(&self) -> u32 {
        saturate(self.line_starts.len())
    }

    /// What is left of the batch's cap on this file: `(changed lines, growth)`.
    pub fn remaining(&self) -> (u32, u32) {
        let lines = self.line_starts.len();
        let batch_cap = self.batch_budget.0;
        (
            batch_cap.saturating_sub(self.changed),
            allowed_growth(batch_cap, lines, self.context_cap).saturating_sub(self.grown),
        )
    }

    /// The growth a budget of `b` allows on this file.
    pub fn allowed_growth(&self, b: LineBudget) -> u32 {
        allowed_growth(b.0, self.line_starts.len(), self.context_cap)
    }

    /// Check one proposal's edits against its own budget and what the batch already spent on
    /// this file; record them when they fit.
    pub fn fit(&mut self, budget: LineBudget, edits: &[Edit]) -> Result<FitOutcome, FitRejection> {
        if edits.is_empty() {
            return Err(FitRejection::NoEdits);
        }
        let cap = budget.0;
        let resolved = edits
            .iter()
            .enumerate()
            .map(|(i, edit)| self.resolve(i, edit, cap))
            .collect::<Result<Vec<_>, _>>()?;
        self.check_overlaps(&resolved)?;

        let changed = saturate(resolved.iter().map(|r| r.changed).sum::<usize>());
        let delta: i64 = resolved.iter().map(|r| r.delta).sum();
        let net = positive(delta);
        let lines = self.line_starts.len();
        if changed > cap {
            return Err(FitRejection::ChangedOverCap { changed, cap });
        }
        let allowed = allowed_growth(cap, lines, self.context_cap);
        if net > allowed {
            return Err(FitRejection::GrowthOverCap { net, allowed });
        }

        let batch_cap = self.batch_budget.0;
        let batch_changed = self.changed.saturating_add(changed);
        if batch_changed > batch_cap {
            return Err(FitRejection::BatchChangedOverCap {
                changed: batch_changed,
                cap: batch_cap,
            });
        }
        let batch_grown = self.grown.saturating_add(net);
        let batch_allowed = allowed_growth(batch_cap, lines, self.context_cap);
        if batch_grown > batch_allowed {
            return Err(FitRejection::BatchGrowthOverCap {
                net: batch_grown,
                allowed: batch_allowed,
            });
        }

        self.changed = batch_changed;
        self.grown = batch_grown;
        self.accepted
            .extend(resolved.into_iter().filter_map(|r| r.span));
        Ok(FitOutcome {
            changed_lines: changed,
            positive_net: net,
            net_lines: i32::try_from(delta.clamp(i64::from(i32::MIN), i64::from(i32::MAX)))
                .unwrap_or_default(),
            allowed_growth: allowed,
            base_lines: saturate(lines),
            context_cap: self.context_cap.0,
        })
    }

    fn line_of(&self, offset: usize) -> usize {
        self.line_starts.partition_point(|&s| s <= offset) - 1
    }

    fn line_end(&self, line: usize) -> usize {
        self.line_starts
            .get(line + 1)
            .copied()
            .unwrap_or(self.base.len())
    }

    fn resolve(&self, index: usize, edit: &Edit, cap: u32) -> Result<Resolved, FitRejection> {
        let (anchor, with) = match edit {
            Edit::Append { text } if text.trim().is_empty() => {
                return Err(FitRejection::NoOpEdit { edit: index });
            }
            Edit::Replace { anchor, with } if anchor == with => {
                return Err(FitRejection::NoOpEdit { edit: index });
            }
            Edit::Append { text } => {
                let added = text.split_inclusive('\n').count();
                return Ok(Resolved {
                    span: None,
                    changed: added,
                    delta: added as i64,
                });
            }
            Edit::Replace { anchor, with } => (anchor.as_str(), with.as_str()),
        };
        let start = locate(&self.base, anchor, index)?;
        let (span, old, new) = self.rewrite(start, anchor, with);
        let (first_line, last_line) = (*span.start(), *span.end());
        let old_lines: Vec<&str> = old.split_inclusive('\n').map(trim_newline).collect();
        let new_lines: Vec<&str> = new.split_inclusive('\n').map(trim_newline).collect();
        let kept = kept_old_lines(&old_lines, &new_lines, cap)
            .ok_or(FitRejection::EditTooLarge { edit: index })?;
        let touches_protected = (first_line..=last_line)
            .any(|line| self.protected.contains(&line) && !kept.contains(&(line - first_line)));
        if touches_protected {
            return Err(FitRejection::DeletesProtected { edit: index });
        }
        Ok(Resolved {
            span: Some(first_line..=last_line),
            changed: new_lines.len() - kept.len(),
            delta: new_lines.len() as i64 - old_lines.len() as i64,
        })
    }

    /// The lines of the base that replacing `anchor` at `start` by `with` rewrites, with their
    /// text before and after.
    fn rewrite(
        &self,
        start: usize,
        anchor: &str,
        with: &str,
    ) -> (RangeInclusive<usize>, String, String) {
        let end = start + anchor.len();
        let first_line = self.line_of(start);
        let mut last_line = self.line_of(end - 1);
        let region_start = self.line_starts[first_line];
        let mut old = self.base[region_start..self.line_end(last_line)].to_owned();
        let mut new = format!(
            "{}{with}{}",
            &self.base[region_start..start],
            &self.base[end..self.line_end(last_line)]
        );
        // A rewrite that drops the last newline joins the next line: count that line too.
        while !new.is_empty() && !new.ends_with('\n') && last_line + 1 < self.line_starts.len() {
            last_line += 1;
            let next = &self.base[self.line_starts[last_line]..self.line_end(last_line)];
            old.push_str(next);
            new.push_str(next);
        }
        (first_line..=last_line, old, new)
    }

    fn check_overlaps(&self, resolved: &[Resolved]) -> Result<(), FitRejection> {
        let spans: Vec<(usize, &RangeInclusive<usize>)> = resolved
            .iter()
            .enumerate()
            .filter_map(|(i, r)| r.span.as_ref().map(|s| (i, s)))
            .collect();
        for (k, &(first, a)) in spans.iter().enumerate() {
            if self.accepted.iter().any(|b| overlaps(a, b)) {
                return Err(FitRejection::OverlapsAccepted { edit: first });
            }
            overlap_after(&spans, k)?;
        }
        Ok(())
    }
}

/// A file with a proposal's edits applied.
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Applied {
    pub text: String,
    /// The replaces, by index, whose anchor is not exactly once in the file: what their `with`
    /// adds went at its end, unless the file had it already.
    pub stale: Vec<usize>,
}

/// `file` with `edits` applied as `fit` counted them: each anchor is found in `file` as given,
/// never in text another edit wrote, so the result does not depend on the edits' order. The
/// replaces go from the last in the file to the first, then appends and the [`added_lines`] of
/// stale anchors at the end, in edit order; a stale edit's lines the file has already are not
/// added again. An anchor is stale unless it occurs exactly once, as `fit` requires: in a file
/// that changed since the base, a second occurrence may be another edit's text. Edits on the
/// same lines are refused as `fit` refuses them.
pub fn apply(file: &str, edits: &[Edit]) -> Result<Applied, FitRejection> {
    struct Replace<'a> {
        edit: usize,
        bytes: std::ops::Range<usize>,
        lines: RangeInclusive<usize>,
        with: &'a str,
    }
    enum AtEnd<'a> {
        Append(&'a str),
        Stale(&'a str),
    }
    // Only its view of the file's lines is used; its copy of the file becomes the result.
    let view = TargetLedger::new(file.to_owned(), &[], ContextCap(None), LineBudget(0));
    let mut replaces = Vec::new();
    let mut at_end = Vec::new();
    let mut stale = Vec::new();
    for (edit, e) in edits.iter().enumerate() {
        match e {
            Edit::Append { text } => at_end.push(AtEnd::Append(text)),
            Edit::Replace { anchor, with } => match locate(&view.base, anchor, edit) {
                Ok(start) => replaces.push(Replace {
                    edit,
                    bytes: start..start + anchor.len(),
                    lines: view.rewrite(start, anchor, with).0,
                    with,
                }),
                Err(empty @ FitRejection::EmptyAnchor { .. }) => return Err(empty),
                Err(_) => {
                    stale.push(edit);
                    at_end.push(AtEnd::Stale(added_lines(anchor, with)));
                }
            },
        }
    }
    let spans: Vec<_> = replaces.iter().map(|r| (r.edit, &r.lines)).collect();
    (0..spans.len()).try_for_each(|k| overlap_after(&spans, k))?;
    replaces.sort_by_key(|r| std::cmp::Reverse(r.bytes.start));
    let mut text = view.base;
    for r in replaces {
        text.replace_range(r.bytes, r.with);
    }
    for added in at_end {
        let added = match added {
            AtEnd::Append(added) => added,
            AtEnd::Stale(added) if text.contains(added.trim()) => continue,
            AtEnd::Stale(added) => added,
        };
        if added.trim().is_empty() {
            continue;
        }
        if !text.is_empty() && !text.ends_with('\n') {
            text.push('\n');
        }
        text.push_str(added);
        if !added.ends_with('\n') {
            text.push('\n');
        }
    }
    Ok(Applied { text, stale })
}

/// What a stale replace adds: when `with` keeps `anchor` whole, the lines it adds before or after
/// it, since the anchor only says where they go; else all of `with`. A heading stays with the
/// lines added under it.
fn added_lines<'a>(anchor: &str, with: &'a str) -> &'a str {
    let anchor = anchor.trim_end_matches('\n');
    let last = anchor.lines().last().unwrap_or_default();
    if last.trim_start().starts_with('#') {
        return with;
    }
    let after = with
        .strip_prefix(anchor)
        .filter(|rest| rest.is_empty() || rest.starts_with('\n'));
    let before = with
        .trim_end_matches('\n')
        .strip_suffix(anchor)
        .filter(|rest| rest.ends_with('\n'));
    after
        .or(before)
        .map_or(with, |rest| rest.trim_matches('\n'))
}

/// Where `anchor` starts in `text`, when it occurs there exactly once.
fn locate(text: &str, anchor: &str, edit: usize) -> Result<usize, FitRejection> {
    let first = anchor
        .chars()
        .next()
        .ok_or(FitRejection::EmptyAnchor { edit })?;
    let start = text
        .find(anchor)
        .ok_or(FitRejection::StaleAnchor { edit })?;
    // Searching from the next char also catches overlapping occurrences.
    match text[start + first.len_utf8()..].contains(anchor) {
        true => Err(FitRejection::AmbiguousAnchor { edit }),
        false => Ok(start),
    }
}

/// Refuses the `k`th edit's lines when a later edit's overlap them.
fn overlap_after(spans: &[(usize, &RangeInclusive<usize>)], k: usize) -> Result<(), FitRejection> {
    let (first, a) = spans[k];
    match spans[k + 1..].iter().find(|(_, b)| overlaps(a, b)) {
        Some(&(second, _)) => Err(FitRejection::OverlappingEdits { first, second }),
        None => Ok(()),
    }
}

/// `L`: the lines of `text` as the ledger counts them; a last line without `\n` counts.
pub fn line_count(text: &str) -> usize {
    text.lines().count()
}

/// The growth `budget` allows on a file of `lines` lines: all of it with no ceiling, else a share
/// that shrinks as the file nears `E` and never overshoots it.
pub fn allowed_growth(budget: u32, lines: usize, cap: ContextCap) -> u32 {
    let Some(e) = cap.0 else {
        return budget;
    };
    let (lines, e) = (lines as u64, u64::from(e));
    match lines >= e {
        true => 0,
        // e > lines >= 0, so e > 0.
        false => {
            let room = e - lines;
            u32::try_from(room.min(u64::from(budget) * room / e)).unwrap_or(u32::MAX)
        }
    }
}

fn overlaps(a: &RangeInclusive<usize>, b: &RangeInclusive<usize>) -> bool {
    a.start() <= b.end() && b.start() <= a.end()
}

fn positive(delta: i64) -> u32 {
    u32::try_from(delta.max(0)).unwrap_or(u32::MAX)
}

pub(crate) fn saturate(n: usize) -> u32 {
    u32::try_from(n).unwrap_or(u32::MAX)
}

fn trim_newline(line: &str) -> &str {
    line.strip_suffix('\n').unwrap_or(line)
}

/// Indices of the old lines a longest common subsequence keeps in the new text; `None` when the
/// region is too large to compare. Lines common to both ends are kept outright, so a large anchor
/// with a small change costs only its changed middle. A middle with more than `cap` new lines
/// past its old ones is over any budget whatever the diff says, so it fails without one.
fn kept_old_lines(old: &[&str], new: &[&str], cap: u32) -> Option<BTreeSet<usize>> {
    let prefix = old.iter().zip(new).take_while(|(a, b)| a == b).count();
    let suffix = old[prefix..]
        .iter()
        .rev()
        .zip(new[prefix..].iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    let (old_mid, new_mid) = (
        &old[prefix..old.len() - suffix],
        &new[prefix..new.len() - suffix],
    );
    let mut kept: BTreeSet<usize> = (0..prefix).chain(old.len() - suffix..old.len()).collect();
    let over_budget = new_mid.len().saturating_sub(old_mid.len()) > cap as usize;
    let too_large = old_mid.len().saturating_mul(new_mid.len()) > MAX_DIFF_CELLS;
    if over_budget || too_large {
        return match over_budget {
            // Counted as all new: `fit` rejects it on the cap.
            true => Some(kept),
            false => None,
        };
    }
    kept.extend(lcs_kept(old_mid, new_mid).into_iter().map(|i| i + prefix));
    Some(kept)
}

fn lcs_kept(old: &[&str], new: &[&str]) -> BTreeSet<usize> {
    let (n, m) = (old.len(), new.len());
    let mut lcs = vec![vec![0usize; m + 1]; n + 1];
    for i in (0..n).rev() {
        for j in (0..m).rev() {
            lcs[i][j] = match old[i] == new[j] {
                true => lcs[i + 1][j + 1] + 1,
                false => lcs[i + 1][j].max(lcs[i][j + 1]),
            };
        }
    }
    let mut kept = BTreeSet::new();
    let (mut i, mut j) = (0, 0);
    while i < n && j < m {
        if old[i] == new[j] {
            kept.insert(i);
            i += 1;
            j += 1;
        } else if lcs[i + 1][j] >= lcs[i][j + 1] {
            i += 1;
        } else {
            j += 1;
        }
    }
    kept
}

#[cfg(test)]
mod tests {
    use super::*;

    const NONE: ContextCap = ContextCap(None);

    fn lines(n: usize) -> String {
        (0..n).map(|i| format!("line {i}\n")).collect()
    }

    fn replace(anchor: &str, with: &str) -> Edit {
        Edit::Replace {
            anchor: anchor.into(),
            with: with.into(),
        }
    }

    fn append(text: &str) -> Edit {
        Edit::Append { text: text.into() }
    }

    fn fit_one(
        base: &str,
        cap: ContextCap,
        b: u32,
        edits: &[Edit],
    ) -> Result<FitOutcome, FitRejection> {
        TargetLedger::new(base.into(), &[], cap, LineBudget(b)).fit(LineBudget(b), edits)
    }

    fn counts(r: Result<FitOutcome, FitRejection>) -> Result<(u32, i32), FitRejection> {
        r.map(|o| (o.changed_lines, o.net_lines))
    }

    #[test]
    fn allowed_growth_never_overshoots_the_ceiling() {
        let e = |x| ContextCap(Some(x));
        assert_eq!(allowed_growth(120, 0, e(100)), 100, "L = 0: min(E, B)");
        assert_eq!(allowed_growth(60, 0, e(100)), 60);
        assert_eq!(allowed_growth(120, 99, e(100)), 1, "L = E - 1");
        assert_eq!(allowed_growth(120, 100, e(100)), 0, "L = E");
        assert_eq!(allowed_growth(120, 101, e(100)), 0, "L = E + 1");
        // B * (E - L) / E = 60 would overshoot E by 10: clamped to E - L.
        assert_eq!(allowed_growth(120, 50, e(100)), 50);
        assert_eq!(allowed_growth(40, 50, e(100)), 20, "multiply first");
        assert_eq!(allowed_growth(120, 1000, NONE), 120, "no ceiling: B");
        assert_eq!(allowed_growth(u32::MAX, 0, e(u32::MAX)), u32::MAX);
    }

    #[test]
    fn apply_lands_every_edit_on_the_file_as_it_was() {
        let file = "Alpha one\nBeta two\n";
        let edits = [replace("Alpha one", "Alpha Beta"), replace("Beta", "Gamma")];
        assert!(fit_one(file, ContextCap(None), 120, &edits).is_ok());
        let applied = Applied {
            text: "Alpha Beta\nGamma two\n".into(),
            stale: vec![],
        };
        assert_eq!(apply(file, &edits), Ok(applied.clone()));
        let reversed = [edits[1].clone(), edits[0].clone()];
        assert_eq!(apply(file, &reversed), Ok(applied));
    }

    #[test]
    fn apply_takes_an_anchor_that_is_no_longer_unique_as_stale() {
        let landed = "Alpha Beta\nBeta two\n";
        assert_eq!(
            apply(landed, &[replace("Beta", "Gamma")]),
            Ok(Applied {
                text: "Alpha Beta\nBeta two\nGamma\n".into(),
                stale: vec![0],
            })
        );
    }

    #[test]
    fn apply_adds_appends_and_stale_anchors_at_the_end_in_edit_order() {
        let edits = [
            append("first"),
            replace("gone", "second\n"),
            replace("b", "B"),
            append(" \n"),
        ];
        assert_eq!(
            apply("a\nb", &edits),
            Ok(Applied {
                text: "a\nB\nfirst\nsecond\n".into(),
                stale: vec![1],
            })
        );
    }

    #[test]
    fn apply_adds_only_what_a_stale_edit_adds_and_not_twice() {
        let edits = [
            // The anchor only says where the new line goes.
            replace("- A.", "- A.\n- B."),
            // The file has what it adds already.
            replace("- C.", "- C.\n- Mine."),
        ];
        assert_eq!(
            apply("- Mine.\n", &edits),
            Ok(Applied {
                text: "- Mine.\n- B.\n".into(),
                stale: vec![0, 1],
            })
        );
    }

    #[test]
    fn apply_refuses_edits_on_the_same_lines_as_fit_does() {
        let file = "one two\nthree\n";
        for edits in [
            [replace("one", "1"), replace("two", "2")],
            // Dropping the newline joins the next line, so both rewrite line 2.
            [replace("one two\n", "x"), replace("three", "3")],
        ] {
            let refused = FitRejection::OverlappingEdits {
                first: 0,
                second: 1,
            };
            assert_eq!(
                fit_one(file, ContextCap(None), 120, &edits).map(|_| ()),
                Err(refused)
            );
            assert_eq!(apply(file, &edits).map(|_| ()), Err(refused));
        }
    }

    #[test]
    fn counts_inserted_and_replaced_lines_not_deletions() {
        let base = "a\nb\nc\n";
        let fit = |edits: &[Edit]| counts(fit_one(base, NONE, 120, edits));
        assert_eq!(fit(&[replace("b\n", "B\n")]), Ok((1, 0)));
        assert_eq!(fit(&[replace("b", "B")]), Ok((1, 0)), "mid-line");
        assert_eq!(
            fit(&[replace("b\n", "b\n\nnew\n")]),
            Ok((2, 2)),
            "blank counts"
        );
        assert_eq!(fit(&[replace("b\nc\n", "")]), Ok((0, -2)), "pure deletion");
        assert_eq!(fit(&[replace("b\n", "")]), Ok((0, -1)));
        assert_eq!(fit(&[replace("b\n", "B")]), Ok((1, -1)), "joins next line");
        assert_eq!(fit(&[append("d\ne\n")]), Ok((2, 2)));
        assert_eq!(
            counts(fit_one("", NONE, 120, &[append("x\ny")])),
            Ok((2, 2))
        );
        assert_eq!(
            fit(&[replace("a\n", "A\n"), replace("c\n", "")]),
            Ok((1, -1)),
            "net is over the whole proposal"
        );
        let out = fit_one(&lines(10), ContextCap(Some(150)), 30, &[append("x\n")]).unwrap();
        assert_eq!(
            out,
            FitOutcome {
                changed_lines: 1,
                positive_net: 1,
                net_lines: 1,
                allowed_growth: 28,
                base_lines: 10,
                context_cap: Some(150),
            }
        );
    }

    #[test]
    fn anchors_must_be_exact_unique_and_disjoint() {
        let base = "one\ntwo\ntwo\nthree\n";
        let fit = |edits: &[Edit]| fit_one(base, NONE, 120, edits);
        assert_eq!(fit(&[]), Err(FitRejection::NoEdits));
        // An empty new SKILL.md, or an edit that leaves the base as it is, proposes nothing.
        assert_eq!(
            fit_one("", NONE, 120, &[append(" \n")]),
            Err(FitRejection::NoOpEdit { edit: 0 })
        );
        assert_eq!(
            fit(&[replace("one\n", "1\n"), replace("three", "three")]),
            Err(FitRejection::NoOpEdit { edit: 1 })
        );
        assert_eq!(
            fit(&[replace("", "x")]),
            Err(FitRejection::EmptyAnchor { edit: 0 })
        );
        assert_eq!(
            fit(&[replace("one\n", "1\n"), replace("four\n", "4\n")]),
            Err(FitRejection::StaleAnchor { edit: 1 })
        );
        assert_eq!(
            fit(&[replace("two\n", "2\n")]),
            Err(FitRejection::AmbiguousAnchor { edit: 0 })
        );
        assert_eq!(
            fit_one("aaa\n", NONE, 120, &[replace("aa", "b")]),
            Err(FitRejection::AmbiguousAnchor { edit: 0 })
        );
        assert_eq!(
            fit(&[replace("one", "1"), replace("ne\ntwo\ntwo", "x")]),
            Err(FitRejection::OverlappingEdits {
                first: 0,
                second: 1
            })
        );
        assert_eq!(
            fit_one(
                "alpha beta\n",
                NONE,
                120,
                &[replace("alpha", "a"), replace("beta", "b")]
            ),
            Err(FitRejection::OverlappingEdits {
                first: 0,
                second: 1
            }),
            "same line"
        );
    }

    #[test]
    fn a_ceilinged_file_grows_only_toward_its_ceiling() {
        let e = ContextCap(Some(100));
        // L = 50, B = 120: 50 lines of room, not 60.
        let base = lines(50);
        assert_eq!(
            fit_one(&base, e, 120, &[append(&lines(50))]).map(|o| o.positive_net),
            Ok(50)
        );
        assert_eq!(
            fit_one(&base, e, 120, &[append(&lines(51))]),
            Err(FitRejection::GrowthOverCap {
                net: 51,
                allowed: 50
            })
        );
        // At the ceiling only a net-zero or shrinking edit fits, held by B alone.
        let full = lines(100);
        assert_eq!(
            fit_one(&full, e, 120, &[append("x\n")]),
            Err(FitRejection::GrowthOverCap { net: 1, allowed: 0 })
        );
        let rewrite: String = (0..5).map(|i| format!("new {i}\n")).collect();
        assert_eq!(
            counts(fit_one(
                &full,
                e,
                120,
                &[replace(&lines(5), ""), append(&rewrite)]
            )),
            Ok((5, 0)),
            "-5 and +5 in one proposal cancel"
        );
        assert_eq!(
            counts(fit_one(&full, e, 120, &[replace("line 7\n", "")])),
            Ok((0, -1)),
            "trimming"
        );
        // A file no agent loads grows by B whatever its length.
        assert_eq!(
            fit_one(&lines(1000), NONE, 120, &[append(&lines(120))]).map(|o| o.positive_net),
            Ok(120)
        );
        assert_eq!(
            fit_one(&lines(1000), NONE, 120, &[append(&lines(121))]),
            Err(FitRejection::ChangedOverCap {
                changed: 121,
                cap: 120
            })
        );
    }

    #[test]
    fn no_deletion_credit_across_proposals() {
        let e = ContextCap(Some(100));
        let mut ledger = TargetLedger::new(lines(100), &[], e, LineBudget(30));
        assert_eq!(
            ledger
                .fit(LineBudget(30), &[replace(&lines(5), "")])
                .map(|o| o.net_lines),
            Ok(-5)
        );
        // Another proposal is another pull request: the first one's deletion does not pay for it.
        assert_eq!(
            ledger.fit(LineBudget(30), &[append("x\n")]),
            Err(FitRejection::GrowthOverCap { net: 1, allowed: 0 })
        );
        assert_eq!(ledger.remaining(), (30, 0));
    }

    #[test]
    fn the_batch_shares_max_b_per_target() {
        let mut ledger = TargetLedger::new(lines(20), &[], NONE, LineBudget(15));
        assert!(ledger.fit(LineBudget(10), &[append(&lines(8))]).is_ok());
        assert_eq!(
            ledger.fit(LineBudget(10), &[append(&lines(8))]),
            Err(FitRejection::BatchChangedOverCap {
                changed: 16,
                cap: 15
            })
        );
        // A rejected proposal spends nothing.
        assert!(ledger.fit(LineBudget(10), &[append(&lines(7))]).is_ok());
        assert_eq!(ledger.remaining(), (0, 0));
        // Edits of the batch are anchored to the frozen base and may not touch the same lines.
        let mut ledger = TargetLedger::new(lines(20), &[], NONE, LineBudget(15));
        assert!(
            ledger
                .fit(LineBudget(10), &[replace("line 3\n", "x\n")])
                .is_ok()
        );
        assert_eq!(
            ledger.fit(LineBudget(10), &[replace("line 3\n", "y\n")]),
            Err(FitRejection::OverlapsAccepted { edit: 0 })
        );
    }

    #[test]
    fn the_batch_growth_also_answers_to_the_ceiling() {
        // L = 100, E = 150: the batch cap 59 may grow it by min(50, 59 * 50 / 150) = 19.
        let mut ledger = TargetLedger::new(lines(100), &[], ContextCap(Some(150)), LineBudget(59));
        assert!(ledger.fit(LineBudget(59), &[append(&lines(15))]).is_ok());
        assert_eq!(
            ledger.fit(LineBudget(59), &[append(&lines(5))]),
            Err(FitRejection::BatchGrowthOverCap {
                net: 20,
                allowed: 19
            })
        );
        assert_eq!(ledger.remaining(), (44, 4));
    }

    #[test]
    fn a_large_rewrite_with_a_small_change_is_cheap_and_a_huge_one_fails_fast() {
        let base = lines(5000);
        let with = base.replace("line 2500\n", "changed\n");
        assert_eq!(
            counts(fit_one(&base, NONE, 120, &[replace(&base, &with)])),
            Ok((1, 0))
        );
        let rewritten: String = (0..5000).map(|i| format!("new {i}\n")).collect();
        assert_eq!(
            fit_one(&base, NONE, 120, &[replace(&base, &rewritten)]),
            Err(FitRejection::EditTooLarge { edit: 0 })
        );
        // Far more new lines than any budget: rejected on the cap, without a diff.
        let grown: String = (0..50_000).map(|i| format!("new {i}\n")).collect();
        assert!(matches!(
            fit_one(&lines(3000), NONE, 120, &[replace(&lines(3000), &grown)]),
            Err(FitRejection::ChangedOverCap { .. })
        ));
    }

    #[test]
    fn protected_procedures_survive() {
        let base = "intro\n## Release\nstep 1\nstep 2\noutro\n";
        let protected = ["## Release\nstep 1\nstep 2\n".to_owned()];
        let try_edit = |edit: Edit| {
            TargetLedger::new(base.into(), &protected, NONE, LineBudget(120))
                .fit(LineBudget(120), &[edit])
        };
        assert_eq!(
            try_edit(replace("step 2\n", "")),
            Err(FitRejection::DeletesProtected { edit: 0 })
        );
        assert_eq!(
            try_edit(replace("step 1", "step one")),
            Err(FitRejection::DeletesProtected { edit: 0 })
        );
        assert_eq!(
            counts(try_edit(replace("step 1\n", "step 1\nstep 1.5\n"))),
            Ok((1, 1))
        );
        assert!(try_edit(replace("intro\n", "")).is_ok());
        // A passage that is no longer in the base protects nothing.
        let mut ledger =
            TargetLedger::new(base.into(), &["gone".to_owned()], NONE, LineBudget(120));
        assert!(
            ledger
                .fit(LineBudget(120), &[replace("step 2\n", "")])
                .is_ok()
        );
    }
}
