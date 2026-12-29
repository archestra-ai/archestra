//! What a proposal takes out of the guidance agents load, to pay for what it adds. Only what
//! can be checked earns room: text about something the repository no longer has, and text that
//! stands, quoted, in another place once the change is applied. "Nobody broke this rule" is no
//! reason: it may be why nobody did.

use std::collections::{BTreeMap, BTreeSet};

use serde::{Deserialize, Serialize};

use super::{
    BatchContext, Checkout, Destination, ProposalDraft, Rejected, RepoPath, Resolved,
    contains_token, load_at, meaningful_fact, normalize_fact, physical,
};
use crate::commands::{self, Resolution};
use crate::fit::{Edit, apply, estimate_tokens};

/// A passage the edits take out of a file, and why it is safe to lose.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(deny_unknown_fields)]
pub struct Removal {
    /// Verbatim, from the one edited file that has it.
    pub text: String,
    pub because: RemovalReason,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[cfg_attr(feature = "ts", derive(ts_rs::TS))]
#[serde(tag = "kind", rename_all = "snake_case", deny_unknown_fields)]
pub enum RemovalReason {
    /// The passage is about `names`, a path or a command the repository no longer has.
    Dead { names: String },
    /// `file` says it, in the words of `quote`, once the change is applied: a duplicate, or
    /// text the change moves there. In the passage's own file `quote` stood before the change
    /// too: a tighter wording drops facts nobody can check. Only a code sample may go for a
    /// rule written for it.
    Stated { file: String, quote: String },
}

/// The proposal's files as they read once it is applied, by physical path.
pub(super) type After = BTreeMap<RepoPath, String>;

pub(super) fn after(
    draft: &ProposalDraft,
    fresh: &Resolved,
    others: &[(Resolved, &[Edit])],
) -> Result<After, Rejected> {
    let mut after = After::new();
    let edited = std::iter::once((fresh, draft.edits.as_slice()))
        .chain(others.iter().map(|(other, edits)| (other, *edits)));
    for (file, edits) in edited {
        if let Destination::Repo { path, .. } = &file.destination {
            let applied =
                apply(file.base.text(), edits).map_err(|rejection| Rejected::Fit { rejection })?;
            after.insert(path.clone(), applied.text);
        }
    }
    if let Destination::Repo { path, .. } = &fresh.destination
        && let Some(folder) = path.parent()
    {
        for r in &draft.references {
            if let Some(path) = folder.join(&format!("references/{}", r.file)) {
                after.insert(path, r.text.clone());
            }
        }
    }
    Ok(after)
}

/// The load each of `others` gives back, in tokens every session loads: what its verified
/// removals hold, at most what it shrinks by, at its price. The proposal's own target gets
/// none: its removals already lower its net growth.
pub(super) fn freed(
    draft: &ProposalDraft,
    fresh: &Resolved,
    others: &[(Resolved, &[Edit])],
    after: &After,
    ctx: &BatchContext,
) -> Result<f64, Rejected> {
    let mut earned: BTreeMap<&Destination, u32> = BTreeMap::new();
    let mut quoted = BTreeSet::new();
    for (index, removal) in draft.removals.iter().enumerate() {
        let refused = |why: &str| Rejected::UnverifiedRemoval {
            index,
            why: why.to_owned(),
        };
        let text = removal.text.as_str();
        if text.trim().is_empty() {
            return Err(refused("its text is blank"));
        }
        let mut holders = std::iter::once(fresh)
            .chain(others.iter().map(|(other, _)| other))
            .filter(|file| file.base.text().contains(text));
        let (Some(file), None) = (holders.next(), holders.next()) else {
            return Err(refused(
                "its text is not verbatim in exactly one of the files the proposal edits",
            ));
        };
        let gone = match &file.destination {
            Destination::Repo { path, .. } => after.get(path).is_some_and(|t| !t.contains(text)),
            Destination::Personal { .. }
            | Destination::RepoScope { .. }
            | Destination::PersonalScope { .. } => false,
        };
        if !gone {
            return Err(refused(
                "the edits do not take its text out of a repository file",
            ));
        }
        let held = estimate_tokens(text);
        let worth = match &removal.because {
            RemovalReason::Dead { names } => {
                let value = normalize_fact(names);
                if !meaningful_fact(&value) || !contains_token(&normalize_fact(text), &value) {
                    return Err(refused("its text does not name that path or command"));
                }
                if !dead(&value, ctx) {
                    return Err(refused(
                        "the repository still has that path or command, or it cannot be told that it does not",
                    ));
                }
                held
            }
            RemovalReason::Stated { file: at, quote } => {
                let path = ctx
                    .checkout
                    .as_ref()
                    .zip(RepoPath::parse(at))
                    .map(|(c, path)| physical(c, path));
                let states = path.as_ref().is_some_and(|path| {
                    let kept = || {
                        let frozen = |d: &Destination| matches!(d, Destination::Repo { path: p, .. } if p == path);
                        ctx.frozen.iter().find(|f| frozen(&f.destination))
                    };
                    match after.get(path) {
                        Some(text) => text.contains(quote.as_str()),
                        None => kept().is_some_and(|f| f.text.contains(quote.as_str())),
                    }
                });
                if quote.trim().is_empty() || !states {
                    return Err(refused("that file does not have the quote, verbatim"));
                }
                let own = matches!(&file.destination, Destination::Repo { path: p, .. } if path.as_ref() == Some(p));
                let before = file.base.text().replacen(text, "", 1);
                if own && !is_code_sample(text) && !before.contains(quote.as_str()) {
                    return Err(refused(
                        "a shorter wording in the same file loses what it leaves out: move the passage to another file, or quote what the file already said elsewhere",
                    ));
                }
                if !quoted.insert((path, quote.as_str())) {
                    return Err(refused("another removal already rests on this quote"));
                }
                // No more than what is shown to stand elsewhere.
                held.min(estimate_tokens(quote))
            }
        };
        let sum = earned.entry(&file.destination).or_default();
        *sum = sum.saturating_add(worth);
    }
    let mut freed = 0.0;
    for (other, _) in others {
        let Some(load) = load_at(other, ctx) else {
            continue;
        };
        let now = match &other.destination {
            Destination::Repo { path, .. } => after.get(path).map_or(0, |t| estimate_tokens(t)),
            _ => 0,
        };
        let shrinks = estimate_tokens(other.base.text()).saturating_sub(now);
        let earned = earned.get(&other.destination).copied().unwrap_or_default();
        // Another file of guidance is there to pay, never to take a second change along.
        if shrinks == 0 || earned == 0 {
            return Err(Rejected::AdditionalFileMustShrink {
                file: other.destination.to_string(),
            });
        }
        freed += f64::from(earned.min(shrinks)) * ctx.weight.price(load);
    }
    Ok(freed)
}

/// The first file that gets smaller by more than the passages `removals` names in it.
pub(super) fn unexplained(
    draft: &ProposalDraft,
    fresh: &Resolved,
    others: &[(Resolved, &[Edit])],
    after: &After,
) -> Option<Rejected> {
    (std::iter::once(fresh).chain(others.iter().map(|(other, _)| other))).find_map(|file| {
        let Destination::Repo { path, .. } = &file.destination else {
            return None;
        };
        let base = file.base.text();
        let lost = estimate_tokens(base).saturating_sub(estimate_tokens(after.get(path)?));
        let named: u32 = (draft.removals.iter())
            .filter(|r| base.contains(r.text.as_str()))
            // Each count rounds up by itself.
            .map(|r| estimate_tokens(&r.text) + 1)
            .sum();
        (lost > named).then(|| Rejected::UnnamedRemoval {
            file: file.destination.to_string(),
            lost,
            named,
        })
    })
}

/// Fenced code and nothing else.
fn is_code_sample(text: &str) -> bool {
    let text = text.trim();
    let inside = text
        .strip_prefix("```")
        .and_then(|rest| rest.strip_suffix("```"));
    inside.is_some_and(|code| code.contains('\n') && !code.contains("```"))
}

/// Whether the repository positively lacks what `value` names. A path may be written from any
/// folder, and `mentioned` has those git ignores or a tracked file other than prose names. One
/// under no folder of the repository may be no path of it at all (`acme/demo`, `text/html`).
fn dead(value: &str, ctx: &BatchContext) -> bool {
    let Some(checkout) = &ctx.checkout else {
        return false;
    };
    match path_of(value) {
        Some(path) => {
            let under = path.split('/').next().unwrap_or_default();
            has_path(checkout, under) && !has_path(checkout, path) && !ctx.mentioned.contains(value)
        }
        None => matches!(
            commands::resolve(value, checkout),
            Resolution::Missing { .. }
        ),
    }
}

/// `value` as a path of the repository, when it can only be one.
fn path_of(value: &str) -> Option<&str> {
    let path = value.trim_start_matches("./").trim_end_matches('/');
    let plain = |c: char| c.is_alphanumeric() || matches!(c, '/' | '.' | '_' | '-' | '@');
    (path.contains('/') && !path.starts_with(['/', '@']) && path.chars().all(plain)).then_some(path)
}

fn has_path(checkout: &Checkout, path: &str) -> bool {
    let rooted = format!("/{path}");
    let folder = format!("/{path}/");
    checkout
        .files
        .iter()
        .chain(checkout.symlinks.keys())
        .chain(&checkout.opaque)
        .any(|f| {
            let f = format!("/{}", f.as_str());
            f.ends_with(&rooted) || f.contains(&folder)
        })
}
