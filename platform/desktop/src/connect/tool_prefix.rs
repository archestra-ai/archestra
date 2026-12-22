//! The tool-prefix sync of the startup check. The gateway names its tools
//! with a prefix (`archestra__`, or a white-label one). When that prefix
//! changes, the permission rules a setup owns in Claude Code's
//! `permissions.allow` would name tools that are gone: this moves them to
//! the new names.
//!
//! - Only rules the receipt's entry owns move, each in its place in the
//!   list. Every other rule stays as it is.
//! - A rule the user already has under the new name stays the user's: the
//!   old rule goes, and the setup does not own the new one.
//! - A rule that a user's `ask` or `deny` rule covers under its old name,
//!   and not under the new one, keeps its old name: moved, it would allow
//!   calls that the user's rule no longer covers. "Covers" is the same
//!   name, or a rule that ends with `*` and starts the name.
//! - When no owned rule keeps an old prefix, the descriptor of the startup
//!   check records the new prefix, so later launches have nothing to do.
//! - The setup of another app can keep the same rules for the same gateway
//!   (Claude Desktop, for its Code sessions). Its receipt follows the move,
//!   so that a rule stays in the list while one of the setups needs it. A
//!   new name that such a setup already put there is shared with it, not
//!   the user's own.
//!
//! It runs at a launch, under the app lock taken without waiting: when
//! another run holds the lock, or an earlier run left its journal, the
//! launch skips it and a later one tries again. The edits follow the rules
//! of a connect: a fresh read, the file's lock for the rename only, and a
//! read back. The receipt owns the old and the new rules until
//! `settings.json` changed, so a run that stops halfway leaves nothing that
//! a disconnect would miss.

use std::cmp::Reverse;
use std::path::PathBuf;
use std::sync::Arc;
use std::time::Duration;

use serde_json::Value;

use super::edit::{self, EditCx, JsonChange, StepError};
use super::files::{self, bytes_hash};
use super::journal;
use super::json_text::Document;
use super::lock::{AppLock, LockError, LockStats};
use super::paths::Base;
use super::plan::AppSpec;
use super::receipt::{self, Receipt};
use super::transaction::{Engine, lock_path};
use super::undo::{self, Undo};
use crate::layout;
use crate::startup_check::descriptor;

/// How long a launch waits for the lock of `settings.json`. A connect waits
/// longer: there a person asked for the change, and here the app is about
/// to start. A later launch tries again.
const LAUNCH_EDIT_WAIT: Duration = Duration::from_secs(2);

/// What the gateway's new prefix asks of a setup.
#[derive(Debug, Clone, Copy)]
pub struct PrefixChange<'a> {
    /// The receipt entry that owns the rules.
    pub step_id: &'a str,
    /// The gateway's name in Claude Code: rules are `mcp__<server>__<tool>`.
    pub server_name: &'a str,
    /// The tools of the rules, without a prefix.
    pub tool_names: &'a [String],
    /// The prefix the gateway reports now.
    pub prefix: &'a str,
}

/// What a sync did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Synced {
    /// The rules, the receipt or the descriptor changed.
    Changed,
    /// There was nothing to change, or nothing this launch may change (a
    /// file that is not valid JSON, a rule the user guards).
    Nothing,
    /// Another run holds the app, or an earlier run did not finish: a later
    /// launch tries again.
    Skipped,
}

/// Moves the rules the setup owns to the new prefix, and records the new
/// prefix in the receipt and the descriptor.
pub fn sync(
    engine: &Engine<'_>,
    app: &AppSpec,
    change: &PrefixChange<'_>,
) -> Result<Synced, String> {
    if !is_server_name(change.server_name) || !is_prefix(change.prefix) {
        return Ok(Synced::Nothing);
    }
    let home = engine.env.home();
    let timings = &engine.options.timings;
    let lock = match AppLock::acquire(
        &lock_path(engine.env, &app.client_id),
        Duration::ZERO,
        timings.app_lock_stale,
        timings.app_lock_refresh,
    ) {
        Ok(lock) => lock,
        Err(LockError::Busy(_)) => return Ok(Synced::Skipped),
        Err(error) => return Err(error.to_string()),
    };
    let synced = sync_locked(engine, app, change);
    drop(lock);
    let connect = layout::connect_dir(home);
    files::remove_empty_folders(&[connect.join("locks"), connect]);
    synced
}

