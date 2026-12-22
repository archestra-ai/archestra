//! Whether a proposal's edits fit its token budget. All edits of a batch are anchored against the
//! target text frozen at batch start; one `TargetLedger` per target file accounts for them:
//!
//! ```text
//! tokens(s)      = ceil(chars(s) / 4)                  // every scalar counts; only "" is 0
//! T              = tokens of the frozen base
//! allowed_growth = G(T)                                // `weight`: how the file is loaded
//! changed_tokens = ceil(inserted scalars / 4)          // over the proposal; deletions are 0
//! net_tokens     = tokens(base with all edits applied) - T
//! accept iff changed_tokens <= B AND max(0, net_tokens) <= allowed_growth
//! ```
//!
//! A file no agent loads (a script, a config) has neither limit: only its anchors are checked.
//!
//! Tokens, not lines: a line is free to be as long as a paragraph, a token is not. A proposal's
//! deletions pay for its own growth only (those of its other files as `freed`): separate
//! proposals become separate pull requests, so
//! the batch sums each proposal's positive growth, never a signed net. The batch keeps raw
//! scalars and rounds the sum once, so small proposals cannot each round to nothing.

use std::collections::BTreeSet;
use std::fmt;
use std::num::NonZeroU32;
use std::ops::RangeInclusive;

use serde::{Deserialize, Serialize};

use crate::weight::{GrowthPressure, TokenBudget};

/// The estimate's divisor: about four characters a token for English prose and code.
const CHARS_PER_TOKEN: usize = 4;

/// What a proposal's edits of one file answer to.
#[derive(Clone, Copy, Debug, PartialEq)]
pub enum Limits {
    /// Nothing but their anchors: a file no agent loads into its context (a script, a CI
    /// workflow, a settings file).
    Free,
    Bounded {
        /// `B` of the proposal.
        budget: TokenBudget,
        /// `max(B)` over the insights of the batch, for all its proposals together.
        batch: TokenBudget,
        pressure: GrowthPressure,
        /// The load the proposal takes out of other files, less what it adds in them.
        freed: f64,
    },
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

/// What one proposal does to one file, against its budget, in estimated tokens.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct FitOutcome {
    pub changed_tokens: u32,
    pub net_tokens: i32,
    /// `None` for a file no agent loads: it has no limit.
    pub allowed_growth_tokens: Option<u32>,
    /// The file's size before the edits; none when its text was not read, so is not known.
    pub base_tokens: Option<u32>,
}

/// What a batch spent on one file, in raw scalars: rounded only when compared.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Spent {
    /// Scalars the accepted proposals inserted.
    pub changed_chars: u32,
    /// The sum of each accepted proposal's own positive growth.
    pub grown_chars: u32,
}

/// What a proposal may still spend on a file, two separate limits; `None` is no limit.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct Remaining {
    /// `min(B, batch B - batch changed)`: tokens it may insert or rewrite.
    pub budget_tokens: Option<u32>,
    /// `min(allowed_growth(B), allowed_growth(batch B) - batch growth)`: tokens it may grow
    /// the file by, net.
    pub growth_tokens: Option<u32>,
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
    #[error("{changed} changed tokens, the cap is {cap}")]
    ChangedOverCap { changed: u32, cap: u32 },
    #[error(
        "the file grows by {net} tokens, {allowed} allowed, with what the skill's description and references cost: tighten the lines this change is about, propose less, or take dead or repeated guidance out (removals)"
    )]
    GrowthOverCap { net: u32, allowed: u32 },
    #[error("the batch changes {changed} tokens of this file, the cap is {cap}")]
    BatchChangedOverCap { changed: u32, cap: u32 },
    #[error("the batch grows this file by {net} tokens, {allowed} allowed")]
    BatchGrowthOverCap { net: u32, allowed: u32 },
    #[error(
        "the anchor of edit {edit} is no longer in the file, and adding its text at the end would grow the file by {net} tokens, {allowed} allowed"
    )]
    StaleOverCap { edit: usize, net: u32, allowed: u32 },
}

/// How far a proposal's edits may grow a file, as its fit allowed: what rendering them on the
/// file as it is now holds a stale edit's text added at the end to.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct GrowthLimit {
    pub allowed_growth_tokens: u32,
}

/// The edits accepted so far on one target file of a batch.
#[derive(Clone, Debug)]
pub struct TargetLedger {
    base: String,
    base_chars: usize,
    /// Byte offset where each line of the base starts.
    line_starts: Vec<usize>,
    protected: BTreeSet<usize>,
    accepted: Vec<RangeInclusive<usize>>,
    spent: Spent,
}

/// One edit, resolved against the base.
struct Resolved {
    /// Lines of the base it rewrites; `None` for an append.
    span: Option<RangeInclusive<usize>>,
    /// Scalars a replace inserts; an append's are counted on the applied text.
    inserted: usize,
}

/// At most this many cell pairs (characters, or lines for a protected passage) are compared for
/// one edit; a larger rewrite fails fast instead of spending quadratic time.
const MAX_DIFF_CELLS: usize = 4_000_000;

