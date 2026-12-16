//! The executors of the step types. Each one journals its undo entries
//! before it changes anything, makes its change by the edit rules
//! ([`super::edit`]), and returns its entries.
//!
//! Every step is idempotent: on a file that already has its result it
//! changes nothing and still returns its entries. On an update an entry
//! takes over what the old receipt's entry for the same target recorded
//! (contract §5, "two before values").

mod command;
mod file_write;
mod json;
mod profile_block;
pub(crate) mod toml;

use super::command::{CommandEnv, CommandRunner};
use super::edit::{EditCx, StepError};
use super::journal::JournalEntry;
use super::paths::{Environment, PathError, Paths};
use super::plan::{Action, AppSpec, NoteLevel, Step};
use super::progress::{Line, Progress};
use super::undo::{Target, Undo, UndoEntry};

pub(crate) use json::{SetState, set_key};

/// Records the complete list of a step's journal entries so far.
pub(crate) type Record<'r> = dyn FnMut(&[JournalEntry]) -> Result<(), StepError> + 'r;

/// What a step needs.
pub(crate) struct StepCx<'a> {
    pub edit: EditCx<'a>,
    pub paths: &'a Paths,
    /// For what a plan does not name: `ZDOTDIR` and the Documents folder.
    pub env: &'a Environment,
    pub runner: &'a dyn CommandRunner,
    pub progress: &'a dyn Progress,
    pub command_env: &'a CommandEnv,
    pub app: &'a AppSpec,
    /// The old receipt's entries (or those of an adopted setup).
    pub old: &'a [UndoEntry],
}

impl StepCx<'_> {
    pub(crate) fn old_entry(&self, target: &Target) -> Option<&Undo> {
        self.old
            .iter()
            .find(|entry| &entry.target() == target)
            .map(|entry| &entry.undo)
    }

    pub(crate) fn path(
        &self,
        path: &super::plan::PathRef,
    ) -> Result<std::path::PathBuf, StepError> {
        self.paths
            .path(path)
            .map_err(|error: PathError| StepError::Failed(error.to_string()))
    }
}

/// An undo entry of `step`.
pub(crate) fn entry_of(step: &Step, undo: Undo) -> UndoEntry {
    UndoEntry {
        step_id: step.id.clone(),
        part: step.part,
        undo,
    }
}

/// A journal entry of `step` that goes into the receipt.
pub(crate) fn journal_entry(step: &Step, before: Option<Undo>, entry: Undo) -> JournalEntry {
    journal_change(step, before, Some(entry))
}

/// A journal entry of `step`: `before` for a rollback, `entry` for the
/// receipt. A change that a disconnect does not undo has no `entry`.
pub(crate) fn journal_change(
    step: &Step,
    before: Option<Undo>,
    entry: Option<Undo>,
) -> JournalEntry {
    JournalEntry {
        step_id: step.id.clone(),
        before: before.map(|undo| entry_of(step, undo)),
        entry: entry.map(|undo| entry_of(step, undo)),
        settled: None,
    }
}

/// Runs one step and returns its journal entries.
pub(crate) fn apply(
    step: &Step,
    cx: &StepCx<'_>,
    record: &mut Record<'_>,
) -> Result<Vec<JournalEntry>, StepError> {
    match &step.action {
        Action::FileWrite(write) => file_write::apply(step, write, cx, record),
        Action::JsonSet(set) => {
            let file = cx.path(&set.file)?;
            set_key(
                step,
                cx,
                &file,
                &set.at,
                &set.value,
                set.if_absent,
                false,
                record,
            )
            .map(|outcome| outcome.entries)
        }
        Action::JsonRemove(remove) => json::remove(step, remove, cx, record),
        Action::JsonListAdd(list) => json::list_add(step, list, cx, record),
        Action::JsonStringLines(lines) => json::string_lines(step, lines, cx, record),
        Action::Command(command) => command::apply(step, command, cx, record),
        Action::ProfileBlock(profile) => profile_block::apply(step, profile, cx, record),
        Action::ClaudeCodeMarketplace(marketplace) => {
            super::marketplace::apply(step, marketplace, cx, record)
        }
        Action::TomlSet(set) => toml::set(step, set, cx, record),
        Action::TomlRemove(remove) => toml::remove(step, remove, cx, record),
        Action::CodexMarketplace(marketplace) => {
            super::codex_marketplace::apply(step, marketplace, cx, record)
        }
        Action::Note(note) => {
            let text = note.text.clone();
            cx.progress.line(match note.level {
                NoteLevel::Ok => Line::Ok(text),
                NoteLevel::Warn => Line::Warn(text),
                NoteLevel::Info => Line::Info(text),
            });
            Ok(Vec::new())
        }
    }
}

/// `true` when the result of a step is still in place: the check of a
/// commit (contract §8, step 7).
pub(crate) fn holds(step: &Step, entries: &[JournalEntry], cx: &StepCx<'_>) -> bool {
    match &step.action {
        Action::FileWrite(write) => cx.path(&write.path).is_ok_and(|path| {
            std::fs::read(path).is_ok_and(|bytes| bytes == write.content.as_bytes())
        }),
        Action::JsonSet(_) | Action::JsonListAdd(_) | Action::JsonStringLines(_) => {
            json::holds(step, entries, cx)
        }
        Action::JsonRemove(remove) => json::removal_holds(remove, cx),
        // A command that failed with a warning made no change to check:
        // running it again would only fail and warn again.
        Action::Command(_) if entries.iter().all(|entry| entry.before.is_none()) => true,
        Action::Command(command) => command.present.as_ref().is_none_or(|present| {
            if cx
                .path(&present.file)
                .is_ok_and(|file| super::toml_text::is_toml(&file))
            {
                toml::key_exists(cx, &present.file, &present.at)
            } else {
                json::key_exists(cx, &present.file, &present.at)
            }
        }),
        Action::ProfileBlock(_) => profile_block::holds(entries),
        Action::ClaudeCodeMarketplace(marketplace) => super::marketplace::holds(marketplace, cx),
        Action::TomlSet(set) => toml::holds(set, cx),
        Action::TomlRemove(remove) => toml::removal_holds(remove, cx),
        Action::CodexMarketplace(marketplace) => super::codex_marketplace::holds(marketplace, cx),
        Action::Note(_) => true,
    }
}
