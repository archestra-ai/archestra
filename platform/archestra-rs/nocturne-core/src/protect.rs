//! Protected blocks: spans of a context-capped file (a rule file or a skill) a person marked to
//! keep verbatim. Only a person adds or removes them; a proposal edits around them.
//!
//! Grammar, over the lines of the text as the fit counts them (a line ends after its `\n`; a
//! last line may have none; a `\r` before the `\n` is not part of what a line says):
//!
//! ```text
//! <!-- nocturne:protected:start -->     a start marker: the whole line, surrounding whitespace aside
//! ...                                   the block's lines, kept verbatim
//! <!-- nocturne:protected:end -->       an end marker
//! ```
//!
//! - The block is its markers' lines and every line between them.
//! - A line inside a fenced code block is never a marker: a fence opens on a line indented by at
//!   most three spaces with three or more backticks or tildes (a backtick fence's info string
//!   holds no backtick), and closes on the same character, at least as many, and nothing after;
//!   a fence left open runs to the end of the file. A marker in an example stays an example.
//! - Any other line outside a fence that starts with `<!-- nocturne:protected` is reserved:
//!   it makes the markers malformed, as do a start inside a block, an end outside one, and a
//!   start never ended. Malformed markers on a capped file fail closed: nothing may change it
//!   until a person fixes them.
//!
//! A change keeps every block: it touches none of a block's lines, and the file it leaves has
//! the same blocks, in the same order, with the same text: none added, moved, merged or opened
//! up by an unbalanced fence. Lines may be added anywhere outside the blocks.

use std::ops::RangeInclusive;

use serde::{Deserialize, Serialize};

use crate::fit::{
    Applied, ContextCap, Edit, FitRejection, GrowthLimit, TargetLedger, allowed_growth, apply,
    apply_within, estimate_tokens, line_starts, tokens,
};
use crate::hash::fields_hash;
use crate::sink::{ContentHash, Fence};
use crate::weight::TokenBudget;

pub const START_MARKER: &str = "<!-- nocturne:protected:start -->";
pub const END_MARKER: &str = "<!-- nocturne:protected:end -->";
const RESERVED_PREFIX: &str = "<!-- nocturne:protected";

/// The version of the rules above: what admission enforced, so a proposal admitted under other
/// rules is admitted again rather than applied under rules it never met.
#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Hash, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(transparent)]
pub struct ProtectionPolicy(pub u32);

pub const PROTECTION_POLICY: ProtectionPolicy = ProtectionPolicy(1);

/// Why a file's markers do not parse; `line` counts from 1, as a person reads the file.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "malformed", rename_all = "snake_case")]
pub enum MarkerError {
    #[error("line {line}: a protected block starts and never ends")]
    UnclosedStart { line: u32 },
    #[error("line {line}: a protected block ends that never started")]
    StrayEnd { line: u32 },
    #[error("line {line}: a protected block starts inside another")]
    NestedStart { line: u32 },
    #[error(
        "line {line}: only the exact start and end markers may use the protected marker syntax"
    )]
    Reserved { line: u32 },
}

/// The protected blocks of one text, by its lines counted from 0, in order and disjoint, each
/// from its start marker's line to its end marker's.
#[derive(Clone, Debug, Default, PartialEq, Eq)]
pub struct ProtectedBlocks(Vec<RangeInclusive<usize>>);

enum Marker {
    Start,
    End,
}