impl TargetLedger {
    /// `protected` are passages of known-good procedures; edits may add to them but not delete
    /// or rewrite their lines. A passage not in the base protects nothing.
    pub fn new(base: String, protected: &[String]) -> Self {
        let line_starts = std::iter::once(0)
            .chain(base.match_indices('\n').map(|(i, _)| i + 1))
            .filter(|&i| i < base.len())
            .collect();
        let mut ledger = Self {
            base_chars: base.chars().count(),
            base,
            line_starts,
            protected: BTreeSet::new(),
            accepted: Vec::new(),
            spent: Spent::default(),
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

    /// What the accepted proposals spent on this file so far.
    pub fn spent(&self) -> Spent {
        self.spent
    }

    /// What a proposal may still spend on this file.
    #[cfg(test)]
    fn remaining(&self, limits: Limits) -> Remaining {
        remaining(limits, self.base_chars, self.spent)
    }

    /// Record edits the batch already accepted. They are anchored and counted again, but not
    /// held to a limit again: another scope may have accepted them, on limits of its own.
    pub fn replay(&mut self, edits: &[Edit]) -> Result<(), FitRejection> {
        self.fit(Limits::Free, edits).map(|_| ())
    }

    /// Check one proposal's edits against its limits and what the batch already spent on this
    /// file; record them when they fit.
    pub fn fit(&mut self, limits: Limits, edits: &[Edit]) -> Result<FitOutcome, FitRejection> {
        if edits.is_empty() {
            return Err(FitRejection::NoEdits);
        }
        let cap_chars = match limits {
            Limits::Free => usize::MAX,
            Limits::Bounded { budget, .. } => (budget.0 as usize).saturating_mul(CHARS_PER_TOKEN),
        };
        let resolved = edits
            .iter()
            .enumerate()
            .map(|(i, edit)| self.resolve(i, edit, cap_chars))
            .collect::<Result<Vec<_>, _>>()?;
        self.check_overlaps(&resolved)?;

        // One rendering, the one the pull request gets: what appends add is what they add to
        // it, separator newlines included.
        let applied_chars = apply(&self.base, edits)?.text.chars().count();
        let appended = match edits.iter().any(|e| matches!(e, Edit::Append { .. })) {
            true => {
                let replaces: Vec<Edit> = edits
                    .iter()
                    .filter(|e| matches!(e, Edit::Replace { .. }))
                    .cloned()
                    .collect();
                let replaced_chars = apply(&self.base, &replaces)?.text.chars().count();
                applied_chars.saturating_sub(replaced_chars)
            }
            false => 0,
        };
        let inserted = resolved
            .iter()
            .map(|r| r.inserted)
            .sum::<usize>()
            .saturating_add(appended);
        let changed = tokens(inserted);
        let base_tokens = tokens(self.base_chars);
        let net = i64::from(tokens(applied_chars)) - i64::from(base_tokens);
        let spent = Spent {
            changed_chars: self.spent.changed_chars.saturating_add(saturate(inserted)),
            grown_chars: self
                .spent
                .grown_chars
                .saturating_add(saturate(applied_chars.saturating_sub(self.base_chars))),
        };
        let allowed = match limits {
            Limits::Free => None,
            Limits::Bounded {
                budget,
                batch,
                pressure,
                freed,
            } => {
                let cap = budget.0;
                if changed > cap {
                    return Err(FitRejection::ChangedOverCap { changed, cap });
                }
                let growth = positive(net);
                let allowed = pressure.allowed_growth(budget, base_tokens, freed);
                if growth > allowed {
                    return Err(FitRejection::GrowthOverCap {
                        net: growth,
                        allowed,
                    });
                }
                let batch_changed = tokens(spent.changed_chars as usize);
                if batch_changed > batch.0 {
                    return Err(FitRejection::BatchChangedOverCap {
                        changed: batch_changed,
                        cap: batch.0,
                    });
                }
                let batch_grown = growth_tokens(self.base_chars, spent.grown_chars as usize);
                let batch_allowed = pressure.allowed_growth(batch, base_tokens, freed);
                if batch_grown > batch_allowed {
                    return Err(FitRejection::BatchGrowthOverCap {
                        net: batch_grown,
                        allowed: batch_allowed,
                    });
                }
                Some(allowed)
            }
        };

        self.spent = spent;
        self.accepted
            .extend(resolved.into_iter().filter_map(|r| r.span));
        Ok(FitOutcome {
            changed_tokens: changed,
            net_tokens: i32::try_from(net.clamp(i64::from(i32::MIN), i64::from(i32::MAX)))
                .unwrap_or_default(),
            allowed_growth_tokens: allowed,
            base_tokens: Some(base_tokens),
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

    fn resolve(
        &self,
        index: usize,
        edit: &Edit,
        cap_chars: usize,
    ) -> Result<Resolved, FitRejection> {
        let (anchor, with) = match edit {
            Edit::Append { text } if text.trim().is_empty() => {
                return Err(FitRejection::NoOpEdit { edit: index });
            }
            Edit::Replace { anchor, with } if anchor == with => {
                return Err(FitRejection::NoOpEdit { edit: index });
            }
            Edit::Append { .. } => {
                return Ok(Resolved {
                    span: None,
                    inserted: 0,
                });
            }
            Edit::Replace { anchor, with } => (anchor.as_str(), with.as_str()),
        };
        let start = locate(&self.base, anchor, index)?;
        let (span, old, new) = self.rewrite(start, anchor, with);
        let too_large = FitRejection::EditTooLarge { edit: index };
        if span.clone().any(|line| self.protected.contains(&line)) {
            let first_line = *span.start();
            let old_lines: Vec<&str> = old.split_inclusive('\n').map(trim_newline).collect();
            let new_lines: Vec<&str> = new.split_inclusive('\n').map(trim_newline).collect();
            let kept = kept_old_lines(&old_lines, &new_lines).ok_or(too_large)?;
            if span
                .clone()
                .any(|line| self.protected.contains(&line) && !kept.contains(&(line - first_line)))
            {
                return Err(FitRejection::DeletesProtected { edit: index });
            }
        }
        Ok(Resolved {
            span: Some(span),
            inserted: inserted_chars(&old, &new, cap_chars).ok_or(too_large)?,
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
    render(file, edits).map(|(applied, _)| applied)
}

/// [`apply`] on the file as it is now, which may have changed since the base the edits fit:
/// when a stale edit's text went at the end, or a stale edit took out nothing, the file may grow
/// by no more than `limit` allows. Growth the fit never counted must not take the file past it.
pub fn apply_within(
    file: &str,
    edits: &[Edit],
    limit: GrowthLimit,
) -> Result<Applied, FitRejection> {
    let (applied, uncounted) = render(file, edits)?;
    let Some(edit) = uncounted else {
        return Ok(applied);
    };
    let before = estimate_tokens(file);
    let net = estimate_tokens(&applied.text).saturating_sub(before);
    let allowed = limit.allowed_growth_tokens;
    match net > allowed {
        true => Err(FitRejection::StaleOverCap { edit, net, allowed }),
        false => Ok(applied),
    }
}

/// [`apply`], and the first stale edit that left the file larger than the fit counted, if any:
/// its text went at the end, or the text it was to take out is still there.
fn render(file: &str, edits: &[Edit]) -> Result<(Applied, Option<usize>), FitRejection> {
    struct Replace<'a> {
        edit: usize,
        bytes: std::ops::Range<usize>,
        lines: RangeInclusive<usize>,
        with: &'a str,
    }
    enum AtEnd<'a> {
        Append(&'a str),
        Stale(usize, &'a str),
    }
    // Only its view of the file's lines is used; its copy of the file becomes the result.
    let view = TargetLedger::new(file.to_owned(), &[]);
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
                    at_end.push(AtEnd::Stale(edit, added_lines(anchor, with)));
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
    let mut uncounted = None;
    for added in at_end {
        let added = match added {
            AtEnd::Append(added) => added,
            AtEnd::Stale(_, added) if !added.trim().is_empty() && text.contains(added.trim()) => {
                continue;
            }
            AtEnd::Stale(edit, added) => {
                uncounted = uncounted.or(Some(edit));
                added
            }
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
    Ok((Applied { text, stale }, uncounted))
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

/// Lines `start..=end` of a file, counted from 1 as `git blame -L <start>,<end>` takes them.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct LineRange {
    pub start: NonZeroU32,
    pub end: NonZeroU32,
}

impl fmt::Display for LineRange {
    fn fmt(&self, f: &mut fmt::Formatter<'_>) -> fmt::Result {
        write!(f, "{},{}", self.start, self.end)
    }
}

/// The lines of `base` that `edits` rewrite or delete, merged and in order: what a later commit
/// could have touched under them. The lines a replace keeps, its anchor's own lines around the
/// anchor included, are not changed, nor is anything of an append, which adds after every line;
/// a replace that only inserts lines changes none. A rewrite that drops its last newline changes
/// the line it joins. Each anchor is found in `base` exactly once, as the fit did: the edits are
/// the ones fit against it.
pub fn changed_line_ranges(base: &str, edits: &[Edit]) -> Result<Vec<LineRange>, FitRejection> {
    let view = TargetLedger::new(base.to_owned(), &[]);
    let mut changed = BTreeSet::new();
    for (index, edit) in edits.iter().enumerate() {
        let (anchor, with) = match edit {
            Edit::Replace { anchor, with } => (anchor.as_str(), with.as_str()),
            Edit::Append { .. } => continue,
        };
        let start = locate(&view.base, anchor, index)?;
        let (span, old, new) = view.rewrite(start, anchor, with);
        let old_lines: Vec<&str> = old.split_inclusive('\n').map(trim_newline).collect();
        let new_lines: Vec<&str> = new.split_inclusive('\n').map(trim_newline).collect();
        // Too large to compare is unreachable for an edit fit accepted; were it reached, the
        // whole span counts, which can only ask about more lines, never fewer.
        let kept = kept_old_lines(&old_lines, &new_lines).unwrap_or_default();
        let first = *span.start();
        changed.extend(span.filter(|line| !kept.contains(&(line - first))));
    }
    let mut ranges: Vec<LineRange> = Vec::new();
    for line in changed {
        // The ledger counts lines from 0; git, from 1.
        let at = NonZeroU32::MIN.saturating_add(saturate(line));
        match ranges.last_mut() {
            Some(last) if last.end.get().checked_add(1) == Some(at.get()) => last.end = at,
            _ => ranges.push(LineRange { start: at, end: at }),
        }
    }
    Ok(ranges)
}

/// The estimated tokens of `s`: every Unicode scalar counts, whitespace and newlines included,
/// so only the empty string is free.
pub fn estimate_tokens(s: &str) -> u32 {
    tokens(s.chars().count())
}

pub(crate) fn tokens(chars: usize) -> u32 {
    saturate(chars.div_ceil(CHARS_PER_TOKEN))
}

/// The tokens `grown` scalars add to a base of `base` scalars: rounded on the sum, so growth
/// that rounds to nothing alone still counts once it adds up.
fn growth_tokens(base: usize, grown: usize) -> u32 {
    tokens(base.saturating_add(grown)).saturating_sub(tokens(base))
}

/// What a proposal may still spend on a file of `base_chars` scalars, after the batch spent
/// `spent` there. Each limit stands on its own.
pub fn remaining(limits: Limits, base_chars: usize, spent: Spent) -> Remaining {
    let Limits::Bounded {
        budget,
        batch,
        pressure,
        freed,
    } = limits
    else {
        return Remaining {
            budget_tokens: None,
            growth_tokens: None,
        };
    };
    let base = tokens(base_chars);
    let batch_changed = tokens(spent.changed_chars as usize);
    let batch_grown = growth_tokens(base_chars, spent.grown_chars as usize);
    let own = pressure.allowed_growth(budget, base, freed);
    let shared = pressure.allowed_growth(batch, base, freed);
    Remaining {
        budget_tokens: Some(budget.0.min(batch.0.saturating_sub(batch_changed))),
        growth_tokens: Some(own.min(shared.saturating_sub(batch_grown))),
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

/// Scalars `new` inserts over `old`: those outside a longest common subsequence, after the
/// common prefix and suffix. `None` when the middles are too large to compare. A middle with
/// more than `cap_chars` new scalars past its old ones is over any budget whatever the diff
/// says, so it counts as all new without one.
fn inserted_chars(old: &str, new: &str, cap_chars: usize) -> Option<usize> {
    let old: Vec<char> = old.chars().collect();
    let new: Vec<char> = new.chars().collect();
    let (_, old_mid, new_mid) = trim_common(&old, &new);
    if new_mid.len().saturating_sub(old_mid.len()) > cap_chars {
        return Some(new_mid.len());
    }
    if old_mid.len().saturating_mul(new_mid.len()) > MAX_DIFF_CELLS {
        return None;
    }
    Some(new_mid.len() - lcs_len(old_mid, new_mid))
}

/// The length of the common prefix of `old` and `new`, and their parts between it and their
/// common suffix.
fn trim_common<'a, T: PartialEq>(old: &'a [T], new: &'a [T]) -> (usize, &'a [T], &'a [T]) {
    let prefix = old.iter().zip(new).take_while(|(a, b)| a == b).count();
    let suffix = old[prefix..]
        .iter()
        .rev()
        .zip(new[prefix..].iter().rev())
        .take_while(|(a, b)| a == b)
        .count();
    (
        prefix,
        &old[prefix..old.len() - suffix],
        &new[prefix..new.len() - suffix],
    )
}

/// The length of a longest common subsequence, in two rows of memory.
fn lcs_len(old: &[char], new: &[char]) -> usize {
    let mut prev = vec![0usize; new.len() + 1];
    let mut row = vec![0usize; new.len() + 1];
    for a in old {
        for (j, b) in new.iter().enumerate() {
            row[j + 1] = match a == b {
                true => prev[j] + 1,
                false => prev[j + 1].max(row[j]),
            };
        }
        std::mem::swap(&mut prev, &mut row);
    }
    prev[new.len()]
}

/// Indices of the old lines a longest common subsequence keeps in the new text; `None` when the
/// region is too large to compare. Lines common to both ends are kept outright.
fn kept_old_lines(old: &[&str], new: &[&str]) -> Option<BTreeSet<usize>> {
    let (prefix, old_mid, new_mid) = trim_common(old, new);
    if old_mid.len().saturating_mul(new_mid.len()) > MAX_DIFF_CELLS {
        return None;
    }
    let suffix_start = prefix + old_mid.len();
    let mut kept: BTreeSet<usize> = (0..prefix).chain(suffix_start..old.len()).collect();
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

    /// No pressure: an allowance as large as the budget, whatever the file's size.
    fn flat() -> GrowthPressure {
        GrowthPressure::of(1.0, 0.0)
    }

    /// A file so large that nothing may be added to it.
    fn full() -> GrowthPressure {
        GrowthPressure::of(0.0, 0.0)
    }

    fn half() -> GrowthPressure {
        GrowthPressure::of(0.5, 0.0)
    }

    fn bounded(budget: u32, batch: u32, pressure: GrowthPressure) -> Limits {
        Limits::Bounded {
            budget: TokenBudget(budget),
            batch: TokenBudget(batch),
            pressure,
            freed: 0.0,
        }
    }

    fn lines(n: usize) -> String {
        (0..n).map(|i| format!("line {i}\n")).collect()
    }

    /// One line of `chars` scalars, its newline included, all `c` but a leading `tag`.
    fn line(tag: usize, c: char, chars: usize) -> String {
        let tag = tag.to_string();
        format!("{tag}{}\n", c.to_string().repeat(chars - tag.len() - 1))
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
        pressure: GrowthPressure,
        b: u32,
        edits: &[Edit],
    ) -> Result<FitOutcome, FitRejection> {
        TargetLedger::new(base.into(), &[]).fit(bounded(b, b, pressure), edits)
    }

    fn counts(r: Result<FitOutcome, FitRejection>) -> Result<(u32, i32), FitRejection> {
        r.map(|o| (o.changed_tokens, o.net_tokens))
    }

    /// `(start, end)` pairs, 1-based, for the assertions.
    fn changed(base: &str, edits: &[Edit]) -> Vec<(u32, u32)> {
        changed_line_ranges(base, edits)
            .unwrap()
            .iter()
            .map(|r| (r.start.get(), r.end.get()))
            .collect()
    }

    #[test]
    fn changed_lines_are_the_rewritten_and_deleted_ones_counted_from_one() {
        let base = lines(6);
        // A rewrite inside the first line: line 1, never line 0.
        assert_eq!(changed(&base, &[replace("line 0", "line zero")]), [(1, 1)]);
        assert_eq!(
            changed_line_ranges(&base, &[replace("line 0", "line zero")]).unwrap()[0].to_string(),
            "1,1"
        );
        // A deletion of two lines.
        assert_eq!(changed(&base, &[replace("line 2\nline 3\n", "")]), [(3, 4)]);
        // The lines a replacement keeps, before and after its change, are not changed.
        assert_eq!(
            changed(
                &base,
                &[replace(
                    "line 1\nline 2\nline 3\n",
                    "line 1\nline two\nline 3\n"
                )]
            ),
            [(3, 3)]
        );
        // Inserting lines rewrites none; appending changes nothing of the base.
        assert_eq!(
            changed(&base, &[replace("line 4\n", "line 4\nnew line\n")]),
            Vec::<(u32, u32)>::new()
        );
        assert_eq!(
            changed(&base, &[append("more\n")]),
            Vec::<(u32, u32)>::new()
        );
    }

    #[test]
    fn a_dropped_newline_changes_the_line_it_joins() {
        let base = lines(4);
        assert_eq!(changed(&base, &[replace("line 1\n", "line 1 ")]), [(2, 3)]);
        // The last line of a file without a final newline.
        assert_eq!(changed("a\nb", &[replace("b", "c")]), [(2, 2)]);
    }

    #[test]
    fn a_mixed_draft_gives_the_ranges_of_its_replaces_merged_in_order() {
        let base = lines(8);
        let edits = [
            append("tail\n"),
            replace("line 6", "line six"),
            replace("line 2\n", "line two\n"),
            replace("line 3\n", ""),
            replace("line 0\n", "line 0\nbetween\n"),
        ];
        assert!(fit_one(&base, flat(), 120, &edits).is_ok());
        assert_eq!(changed(&base, &edits), [(3, 4), (7, 7)]);
        // Another file of the same draft is its own base: an edit not in it is not this file's.
        assert_eq!(
            changed_line_ranges("other\n", &[replace("line 6", "x")]),
            Err(FitRejection::StaleAnchor { edit: 0 })
        );
    }

    #[test]
    fn every_scalar_counts_and_more_text_never_costs_less() {
        assert_eq!(estimate_tokens(""), 0);
        for blank in [" ", "\n", "\r\n", "\t\t\t\t"] {
            assert_eq!(estimate_tokens(blank), 1, "{blank:?}");
        }
        assert_eq!(estimate_tokens("abcd"), 1);
        assert_eq!(estimate_tokens("abcde"), 2);
        // Scalars, not bytes.
        assert_eq!(estimate_tokens("żółw"), 1);
        let text = "Run `pnpm test` from platform/, not the root.\r\n\n  ";
        let costs: Vec<u32> = (0..=text.chars().count())
            .map(|n| estimate_tokens(&text.chars().take(n).collect::<String>()))
            .collect();
        assert!(costs.windows(2).all(|w| w[0] <= w[1]), "{costs:?}");
    }

    #[test]
    fn a_file_no_agent_loads_answers_to_its_anchors_alone() {
        let text = line(0, 'a', 400_000);
        let mut ledger = TargetLedger::new("a\n".into(), &[]);
        assert_eq!(
            ledger.remaining(Limits::Free),
            Remaining {
                budget_tokens: None,
                growth_tokens: None
            }
        );
        let fit = ledger.fit(Limits::Free, &[append(&text)]).unwrap();
        assert_eq!(fit.changed_tokens, 100_000);
        assert_eq!(fit.allowed_growth_tokens, None);
        assert_eq!(
            ledger.fit(Limits::Free, &[replace("gone", "x")]),
            Err(FitRejection::StaleAnchor { edit: 0 })
        );
    }

    #[test]
    fn a_replayed_edit_is_counted_but_not_judged_again() {
        let mut ledger = TargetLedger::new("a\n".into(), &[]);
        ledger
            .replay(&[replace("a", "b"), append(&line(1, 'c', 40))])
            .unwrap();
        // It holds the lines and the batch's room it took, though this limit refuses it.
        assert_eq!(
            ledger.fit(bounded(5, 5, full()), &[replace("a", "z")]),
            Err(FitRejection::OverlapsAccepted { edit: 0 })
        );
        assert_eq!(
            ledger.remaining(bounded(15, 15, flat())).budget_tokens,
            Some(4)
        );
    }

    #[test]
    fn apply_lands_every_edit_on_the_file_as_it_was() {
        let file = "Alpha one\nBeta two\n";
        let edits = [replace("Alpha one", "Alpha Beta"), replace("Beta", "Gamma")];
        assert!(fit_one(file, flat(), 120, &edits).is_ok());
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
    fn a_stale_edit_added_at_the_end_answers_to_the_growth_its_fit_allowed() {
        // The fit counted a one-word rewrite; on the live file its anchor is gone, so the whole
        // new line would go at the end.
        let base = "- Run the tests.\n";
        let edits = [replace(
            "- Run the tests.",
            "- Run the tests from platform/ with pnpm, never from the repository root.",
        )];
        let fit = fit_one(base, flat(), 40, &edits).unwrap();
        let live = "- Run all the tests.\n";
        let limit = |allowed_growth_tokens| GrowthLimit {
            allowed_growth_tokens,
        };
        let added = apply(live, &edits).unwrap();
        assert_eq!(added.stale, vec![0]);
        let net = estimate_tokens(&added.text) - estimate_tokens(live);
        assert_eq!(
            apply_within(live, &edits, limit(fit.allowed_growth_tokens.unwrap())),
            Ok(added.clone())
        );
        assert_eq!(
            apply_within(live, &edits, limit(net - 1)),
            Err(FitRejection::StaleOverCap {
                edit: 0,
                net,
                allowed: net - 1
            })
        );
        // Edits that all land, or a stale one the file has already, are not held to it.
        assert!(apply_within(base, &edits, limit(0)).is_ok());
        assert!(apply_within(&added.text, &edits, limit(0)).is_ok());
    }

    #[test]
    fn an_append_whose_compensating_deletion_went_stale_answers_to_the_growth_allowed() {
        let edits = [
            replace("- Run the old checks by hand.\n", ""),
            append("- Run the checks with pnpm.\n"),
        ];
        let live = "- Run the old checks yourself.\n";
        let none = GrowthLimit {
            allowed_growth_tokens: 0,
        };
        assert!(matches!(
            apply_within(live, &edits, none),
            Err(FitRejection::StaleOverCap { edit: 0, .. })
        ));
        // The deletion lands: the file does not grow.
        assert!(apply_within("- Run the old checks by hand.\n", &edits, none).is_ok());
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
            assert_eq!(fit_one(file, flat(), 120, &edits).map(|_| ()), Err(refused));
            assert_eq!(apply(file, &edits).map(|_| ()), Err(refused));
        }
    }

    #[test]
    fn counts_inserted_scalars_not_deletions() {
        // 6 scalars: 2 tokens.
        let base = "a\nb\nc\n";
        let fit = |edits: &[Edit]| counts(fit_one(base, flat(), 120, edits));
        assert_eq!(fit(&[replace("b\n", "B\n")]), Ok((1, 0)));
        assert_eq!(fit(&[replace("b", "B")]), Ok((1, 0)), "mid-line");
        assert_eq!(fit(&[replace("b\nc\n", "")]), Ok((0, -1)), "pure deletion");
        assert_eq!(
            counts(fit_one("abcde\n", flat(), 120, &[replace("abcde", "ace")])),
            Ok((0, -1)),
            "interior deletion"
        );
        assert_eq!(fit(&[append("d\ne\n")]), Ok((1, 1)));
        assert_eq!(
            fit(&[replace("a\n", "A\n"), replace("c\n", "")]),
            Ok((1, -1)),
            "net is over the whole proposal"
        );
        let out = fit_one(&lines(10), half(), 300, &[append("x\n")]).unwrap();
        assert_eq!(
            out,
            FitOutcome {
                changed_tokens: 1,
                net_tokens: 0,
                allowed_growth_tokens: Some(150),
                base_tokens: Some(18),
            }
        );
    }

    #[test]
    fn appends_pay_for_the_text_the_file_gets() {
        // The separator before an unterminated last line and the newline after the text count.
        assert_eq!(
            counts(fit_one("a\nb", flat(), 120, &[append("xyz")])),
            Ok((2, 1))
        );
        assert_eq!(
            counts(fit_one("", flat(), 120, &[append("x\ny")])),
            Ok((1, 1))
        );
        // "a\n" + "bb\n" + "cc\n": 6 appended scalars.
        assert_eq!(
            counts(fit_one("a\n", flat(), 120, &[append("bb"), append("cc\n")])),
            Ok((2, 1))
        );
        // CRLF scalars count; a replace and an append of 1 + 3 scalars round once, to 1.
        assert_eq!(
            counts(fit_one(
                "a\r\nb\r\n",
                flat(),
                120,
                &[replace("b", "B"), append("c\r\n")]
            )),
            Ok((1, 1))
        );
    }

    #[test]
    fn punctuation_costs_what_it_inserts() {
        let base = "Use the tool.\n";
        assert_eq!(
            counts(fit_one(base, flat(), 120, &[replace("tool.", "tool!")])),
            Ok((1, 0))
        );
        assert_eq!(
            counts(fit_one(base, flat(), 120, &[replace("tool.", "tool;.")])),
            Ok((1, 0))
        );
    }

    #[test]
    fn a_paragraph_stuffed_into_one_line_pays_its_tokens() {
        let base: String = (0..4).map(|i| line(i, 'a', 100)).collect();
        let first = line(0, 'a', 100);
        let first = first.trim_end_matches('\n');
        let paragraph: String = "Keep it short. ".repeat(25).chars().take(370).collect();
        assert_eq!(paragraph.chars().count(), 370);
        assert_eq!(estimate_tokens(&paragraph), 93);
        let stuffed = [replace(first, &format!("{first}{paragraph}"))];
        assert_eq!(
            fit_one(&base, full(), 120, &stuffed),
            Err(FitRejection::GrowthOverCap {
                net: 93,
                allowed: 0
            })
        );
        // With room to grow it fits within B.
        assert_eq!(counts(fit_one(&base, flat(), 120, &stuffed)), Ok((93, 93)));
    }

    #[test]
    fn anchors_must_be_exact_unique_and_disjoint() {
        let base = "one\ntwo\ntwo\nthree\n";
        let fit = |edits: &[Edit]| fit_one(base, flat(), 120, edits);
        assert_eq!(fit(&[]), Err(FitRejection::NoEdits));
        // An empty new SKILL.md, or an edit that leaves the base as it is, proposes nothing.
        assert_eq!(
            fit_one("", flat(), 120, &[append(" \n")]),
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
            fit_one("aaa\n", flat(), 120, &[replace("aa", "b")]),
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
                flat(),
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
    fn a_full_file_is_still_rewritten_and_trimmed() {
        let base: String = (0..4).map(|i| line(i, 'a', 100)).collect();
        let fit = |edits: &[Edit]| fit_one(&base, full(), 120, edits);
        assert_eq!(
            fit(&[append("x\n")]),
            Err(FitRejection::GrowthOverCap { net: 1, allowed: 0 })
        );
        assert_eq!(
            counts(fit(&[
                replace(&line(0, 'a', 100), ""),
                append(&line(9, 'b', 100))
            ])),
            Ok((25, 0)),
            "-25 and +25 in one proposal cancel"
        );
        assert_eq!(
            counts(fit(&[replace(&line(1, 'a', 100), "")])),
            Ok((0, -25)),
            "trimming"
        );
        // A rewrite answers to the whole budget, growth to its share of it.
        assert_eq!(
            fit_one(&base, half(), 20, &[append(&line(1, 'b', 44))]),
            Err(FitRejection::GrowthOverCap {
                net: 11,
                allowed: 10
            })
        );
        assert_eq!(
            fit_one(&base, flat(), 20, &[append(&line(1, 'b', 81))]),
            Err(FitRejection::ChangedOverCap {
                changed: 21,
                cap: 20
            })
        );
    }

    #[test]
    fn no_deletion_credit_across_proposals() {
        let base: String = (0..4).map(|i| line(i, 'a', 100)).collect();
        let limits = bounded(30, 30, full());
        let mut ledger = TargetLedger::new(base, &[]);
        assert_eq!(
            counts(ledger.fit(limits, &[replace(&line(0, 'a', 100), "")])),
            Ok((0, -25))
        );
        // Another proposal is another pull request: the first one's deletion does not pay for it.
        assert_eq!(
            ledger.fit(limits, &[append("x\n")]),
            Err(FitRejection::GrowthOverCap { net: 1, allowed: 0 })
        );
        assert_eq!(
            ledger.remaining(limits),
            Remaining {
                budget_tokens: Some(30),
                growth_tokens: Some(0)
            }
        );
    }

    #[test]
    fn the_batch_shares_max_b_per_target() {
        let limits = bounded(10, 15, flat());
        let mut ledger = TargetLedger::new(line(0, 'a', 80), &[]);
        assert!(ledger.fit(limits, &[append(&line(1, 'b', 32))]).is_ok());
        assert_eq!(
            ledger.fit(limits, &[append(&line(2, 'c', 32))]),
            Err(FitRejection::BatchChangedOverCap {
                changed: 16,
                cap: 15
            })
        );
        // A rejected proposal spends nothing.
        assert!(ledger.fit(limits, &[append(&line(3, 'd', 28))]).is_ok());
        assert_eq!(
            ledger.remaining(limits),
            Remaining {
                budget_tokens: Some(0),
                growth_tokens: Some(0)
            }
        );
        // Edits of the batch are anchored to the frozen base and may not touch the same lines.
        let mut ledger = TargetLedger::new(lines(20), &[]);
        assert!(ledger.fit(limits, &[replace("line 3\n", "x\n")]).is_ok());
        assert_eq!(
            ledger.fit(limits, &[replace("line 3\n", "y\n")]),
            Err(FitRejection::OverlapsAccepted { edit: 0 })
        );
    }

    #[test]
    fn the_batch_growth_is_pressed_too() {
        // Half of the batch's 60 may be growth: 30.
        let limits = bounded(60, 60, half());
        let mut ledger = TargetLedger::new(line(0, 'a', 200), &[]);
        assert!(ledger.fit(limits, &[append(&line(1, 'b', 100))]).is_ok());
        assert_eq!(
            ledger.fit(limits, &[append(&line(2, 'c', 24))]),
            Err(FitRejection::BatchGrowthOverCap {
                net: 31,
                allowed: 30
            })
        );
        assert_eq!(
            ledger.remaining(limits),
            Remaining {
                budget_tokens: Some(35),
                growth_tokens: Some(5)
            }
        );
    }

    #[test]
    fn growth_that_rounds_to_nothing_still_adds_up_in_the_batch() {
        // 401 scalars are 101 tokens; the batch may grow them by 1.
        let limits = bounded(1_000, 1_000, GrowthPressure::of(0.001, 0.0));
        let mut ledger = TargetLedger::new(line(0, 'a', 401), &[]);
        for tag in 1..=3 {
            // 2 more scalars round to no token on their own, against the frozen base.
            assert_eq!(
                counts(ledger.fit(limits, &[append(&format!("{tag}\n"))])),
                Ok((1, 0)),
                "{tag}"
            );
        }
        // 401 + 8 scalars: 103 tokens, 2 over the base.
        assert_eq!(
            ledger.fit(limits, &[append("4\n")]),
            Err(FitRejection::BatchGrowthOverCap { net: 2, allowed: 1 })
        );
    }

    #[test]
    fn what_is_left_to_change_and_to_grow_are_separate() {
        let base = format!("{}{}", line(0, 'a', 100), line(1, 'a', 100));
        let limits = bounded(40, 50, half());
        let mut ledger = TargetLedger::new(base, &[]);
        assert_eq!(
            ledger.remaining(limits),
            Remaining {
                budget_tokens: Some(40),
                growth_tokens: Some(20)
            }
        );
        // Rewriting 80 scalars in place spends 20 tokens of change and none of growth.
        let old = line(0, 'a', 100);
        let new = format!("0{}{}\n", "b".repeat(80), "a".repeat(18));
        assert_eq!(
            counts(ledger.fit(limits, &[replace(&old, &new)])),
            Ok((20, 0))
        );
        assert_eq!(
            ledger.remaining(limits),
            Remaining {
                budget_tokens: Some(30),
                growth_tokens: Some(20)
            }
        );
    }

    #[test]
    fn a_large_rewrite_with_a_small_change_is_cheap_and_a_huge_one_fails_fast() {
        let base = lines(5000);
        let with = base.replace("line 2500\n", "XYZ\n");
        assert_eq!(
            fit_one(&base, flat(), 120, &[replace(&base, &with)]).map(|o| o.changed_tokens),
            Ok(1)
        );
        let rewritten: String = (0..5000).map(|i| format!("new {i}\n")).collect();
        assert_eq!(
            fit_one(&base, flat(), 120, &[replace(&base, &rewritten)]),
            Err(FitRejection::EditTooLarge { edit: 0 })
        );
        // Far more new text than any budget: rejected on the cap, without a diff.
        let grown: String = (0..50_000).map(|i| format!("new {i}\n")).collect();
        assert!(matches!(
            fit_one(&lines(3000), flat(), 120, &[replace(&lines(3000), &grown)]),
            Err(FitRejection::ChangedOverCap { .. })
        ));
    }

    #[test]
    fn protected_procedures_survive() {
        let base = "intro\n## Release\nstep 1\nstep 2\noutro\n";
        let protected = ["## Release\nstep 1\nstep 2\n".to_owned()];
        let try_edit = |edit: Edit| {
            TargetLedger::new(base.into(), &protected).fit(bounded(120, 120, flat()), &[edit])
        };
        assert_eq!(
            try_edit(replace("step 2\n", "")),
            Err(FitRejection::DeletesProtected { edit: 0 })
        );
        assert_eq!(
            try_edit(replace("step 1", "step one")),
            Err(FitRejection::DeletesProtected { edit: 0 })
        );
        // 9 inserted scalars; 37 + 9 scalars is 12 tokens, 2 over the base.
        assert_eq!(
            counts(try_edit(replace("step 1\n", "step 1\nstep 1.5\n"))),
            Ok((3, 2))
        );
        assert!(try_edit(replace("intro\n", "")).is_ok());
        // A passage that is no longer in the base protects nothing.
        let mut ledger = TargetLedger::new(base.into(), &["gone".to_owned()]);
        assert!(
            ledger
                .fit(bounded(120, 120, flat()), &[replace("step 2\n", "")])
                .is_ok()
        );
    }
}
