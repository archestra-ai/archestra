//! The TOML steps: `tomlSet` and `tomlRemove`, on Codex's `config.toml`,
//! and their undo. They follow the JSON steps: one edit of one file, a key
//! path, a value as JSON, and the same undo rules (an undo puts a key back
//! only while it still holds what the setup wrote).

use std::path::{Path, PathBuf};

use serde_json::Value;

use super::{Record, StepCx, journal_change, journal_entry};
use crate::connect::edit::{self, StepError, TomlChange};
use crate::connect::files::{self, Snapshot};
use crate::connect::journal::JournalEntry;
use crate::connect::json_text::value_hash;
use crate::connect::plan::{JsonRemove, JsonSet, PathRef, Segment, Step, When};
use crate::connect::toml_text::{TomlDoc, TomlError};
use crate::connect::undo::{
    self, CHANGED_SINCE, JsonKey, JsonKeyRemoved, LeftAlone, Prior, Target, Tidy, Undo, UndoCx,
    UndoEntry, Undone, left_alone, lock_for,
};

pub(super) fn set(
    step: &Step,
    set: &JsonSet,
    cx: &StepCx<'_>,
    record: &mut Record<'_>,
) -> Result<Vec<JournalEntry>, StepError> {
    let file = cx.path(&set.file)?;
    let toml_error = StepError::toml(&file);
    let at = &set.at;
    let own = own_entries(&set.value, &set.app_keys);
    let wrote = owned_hash(&set.value, &set.app_keys, &own);
    let old = match cx.old_entry(&Target::Json("tomlKey", file.clone(), at.clone())) {
        Some(Undo::TomlKey(old)) => Some(old),
        _ => None,
    };
    // What an earlier setup wrote under the app keys is not the app's: a
    // write leaves out what this plan no longer has.
    let earlier_own = old
        .as_ref()
        .map(|old| old.app_own.clone())
        .unwrap_or_default();
    edit::toml_edit(
        &cx.edit,
        &file,
        lock_for(cx.paths, &file),
        |document, snapshot, created| {
            let current = document.get(at);
            let current_hash = current
                .as_ref()
                .map(|value| owned_hash(value, &set.app_keys, &own));
            // An earlier setup's value, as that setup owned it.
            let inherited = old.filter(|old| {
                current
                    .as_ref()
                    .map(|value| owned_hash(value, &old.app_keys, &old.app_own))
                    == Some(old.wrote.clone())
            });
            if set.if_absent && current.is_some() {
                // Not this run's change; still the setup's when an earlier
                // setup wrote it.
                let entries = inherited
                    .map(|old| journal_entry(step, None, Undo::TomlKey(old.clone())))
                    .into_iter()
                    .collect();
                return Ok((TomlChange::Keep, (entries, false)));
            }
            let before = JsonKey {
                file: file.clone(),
                at: at.clone(),
                replaced: Prior::of(current.as_ref()),
                wrote: wrote.clone(),
                created_parents: document.missing_parents(at),
                created_file: snapshot.bytes.is_none(),
                created_dirs: created.to_vec(),
                blank: None,
                app_keys: set.app_keys.clone(),
                app_own: own.clone(),
            };
            let entry = match inherited {
                Some(old) => JsonKey {
                    replaced: old.replaced.clone(),
                    created_parents: old.created_parents,
                    created_file: old.created_file,
                    created_dirs: old.created_dirs.clone(),
                    ..before.clone()
                },
                // An earlier setup's value that no receipt keeps: a
                // disconnect removes it (a rollback still puts it back).
                None if current.as_ref().is_some_and(|current| {
                    cx.earlier
                        .owns(step.part, current, current_hash.as_ref() == Some(&wrote))
                }) =>
                {
                    JsonKey {
                        replaced: Prior::of(None),
                        ..before.clone()
                    }
                }
                None => before.clone(),
            };
            // With no change, a rollback has nothing to put back, and the
            // journal keeps no copy of the value (it can be a key). What the
            // app wrote at its `appKeys` is no change, and stays.
            let (change, before) = if current_hash.as_ref() == Some(&wrote) {
                (TomlChange::Keep, None)
            } else {
                let value =
                    with_app_entries(&set.value, current.as_ref(), &set.app_keys, &earlier_own);
                (
                    TomlChange::write(document.set(at, &value).map_err(&toml_error)?),
                    Some(Undo::TomlKey(before)),
                )
            };
            Ok((
                change,
                (
                    vec![journal_entry(step, before, Undo::TomlKey(entry))],
                    true,
                ),
            ))
        },
        |(entries, _)| record(entries),
        |document, (_, written)| {
            !written
                || document
                    .get(at)
                    .map(|value| owned_hash(&value, &set.app_keys, &own))
                    .as_ref()
                    == Some(&wrote)
        },
    )
    .map(|(entries, _)| entries)
}

