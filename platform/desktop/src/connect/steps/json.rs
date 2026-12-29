//! The JSON steps: `jsonSet`, `jsonRemove`, `jsonListAdd` and
//! `jsonStringLines`. Each is one edit of one file.

use std::path::{Path, PathBuf};

use serde_json::Value;

use super::{Record, StepCx, journal_change, journal_entry};
use crate::connect::edit::{self, JsonChange, StepError};
use crate::connect::journal::JournalEntry;
use crate::connect::json_text::{Document, missing_parents, value_hash};
use crate::connect::plan::{
    JsonListAdd, JsonRemove, JsonStringLines as LinesStep, PathRef, Segment, Step,
};
use crate::connect::undo::{
    self, JsonKey, JsonKeyRemoved, JsonListItems, JsonStringLines, ListItem, Prior, Target, Undo,
    blank_of, line_hash, lock_for, split_lines, without_lines,
};

/// What a set did.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum SetState {
    /// The key holds the value now (it may have held it before).
    Written,
    /// `ifAbsent`, and the key was there: kept as it was.
    Kept,
    /// The parent object of the key is missing (with `require_parent`).
    NoParent,
}

pub(crate) struct SetOutcome {
    pub entries: Vec<JournalEntry>,
    pub state: SetState,
}

/// Sets `value` at `at` in `file` (the `jsonSet` step, and the marketplace's
/// `autoUpdate`). With `require_parent` a missing parent object is no
/// change rather than created. `earlier`: the value in place is what an
/// earlier setup wrote, which a disconnect removes rather than puts back,
/// though no receipt keeps it.
#[allow(clippy::too_many_arguments)]
pub(crate) fn set_key(
    step: &Step,
    cx: &StepCx<'_>,
    file: &Path,
    at: &[String],
    value: &Value,
    if_absent: bool,
    require_parent: bool,
    earlier: &dyn Fn(&Value) -> bool,
    record: &mut Record<'_>,
) -> Result<SetOutcome, StepError> {
    let json_error = StepError::json(file);
    let wrote = value_hash(value);
    let old = match cx.old_entry(&Target::Json("jsonKey", file.to_path_buf(), at.to_vec())) {
        Some(Undo::JsonKey(old)) => Some(old),
        _ => None,
    };
    edit::json_edit(
        &cx.edit,
        file,
        lock_for(cx.paths, file),
        |document, snapshot, created| {
            if require_parent
                && !document
                    .get(&at[..at.len().saturating_sub(1)])
                    .is_some_and(Value::is_object)
            {
                return Ok((
                    JsonChange::Keep,
                    SetOutcome {
                        entries: Vec::new(),
                        state: SetState::NoParent,
                    },
                ));
            }
            let current = document.get(at);
            let current_hash = current.map(value_hash);
            let inherited = old.filter(|old| current_hash.as_ref() == Some(&old.wrote));
            if if_absent && current.is_some() {
                // Not this run's change; still the setup's when an earlier
                // setup wrote it.
                let entries = inherited
                    .map(|old| journal_entry(step, None, Undo::JsonKey(old.clone())))
                    .into_iter()
                    .collect();
                return Ok((
                    JsonChange::Keep,
                    SetOutcome {
                        entries,
                        state: SetState::Kept,
                    },
                ));
            }
            let before = JsonKey {
                file: file.to_path_buf(),
                at: at.to_vec(),
                // The exact text, so that an undo puts it back byte for byte.
                replaced: Prior::exact(current, document.text_at(at)),
                wrote: wrote.clone(),
                created_parents: missing_parents(document.value(), at),
                created_file: snapshot.bytes.is_none(),
                created_dirs: created.to_vec(),
                blank: blank_of(document, snapshot),
                app_keys: Vec::new(),
                app_own: Vec::new(),
            };
            let entry = match inherited {
                Some(old) => JsonKey {
                    replaced: old.replaced.clone(),
                    created_parents: old.created_parents,
                    created_file: old.created_file,
                    created_dirs: old.created_dirs.clone(),
                    blank: old.blank.clone(),
                    ..before.clone()
                },
                // A rollback still puts it back exactly (`before`).
                None if current.is_some_and(earlier) => JsonKey {
                    replaced: Prior::of(None),
                    ..before.clone()
                },
                None => before.clone(),
            };
            // With no change, a rollback has nothing to put back, and the
            // journal keeps no copy of the value (it can be a key).
            let (change, before) = if current == Some(value) {
                (JsonChange::Keep, None)
            } else {
                (
                    JsonChange::write(document.set(at, value).map_err(&json_error)?),
                    Some(Undo::JsonKey(before)),
                )
            };
            let entries = vec![journal_entry(step, before, Undo::JsonKey(entry))];
            Ok((
                change,
                SetOutcome {
                    entries,
                    state: SetState::Written,
                },
            ))
        },
        |outcome| record(&outcome.entries),
        |document, outcome| {
            outcome.state != SetState::Written
                || document.get(at).map(value_hash).as_ref() == Some(&wrote)
        },
    )
}

