//! The `claudeDesktopProfile` step: makes the setup's profile the one
//! Claude Desktop applies.
//!
//! `configLibrary/_meta.json` lists the profiles (`entries`: an id and a
//! name each) and names the applied one (`appliedId`). The step lists the
//! setup's profile and applies it. Its undo takes the profile off the list
//! and applies again the profile that was applied before the first setup,
//! when the list still has it.
//!
//! The profile itself is the file `configLibrary/<id>.json`, which the
//! plan's other steps fill key by key. Archestra's installer used the same
//! id: a setup it made is taken over, key by key, as other earlier setups
//! are.

use serde_json::{Value, json};

use super::{LIBRARY, desktop_dir};
use crate::connect::edit::{self, JsonChange, StepError};
use crate::connect::files::{self, bytes_hash};
use crate::connect::journal::JournalEntry;
use crate::connect::json_text::Document;
use crate::connect::plan::{DesktopProfile, Step};
use crate::connect::steps::{Record, StepCx, journal_change};
use crate::connect::undo::{
    DesktopProfileEntry, FilePrior, FileUndo, Target, Undo, UndoCx, UndoEntry, Undone, lock_for,
};

const ENTRIES: &str = "entries";
const APPLIED: &str = "appliedId";

const UNKNOWN_FORM: &str = "Claude Desktop's list of profiles has a form archestra does not know, so nothing in it was changed";

fn key(name: &str) -> Vec<String> {
    vec![name.to_owned()]
}

fn id_of(entry: &Value) -> Option<&str> {
    entry.get("id").and_then(Value::as_str)
}

/// The list has the profile, and it is the applied one.
fn is_applied(document: &Document, id: &str) -> bool {
    document.get(&key(APPLIED)).and_then(Value::as_str) == Some(id)
        && document
            .get(&key(ENTRIES))
            .and_then(Value::as_array)
            .is_some_and(|entries| entries.iter().any(|entry| id_of(entry) == Some(id)))
}

pub(crate) fn apply(
    step: &Step,
    profile: &DesktopProfile,
    cx: &StepCx<'_>,
    record: &mut Record<'_>,
) -> Result<Vec<JournalEntry>, StepError> {
    let meta = desktop_dir(cx.paths)?.join(LIBRARY).join("_meta.json");
    let json_error = StepError::json(&meta);
    let old = match cx.old_entry(&Target::File(meta.clone())) {
        Some(Undo::ClaudeDesktopProfile(old)) => Some(old.clone()),
        _ => None,
    };
    edit::json_edit(
        &cx.edit,
        &meta,
        lock_for(cx.paths, &meta),
        |document, snapshot, created| {
            let current = match document.get(&key(ENTRIES)) {
                None => Vec::new(),
                Some(Value::Array(entries)) => entries.clone(),
                Some(_) => return Err(StepError::Failed(UNKNOWN_FORM.to_owned())),
            };
            let line = json!({ "id": profile.profile_id, "name": profile.name });
            let mut next: Vec<Value> = current
                .iter()
                .map(|entry| {
                    if id_of(entry) == Some(profile.profile_id.as_str()) {
                        line.clone()
                    } else {
                        entry.clone()
                    }
                })
                .collect();
            if !next.contains(&line) {
                next.push(line);
            }
            let applied = document.get(&key(APPLIED)).and_then(Value::as_str);
            let mut doc = document.clone();
            if next != current || document.get(&key(ENTRIES)).is_none() {
                doc = doc
                    .set(&key(ENTRIES), &Value::Array(next))
                    .map_err(&json_error)?;
            }
            if applied != Some(profile.profile_id.as_str()) {
                doc = doc
                    .set(&key(APPLIED), &json!(profile.profile_id))
                    .map_err(&json_error)?;
            }
            let entry = DesktopProfileEntry {
                meta: meta.clone(),
                id: profile.profile_id.clone(),
                // What was applied before the first setup: never the
                // setup's own profile.
                previous_applied: match &old {
                    Some(old) => old.previous_applied.clone(),
                    None => applied
                        .filter(|id| *id != profile.profile_id)
                        .map(str::to_owned),
                },
                created_file: old
                    .as_ref()
                    .map_or(snapshot.bytes.is_none(), |old| old.created_file),
                created_dirs: old
                    .as_ref()
                    .map_or_else(|| created.to_vec(), |old| old.created_dirs.clone()),
            };
            let changed = doc.text() != document.text();
            // A rollback puts the list back as the run found it.
            let before = changed.then(|| {
                Undo::File(FileUndo {
                    path: meta.clone(),
                    replaced: FilePrior::of(snapshot),
                    wrote: Some(bytes_hash(doc.text().as_bytes())),
                    created_dirs: created.to_vec(),
                })
            });
            let change = if changed {
                JsonChange::write(doc)
            } else {
                JsonChange::Keep
            };
            Ok((
                change,
                vec![journal_change(
                    step,
                    before,
                    Some(Undo::ClaudeDesktopProfile(entry)),
                )],
            ))
        },
        |entries| record(entries),
        |document, _| is_applied(document, &profile.profile_id),
    )
}