/// The hash of a value as the setup owns it: under `app_keys`, only the
/// entries that the setup wrote itself (`own`), not the ones the app added.
fn owned_hash(value: &Value, app_keys: &[Vec<String>], own: &[Vec<String>]) -> String {
    if app_keys.is_empty() {
        return value_hash(value);
    }
    let mut value = value.clone();
    for path in app_keys {
        let Some((last, parents)) = path.split_last() else {
            continue;
        };
        let Some(Value::Object(parent)) = at_mut(&mut value, parents) else {
            continue;
        };
        let empty = match parent.get_mut(last) {
            Some(Value::Object(entries)) => {
                entries.retain(|key, _| {
                    own.iter().any(|entry| {
                        entry.len() == path.len() + 1
                            && entry.starts_with(path)
                            && entry.last() == Some(key)
                    })
                });
                entries.is_empty()
            }
            _ => false,
        };
        if empty {
            parent.remove(last);
        }
    }
    value_hash(&value)
}

/// The key paths of the entries that `value` itself has under `app_keys`.
fn own_entries(value: &Value, app_keys: &[Vec<String>]) -> Vec<Vec<String>> {
    app_keys
        .iter()
        .filter_map(|path| match at(value, path) {
            Some(Value::Object(entries)) => Some(
                entries
                    .keys()
                    .map(|key| [path.as_slice(), std::slice::from_ref(key)].concat())
                    .collect::<Vec<_>>(),
            ),
            _ => None,
        })
        .flatten()
        .collect()
}

/// The value to write: the step's own, and beside its entries the ones the
/// app wrote at `app_keys` (the step's own win on the same key). An entry
/// that an earlier setup wrote (`earlier_own`) is not the app's, and goes.
fn with_app_entries(
    value: &Value,
    current: Option<&Value>,
    app_keys: &[Vec<String>],
    earlier_own: &[Vec<String>],
) -> Value {
    let mut out = value.clone();
    let Some(current) = current else {
        return out;
    };
    for path in app_keys {
        let Some(Value::Object(theirs)) = at(current, path) else {
            continue;
        };
        if at(&out, path).is_none()
            && let Some((last, parents)) = path.split_last()
            && let Some(Value::Object(parent)) = at_mut(&mut out, parents)
        {
            parent.insert(last.clone(), Value::Object(serde_json::Map::new()));
        }
        if let Some(Value::Object(ours)) = at_mut(&mut out, path) {
            for (key, entry) in theirs {
                let earlier = earlier_own.iter().any(|own| {
                    own.len() == path.len() + 1 && own.starts_with(path) && own.last() == Some(key)
                });
                if !earlier {
                    ours.entry(key.clone()).or_insert_with(|| entry.clone());
                }
            }
        }
    }
    out
}

fn at<'a>(value: &'a Value, path: &[String]) -> Option<&'a Value> {
    path.iter().try_fold(value, |node, key| node.get(key))
}