/// `true` when the old removal's key path is one that `pattern` names.
fn pattern_matches(pattern: &[Segment], at: &[String]) -> bool {
    pattern.len() == at.len()
        && pattern.iter().zip(at).all(|(segment, key)| match segment {
            Segment::Key(name) => name == key,
            Segment::Any(_) => true,
        })
}

pub(super) fn remove(
    step: &Step,
    remove: &JsonRemove,
    cx: &StepCx<'_>,
    record: &mut Record<'_>,
) -> Result<Vec<JournalEntry>, StepError> {
    let file = cx.path(&remove.file)?;
    let json_error = StepError::json(&file);
    let when = remove.when.as_ref();
    edit::json_edit(
        &cx.edit,
        &file,
        lock_for(cx.paths, &file),
        |document, _, _| {
            let found = undo::expand(document.value(), &remove.at, when);
            let mut entries = Vec::new();
            let mut gone = Vec::new();
            let mut put_back = Vec::new();
            for path in &found {
                let Some(value) = document.get(path) else {
                    continue;
                };
                let text = document.text_at(path).map(str::to_owned);
                let position = document.position(path);
                let removed = JsonKeyRemoved {
                    file: file.clone(),
                    at: path.clone(),
                    removed: value.clone(),
                    owned: remove.owned,
                    position,
                    text: text.clone(),
                };
                let target = Target::Json("jsonKey", file.clone(), path.clone());
                let settled = match cx.old_entry(&target) {
                    Some(Undo::JsonKey(old)) if old.wrote == value_hash(value) => Some(old),
                    _ => None,
                };
                let Some(old) = settled else {
                    gone.push(path.clone());
                    // An owned value is an earlier setup's: a disconnect
                    // does not put it back, so the receipt keeps nothing
                    // of it (it can be a key).
                    let entry = (!remove.owned).then(|| Undo::JsonKeyRemoved(removed.clone()));
                    entries.push(journal_change(
                        step,
                        Some(Undo::JsonKeyRemoved(removed)),
                        entry,
                    ));
                    continue;
                };
                // An earlier setup wrote this value over what the user had:
                // its entry is settled here rather than left for after the
                // commit, where the key would be gone and look changed.
                let prior = old.replaced.value();
                let mut slot = match prior {
                    // The user's own value does not match the removal: it
                    // goes back in place now.
                    Some(prior) if when.is_some_and(|when| !when.matches(prior)) => {
                        put_back.push((path.clone(), prior.clone(), old.replaced.text()));
                        journal_change(
                            step,
                            Some(Undo::JsonKey(JsonKey {
                                file: file.clone(),
                                at: path.clone(),
                                replaced: Prior::exact(Some(value), text.as_deref()),
                                wrote: value_hash(prior),
                                created_parents: 0,
                                created_file: false,
                                created_dirs: Vec::new(),
                                blank: None,
                                app_keys: Vec::new(),
                                app_own: Vec::new(),
                            })),
                            None,
                        )
                    }
                    _ => {
                        gone.push(path.clone());
                        // What was there before the first setup comes back
                        // at a disconnect, unless it is a value the removal
                        // owns.
                        let entry = prior
                            .filter(|prior| {
                                !(remove.owned && when.is_some_and(|when| when.matches(prior)))
                            })
                            .map(|prior| {
                                Undo::JsonKeyRemoved(JsonKeyRemoved {
                                    file: file.clone(),
                                    at: path.clone(),
                                    removed: prior.clone(),
                                    owned: false,
                                    position,
                                    text: old.replaced.text().map(str::to_owned),
                                })
                            });
                        journal_change(
                            step,
                            Some(Undo::JsonKeyRemoved(JsonKeyRemoved {
                                owned: true,
                                ..removed
                            })),
                            entry,
                        )
                    }
                };
                slot.settled = cx
                    .old
                    .iter()
                    .find(|entry| entry.target() == target)
                    .cloned();
                entries.push(slot);
            }
            // An earlier setup's removal of a key that this step still
            // removes, and that is still gone, stays the setup's. An owned
            // one has nothing for a disconnect to do, so it is not kept.
            for old in cx.old {
                if let Undo::JsonKeyRemoved(old) = &old.undo
                    && !old.owned
                    && old.file == file
                    && pattern_matches(&remove.at, &old.at)
                    && document.get(&old.at).is_none()
                    && when.is_none_or(|when| when.matches(&old.removed))
                    && !found.contains(&old.at)
                {
                    entries.push(journal_entry(step, None, Undo::JsonKeyRemoved(old.clone())));
                }
            }
            if gone.is_empty() && put_back.is_empty() {
                return Ok((JsonChange::Keep, entries));
            }
            // All removals in one pass over the text: a big file (Claude
            // Code's `.claude.json`) is parsed once, not once per match.
            let mut doc = document.remove_all(&gone).map_err(&json_error)?;
            for (path, value, text) in &put_back {
                doc = doc.put(path, value, *text, None).map_err(&json_error)?;
            }
            Ok((JsonChange::write(doc), entries))
        },
        |entries| record(entries),
        |document, _| undo::expand(document.value(), &remove.at, when).is_empty(),
    )
}

