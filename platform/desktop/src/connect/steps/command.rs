//! The `command` step: the app's own command (or `git`), found on `PATH`
//! and run with no shell and no lock held. Its undo entry is journaled
//! before it runs.

use super::{Record, StepCx, journal_entry};
use crate::connect::command::redact_all;
use crate::connect::edit::StepError;
use crate::connect::journal::JournalEntry;
use crate::connect::plan::{CommandStep, OnFailure, Step};
use crate::connect::progress::Line;
use crate::connect::undo::{
    CommandEntry, StoredCommandUndo, StoredKey, StoredRemoval, Target, Undo, show_output,
};

pub(super) fn apply(
    step: &Step,
    command: &CommandStep,
    cx: &StepCx<'_>,
    record: &mut Record<'_>,
) -> Result<Vec<JournalEntry>, StepError> {
    let present = match &command.present {
        Some(present) => Some(StoredKey {
            file: cx.path(&present.file)?,
            at: present.at.clone(),
        }),
        None => None,
    };
    let mut cleanup = Vec::new();
    for removal in &command.undo.cleanup {
        cleanup.push(StoredRemoval {
            file: cx.path(&removal.file)?,
            at: removal.at.clone(),
            when: removal.when.clone(),
        });
    }
    let undo = StoredCommandUndo {
        argv: command.undo.argv.clone(),
        cleanup,
    };
    let old = match cx.old_entry(&Target::Step(step.id.clone())) {
        Some(Undo::Command(old)) => Some(old),
        _ => None,
    };
    let present_before = present.as_ref().map(StoredKey::exists);
    // For a rollback: the result was there before this run (an earlier
    // setup's, when nothing tells).
    let before = CommandEntry {
        was_present: present_before.unwrap_or(old.is_some()),
        undo: undo.clone(),
        present: present.clone(),
    };
    // For a disconnect: the result was there before the first setup.
    let entry = CommandEntry {
        // An earlier setup's plugin, which no receipt keeps, is the setup's.
        was_present: old.map_or(
            present_before.unwrap_or(false) && !cx.earlier.found(step.part),
            |old| old.was_present,
        ),
        ..before.clone()
    };
    let entries = vec![journal_entry(
        step,
        Some(Undo::Command(before)),
        Undo::Command(entry),
    )];
    record(&entries)?;
    (cx.edit.before_change)()?;

    let shown = redact_all(&command.argv, &command.redact).join(" ");
    let failure = match cx.runner.find(&command.argv[0], cx.command_env) {
        None => Some(format!(
            "archestra could not find `{}` on the PATH",
            command.argv[0]
        )),
        Some(program) => match cx.runner.run(&program, &command.argv[1..], cx.command_env) {
            Err(error) => Some(format!("`{shown}` could not start: {error}")),
            Ok(output) => {
                show_output(cx.progress, &output.output, &command.redact);
                if !output.success {
                    Some(match output.code {
                        Some(code) => format!("`{shown}` failed with exit code {code}"),
                        None => format!("`{shown}` failed"),
                    })
                } else {
                    present
                        .as_ref()
                        .filter(|present| !present.exists())
                        .map(|present| {
                            format!(
                                "`{shown}` reported success, but `{}` is not in {}",
                                present.at.join("."),
                                present.file.display()
                            )
                        })
                }
            }
        },
    };
    match (failure, &command.on_failure) {
        (None, _) => Ok(entries),
        (Some(_), Some(OnFailure { warn })) => {
            cx.progress.line(Line::Warn(warn.clone()));
            // Nothing new to undo. An earlier setup's result stays the
            // setup's, so that the update does not remove it.
            let kept: Vec<JournalEntry> = old
                .map(|old| journal_entry(step, None, Undo::Command(old.clone())))
                .into_iter()
                .collect();
            record(&kept)?;
            Ok(kept)
        }
        (Some(reason), None) => Err(StepError::Failed(reason)),
    }
}