fn at_mut<'a>(value: &'a mut Value, path: &[String]) -> Option<&'a mut Value> {
    path.iter().try_fold(value, |node, key| node.get_mut(key))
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
    let toml_error = StepError::toml(&file);
    let when = remove.when.as_ref();
    edit::toml_edit(
        &cx.edit,
        &file,
        lock_for(cx.paths, &file),
        |document, _, _| {
            let found = undo::expand(&document.value(), &remove.at, when);
            let mut entries = Vec::new();
            let mut gone = Vec::new();
            let mut put_back = Vec::new();
            for path in &found {
                let Some(value) = document.get(path) else {
                    continue;
                };
                let removed = JsonKeyRemoved {
                    file: file.clone(),
                    at: path.clone(),
                    removed: value.clone(),
                    owned: remove.owned,
                    position: None,
                    text: None,
                };
                let target = Target::Json("tomlKey", file.clone(), path.clone());
                let settled = match cx.old_entry(&target) {
                    Some(Undo::TomlKey(old))
                        if old.wrote == owned_hash(&value, &old.app_keys, &old.app_own) =>
                    {
                        Some(old)
                    }
                    _ => None,
                };
                let Some(old) = settled else {
                    gone.push(path.clone());
                    // An owned value is an earlier setup's: a disconnect
                    // does not put it back, so the receipt keeps nothing
                    // of it (it can be a key).
                    let entry = (!remove.owned).then(|| Undo::TomlKeyRemoved(removed.clone()));
                    entries.push(journal_change(
                        step,
                        Some(Undo::TomlKeyRemoved(removed)),
                        entry,
                    ));
                    continue;
                };
                // An earlier setup wrote this value over what the user had:
                // its entry is settled here.
                let prior = old.replaced.value();
                let mut slot = match prior {
                    // The user's own value does not match the removal: it
                    // goes back in place now.
                    Some(prior) if when.is_some_and(|when| !when.matches(prior)) => {
                        put_back.push((path.clone(), prior.clone()));
                        journal_change(
                            step,
                            Some(Undo::TomlKey(JsonKey {
                                file: file.clone(),
                                at: path.clone(),
                                replaced: Prior::of(Some(&value)),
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
                        let entry = prior
                            .filter(|prior| {
                                !(remove.owned && when.is_none_or(|when| when.matches(prior)))
                            })
                            .map(|prior| {
                                Undo::TomlKeyRemoved(JsonKeyRemoved {
                                    removed: prior.clone(),
                                    owned: false,
                                    ..removed.clone()
                                })
                            });
                        journal_change(
                            step,
                            Some(Undo::TomlKeyRemoved(JsonKeyRemoved {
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
            // removes, and that is still gone, stays the setup's.
            for old in cx.old {
                if let Undo::TomlKeyRemoved(old) = &old.undo
                    && !old.owned
                    && old.file == file
                    && pattern_matches(&remove.at, &old.at)
                    && document.get(&old.at).is_none()
                    && when.is_none_or(|when| when.matches(&old.removed))
                    && !found.contains(&old.at)
                {
                    entries.push(journal_entry(step, None, Undo::TomlKeyRemoved(old.clone())));
                }
            }
            if gone.is_empty() && put_back.is_empty() {
                return Ok((TomlChange::Keep, entries));
            }
            let mut doc = document.remove_all(&gone).map_err(&toml_error)?;
            for (path, value) in &put_back {
                doc = doc.set(path, value).map_err(&toml_error)?;
            }
            Ok((TomlChange::write(doc), entries))
        },
        |entries| record(entries),
        |document, _| undo::expand(&document.value(), &remove.at, when).is_empty(),
    )
}

/// The commit check of `tomlSet`.
pub(super) fn holds(set: &JsonSet, cx: &StepCx<'_>) -> bool {
    read(cx, &set.file).is_some_and(|document| match document.get(&set.at) {
        Some(value) => {
            let own = own_entries(&set.value, &set.app_keys);
            set.if_absent
                || owned_hash(&value, &set.app_keys, &own)
                    == owned_hash(&set.value, &set.app_keys, &own)
        }
        None => false,
    })
}

/// The commit check of `tomlRemove`: nothing it names is there.
pub(super) fn removal_holds(remove: &JsonRemove, cx: &StepCx<'_>) -> bool {
    read(cx, &remove.file).is_none_or(|document| {
        undo::expand(&document.value(), &remove.at, remove.when.as_ref()).is_empty()
    })
}

/// `true` when the key exists in the file (a command's `present`).
pub(super) fn key_exists(cx: &StepCx<'_>, file: &PathRef, at: &[String]) -> bool {
    read(cx, file).is_some_and(|document| document.get(at).is_some())
}

/// The document of a file: a missing file is empty; `None` when it cannot
/// be read or is not TOML.
pub(crate) fn read_file(file: &Path) -> Option<TomlDoc> {
    match std::fs::read(file) {
        Ok(bytes) => TomlDoc::parse(&bytes).ok(),
        Err(error) if error.kind() == std::io::ErrorKind::NotFound => Some(TomlDoc::empty()),
        Err(_) => None,
    }
}

/// The value at `at`, when no entry of the old receipt keeps the key.
pub(super) fn unkept_value(cx: &StepCx<'_>, file: &PathRef, at: &[String]) -> Option<Value> {
    let path = cx.path(file).ok()?;
    if cx
        .old_entry(&Target::Json("tomlKey", path.clone(), at.to_vec()))
        .is_some()
    {
        return None;
    }
    read_file(&path)?.get(at)
}

fn read(cx: &StepCx<'_>, file: &PathRef) -> Option<TomlDoc> {
    read_file(&cx.path(file).ok()?)
}

/// The end of an undo: the parents the setup made removed when they are
/// empty tables, or the file deleted when the setup made it and it is
/// empty (or gone). What cannot go yet is a [`Tidy`] for later.
struct Finish<'a> {
    file: &'a Path,
    at: &'a [String],
    created_parents: usize,
    created_file: bool,
    created_dirs: &'a [PathBuf],
}

impl Finish<'_> {
    fn apply(
        &self,
        original: &TomlDoc,
        mut doc: TomlDoc,
        file_exists: bool,
    ) -> Result<(TomlChange, Option<Tidy>, bool), StepError> {
        let toml_error = StepError::toml(self.file);
        let mut pending = Vec::new();
        for depth in 1..=self.created_parents.min(self.at.len().saturating_sub(1)) {
            let parent = &self.at[..self.at.len() - depth];
            match doc.get(parent) {
                None => {}
                Some(Value::Object(object)) if object.is_empty() && pending.is_empty() => {
                    doc = doc.remove(parent).map_err(&toml_error)?;
                }
                Some(_) => pending.push(parent.to_vec()),
            }
        }
        if self.created_file && pending.is_empty() && (doc.is_empty() || !file_exists) {
            return Ok((TomlChange::Delete, None, true));
        }
        let tidy = (self.created_file || !pending.is_empty()).then(|| {
            Tidy::toml(
                self.file,
                pending,
                self.created_file,
                if self.created_file {
                    self.created_dirs.to_vec()
                } else {
                    Vec::new()
                },
            )
        });
        let change = if doc.text() == original.text() {
            TomlChange::Keep
        } else {
            TomlChange::write(doc)
        };
        Ok((change, tidy, false))
    }
}

/// The result of the compute of one TOML undo.
#[derive(Default)]
struct TomlUndone {
    reverse: Vec<UndoEntry>,
    left_alone: Option<LeftAlone>,
    tidy: Option<Tidy>,
    deleted: bool,
}

/// Runs a TOML undo through the edit rules, journals its reverse entries,
/// removes the folders of a deleted file, and reports.
fn run_undo(
    cx: &UndoCx<'_>,
    finish: &Finish<'_>,
    journal: &mut dyn FnMut(Vec<UndoEntry>) -> Result<(), StepError>,
    mut compute: impl FnMut(&TomlDoc, &Snapshot, &[PathBuf]) -> Result<(TomlDoc, TomlUndone), StepError>,
    holds: impl Fn(&TomlDoc) -> bool,
) -> Result<Undone, StepError> {
    let result = edit::toml_edit(
        &cx.edit,
        finish.file,
        cx.lock_for(finish.file),
        |document, snapshot, created| {
            let (doc, mut undone) = compute(document, snapshot, created)?;
            if undone.left_alone.is_some() {
                return Ok((TomlChange::Keep, undone));
            }
            let (change, tidy, deleted) = finish.apply(document, doc, snapshot.bytes.is_some())?;
            undone.tidy = tidy;
            undone.deleted = deleted;
            Ok((change, undone))
        },
        |undone| journal(undone.reverse.clone()),
        |document, undone| undone.left_alone.is_some() || holds(document),
    )?;
    if result.deleted {
        files::remove_empty_folders(finish.created_dirs);
    }
    Ok(Undone {
        left_alone: result.left_alone.into_iter().collect(),
        tidy: result.tidy.into_iter().collect(),
        kept: Vec::new(),
    })
}

/// Undoes a `tomlKey` entry: the key goes back to what it replaced, while
/// it still holds what the setup wrote.
pub(crate) fn undo_key(
    e: &JsonKey,
    cx: &UndoCx<'_>,
    reverse: &dyn Fn(Undo) -> UndoEntry,
    journal: &mut dyn FnMut(Vec<UndoEntry>) -> Result<(), StepError>,
) -> Result<Undone, StepError> {
    let toml_error = StepError::toml(&e.file);
    let finish = Finish {
        file: &e.file,
        at: &e.at,
        created_parents: e.created_parents,
        created_file: e.created_file,
        created_dirs: &e.created_dirs,
    };
    run_undo(
        cx,
        &finish,
        journal,
        |document, _, _| {
            let current = document.get(&e.at);
            let mut undone = TomlUndone::default();
            if current.as_ref() == e.replaced.value() {
                return Ok((document.clone(), undone));
            }
            let Some(current) =
                current.filter(|value| owned_hash(value, &e.app_keys, &e.app_own) == e.wrote)
            else {
                undone.left_alone = left_alone(&e.file, &e.at, CHANGED_SINCE);
                return Ok((document.clone(), undone));
            };
            let doc = match e.replaced.value() {
                None => {
                    undone
                        .reverse
                        .push(reverse(Undo::TomlKeyRemoved(JsonKeyRemoved {
                            file: e.file.clone(),
                            at: e.at.clone(),
                            removed: current,
                            owned: false,
                            position: None,
                            text: None,
                        })));
                    document.remove(&e.at).map_err(&toml_error)?
                }
                Some(old) => {
                    undone.reverse.push(reverse(Undo::TomlKey(JsonKey {
                        file: e.file.clone(),
                        at: e.at.clone(),
                        replaced: Prior::of(Some(&current)),
                        wrote: value_hash(old),
                        created_parents: 0,
                        created_file: false,
                        created_dirs: Vec::new(),
                        blank: None,
                        app_keys: Vec::new(),
                        app_own: Vec::new(),
                    })));
                    document.set(&e.at, old).map_err(&toml_error)?
                }
            };
            Ok((doc, undone))
        },
        |document| {
            document
                .get(&e.at)
                .is_none_or(|value| owned_hash(&value, &e.app_keys, &e.app_own) != e.wrote)
        },
    )
}

/// Undoes a `tomlKeyRemoved` entry: the key comes back, unless something
/// else is there now.
pub(crate) fn undo_key_removed(
    e: &JsonKeyRemoved,
    cx: &UndoCx<'_>,
    reverse: &dyn Fn(Undo) -> UndoEntry,
    journal: &mut dyn FnMut(Vec<UndoEntry>) -> Result<(), StepError>,
) -> Result<Undone, StepError> {
    let toml_error = StepError::toml(&e.file);
    let finish = Finish {
        file: &e.file,
        at: &e.at,
        created_parents: 0,
        created_file: false,
        created_dirs: &[],
    };
    run_undo(
        cx,
        &finish,
        journal,
        |document, snapshot, created| {
            let mut undone = TomlUndone::default();
            match document.get(&e.at) {
                Some(value) if value == e.removed => Ok((document.clone(), undone)),
                Some(_) => {
                    undone.left_alone = left_alone(
                        &e.file,
                        &e.at,
                        "it has another value now, so it was left as it is",
                    );
                    Ok((document.clone(), undone))
                }
                None => {
                    let doc = document.set(&e.at, &e.removed).map_err(&toml_error)?;
                    undone.reverse.push(reverse(Undo::TomlKey(JsonKey {
                        file: e.file.clone(),
                        at: e.at.clone(),
                        replaced: Prior::of(None),
                        wrote: value_hash(&e.removed),
                        created_parents: document.missing_parents(&e.at),
                        created_file: snapshot.bytes.is_none(),
                        created_dirs: created.to_vec(),
                        blank: None,
                        app_keys: Vec::new(),
                        app_own: Vec::new(),
                    })));
                    Ok((doc, undone))
                }
            }
        },
        |document| document.get(&e.at).is_some(),
    )
}

/// Removes every key a removal names, in one edit, with no journal: the
/// cleanup of a command, which is not put back.
pub(crate) fn remove_matching(
    cx: &UndoCx<'_>,
    file: &Path,
    at: &[Segment],
    when: Option<&When>,
) -> Result<(), StepError> {
    let toml_error = StepError::toml(file);
    let result = edit::toml_edit(
        &cx.edit,
        file,
        cx.lock_for(file),
        |document, _, _| {
            let found = undo::expand(&document.value(), at, when);
            if found.is_empty() {
                return Ok((TomlChange::Keep, ()));
            }
            let doc = document.remove_all(&found).map_err(&toml_error)?;
            Ok((TomlChange::write(doc), ()))
        },
        |()| Ok(()),
        |document, ()| undo::expand(&document.value(), at, when).is_empty(),
    );
    match result {
        // A file that is not TOML any more has nothing of the setup to
        // take out.
        Err(StepError::Toml {
            source: TomlError::Invalid(_),
            ..
        }) => Ok(()),
        other => other,
    }
}

/// The tidy of a TOML file: its empty parent tables go, and the file when
/// the setup made it and it is empty now. Best effort.
pub(crate) fn tidy(cx: &UndoCx<'_>, file: &Path, parents: &[Vec<String>], delete_file: bool) {
    let toml_error = StepError::toml(file);
    let _ = edit::toml_edit(
        &cx.edit,
        file,
        cx.lock_for(file),
        |document, snapshot, _| {
            let doc = document.remove_empty_tables(parents).map_err(&toml_error)?;
            if delete_file && snapshot.bytes.is_some() && doc.is_empty() {
                return Ok((TomlChange::Delete, ()));
            }
            Ok((TomlChange::write(doc), ()))
        },
        |()| Ok(()),
        |_, ()| true,
    );
}