/// The strings of a list, or an error naming the key.
fn string_list(value: &Value, at: &[String], file: &Path) -> Result<Vec<String>, StepError> {
    value
        .as_array()
        .and_then(|items| {
            items
                .iter()
                .map(|item| item.as_str().map(str::to_owned))
                .collect::<Option<Vec<_>>>()
        })
        .ok_or_else(|| {
            StepError::Failed(format!(
                "{} could not be changed: `{}` in it must be a list of strings",
                file.display(),
                at.join(".")
            ))
        })
}

fn unique(values: &[String]) -> Vec<String> {
    let mut out: Vec<String> = Vec::new();
    for value in values {
        if !out.contains(value) {
            out.push(value.clone());
        }
    }
    out
}

pub(super) fn list_add(
    step: &Step,
    list: &JsonListAdd,
    cx: &StepCx<'_>,
    record: &mut Record<'_>,
) -> Result<Vec<JournalEntry>, StepError> {
    let file = cx.path(&list.file)?;
    let json_error = StepError::json(&file);
    let at = &list.at;
    let values = unique(&list.values);
    let old = match cx.old_entry(&Target::Json("jsonListItems", file.clone(), at.clone())) {
        Some(Undo::JsonListItems(old)) => Some(old),
        _ => None,
    };
    let old_owned: Vec<String> = old.map(|old| old.added.clone()).unwrap_or_default();
    let old_borrowed: Vec<String> = old.map(|old| old.borrowed.clone()).unwrap_or_default();
    // What the setups of the other apps keep in this list: an element that
    // one of them added is shared with it, not the person's own.
    let others =
        crate::connect::undo::list_items_of_other_apps(cx.env, &cx.app.client_id, &file, at);
    let kept_elsewhere = |value: &String| {
        others
            .iter()
            .any(|other| other.added.contains(value) || other.borrowed.contains(value))
    };
    edit::json_edit(
        &cx.edit,
        &file,
        lock_for(cx.paths, &file),
        |document, snapshot, created| {
            let current = match document.get(at) {
                None => None,
                Some(value) => Some(string_list(value, at, &file)?),
            };
            let created_list = current.is_none();
            let mut doc = document.clone();
            let mut added = Vec::new();
            let mut removed = Vec::new();
            match &current {
                Some(items) => {
                    // Also what the setup shared with the setup of another
                    // app, once that one is gone: it is this setup's to
                    // take out, and no receipt would name it any more.
                    for item in old_owned.iter().chain(&old_borrowed) {
                        // What the plan no longer names goes, but for what
                        // the setup of another app shares: it stays there
                        // as that setup's.
                        if !values.contains(item)
                            && !removed.iter().any(|gone: &ListItem| &gone.value == item)
                            && !kept_elsewhere(item)
                            && let Some(index) = items.iter().position(|present| present == item)
                        {
                            doc = doc
                                .remove_equal(at, &Value::from(item.as_str()))
                                .map_err(&json_error)?;
                            // Its place, so that a rollback puts it back there.
                            removed.push(ListItem {
                                value: item.clone(),
                                index,
                            });
                        }
                    }
                    for value in &values {
                        if !items.contains(value) {
                            doc = doc
                                .push(at, &Value::from(value.as_str()))
                                .map_err(&json_error)?;
                            added.push(value.clone());
                        }
                    }
                }
                None => {
                    doc = doc
                        .set(at, &Value::from(values.clone()))
                        .map_err(&json_error)?;
                    added.clone_from(&values);
                }
            }
            let before = JsonListItems {
                file: file.clone(),
                at: at.clone(),
                added: added.clone(),
                borrowed: Vec::new(),
                removed,
                created_list,
                created_parents: if created_list {
                    missing_parents(document.value(), at)
                } else {
                    0
                },
                created_file: snapshot.bytes.is_none(),
                created_dirs: created.to_vec(),
                blank: blank_of(document, snapshot),
            };
            // What an earlier setup that no receipt keeps added is the
            // setup's too, where its part has such a setup in place. Not
            // what the setup of another app keeps: that one is shared.
            let earlier = cx.earlier.found(step.part);
            let owned: Vec<String> = values
                .iter()
                .filter(|value| {
                    added.contains(value)
                        || old_owned.contains(value)
                        || (earlier
                            && !kept_elsewhere(value)
                            && current.as_ref().is_some_and(|items| items.contains(value)))
                })
                .cloned()
                .collect();
            // An element that was there and that the setup of another app
            // keeps is shared with that setup: it stays while either needs
            // it. One that this setup shared, and that no other setup keeps
            // any more, is this setup's now.
            let mut owned = owned;
            let mut borrowed = Vec::new();
            for value in &values {
                let there = current.as_ref().is_some_and(|items| items.contains(value));
                if owned.contains(value) || !there {
                    continue;
                }
                if kept_elsewhere(value) {
                    borrowed.push(value.clone());
                } else if old_borrowed.contains(value) {
                    owned.push(value.clone());
                }
            }
            // What the other setup made for the list (the list itself, its
            // parents, the file) is made for both: the setup that leaves
            // last takes it away.
            let made = (!borrowed.is_empty())
                .then(|| {
                    others
                        .iter()
                        .find(|other| other.created_list || other.created_file)
                })
                .flatten();
            let entry = match old.filter(|_| !created_list) {
                Some(old) => JsonListItems {
                    file: file.clone(),
                    at: at.clone(),
                    added: owned,
                    borrowed,
                    removed: Vec::new(),
                    created_list: old.created_list,
                    created_parents: old.created_parents,
                    created_file: old.created_file,
                    created_dirs: old.created_dirs.clone(),
                    blank: old.blank.clone(),
                },
                None => match made {
                    Some(made) => JsonListItems {
                        added: owned,
                        borrowed,
                        removed: Vec::new(),
                        created_list: made.created_list,
                        created_parents: made.created_parents,
                        created_file: made.created_file,
                        created_dirs: made.created_dirs.clone(),
                        blank: made.blank.clone(),
                        ..before.clone()
                    },
                    None => JsonListItems {
                        added: owned,
                        borrowed,
                        removed: Vec::new(),
                        ..before.clone()
                    },
                },
            };
            let entries = vec![journal_entry(
                step,
                Some(Undo::JsonListItems(before)),
                Undo::JsonListItems(entry),
            )];
            Ok((JsonChange::write(doc), entries))
        },
        |entries| record(entries),
        |document, _| {
            document
                .get(at)
                .and_then(Value::as_array)
                .is_some_and(|items| {
                    values
                        .iter()
                        .all(|value| items.contains(&Value::from(value.as_str())))
                })
        },
    )
}