fn sync_locked(
    engine: &Engine<'_>,
    app: &AppSpec,
    change: &PrefixChange<'_>,
) -> Result<Synced, String> {
    let home = engine.env.home();
    let id = &app.client_id;
    // An earlier run left its journal: the next connect or disconnect puts
    // it right first.
    if !matches!(journal::load(home, id), Ok(None)) {
        return Ok(Synced::Skipped);
    }
    let Some(loaded) = receipt::load(home, id).map_err(|error| error.to_string())? else {
        return Ok(Synced::Nothing);
    };
    let mut receipt = loaded.clone();
    let Some(index) = receipt.undo.iter().position(|entry| {
        entry.step_id == change.step_id
            && matches!(&entry.undo, Undo::JsonListItems(list) if list.at == allow_path())
    }) else {
        return Ok(Synced::Nothing);
    };
    let Undo::JsonListItems(entry) = &receipt.undo[index].undo else {
        return Ok(Synced::Nothing);
    };
    // The rules of the setup: the ones it added, and the ones it shares
    // with the setup of another app for the same gateway (Claude Desktop).
    // A new prefix moves both, or the app would prompt for every rule it
    // shares.
    let owned = union(&entry.added, &entry.borrowed);
    let settings = entry.file.clone();
    let moves = moves(&owned, change);
    // What the setups of the other apps keep in the same list.
    let elsewhere: Vec<String> =
        undo::list_items_of_other_apps(engine.env, id, &settings, &allow_path())
            .into_iter()
            .flat_map(|other| other.added.into_iter().chain(other.borrowed))
            .collect();
    // A launch that died between a write and its rename left a temporary
    // file: the sync keeps no journal for a recovery to find it.
    let folders: Vec<PathBuf> = [
        settings.clone(),
        descriptor::descriptor_path(&layout::archestra_dir(home), id),
        receipt::receipt_path(home, id),
    ]
    .iter()
    .filter_map(|file| file.parent().map(PathBuf::from))
    .collect();
    files::remove_dead_temporaries(&folders);

    if !moves.is_empty() {
        let stats = Arc::new(LockStats::default());
        let go_on = || Ok(());
        let mut timings = engine.options.timings.clone();
        timings.edit_lock_wait = timings.edit_lock_wait.min(LAUNCH_EDIT_WAIT);
        let cx = EditCx {
            timings: &timings,
            hooks: &engine.options.hooks,
            stats: &stats,
            progress: engine.progress,
            before_change: &go_on,
        };
        let outcome = edit::json_edit(
            &cx,
            &settings,
            undo::lock_for(&receipt.paths, &settings),
            |document, _, _| {
                let outcome = plan_settings(document, &moves, &owned);
                let write = match &outcome {
                    Outcome::Move {
                        document: Some(new),
                        ..
                    } => JsonChange::write(new.as_ref().clone()),
                    _ => JsonChange::Keep,
                };
                Ok((write, outcome))
            },
            |outcome| {
                // The receipt owns the old and the new rules until the
                // settings changed.
                if let Outcome::Move {
                    document: Some(_),
                    owned: new_owned,
                    ..
                } = outcome
                {
                    let mut both = receipt.clone();
                    set_owned(&mut both, index, union(&owned, new_owned));
                    both.save(home)
                        .map_err(|error| StepError::Failed(error.to_string()))?;
                }
                Ok(())
            },
            |document, outcome| match outcome {
                Outcome::Move { added, .. } => {
                    let list = string_list(document.get(&allow_path())).unwrap_or_default();
                    added.iter().all(|rule| list.contains(rule))
                }
                _ => true,
            },
        )
        .map_err(|error| error.to_string())?;
        match outcome {
            Outcome::Invalid | Outcome::Guarded => return Ok(Synced::Nothing),
            Outcome::Move {
                owned: new_owned, ..
            } => {
                // A rule that moved is no longer the setup's under its old
                // name. Its new name is the setup's own where the sync put
                // it into the list, shared where the setup of another app
                // had put it there, and the user's own otherwise.
                let moved: Vec<(String, Option<String>)> = moves
                    .iter()
                    .filter(|(old, _)| !new_owned.contains(old))
                    .map(|(old, new)| {
                        let kept = new_owned.contains(new) || elsewhere.contains(new);
                        (old.clone(), kept.then(|| new.clone()))
                    })
                    .collect();
                let shared: Vec<String> = moved
                    .iter()
                    .filter_map(|(_, new)| new.clone())
                    .filter(|new| !new_owned.contains(new))
                    .collect();
                set_rules(&mut receipt, index, new_owned, unique(shared));
                receipt.save(home).map_err(|error| error.to_string())?;
                move_in_other_receipts(engine, id, &settings, &moved);
            }
        }
    }

    // The descriptor follows when no rule the setup owns keeps another
    // prefix. With a rule the user guards, later launches try again.
    let still_owned = match &receipt.undo[index].undo {
        Undo::JsonListItems(entry) => union(&entry.added, &entry.borrowed),
        _ => Vec::new(),
    };
    let descriptor = if has_stale(&still_owned, change) {
        None
    } else {
        descriptor_with_prefix(&mut receipt, id, change.prefix)
    };
    let receipt_changed = receipt != loaded;
    if receipt_changed {
        receipt.save(home).map_err(|error| error.to_string())?;
    }
    // After the receipt: a launch that stops before this write finds the
    // receipt with the new bytes, and writes them.
    if let Some((path, bytes)) = &descriptor {
        files::write_private(path, bytes).map_err(|error| error.to_string())?;
    }
    Ok(if receipt_changed || descriptor.is_some() {
        Synced::Changed
    } else {
        Synced::Nothing
    })
}