impl ProtectedBlocks {
    pub fn parse(text: &str) -> Result<Self, MarkerError> {
        let mut blocks = Vec::new();
        let mut open: Option<usize> = None;
        let mut fence: Option<Fence> = None;
        for (index, line) in lines(text).into_iter().enumerate() {
            let at = || u32::try_from(index + 1).unwrap_or(u32::MAX);
            let indented = strip_indent(line);
            match fence {
                Some(f) => {
                    if indented.is_some_and(|l| f.closed_by(l)) {
                        fence = None;
                    }
                    continue;
                }
                None => {
                    fence = indented.and_then(Fence::opened_by);
                    if fence.is_some() {
                        continue;
                    }
                }
            }
            let marker = match line.trim() {
                START_MARKER => Marker::Start,
                END_MARKER => Marker::End,
                other if other.starts_with(RESERVED_PREFIX) => {
                    return Err(MarkerError::Reserved { line: at() });
                }
                _ => continue,
            };
            open = match (marker, open) {
                (Marker::Start, None) => Some(index),
                (Marker::Start, Some(_)) => return Err(MarkerError::NestedStart { line: at() }),
                (Marker::End, Some(start)) => {
                    blocks.push(start..=index);
                    None
                }
                (Marker::End, None) => return Err(MarkerError::StrayEnd { line: at() }),
            };
        }
        match open {
            Some(start) => Err(MarkerError::UnclosedStart {
                line: u32::try_from(start + 1).unwrap_or(u32::MAX),
            }),
            None => Ok(Self(blocks)),
        }
    }

    pub fn is_empty(&self) -> bool {
        self.0.is_empty()
    }

    pub(crate) fn spans(&self) -> &[RangeInclusive<usize>] {
        &self.0
    }

    /// Each block's lines, without their `\n`: what must stand verbatim.
    fn texts<'a>(&self, text: &'a str) -> Vec<Vec<&'a str>> {
        let lines = lines(text);
        self.0
            .iter()
            .map(|span| lines[span.clone()].to_vec())
            .collect()
    }

    /// The blocks' text, hashed: equal for two files exactly when they protect the same text in
    /// the same blocks, wherever the blocks sit.
    pub fn digest(&self, text: &str) -> ContentHash {
        let mut fields = vec!["protected-blocks:v1"];
        for block in self.texts(text) {
            fields.push("block");
            fields.extend(block);
        }
        ContentHash(fields_hash(&fields))
    }
}

/// The lines of `text`, as the fit's ledger counts them, without their `\n`.
fn lines(text: &str) -> Vec<&str> {
    let starts = line_starts(text);
    let ends = starts.iter().skip(1).copied().chain([text.len()]);
    starts
        .iter()
        .zip(ends)
        .map(|(&a, b)| text[a..b].strip_suffix('\n').unwrap_or(&text[a..b]))
        .collect()
}

/// The line without an indent of at most three spaces; `None` for a deeper indent, which is
/// code, never a fence.
fn strip_indent(line: &str) -> Option<&str> {
    let line = line.strip_suffix('\r').unwrap_or(line);
    let rest = line.trim_start_matches(' ');
    (line.len() - rest.len() <= 3).then_some(rest)
}

/// Whether `post` keeps the blocks `base` has, as the module says: it parses, and has the same
/// blocks with the same text in the same order, each at its line of `at`. `false` for a block
/// added (no proposal mints protection), dropped, changed, moved, or swallowed by a fence.
pub fn keeps_blocks(
    base: &str,
    blocks: &ProtectedBlocks,
    post: &str,
    at: &[RangeInclusive<usize>],
) -> bool {
    match ProtectedBlocks::parse(post) {
        Ok(after) => after.0 == at && after.texts(post) == blocks.texts(base),
        Err(_) => false,
    }
}

/// What admission knew of a proposal's file, kept with the proposal: what applying it to the
/// file as it is then is checked against. Trusted as the sink wrote it.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
pub struct Admission {
    pub policy: ProtectionPolicy,
    /// `B`: what the proposal may insert or rewrite.
    pub budget_tokens: u32,
    /// `E` of the file's role; a capped file is one whose protected blocks are enforced.
    pub context_cap_tokens: Option<u32>,
    pub base: AdmittedBase,
}