/// The name of a header line: the text before its first `:`, trimmed and
/// in lower case.
fn line_name(line: &str) -> String {
    line.split(':')
        .next()
        .unwrap_or_default()
        .trim()
        .to_lowercase()
}

pub(super) fn string_lines(
    step: &Step,
    lines: &LinesStep,
    cx: &StepCx<'_>,
    record: &mut Record<'_>,
) -> Result<Vec<JournalEntry>, StepError> {
    let file = cx.path(&lines.file)?;
    let json_error = StepError::json(&file);
    let at = &lines.at;
    let drop_names: Vec<String> = lines
        .drop_names
        .iter()
        .map(|name| name.trim().to_lowercase())
        .collect();
    let old = match cx.old_entry(&Target::Json("jsonStringLines", file.clone(), at.clone())) {
        Some(Undo::JsonStringLines(old)) => Some(old),
        _ => None,
    };
    edit::json_edit(
        &cx.edit,
        &file,
        lock_for(cx.paths, &file),
        |document, snapshot, created| {
            let current = match document.get(at) {
                None => None,
                Some(Value::String(text)) => Some(text.clone()),
                Some(_) => {
                    return Err(StepError::Failed(format!(
                        "{} could not be changed: `{}` in it must be text",
                        file.display(),
                        at.join(".")
                    )));
                }
            };
            // No line to add and no text there: the key stays away, and
            // there is nothing to undo.
            if current.is_none() && lines.lines.is_empty() {
                return Ok((JsonChange::Keep, Vec::new()));
            }
            let old_added =
                |line: &str| old.is_some_and(|old| old.added_hashes.contains(&line_hash(line)));
            let dropped = |line: &str| drop_names.contains(&line_name(line));
            // The text without the lines of an earlier setup and the lines
            // the plan drops, byte for byte otherwise (line ends, blank
            // lines).
            let base = current
                .as_deref()
                .map(|text| without_lines(text, |line| old_added(line) || dropped(line)));
            let result = Value::String(with_lines(
                base.as_deref().unwrap_or_default(),
                &lines.lines,
            ));
            let wrote = value_hash(&result);
            let before = JsonKey {
                file: file.clone(),
                at: at.clone(),
                replaced: Prior::exact(
                    current.clone().map(Value::String).as_ref(),
                    document.text_at(at),
                ),
                wrote: wrote.clone(),
                created_parents: missing_parents(document.value(), at),
                created_file: snapshot.bytes.is_none(),
                created_dirs: created.to_vec(),
                blank: blank_of(document, snapshot),
                app_keys: Vec::new(),
                app_own: Vec::new(),
            };
            // The text from before the first setup: an earlier setup's
            // when the value is still the one it wrote, else what is there
            // now without the setup's lines.
            let current_hash = current.clone().map(Value::String).as_ref().map(value_hash);
            let replaced = match old {
                Some(old) if current_hash.as_ref() == Some(&old.wrote) => old.replaced.clone(),
                _ => base,
            };
            let inherit = old.filter(|_| document.get(at).is_some());
            let entry = JsonStringLines {
                file: file.clone(),
                at: at.clone(),
                added_hashes: lines.lines.iter().map(|line| line_hash(line)).collect(),
                replaced,
                wrote,
                created_parents: inherit.map_or(before.created_parents, |old| old.created_parents),
                created_file: inherit.map_or(before.created_file, |old| old.created_file),
                created_dirs: inherit.map_or_else(
                    || before.created_dirs.clone(),
                    |old| old.created_dirs.clone(),
                ),
                blank: inherit.map_or_else(|| before.blank.clone(), |old| old.blank.clone()),
            };
            // With no change, the journal keeps no copy of the text (a
            // line can hold a key).
            let (change, before) = if document.get(at) == Some(&result) {
                (JsonChange::Keep, None)
            } else {
                (
                    JsonChange::write(document.set(at, &result).map_err(&json_error)?),
                    Some(Undo::JsonKey(before)),
                )
            };
            let entries = vec![journal_entry(step, before, Undo::JsonStringLines(entry))];
            Ok((change, entries))
        },
        |entries| record(entries),
        |document, _| lines_hold(document, at, &lines.lines),
    )
}