/// What the edit of `settings.json` does.
enum Outcome {
    /// The file, or a part of it, is not what Claude Code writes: nothing
    /// changes.
    Invalid,
    /// The user guards every rule that would move.
    Guarded,
    Move {
        /// The new text. None: the list does not change (no list, or none
        /// of the moved rules is in it).
        document: Option<Box<Document>>,
        /// The rules the setup owns afterwards.
        owned: Vec<String>,
        /// The new names put into the list.
        added: Vec<String>,
    },
}

fn plan_settings(document: &Document, moves: &[(String, String)], owned: &[String]) -> Outcome {
    let mut moves = moves.to_vec();
    let mut allow: Vec<String> = Vec::new();
    match document.get(&key(&["permissions"])) {
        None | Some(Value::Null) => {}
        Some(Value::Object(permissions)) => {
            match permissions.get("allow") {
                None | Some(Value::Null) => {}
                Some(value) => match string_list(Some(value)) {
                    Some(list) => allow = list,
                    None => return Outcome::Invalid,
                },
            }
            let mut guards = Vec::new();
            for kind in ["ask", "deny"] {
                match permissions.get(kind) {
                    None | Some(Value::Null) => {}
                    Some(value) => match string_list(Some(value)) {
                        Some(list) => guards.extend(list),
                        None => return Outcome::Invalid,
                    },
                }
            }
            moves.retain(|(old, new)| {
                !guards
                    .iter()
                    .any(|guard| covers(guard, old) && !covers(guard, new))
            });
            if moves.is_empty() {
                return Outcome::Guarded;
            }
        }
        Some(_) => return Outcome::Invalid,
    }
    let target = |rule: &str| {
        moves
            .iter()
            .find(|(old, _)| old == rule)
            .map(|(_, new)| new.clone())
    };
    let at = allow_path();
    let mut new = document.clone();
    let mut added: Vec<String> = Vec::new();
    let mut done: Vec<&str> = Vec::new();
    for rule in &allow {
        let Some(name) = target(rule) else { continue };
        if done.contains(&rule.as_str()) {
            continue;
        }
        done.push(rule);
        let Some(index) = string_list(new.get(&at))
            .unwrap_or_default()
            .iter()
            .position(|item| item == rule)
        else {
            continue;
        };
        let edited = new
            .remove_equal(&at, &Value::from(rule.as_str()))
            .and_then(|without| {
                if allow.contains(&name) || added.contains(&name) {
                    Ok(without)
                } else {
                    added.push(name.clone());
                    without.insert_element(&at, &Value::from(name.as_str()), index)
                }
            });
        match edited {
            Ok(edited) => new = edited,
            Err(_) => return Outcome::Invalid,
        }
    }
    let mut new_owned: Vec<String> = Vec::new();
    for rule in owned {
        let kept = match target(rule) {
            None => Some(rule.clone()),
            Some(name) if added.contains(&name) => Some(name),
            Some(_) => None,
        };
        if let Some(kept) = kept
            && !new_owned.contains(&kept)
        {
            new_owned.push(kept);
        }
    }
    Outcome::Move {
        document: (new.text() != document.text()).then(|| Box::new(new)),
        owned: new_owned,
        added,
    }
}