/// The base the proposal was admitted against.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "state", rename_all = "snake_case")]
pub enum AdmittedBase {
    /// A file that did not exist: it had no blocks, and the proposal may mint none.
    New { allowed_growth_tokens: u32 },
    /// `blocks` is the digest of its protected blocks, for a capped file; `None` for another.
    Existing {
        blocks: Option<ContentHash>,
        allowed_growth_tokens: u32,
    },
    /// A file the host had no text of: neither its size nor its blocks were known, so its
    /// growth and protection are checked on the file as it is when applied, and only there.
    Unread,
}

/// How a proposal came to be applied.
#[derive(Clone, Copy, Debug)]
pub enum Admitted<'a> {
    Trusted(&'a Admission),
    /// Admitted before admissions were kept: only applied where nothing is protected.
    Legacy {
        limit: Option<GrowthLimit>,
    },
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "refusal", rename_all = "snake_case")]
pub enum ApplyRefusal {
    #[error("{rejection}")]
    Fit { rejection: FitRejection },
    #[error("the proposal must be admitted again: {reason}")]
    Readmit { reason: Readmit },
}

/// Why what admission knew no longer holds for the file.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize, thiserror::Error)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "reason", rename_all = "snake_case")]
pub enum Readmit {
    #[error("it was admitted before protected blocks were checked, and the file has some")]
    NoAdmission,
    #[error("it was admitted under protection policy {admitted:?}, this is {current:?}")]
    PolicyChanged {
        admitted: ProtectionPolicy,
        current: ProtectionPolicy,
    },
    #[error("the file's protected blocks changed since it was admitted")]
    ProtectionChanged,
    #[error("the file it changes cannot be read")]
    BaseMissing,
    #[error("the file's protected markers are malformed: {error}")]
    MalformedMarkers { error: MarkerError },
}

impl From<FitRejection> for ApplyRefusal {
    fn from(rejection: FitRejection) -> Self {
        Self::Fit { rejection }
    }
}

impl From<Readmit> for ApplyRefusal {
    fn from(reason: Readmit) -> Self {
        Self::Readmit { reason }
    }
}

/// `edits` applied to `live`, the file as it is now (`None`: it does not exist or cannot be
/// read), when what `admitted` knew still holds: the one gate before any write. A capped file's
/// blocks must be the ones admission saw and survive verbatim, pure appends included; an unread
/// base is fit again on the live file, never on the empty stand-in admission measured.
pub fn apply_admitted(
    live: Option<&str>,
    edits: &[Edit],
    admitted: Admitted<'_>,
) -> Result<Applied, ApplyRefusal> {
    let admission = match admitted {
        Admitted::Trusted(admission) => admission,
        Admitted::Legacy { limit } => return apply_legacy(live.unwrap_or_default(), edits, limit),
    };
    if admission.policy != PROTECTION_POLICY {
        return Err(Readmit::PolicyChanged {
            admitted: admission.policy,
            current: PROTECTION_POLICY,
        }
        .into());
    }
    let cap = ContextCap(admission.context_cap_tokens);
    let (live, expected, growth) = match (&admission.base, live) {
        (
            AdmittedBase::New {
                allowed_growth_tokens,
            },
            live,
        ) => (
            live.unwrap_or_default(),
            Some(ProtectedBlocks::default().digest("")),
            Some(*allowed_growth_tokens),
        ),
        (
            AdmittedBase::Existing {
                blocks,
                allowed_growth_tokens,
            },
            Some(live),
        ) => (live, blocks.clone(), Some(*allowed_growth_tokens)),
        (AdmittedBase::Unread, Some(live)) => (live, None, None),
        (AdmittedBase::Existing { .. } | AdmittedBase::Unread, None) => {
            return Err(Readmit::BaseMissing.into());
        }
    };
    let ledger = TargetLedger::new(live.to_owned(), &[], cap, TokenBudget(0));
    let ledger = match cap.0 {
        None => ledger,
        Some(_) => {
            let blocks = ProtectedBlocks::parse(live)
                .map_err(|error| Readmit::MalformedMarkers { error })?;
            let digest = blocks.digest(live);
            match (&admission.base, expected) {
                (AdmittedBase::Unread, _) => {}
                (_, Some(expected)) if expected == digest => {}
                (_, _) => return Err(Readmit::ProtectionChanged.into()),
            }
            ledger
                .with_blocks(blocks)
                .map_err(|_| Readmit::ProtectionChanged)?
        }
    };
    let applied = match growth {
        Some(allowed_growth_tokens) => apply_within(
            live,
            edits,
            GrowthLimit {
                allowed_growth_tokens,
                context_cap_tokens: cap.0,
            },
        )?,
        None => refit_unread(live, edits, TokenBudget(admission.budget_tokens), cap)?,
    };
    ledger.check_blocks(edits, &applied.text)?;
    Ok(applied)
}