/// `base` with `lines` after it. The lines go after the last line of
/// `base` with its line end; when `base` ends with a line end, so does the
/// result. Taking the lines out again with [`without_lines`] gives back
/// `base` byte for byte.
fn with_lines(base: &str, lines: &[String]) -> String {
    if lines.is_empty() {
        return base.to_owned();
    }
    if base.is_empty() {
        return lines.join("\n");
    }
    let end = if base.ends_with("\r\n") {
        "\r\n"
    } else if base.ends_with('\n') {
        "\n"
    } else {
        ""
    };
    let between = if end.is_empty() { "\n" } else { end };
    let mut text = base.to_owned();
    if end.is_empty() {
        text.push_str(between);
    }
    text.push_str(&lines.join(between));
    text.push_str(end);
    text
}

fn lines_hold(document: &Document, at: &[String], lines: &[String]) -> bool {
    match document.get(at) {
        Some(Value::String(text)) => {
            let present = split_lines(text);
            lines.iter().all(|line| present.contains(line))
        }
        _ => lines.is_empty(),
    }
}

fn read_document(file: &Path) -> Option<Document> {
    match std::fs::read(file) {
        Ok(bytes) => Document::parse(&bytes).ok(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(Document::empty()),
        Err(_) => None,
    }
}

fn read(cx: &StepCx<'_>, file: &PathRef) -> Option<(PathBuf, Document)> {
    let path = cx.paths.path(file).ok()?;
    let document = read_document(&path)?;
    Some((path, document))
}

/// The value at `at`, when no entry of the old receipt keeps the key.
pub(super) fn unkept_value(cx: &StepCx<'_>, file: &PathRef, at: &[String]) -> Option<Value> {
    let (path, document) = read(cx, file)?;
    if cx
        .old_entry(&Target::Json("jsonKey", path, at.to_vec()))
        .is_some()
    {
        return None;
    }
    document.get(at).cloned()
}

/// `true` when the key exists in the file.
pub(super) fn key_exists(cx: &StepCx<'_>, file: &PathRef, at: &[String]) -> bool {
    read(cx, file).is_some_and(|(_, document)| document.get(at).is_some())
}

/// The commit check of the JSON steps that add.
pub(super) fn holds(step: &Step, _entries: &[JournalEntry], cx: &StepCx<'_>) -> bool {
    use crate::connect::plan::Action;
    match &step.action {
        Action::JsonSet(set) => {
            read(cx, &set.file).is_some_and(|(_, document)| match document.get(&set.at) {
                Some(value) => set.if_absent || value_hash(value) == value_hash(&set.value),
                None => false,
            })
        }
        Action::JsonSetProgramCommand(set) => {
            let line = set.value(super::program_command_line(cx, &set.args));
            read(cx, &set.file).is_some_and(|(_, document)| {
                document
                    .get(&set.at)
                    .is_some_and(|value| value_hash(value) == value_hash(&line))
            })
        }
        Action::JsonListAdd(list) => read(cx, &list.file).is_some_and(|(_, document)| {
            document
                .get(&list.at)
                .and_then(Value::as_array)
                .is_some_and(|items| {
                    list.values
                        .iter()
                        .all(|value| items.contains(&Value::from(value.as_str())))
                })
        }),
        Action::JsonStringLines(lines) => read(cx, &lines.file)
            .is_some_and(|(_, document)| lines_hold(&document, &lines.at, &lines.lines)),
        _ => true,
    }
}

/// The commit check of `jsonRemove`: nothing it names is there.
pub(super) fn removal_holds(remove: &JsonRemove, cx: &StepCx<'_>) -> bool {
    read(cx, &remove.file).is_none_or(|(_, document)| {
        undo::expand(document.value(), &remove.at, remove.when.as_ref()).is_empty()
    })
}
