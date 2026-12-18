//! Whether a proposal's edits fit its line budget. All edits of a batch are anchored against the
//! target text frozen at batch start; one `TargetLedger` per target file accounts for them:
//!
//! ```text
//! L              = lines of the frozen base
//! allowed_growth = if L <= S { B } else { B * S / L }   // integer division, multiply first
//! changed_lines  = inserted + replaced lines            // blank lines count; deletions are 0
//! positive_net   = max(0, final_lines - L)
//! accept iff changed_lines <= B AND positive_net <= allowed_growth
//! ```

use std::collections::BTreeSet;
use std::ops::RangeInclusive;

use serde::{Deserialize, Serialize};

use crate::weight::{LineBudget, Weight, WeightConfig};

/// What the target file is; picks the cap on the budget.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum TargetKind {
    /// At most `min(B, rule_max_lines)`.
    Rule,
    /// At most `min(B, setup_max_lines)`.
    Setup,
    SkillEdit,
    /// The `SKILL.md` of a new skill: a compact router of at most `B` lines.
    NewSkillEntry,
    /// One `references/*.md` file of a new skill: at most `B` lines of its own.
    NewSkillReference,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(rename_all = "snake_case")]
pub enum Edit {
    /// Replace `anchor`, which occurs exactly once in the frozen base, by `with`.
    Replace { anchor: String, with: String },
    /// Add `text` at the end of the file; a new file is an empty base plus an append.
    Append { text: String },
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct FitOutcome {
    pub changed_lines: u32,
    pub positive_net: u32,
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
    #[error("a new skill needs a higher weight")]
    BelowNewSkillWeight,
    #[error("{changed} changed lines, the cap is {cap}")]
    ChangedOverCap { changed: u32, cap: u32 },
    #[error("the file grows by {net} lines, {allowed} allowed")]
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
    /// `max(B)` over the insights of the batch.
    batch_budget: LineBudget,
    accepted: Vec<RangeInclusive<usize>>,
    changed: u32,
    net: i64,
}

/// One edit, resolved against the base.
struct Resolved {
    /// Lines of the base it rewrites; `None` for an append.
    span: Option<RangeInclusive<usize>>,
    changed: usize,
    delta: i64,
}

impl TargetLedger {
    /// `protected` are passages of known-good procedures; edits may add to them but not delete
    /// or rewrite their lines. A passage not in the base protects nothing.
    pub fn new(base: String, protected: &[String], batch_budget: LineBudget) -> Self {
        let line_starts = std::iter::once(0)
            .chain(base.match_indices('\n').map(|(i, _)| i + 1))
            .filter(|&i| i < base.len())
            .collect();
        let mut ledger = Self {
            base,
            line_starts,
            protected: BTreeSet::new(),
            batch_budget,
            accepted: Vec::new(),
            changed: 0,
            net: 0,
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

    /// Check one proposal's edits against its own budget and what the batch already spent on
    /// this file; record them when they fit.
    pub fn fit(
        &mut self,
        kind: TargetKind,
        weight: Weight,
        edits: &[Edit],
        config: &WeightConfig,
    ) -> Result<FitOutcome, FitRejection> {
        if edits.is_empty() {
            return Err(FitRejection::NoEdits);
        }
        if let TargetKind::NewSkillEntry | TargetKind::NewSkillReference = kind
            && weight.value() < config.new_skill_w_min
        {
            return Err(FitRejection::BelowNewSkillWeight);
        }
        let resolved = edits
            .iter()
            .enumerate()
            .map(|(i, edit)| self.resolve(i, edit))
            .collect::<Result<Vec<_>, _>>()?;
        self.check_overlaps(&resolved)?;

        let b = config.budget(weight).0;
        let cap = match kind {
            TargetKind::Rule => b.min(config.rule_max_lines),
            TargetKind::Setup => b.min(config.setup_max_lines),
            TargetKind::SkillEdit | TargetKind::NewSkillEntry | TargetKind::NewSkillReference => b,
        };
        let changed = saturate(resolved.iter().map(|r| r.changed).sum::<usize>());
        let delta: i64 = resolved.iter().map(|r| r.delta).sum();
        let net = positive(delta);
        let lines = self.line_starts.len();
        if changed > cap {
            return Err(FitRejection::ChangedOverCap { changed, cap });
        }
        let allowed = allowed_growth(cap, lines, config.target_soft_cap);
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
        let batch_net = positive(self.net + delta);
        let batch_allowed = allowed_growth(batch_cap, lines, config.target_soft_cap);
        if batch_net > batch_allowed {
            return Err(FitRejection::BatchGrowthOverCap {
                net: batch_net,
                allowed: batch_allowed,
            });
        }

        self.changed = batch_changed;
        self.net += delta;
        self.accepted
            .extend(resolved.into_iter().filter_map(|r| r.span));
        Ok(FitOutcome {
            changed_lines: changed,
            positive_net: net,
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

    fn resolve(&self, index: usize, edit: &Edit) -> Result<Resolved, FitRejection> {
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
        let kept = kept_old_lines(&old_lines, &new_lines);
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
    let view = TargetLedger::new(file.to_owned(), &[], LineBudget(0));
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

fn allowed_growth(budget: u32, lines: usize, soft_cap: u32) -> u32 {
    let lines = lines as u64;
    match lines <= u64::from(soft_cap) {
        true => budget,
        // lines > soft_cap >= 0, so lines > 0.
        false => saturate((u64::from(budget) * u64::from(soft_cap) / lines) as usize),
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

/// Indices of the old lines a longest common subsequence keeps in the new text.
fn kept_old_lines(old: &[&str], new: &[&str]) -> BTreeSet<usize> {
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

    fn w(v: f64) -> Weight {
        Weight::new(v).unwrap()
    }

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

    /// The weight whose budget is `b` under the default config.
    fn weight_for(b: u32) -> Weight {
        let config = WeightConfig::default();
        (0..=1000)
            .map(|i| w(f64::from(i) / 1000.0))
            .find(|&x| config.budget(x).0 == b)
            .unwrap()
    }

    fn fit_one(
        base: &str,
        kind: TargetKind,
        weight: Weight,
        edits: &[Edit],
    ) -> Result<FitOutcome, FitRejection> {
        let config = WeightConfig::default();
        TargetLedger::new(base.into(), &[], config.budget(weight)).fit(kind, weight, edits, &config)
    }

    #[test]
    fn apply_lands_every_edit_on_the_file_as_it_was() {
        let file = "Alpha one\nBeta two\n";
        let edits = [replace("Alpha one", "Alpha Beta"), replace("Beta", "Gamma")];
        assert!(fit_one(file, TargetKind::Rule, w(1.0), &edits).is_ok());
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
                fit_one(file, TargetKind::SkillEdit, w(1.0), &edits).map(|_| ()),
                Err(refused)
            );
            assert_eq!(apply(file, &edits).map(|_| ()), Err(refused));
        }
    }

    #[test]
    fn counts_inserted_and_replaced_lines_not_deletions() {
        let base = "a\nb\nc\n";
        let k = TargetKind::SkillEdit;
        let x = w(1.0);
        let out = |changed_lines, positive_net| {
            Ok(FitOutcome {
                changed_lines,
                positive_net,
            })
        };
        assert_eq!(fit_one(base, k, x, &[replace("b\n", "B\n")]), out(1, 0));
        assert_eq!(
            fit_one(base, k, x, &[replace("b", "B")]),
            out(1, 0),
            "mid-line"
        );
        assert_eq!(
            fit_one(base, k, x, &[replace("b\n", "b\n\nnew\n")]),
            out(2, 2),
            "blank counts"
        );
        assert_eq!(
            fit_one(base, k, x, &[replace("b\nc\n", "")]),
            out(0, 0),
            "pure deletion"
        );
        assert_eq!(fit_one(base, k, x, &[replace("b\n", "")]), out(0, 0));
        assert_eq!(
            fit_one(base, k, x, &[replace("b\n", "B")]),
            out(1, 0),
            "joins next line"
        );
        assert_eq!(fit_one(base, k, x, &[append("d\ne\n")]), out(2, 2));
        assert_eq!(
            fit_one("", TargetKind::NewSkillEntry, x, &[append("x\ny")]),
            out(2, 2)
        );
        assert_eq!(
            fit_one(base, k, x, &[replace("a\n", "A\n"), replace("c\n", "")]),
            out(1, 0),
            "net is over the whole proposal"
        );
    }

    #[test]
    fn anchors_must_be_exact_unique_and_disjoint() {
        let base = "one\ntwo\ntwo\nthree\n";
        let k = TargetKind::SkillEdit;
        let x = w(1.0);
        assert_eq!(fit_one(base, k, x, &[]), Err(FitRejection::NoEdits));
        // An empty new SKILL.md, or an edit that leaves the base as it is, proposes nothing.
        assert_eq!(
            fit_one("", TargetKind::NewSkillEntry, x, &[append(" \n")]),
            Err(FitRejection::NoOpEdit { edit: 0 })
        );
        assert_eq!(
            fit_one(
                base,
                k,
                x,
                &[replace("one\n", "1\n"), replace("three", "three")]
            ),
            Err(FitRejection::NoOpEdit { edit: 1 })
        );
        assert_eq!(
            fit_one(base, k, x, &[replace("", "x")]),
            Err(FitRejection::EmptyAnchor { edit: 0 })
        );
        assert_eq!(
            fit_one(
                base,
                k,
                x,
                &[replace("one\n", "1\n"), replace("four\n", "4\n")]
            ),
            Err(FitRejection::StaleAnchor { edit: 1 })
        );
        assert_eq!(
            fit_one(base, k, x, &[replace("two\n", "2\n")]),
            Err(FitRejection::AmbiguousAnchor { edit: 0 })
        );
        assert_eq!(
            fit_one("aaa\n", k, x, &[replace("aa", "b")]),
            Err(FitRejection::AmbiguousAnchor { edit: 0 })
        );
        assert_eq!(
            fit_one(
                base,
                k,
                x,
                &[replace("one", "1"), replace("ne\ntwo\ntwo", "x")]
            ),
            Err(FitRejection::OverlappingEdits {
                first: 0,
                second: 1
            })
        );
        assert_eq!(
            fit_one(
                "alpha beta\n",
                k,
                x,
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
    fn growth_cap_uses_integer_division_multiply_first() {
        let config = WeightConfig::default();
        let x = weight_for(59);
        // L = 200 > S = 150: allowed = 59 * 150 / 200 = 44 (not 59 * (150 / 200) = 0).
        let base = lines(200);
        let grow = |n: usize| [append(&lines(n))];
        assert_eq!(
            fit_one(&base, TargetKind::SkillEdit, x, &grow(44)).map(|o| o.positive_net),
            Ok(44)
        );
        assert_eq!(
            fit_one(&base, TargetKind::SkillEdit, x, &grow(45)),
            Err(FitRejection::GrowthOverCap {
                net: 45,
                allowed: 44
            })
        );
        // L <= S: the whole budget.
        assert_eq!(
            fit_one(&lines(150), TargetKind::SkillEdit, x, &grow(59)).map(|o| o.positive_net),
            Ok(59)
        );
        assert_eq!(
            fit_one(&lines(150), TargetKind::SkillEdit, x, &grow(60)),
            Err(FitRejection::ChangedOverCap {
                changed: 60,
                cap: 59
            })
        );
        // Replacing without growth is held only by B.
        let rewrite: String = (0..59).map(|i| format!("new {i}\n")).collect();
        let anchor: String = lines(59);
        assert!(
            TargetLedger::new(base, &[], LineBudget(59))
                .fit(
                    TargetKind::SkillEdit,
                    x,
                    &[replace(&anchor, &rewrite)],
                    &config
                )
                .is_ok()
        );
    }

    #[test]
    fn per_kind_caps() {
        let x = weight_for(59);
        let k = |kind, n| fit_one("", kind, x, &[append(&lines(n))]);
        assert!(k(TargetKind::Rule, 10).is_ok());
        assert_eq!(
            k(TargetKind::Rule, 11),
            Err(FitRejection::ChangedOverCap {
                changed: 11,
                cap: 10
            })
        );
        assert!(k(TargetKind::Setup, 15).is_ok());
        assert_eq!(
            k(TargetKind::Setup, 16),
            Err(FitRejection::ChangedOverCap {
                changed: 16,
                cap: 15
            })
        );
        assert!(k(TargetKind::NewSkillEntry, 59).is_ok());
        assert!(k(TargetKind::NewSkillReference, 59).is_ok());
        assert!(k(TargetKind::NewSkillReference, 60).is_err());
        // A small budget caps a rule below 10.
        let small = weight_for(5);
        assert_eq!(
            fit_one("", TargetKind::Rule, small, &[append(&lines(6))]),
            Err(FitRejection::ChangedOverCap { changed: 6, cap: 5 })
        );
    }

    #[test]
    fn new_skill_needs_weight() {
        let edit = [append("# skill\n")];
        assert_eq!(
            fit_one("", TargetKind::NewSkillEntry, w(0.44), &edit),
            Err(FitRejection::BelowNewSkillWeight)
        );
        assert_eq!(
            fit_one("", TargetKind::NewSkillReference, w(0.44), &edit),
            Err(FitRejection::BelowNewSkillWeight)
        );
        assert!(fit_one("", TargetKind::NewSkillEntry, w(0.45), &edit).is_ok());
        assert!(fit_one("", TargetKind::SkillEdit, w(0.44), &edit).is_ok());
    }

    #[test]
    fn the_batch_shares_max_b_per_target() {
        let config = WeightConfig::default();
        let x = weight_for(10);
        let mut ledger = TargetLedger::new(lines(20), &[], LineBudget(15));
        assert!(
            ledger
                .fit(TargetKind::SkillEdit, x, &[append(&lines(8))], &config)
                .is_ok()
        );
        assert_eq!(
            ledger.fit(TargetKind::SkillEdit, x, &[append(&lines(8))], &config),
            Err(FitRejection::BatchChangedOverCap {
                changed: 16,
                cap: 15
            })
        );
        // A rejected proposal spends nothing.
        assert!(
            ledger
                .fit(TargetKind::SkillEdit, x, &[append(&lines(7))], &config)
                .is_ok()
        );
        // Edits of the batch are anchored to the frozen base and may not touch the same lines.
        let mut ledger = TargetLedger::new(lines(20), &[], LineBudget(15));
        assert!(
            ledger
                .fit(
                    TargetKind::SkillEdit,
                    x,
                    &[replace("line 3\n", "x\n")],
                    &config
                )
                .is_ok()
        );
        assert_eq!(
            ledger.fit(
                TargetKind::SkillEdit,
                x,
                &[replace("line 3\n", "y\n")],
                &config
            ),
            Err(FitRejection::OverlapsAccepted { edit: 0 })
        );
        // Deletions earlier in the batch offset growth later.
        let mut ledger = TargetLedger::new(lines(20), &[], LineBudget(15));
        assert!(
            ledger
                .fit(TargetKind::SkillEdit, x, &[replace(&lines(5), "")], &config)
                .is_ok()
        );
        assert_eq!(
            ledger.fit(TargetKind::SkillEdit, x, &[append(&lines(10))], &config),
            Ok(FitOutcome {
                changed_lines: 10,
                positive_net: 10
            })
        );
    }

    #[test]
    fn the_batch_growth_also_scales_for_long_files() {
        let config = WeightConfig::default();
        let x = weight_for(59);
        // L = 300: each proposal and the batch may grow it by 59 * 150 / 300 = 29.
        let mut ledger = TargetLedger::new(lines(300), &[], LineBudget(59));
        assert!(
            ledger
                .fit(TargetKind::SkillEdit, x, &[append(&lines(20))], &config)
                .is_ok()
        );
        assert_eq!(
            ledger.fit(TargetKind::SkillEdit, x, &[append(&lines(20))], &config),
            Err(FitRejection::BatchGrowthOverCap {
                net: 40,
                allowed: 29
            })
        );
    }

    #[test]
    fn protected_procedures_survive() {
        let config = WeightConfig::default();
        let x = w(1.0);
        let base = "intro\n## Release\nstep 1\nstep 2\noutro\n";
        let protected = ["## Release\nstep 1\nstep 2\n".to_owned()];
        let try_edit = |edit: Edit| {
            TargetLedger::new(base.into(), &protected, LineBudget(120)).fit(
                TargetKind::SkillEdit,
                x,
                &[edit],
                &config,
            )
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
            try_edit(replace("step 1\n", "step 1\nstep 1.5\n")),
            Ok(FitOutcome {
                changed_lines: 1,
                positive_net: 1
            })
        );
        assert!(try_edit(replace("intro\n", "")).is_ok());
        // A passage that is no longer in the base protects nothing.
        let mut ledger = TargetLedger::new(base.into(), &["gone".to_owned()], LineBudget(120));
        assert!(
            ledger
                .fit(
                    TargetKind::SkillEdit,
                    x,
                    &[replace("step 2\n", "")],
                    &config
                )
                .is_ok()
        );
    }
}