/// The owned rules that name a tool of the gateway under another prefix,
/// each with its new name.
fn moves(owned: &[String], change: &PrefixChange<'_>) -> Vec<(String, String)> {
    let base = format!("mcp__{}__", change.server_name);
    // The longest name first: `read_peer_message` before `message`.
    let mut names: Vec<&String> = change.tool_names.iter().collect();
    names.sort_by_key(|name| Reverse(name.len()));
    let mut moves: Vec<(String, String)> = Vec::new();
    for rule in owned {
        let Some(rest) = rule.strip_prefix(&base) else {
            continue;
        };
        for name in &names {
            let Some(old) = rest.strip_suffix(name.as_str()) else {
                continue;
            };
            if !is_prefix(old) {
                continue;
            }
            if old != change.prefix && !moves.iter().any(|(moved, _)| moved == rule) {
                moves.push((rule.clone(), format!("{base}{}{name}", change.prefix)));
            }
            break;
        }
    }
    moves
}

fn has_stale(owned: &[String], change: &PrefixChange<'_>) -> bool {
    !moves(owned, change).is_empty()
}

/// The descriptor with the new prefix, when the setup wrote the file that
/// is there: its path and bytes. The receipt's entry gets the hash of the
/// new bytes. A descriptor that someone changed is left as it is.
fn descriptor_with_prefix(
    receipt: &mut Receipt,
    client_id: &str,
    prefix: &str,
) -> Option<(PathBuf, Vec<u8>)> {
    let path = descriptor::descriptor_path(receipt.paths.get(Base::ArchestraDir)?, client_id);
    let entry = receipt
        .undo
        .iter_mut()
        .find_map(|entry| match &mut entry.undo {
            Undo::File(file) if file.path == path => Some(file),
            _ => None,
        })?;
    let bytes = std::fs::read(&path).ok()?;
    let document = Document::parse(&bytes).ok()?;
    let wanted = Value::from(prefix);
    if document.get(&key(&["toolPrefix"])) == Some(&wanted) {
        return None;
    }
    let new = document
        .set(&key(&["toolPrefix"]), &wanted)
        .ok()?
        .into_bytes();
    let new_hash = bytes_hash(&new);
    // The setup's own bytes, or the new ones that an earlier launch
    // recorded and did not write.
    let ours = entry
        .wrote
        .as_ref()
        .is_some_and(|wrote| *wrote == bytes_hash(&bytes) || *wrote == new_hash);
    if !ours {
        return None;
    }
    entry.wrote = Some(new_hash);
    Some((path, new))
}

/// The rules of the setup after a move: all are its own now. A rule that
/// it shared is under the new prefix by this setup's doing; one that did
/// not move is still kept by the other setup as well, and goes with the
/// last of the two.
fn set_owned(receipt: &mut Receipt, index: usize, owned: Vec<String>) {
    set_rules(receipt, index, owned, Vec::new());
}

/// [`set_owned`], with the rules that the setup shares with the setup of
/// another app, which put them into the list under their new name.
fn set_rules(receipt: &mut Receipt, index: usize, owned: Vec<String>, shared: Vec<String>) {
    if let Some(Undo::JsonListItems(entry)) =
        receipt.undo.get_mut(index).map(|entry| &mut entry.undo)
    {
        entry.added = owned;
        entry.borrowed = shared;
    }
}

fn unique(rules: Vec<String>) -> Vec<String> {
    union(&[], &rules)
}