pub(crate) fn holds(profile: &DesktopProfile, cx: &StepCx<'_>) -> bool {
    desktop_dir(cx.paths)
        .ok()
        .and_then(|dir| std::fs::read(dir.join(LIBRARY).join("_meta.json")).ok())
        .and_then(|bytes| Document::parse(&bytes).ok())
        .is_some_and(|document| is_applied(&document, &profile.profile_id))
}

/// Takes the setup's profile off the list, and applies again the profile
/// that was applied before the first setup when the list still has it. A
/// list that the setup made, and that has nothing else left, goes with its
/// folders. What the undo takes out is journaled as a whole-file entry,
/// which puts the list back as it was before the undo.
pub(crate) fn undo(
    e: &DesktopProfileEntry,
    cx: &UndoCx<'_>,
    reverse: &dyn Fn(Undo) -> UndoEntry,
    journal: &mut dyn FnMut(Vec<UndoEntry>) -> Result<(), StepError>,
) -> Result<Undone, StepError> {
    let json_error = StepError::json(&e.meta);
    let (_, deleted) = edit::json_edit(
        &cx.edit,
        &e.meta,
        cx.lock_for(&e.meta),
        |document, snapshot, _| {
            let mut doc = document.clone();
            let listed = document.get(&key(ENTRIES)).and_then(Value::as_array);
            let rest: Vec<Value> = listed
                .into_iter()
                .flatten()
                .filter(|entry| id_of(entry) != Some(e.id.as_str()))
                .cloned()
                .collect();
            if listed.is_some_and(|listed| listed.len() != rest.len()) {
                doc = doc
                    .set(&key(ENTRIES), &Value::Array(rest.clone()))
                    .map_err(&json_error)?;
            }
            if document.get(&key(APPLIED)).and_then(Value::as_str) == Some(e.id.as_str()) {
                let back = e
                    .previous_applied
                    .as_deref()
                    .filter(|previous| rest.iter().any(|entry| id_of(entry) == Some(*previous)));
                doc = match back {
                    Some(previous) => doc.set(&key(APPLIED), &json!(previous)),
                    None => doc.remove(&key(APPLIED)),
                }
                .map_err(&json_error)?;
            }
            if doc.text() == document.text() {
                return Ok((JsonChange::Keep, (Vec::new(), false)));
            }
            let nothing_left = doc.value().as_object().is_some_and(|object| {
                object
                    .iter()
                    .all(|(name, value)| name == ENTRIES && value == &json!([]))
            });
            let delete = e.created_file && nothing_left;
            let back = reverse(Undo::File(FileUndo {
                path: e.meta.clone(),
                replaced: FilePrior::of(snapshot),
                wrote: (!delete).then(|| bytes_hash(doc.text().as_bytes())),
                created_dirs: Vec::new(),
            }));
            let change = if delete {
                JsonChange::Delete
            } else {
                JsonChange::write(doc)
            };
            Ok((change, (vec![back], delete)))
        },
        |(back, _)| journal(back.clone()),
        |document, (_, delete)| *delete || !is_applied(document, &e.id),
    )?;
    if deleted || !e.meta.exists() {
        files::remove_empty_folders(&e.created_dirs);
    }
    Ok(Undone::default())
}
