//! The `profileBlock` step: one marked block in each shell profile file of
//! this system (contract-startup-check §3). bash and zsh files on macOS and
//! Linux, PowerShell profiles on Windows; the text of another system's
//! shell is ignored. Each file is one edit under `<file>.archestra-lock`,
//! and each gets its own undo entry.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};

use super::{Record, StepCx, journal_entry};
use crate::connect::edit::{self, Content, LockKind, Planned, StepError};
use crate::connect::files;
use crate::connect::journal::JournalEntry;
use crate::connect::paths::ZDOTDIR;
use crate::connect::plan::{ProfileBlock, Step};
use crate::connect::profile::{self, BlockText, Markers, Os, Text};
use crate::connect::undo::{ProfileBlockEntry, Target, Undo};

/// A new profile file: no secret is in it.
const NEW_FILE_MODE: u32 = 0o644;

pub(super) fn apply(
    step: &Step,
    profile: &ProfileBlock,
    cx: &StepCx<'_>,
    record: &mut Record<'_>,
) -> Result<Vec<JournalEntry>, StepError> {
    let markers = Markers::new(&profile.block);
    let mut all: Vec<JournalEntry> = Vec::new();
    for (file, text) in targets(profile, cx)? {
        let old = match cx.old_entry(&Target::Block(file.clone(), profile.block.clone())) {
            Some(Undo::ProfileBlock(old)) => Some(old),
            _ => None,
        };
        let first = all.clone();
        let entries = edit::edit(
            &cx.edit,
            &file,
            LockKind::Archestra,
            |snapshot, created| {
                let failed = |error: profile::ProfileError| StepError::Failed(error.message(&file));
                let current = Text::decode(snapshot.bytes().unwrap_or_default()).map_err(failed)?;
                let put =
                    profile::put(&current.bytes, &markers, text, Os::CURRENT).map_err(failed)?;
                let before = ProfileBlockEntry {
                    file: file.clone(),
                    block: profile.block.clone(),
                    wrote: put.wrote.clone(),
                    replaced: put.replaced.as_deref().map(BlockText::of),
                    added_line_end: put.added_line_end,
                    created_file: snapshot.bytes.is_none(),
                    created_dirs: created.to_vec(),
                };
                // On an update the block still holds what the old setup
                // wrote: the disconnect goes back to before that setup.
                let held = profile::inner_hash(&current.bytes, &markers);
                let entry = match old.filter(|old| held.as_ref() == Some(&old.wrote)) {
                    Some(old) => ProfileBlockEntry {
                        replaced: old.replaced.clone(),
                        added_line_end: old.added_line_end,
                        created_file: old.created_file,
                        created_dirs: old.created_dirs.clone(),
                        ..before.clone()
                    },
                    None => before.clone(),
                };
                let content = if snapshot.bytes.is_some() && put.bytes == current.bytes {
                    Content::Keep
                } else {
                    Content::Write {
                        bytes: Text {
                            encoding: current.encoding,
                            bytes: put.bytes,
                        }
                        .encode(),
                        mode: snapshot.bytes.is_none().then_some(NEW_FILE_MODE),
                    }
                };
                Ok(Planned {
                    content,
                    result: vec![journal_entry(
                        step,
                        Some(Undo::ProfileBlock(before)),
                        Undo::ProfileBlock(entry),
                    )],
                })
            },
            |entries| {
                let mut list = first.clone();
                list.extend_from_slice(entries);
                record(&list)
            },
            |back, entries| {
                entries.iter().all(
                    |entry| match entry.entry.as_ref().map(|entry| &entry.undo) {
                        Some(Undo::ProfileBlock(block)) => {
                            block_holds(back, &markers, &block.wrote)
                        }
                        _ => true,
                    },
                )
            },
        )?;
        all.extend(entries);
    }
    Ok(all)
}

/// The commit check: every block of the step still has its text.
pub(super) fn holds(entries: &[JournalEntry]) -> bool {
    entries.iter().all(
        |entry| match entry.entry.as_ref().map(|entry| &entry.undo) {
            Some(Undo::ProfileBlock(block)) => block_holds(
                std::fs::read(&block.file).ok().as_deref(),
                &Markers::new(&block.block),
                &block.wrote,
            ),
            _ => true,
        },
    )
}

/// The files of this system that get a block, each with its text, after
/// symbolic links and once each.
fn targets<'p>(
    profile: &'p ProfileBlock,
    cx: &StepCx<'_>,
) -> Result<Vec<(PathBuf, &'p str)>, StepError> {
    let home = cx
        .paths
        .home()
        .ok_or_else(|| StepError::Failed("the home folder is not known".to_owned()))?;
    let zdotdir = cx.env.var(ZDOTDIR).map(Path::new);
    let documents = cx.env.documents();
    let mut seen = BTreeSet::new();
    let mut targets = Vec::new();
    for (file, shell) in profile::profile_files(Os::CURRENT, home, zdotdir, &documents) {
        let Some(text) = shell.text(&profile.shells) else {
            continue;
        };
        // A link to a file that is not there fails the step before any
        // file changes: the edit would put a file in the place of the link.
        let real = files::real_path(&file).map_err(|error| match error {
            files::LinkError::Dangling { target } => StepError::DanglingLink {
                link: file.clone(),
                target,
            },
            files::LinkError::Io(source) => StepError::Io {
                file: file.clone(),
                source,
            },
        })?;
        if seen.insert(real.clone()) {
            targets.push((real, text));
        }
    }
    Ok(targets)
}

/// `true` when the bytes of a profile file have a block with this text.
fn block_holds(bytes: Option<&[u8]>, markers: &Markers, wrote: &str) -> bool {
    bytes
        .and_then(|raw| Text::decode(raw).ok())
        .and_then(|text| profile::inner_hash(&text.bytes, markers))
        .is_some_and(|held| held == wrote)
}