/// The receipts of the other apps follow a move: each names the new rule
/// in place of the old one (`moved`: an old name, and its new name where a
/// setup keeps it). Without that, the setup that leaves first would take
/// the rules from the other, whose receipt would name rules that are gone.
///
/// Each receipt changes under its app's lock, taken without waiting. An
/// app that another run holds, or whose earlier run did not finish, is
/// left as it is: its next connect names its rules anew.
fn move_in_other_receipts(
    engine: &Engine<'_>,
    this: &str,
    settings: &std::path::Path,
    moved: &[(String, Option<String>)],
) {
    if moved.is_empty() {
        return;
    }
    let home = engine.env.home();
    let timings = &engine.options.timings;
    let at = allow_path();
    let follow = |rules: &mut Vec<String>| {
        let mut next: Vec<String> = Vec::new();
        for rule in rules.iter() {
            let name = match moved.iter().find(|(old, _)| old == rule) {
                None => Some(rule.clone()),
                Some((_, new)) => new.clone(),
            };
            if let Some(name) = name
                && !next.contains(&name)
            {
                next.push(name);
            }
        }
        let changed = next != *rules;
        *rules = next;
        changed
    };
    let names_an_old_rule = |receipt: &Receipt| {
        receipt.undo.iter().any(|entry| {
            matches!(&entry.undo, Undo::JsonListItems(list)
                if list.file == settings
                    && list.at == at
                    && list
                        .added
                        .iter()
                        .chain(&list.borrowed)
                        .any(|rule| moved.iter().any(|(old, _)| old == rule)))
        })
    };
    for other in super::apps::APPS.iter().filter(|app| app.id != this) {
        if !matches!(receipt::load(home, other.id), Ok(Some(receipt)) if names_an_old_rule(&receipt))
        {
            continue;
        }
        let Ok(lock) = AppLock::acquire(
            &lock_path(engine.env, other.id),
            Duration::ZERO,
            timings.app_lock_stale,
            timings.app_lock_refresh,
        ) else {
            continue;
        };
        // Read again under the lock: a run of that app may have ended.
        if matches!(journal::load(home, other.id), Ok(None))
            && let Ok(Some(mut receipt)) = receipt::load(home, other.id)
        {
            let mut changed = false;
            for entry in &mut receipt.undo {
                if let Undo::JsonListItems(list) = &mut entry.undo
                    && list.file == settings
                    && list.at == at
                {
                    changed |= follow(&mut list.added);
                    changed |= follow(&mut list.borrowed);
                    // A rule is the setup's own or shared, not both.
                    let added = list.added.clone();
                    list.borrowed.retain(|rule| !added.contains(rule));
                }
            }
            if changed && let Err(error) = receipt.save(home) {
                tracing::warn!(%error, app = other.id, "the receipt could not follow the new tool prefix");
            }
        }
        drop(lock);
    }
}

fn union(first: &[String], second: &[String]) -> Vec<String> {
    let mut all = first.to_vec();
    for rule in second {
        if !all.contains(rule) {
            all.push(rule.clone());
        }
    }
    all
}

/// Does a Claude Code permission rule match this tool name: the same name,
/// or a trailing `*`?
fn covers(rule: &str, name: &str) -> bool {
    rule == name
        || rule
            .strip_suffix('*')
            .is_some_and(|start| name.starts_with(start))
}

/// A tool prefix as the gateway gives it: letters, digits and `_`, ending in
/// `__`, with at least one character before that.
fn is_prefix(prefix: &str) -> bool {
    prefix.len() > 2
        && prefix.ends_with("__")
        && prefix
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || character == '_')
}

fn is_server_name(name: &str) -> bool {
    !name.is_empty()
        && name
            .chars()
            .all(|character| character.is_ascii_alphanumeric() || "_.-".contains(character))
}

fn string_list(value: Option<&Value>) -> Option<Vec<String>> {
    value?
        .as_array()?
        .iter()
        .map(|item| item.as_str().map(str::to_owned))
        .collect()
}

fn allow_path() -> Vec<String> {
    key(&["permissions", "allow"])
}

fn key(parts: &[&str]) -> Vec<String> {
    parts.iter().map(|part| (*part).to_owned()).collect()
}

#[cfg(test)]
mod tests;
