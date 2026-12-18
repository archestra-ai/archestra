//! The `fileWrite` step: a whole file the setup owns, written in one
//! rename with its mode. Its parent folders are made, and the undo removes
//! the ones it made.

use super::{Record, StepCx, journal_change};
use crate::connect::edit::{self, Content, LockKind, Planned, StepError};
use crate::connect::files::{bytes_hash, same_mode};
use crate::connect::journal::JournalEntry;
use crate::connect::plan::{FileWrite, Step};
use crate::connect::undo::{FilePrior, FileUndo, Target, Undo};

pub(super) fn apply(
    step: &Step,
    write: &FileWrite,
    cx: &StepCx<'_>,
    record: &mut Record<'_>,
) -> Result<Vec<JournalEntry>, StepError> {
    let path = cx.path(&write.path)?;
    let bytes = write.content.as_bytes();
    let mode = write.mode.bits();
    let wrote = bytes_hash(bytes);
    let old = match cx.old_entry(&Target::File(path.clone())) {
        Some(Undo::File(old)) => Some(old),
        _ => None,
    };
    edit::edit(
        &cx.edit,
        &path,
        LockKind::None,
        |snapshot, created| {
            let current_hash = snapshot.bytes().map(bytes_hash);
            let before = FileUndo {
                path: path.clone(),
                replaced: FilePrior::of(snapshot),
                wrote: Some(wrote.clone()),
                created_dirs: created.to_vec(),
            };
            let entry = match old.filter(|old| old.wrote.is_some() && old.wrote == current_hash) {
                Some(old) => FileUndo {
                    replaced: old.replaced.clone(),
                    created_dirs: old.created_dirs.clone(),
                    ..before.clone()
                },
                None => before.clone(),
            };
            let same = snapshot.bytes() == Some(bytes)
                && snapshot
                    .mode
                    .is_some_and(|current| same_mode(current, mode));
            Ok(Planned {
                content: if same {
                    Content::Keep
                } else {
                    Content::Write {
                        bytes: bytes.to_vec(),
                        mode: Some(mode),
                    }
                },
                // With no change, a rollback has nothing to put back.
                result: vec![journal_change(
                    step,
                    (!same).then_some(Undo::File(before)),
                    Some(Undo::File(entry)),
                )],
            })
        },
        |entries| record(entries),
        |back, _| back == Some(bytes),
    )
}