/// A legacy proposal applies as it always did where no block is at stake, and mints none.
fn apply_legacy(
    live: &str,
    edits: &[Edit],
    limit: Option<GrowthLimit>,
) -> Result<Applied, ApplyRefusal> {
    match ProtectedBlocks::parse(live) {
        Ok(blocks) if blocks.is_empty() => {}
        Ok(_) | Err(_) => return Err(Readmit::NoAdmission.into()),
    }
    let applied = match limit {
        Some(limit) => apply_within(live, edits, limit)?,
        None => apply(live, edits)?,
    };
    match keeps_blocks(live, &ProtectedBlocks::default(), &applied.text, &[]) {
        true => Ok(applied),
        false => Err(FitRejection::ProtectedBlocksChanged.into()),
    }
}

/// The edits of an unread base, appends only as its empty stand-in let them be, fit on the
/// live file alone: what they insert within `B`, what they grow it by within the room `B` has
/// on a file of its live size. Nothing admission spent on the stand-in counts here.
fn refit_unread(
    live: &str,
    edits: &[Edit],
    budget: TokenBudget,
    cap: ContextCap,
) -> Result<Applied, FitRejection> {
    if let Some(edit) = edits.iter().position(|e| matches!(e, Edit::Replace { .. })) {
        return Err(FitRejection::StaleAnchor { edit });
    }
    let applied = apply(live, edits)?;
    let (before, after) = (live.chars().count(), applied.text.chars().count());
    let changed = tokens(after.saturating_sub(before));
    if changed > budget.0 {
        return Err(FitRejection::ChangedOverCap {
            changed,
            cap: budget.0,
        });
    }
    let base = estimate_tokens(live);
    let net = estimate_tokens(&applied.text).saturating_sub(base);
    let allowed = allowed_growth(budget.0, base, cap);
    match net > allowed {
        true => Err(FitRejection::GrowthOverCap { net, allowed }),
        false => Ok(applied),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn spans(text: &str) -> Vec<RangeInclusive<usize>> {
        ProtectedBlocks::parse(text).unwrap().0
    }

    #[test]
    fn a_block_spans_its_markers_lines() {
        let text = format!("# Rules\n{START_MARKER}\nkeep this\n{END_MARKER}\ntail\n");
        assert_eq!(spans(&text), [1..=3]);
        // Indented, with CRLF, and with no newline at the end of the file.
        let text = format!("a\r\n  {START_MARKER}\r\nkeep\r\n\t{END_MARKER}");
        assert_eq!(spans(&text), [1..=3]);
        assert_eq!(spans("no markers\n"), []);
        assert_eq!(spans(""), []);
    }

    #[test]
    fn markers_in_a_fence_are_an_example() {
        for (open, close) in [
            ("```", "```"),
            ("~~~", "~~~~"),
            ("````md", "````"),
            ("   ```", "```"),
        ] {
            let text = format!("{open}\n{START_MARKER}\n{close}\n{END_MARKER}\n");
            // The start is an example; the end after the fence is stray.
            assert_eq!(
                ProtectedBlocks::parse(&text),
                Err(MarkerError::StrayEnd { line: 4 }),
                "{open}"
            );
        }
        // A fence closes only on its own character, at least as long; unclosed runs to the end.
        let text = format!("````\n{START_MARKER}\n```\n~~~~\n{END_MARKER}\n");
        assert_eq!(spans(&text), []);
        // Four spaces of indent is code, never a fence: the markers after it count.
        let text = format!("    ```\n{START_MARKER}\nx\n{END_MARKER}\n");
        assert_eq!(spans(&text), [1..=3]);
        // A backtick fence's info string holds no backtick: no fence, so the markers count.
        let text = format!("``` a`b\n{START_MARKER}\n{END_MARKER}\n");
        assert_eq!(spans(&text), [1..=2]);
    }

    #[test]
    fn malformed_markers_say_where() {
        let cases = [
            (
                format!("{START_MARKER}\nx\n"),
                MarkerError::UnclosedStart { line: 1 },
            ),
            (
                format!("x\n{END_MARKER}\n"),
                MarkerError::StrayEnd { line: 2 },
            ),
            (
                format!("{START_MARKER}\n{START_MARKER}\n{END_MARKER}\n"),
                MarkerError::NestedStart { line: 2 },
            ),
            (
                "<!-- nocturne:protected:begin -->\n".to_owned(),
                MarkerError::Reserved { line: 1 },
            ),
            (
                format!("{START_MARKER} keep\n{END_MARKER}\n"),
                MarkerError::Reserved { line: 1 },
            ),
        ];
        for (text, error) in cases {
            assert_eq!(ProtectedBlocks::parse(&text), Err(error), "{text:?}");
        }
        // A mention inside a line is text, not syntax.
        let text = format!("Wrap it in `{START_MARKER}` and the end marker.\n");
        assert_eq!(spans(&text), []);
    }

    #[test]
    fn a_postimage_keeps_the_blocks_verbatim_in_order() {
        let base = format!("a\n{START_MARKER}\nkeep\n{END_MARKER}\nb\n");
        let blocks = ProtectedBlocks::parse(&base).unwrap();
        let keeps = |post: &str, at| keeps_blocks(&base, &blocks, post, &[at]);
        // Lines added around a block, or a copy of its text without markers, keep it where
        // the lines above it moved it.
        let around = format!("new\na\n{START_MARKER}\nkeep\n{END_MARKER}\nkeep\nb\nmore\n");
        assert!(keeps(&around, 2..=4));
        assert!(!keeps(&around, 1..=3));
        // The end marker that ended the file gains a newline when an append follows.
        let at_end = format!("{START_MARKER}\nkeep\n{END_MARKER}");
        let blocks_at_end = ProtectedBlocks::parse(&at_end).unwrap();
        assert!(keeps_blocks(
            &at_end,
            &blocks_at_end,
            &format!("{at_end}\nmore\n"),
            &[0..=2]
        ));
        // Changed, dropped, minted, or swallowed by an unclosed fence: not kept.
        for post in [
            format!("a\n{START_MARKER}\nkept\n{END_MARKER}\nb\n"),
            format!("a\n{START_MARKER}\nkeep\nmore\n{END_MARKER}\nb\n"),
            "a\nkeep\nb\n".to_owned(),
            format!("a\n{START_MARKER}\nkeep\n{END_MARKER}\n{START_MARKER}\nnew\n{END_MARKER}\n"),
            format!("```\na\n{START_MARKER}\nkeep\n{END_MARKER}\nb\n"),
            format!("a\n{START_MARKER}\nkeep\n{END_MARKER}\n{START_MARKER}\n"),
        ] {
            assert!(!keeps(&post, 1..=3), "{post:?}");
        }
        // A new file mints none; an example in a fence is fine.
        let none = ProtectedBlocks::default();
        assert!(!keeps_blocks(
            "",
            &none,
            &format!("{START_MARKER}\nx\n{END_MARKER}\n"),
            &[]
        ));
        assert!(keeps_blocks(
            "",
            &none,
            &format!("```\n{START_MARKER}\nx\n{END_MARKER}\n```\n"),
            &[]
        ));
    }

    #[test]
    fn the_digest_follows_the_blocks_text_not_where_they_sit() {
        let a = format!("x\n{START_MARKER}\nkeep\n{END_MARKER}\n");
        let b = format!("y\ny\n{START_MARKER}\nkeep\n{END_MARKER}\nz\n");
        let c = format!("{START_MARKER}\nkept\n{END_MARKER}\n");
        let digest = |t: &str| ProtectedBlocks::parse(t).unwrap().digest(t);
        assert_eq!(digest(&a), digest(&b));
        assert_ne!(digest(&a), digest(&c));
        assert_ne!(digest(&a), digest(""));
    }

    fn guarded(base: &str) -> TargetLedger {
        TargetLedger::new(
            base.to_owned(),
            &[],
            ContextCap(Some(2_000)),
            TokenBudget(1_500),
        )
        .with_blocks(ProtectedBlocks::parse(base).unwrap())
        .unwrap()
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

    fn rules() -> String {
        format!("# Rules\nRun `make`.\n{START_MARKER}\nNever push to main.\n{END_MARKER}\nTail.\n")
    }

    #[test]
    fn a_fit_never_touches_a_block_and_keeps_them_all() {
        let budget = TokenBudget(1_500);
        let fit = |edits: &[Edit]| guarded(&rules()).fit(budget, edits);
        let touches = |edit| Err(FitRejection::TouchesProtectedBlock { edit });
        // Inside a block, on a marker, or joining a marker's line by dropping a newline.
        assert_eq!(fit(&[replace("Never push", "Always push")]), touches(0));
        assert_eq!(
            fit(&[replace("Never push to main.\n", "Never push.\nOr tag.\n")]),
            touches(0)
        );
        assert_eq!(fit(&[replace(START_MARKER, "x")]), touches(0));
        assert_eq!(fit(&[replace("Run `make`.\n", "Run `make`. ")]), touches(0));
        // Lines added next to a block, anchored outside it, are fine.
        assert!(fit(&[replace("Run `make`.\n", "Run `make`.\nRun `make lint`.\n")]).is_ok());
        assert!(fit(&[replace("Tail.", "Tail, tightened.")]).is_ok());
        // Minting a block, or opening a fence that swallows one, is refused; an example is not.
        let changed = Err(FitRejection::ProtectedBlocksChanged);
        assert_eq!(
            fit(&[append(&format!("{START_MARKER}\nmine\n{END_MARKER}"))]),
            changed
        );
        assert_eq!(
            fit(&[replace("Run `make`.\n", "```\nRun `make`.\n")]),
            changed
        );
        assert!(fit(&[append(&format!("```\n{START_MARKER}\n```"))]).is_ok());
    }

    #[test]
    fn a_copy_of_a_block_above_a_fence_that_swallows_the_original_is_refused() {
        let base = rules();
        let block = format!("{START_MARKER}\nNever push to main.\n{END_MARKER}\n");
        let edit = replace("Run `make`.\n", &format!("Run `make`.\n{block}~~~\n"));
        assert_eq!(
            guarded(&base).fit(TokenBudget(1_500), std::slice::from_ref(&edit)),
            Err(FitRejection::ProtectedBlocksChanged)
        );
        let admission = existing(&base);
        assert_eq!(
            apply_admitted(Some(&base), &[edit], Admitted::Trusted(&admission)),
            Err(ApplyRefusal::Fit {
                rejection: FitRejection::ProtectedBlocksChanged
            })
        );
        // Lines added above a block move it, and it stays kept.
        let above = replace(
            "Run `make`.\n",
            "Run `make`.\nRun `make lint`.\nThen push.\n",
        );
        assert!(guarded(&base).fit(TokenBudget(1_500), &[above]).is_ok());
        let dropped = replace("# Rules\nRun `make`.\n", "");
        assert!(guarded(&base).fit(TokenBudget(1_500), &[dropped]).is_ok());
    }

    #[test]
    fn only_the_marked_lines_are_protected_not_their_copies() {
        let base = format!(
            "Never push to main.\nIntro.\n{START_MARKER}\nNever push to main.\n{END_MARKER}\n"
        );
        let mut ledger = guarded(&base);
        // The block's three lines; a passage-matching protection would take the copy too.
        assert_eq!(ledger.protected_ranges().1, 3);
        assert!(
            ledger
                .fit(
                    TokenBudget(1_500),
                    &[replace(
                        "Never push to main.\nIntro.",
                        "Never force-push.\nIntro."
                    )]
                )
                .is_ok()
        );
    }

    #[test]
    fn blocks_of_another_text_are_refused() {
        let other = format!("x\n{START_MARKER}\ny\n{END_MARKER}\n");
        let blocks = ProtectedBlocks::parse(&other).unwrap();
        let ledger = TargetLedger::new(rules(), &[], ContextCap(Some(2_000)), TokenBudget(1_500));
        assert!(ledger.with_blocks(blocks).is_err());
    }

    fn existing(text: &str) -> Admission {
        Admission {
            policy: PROTECTION_POLICY,
            budget_tokens: 100,
            context_cap_tokens: Some(2_000),
            base: AdmittedBase::Existing {
                blocks: Some(ProtectedBlocks::parse(text).unwrap().digest(text)),
                allowed_growth_tokens: 100,
            },
        }
    }

    #[test]
    fn applying_checks_the_live_files_blocks_also_for_a_pure_append() {
        let live = rules();
        let admission = existing(&live);
        let trusted = Admitted::Trusted(&admission);
        let applied = apply_admitted(Some(&live), &[append("More.")], trusted).unwrap();
        assert!(applied.text.ends_with("Tail.\nMore.\n"));
        // A pure append that mints a block, and a stale anchor whose text goes at the end
        // with markers in it, are refused before anything is written.
        let mint = format!("{START_MARKER}\nx\n{END_MARKER}");
        let changed = Err(ApplyRefusal::Fit {
            rejection: FitRejection::ProtectedBlocksChanged,
        });
        assert_eq!(
            apply_admitted(Some(&live), &[append(&mint)], trusted),
            changed
        );
        assert_eq!(
            apply_admitted(
                Some(&live),
                &[replace("gone", &format!("gone\n{mint}"))],
                trusted
            ),
            changed
        );
        // An anchor that lands inside a block of the live file.
        assert_eq!(
            apply_admitted(Some(&live), &[replace("Never push", "Do push")], trusted),
            Err(ApplyRefusal::Fit {
                rejection: FitRejection::TouchesProtectedBlock { edit: 0 }
            })
        );
        // Blocks that changed since admission, malformed markers, or no file: admit again.
        let edited = live.replace("Never push to main.", "Never push to prod.");
        let readmit = |reason| Err(ApplyRefusal::Readmit { reason });
        assert_eq!(
            apply_admitted(Some(&edited), &[append("More.")], trusted),
            readmit(Readmit::ProtectionChanged)
        );
        let broken = format!("{live}{START_MARKER}\n");
        assert_eq!(
            apply_admitted(Some(&broken), &[append("More.")], trusted),
            readmit(Readmit::MalformedMarkers {
                error: MarkerError::UnclosedStart { line: 7 }
            })
        );
        assert_eq!(
            apply_admitted(None, &[append("More.")], trusted),
            readmit(Readmit::BaseMissing)
        );
        // Unrelated lines that changed elsewhere do not matter.
        let moved = format!("New intro.\n{live}");
        assert!(apply_admitted(Some(&moved), &[append("More.")], trusted).is_ok());
        // Another policy's admission is admitted again.
        let old = Admission {
            policy: ProtectionPolicy(0),
            ..admission.clone()
        };
        assert_eq!(
            apply_admitted(Some(&live), &[append("More.")], Admitted::Trusted(&old)),
            readmit(Readmit::PolicyChanged {
                admitted: ProtectionPolicy(0),
                current: PROTECTION_POLICY
            })
        );
    }

    #[test]
    fn a_legacy_proposal_applies_only_where_nothing_is_protected() {
        let legacy = Admitted::Legacy { limit: None };
        assert!(apply_admitted(Some("a\n"), &[append("b")], legacy).is_ok());
        assert!(apply_admitted(None, &[append("b")], legacy).is_ok());
        assert_eq!(
            apply_admitted(Some(&rules()), &[append("b")], legacy),
            Err(ApplyRefusal::Readmit {
                reason: Readmit::NoAdmission
            })
        );
        let mint = format!("{START_MARKER}\nx\n{END_MARKER}");
        assert_eq!(
            apply_admitted(Some("a\n"), &[append(&mint)], legacy),
            Err(ApplyRefusal::Fit {
                rejection: FitRejection::ProtectedBlocksChanged
            })
        );
    }

    #[test]
    fn an_unread_base_is_fit_on_the_live_file_only() {
        let unread = |cap| Admission {
            policy: PROTECTION_POLICY,
            budget_tokens: 100,
            context_cap_tokens: cap,
            base: AdmittedBase::Unread,
        };
        let capped = unread(Some(2_000));
        let trusted = Admitted::Trusted(&capped);
        let note = "x".repeat(200); // 50 tokens
        // No live file: nothing is written, not even an append.
        assert_eq!(
            apply_admitted(None, &[append(&note)], trusted),
            Err(ApplyRefusal::Readmit {
                reason: Readmit::BaseMissing
            })
        );
        // A small live file has room: allowed_growth(100, small T, 2000) is about 97.
        assert!(apply_admitted(Some("short\n"), &[append(&note)], trusted).is_ok());
        // A live file near its ceiling has none, whatever the empty stand-in allowed.
        let full = "y".repeat(7_960); // 1990 tokens: allowed_growth(100, 1990, 2000) = 0
        assert_eq!(
            apply_admitted(Some(&full), &[append(&note)], trusted),
            Err(ApplyRefusal::Fit {
                rejection: FitRejection::GrowthOverCap {
                    net: 51,
                    allowed: 0
                }
            })
        );
        // Its blocks are checked on the live file too.
        let mint = format!("{START_MARKER}\nx\n{END_MARKER}");
        assert!(apply_admitted(Some(&rules()), &[append(&mint)], trusted).is_err());
        // An uncapped unread file answers to its budget alone.
        let settings = unread(None);
        assert!(
            apply_admitted(Some(&full), &[append(&note)], Admitted::Trusted(&settings)).is_ok()
        );
        let over = "z".repeat(404);
        assert_eq!(
            apply_admitted(Some(&full), &[append(&over)], Admitted::Trusted(&settings)),
            Err(ApplyRefusal::Fit {
                rejection: FitRejection::ChangedOverCap {
                    changed: 102,
                    cap: 100
                }
            })
        );
    }

    #[test]
    fn a_new_file_mints_no_block() {
        let admission = Admission {
            policy: PROTECTION_POLICY,
            budget_tokens: 100,
            context_cap_tokens: Some(2_000),
            base: AdmittedBase::New {
                allowed_growth_tokens: 100,
            },
        };
        let trusted = Admitted::Trusted(&admission);
        assert!(apply_admitted(None, &[append("# Skill\n")], trusted).is_ok());
        let mint = format!("{START_MARKER}\nx\n{END_MARKER}");
        assert!(apply_admitted(None, &[append(&mint)], trusted).is_err());
    }
}
