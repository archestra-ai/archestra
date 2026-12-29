//! One edit of a file (contract §4): every change to a file goes through
//! [`edit`].
//!
//! 1. Read the file fresh, and remember what identifies the bytes.
//! 2. Compute the new bytes and the undo entry from that read.
//! 3. Journal the undo entry.
//! 4. Write the new bytes to a temporary file beside the target.
//! 5. Lock the file for this edit only.
//! 6. Check that the file is still the one of step 1, and rename the
//!    temporary file over it; when it is not, drop the temporary file and
//!    go back to 1.
//! 7. Unlock.
//! 8. Read back with no lock; when the change is gone (another program
//!    saved an older copy), run the edit again. After five runs it fails.
//!
//! The lock is held for step 6 only: a check of the file and a rename.
//! Reading, parsing and computing a big file (Claude Code's `.claude.json`
//! can be many MB) happen before, so Claude Code never waits long for its
//! lock. The check at step 6 is what keeps another writer's change: the
//! rename only replaces the bytes the change was computed from. The rename
//! itself needs the file to be there ([`files::rename_over_existing`]): one
//! that was deleted, even right after the check, does not come back with
//! what it had. The edit goes back to 1 then and finds no file: a setup
//! makes a new one with its own change alone, and its undo entry says so;
//! an undo mostly has nothing left to do.
//!
//! On Windows that rename can fail halfway, or its process can die in it,
//! and the file is then at another name. Every edit puts such a file back
//! before 1 (`finish_replaces`): nothing reads it as deleted, least of all
//! the undo of the run that failed. Something must come back to the file for
//! that. The journal does: a rollback, or the next run, edits each file that
//! it names. An edit of a file that no journal names (a tidy, the sweep of a
//! leftover, an undo with nothing to put back) uses the plain rename there,
//! which fails with the file in its place.

use std::cell::RefCell;
use std::fs;
use std::io;
use std::path::{Path, PathBuf};
use std::sync::Arc;

use thiserror::Error;

use super::files::{self, LinkError, Snapshot};
use super::journal;
use super::json_text::{Document, JsonError};
use super::lock::{DirLock, LockError, LockStats};
use super::progress::{Line, Progress};
use super::toml_text::{TomlDoc, TomlError};
use super::{Hooks, Timings};

/// How many times an edit runs before it fails.
const MAX_RUNS: usize = 5;

/// Why a step (or the undo of one) failed. The messages are for the user.
#[derive(Debug, Error)]
pub enum StepError {
    #[error("{} could not be changed: {source}", file.display())]
    Json { file: PathBuf, source: JsonError },
    #[error("{} could not be changed: {source}", file.display())]
    Toml { file: PathBuf, source: TomlError },
    #[error("{} could not be changed: {source}", file.display())]
    Io { file: PathBuf, source: io::Error },
    #[error("{} is in use by another program: its lock stayed taken", file.display())]
    Locked { file: PathBuf },
    #[error(
        "{} is a link to {}, which is not there, so archestra did not change it. Make that file, or remove the link, then try again",
        link.display(),
        target.display()
    )]
    DanglingLink { link: PathBuf, target: PathBuf },
    #[error(
        "{} kept losing the change, because another program wrote it each time",
        file.display()
    )]
    NotKept { file: PathBuf },
    #[error("{0}")]
    Failed(String),
    #[error("the journal could not be written: {0}")]
    Journal(io::Error),
    /// A test stopped the run as if the process had died.
    #[error("the run stopped on purpose (a test)")]
    Crashed,
    /// A test made a step fail.
    #[error("a step failed on purpose (a test)")]
    Fault,
}

impl StepError {
    pub(crate) fn io(file: &Path) -> impl Fn(io::Error) -> Self + '_ {
        move |source| Self::Io {
            file: file.to_path_buf(),
            source,
        }
    }

    pub(crate) fn toml(file: &Path) -> impl Fn(TomlError) -> Self + '_ {
        move |source| Self::Toml {
            file: file.to_path_buf(),
            source,
        }
    }

    pub(crate) fn json(file: &Path) -> impl Fn(JsonError) -> Self + '_ {
        move |source| Self::Json {
            file: file.to_path_buf(),
            source,
        }
    }
}

/// Which lock folder an edit takes.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub(crate) enum LockKind {
    /// `<file>.lock`: Claude Code's convention.
    Claude,
    /// `<file>.archestra-lock`.
    Archestra,
    /// A whole file the setup owns: no other program writes it.
    None,
}

/// What the edit does to the file.
pub(crate) enum Content {
    Keep,
    /// Writes these bytes; with no mode, the file keeps its own (a new file
    /// gets 0600).
    Write {
        bytes: Vec<u8>,
        mode: Option<u32>,
    },
    Delete,
}

/// The change an edit computed from one read, and what it reports.
pub(crate) struct Planned<T> {
    pub content: Content,
    pub result: T,
}

/// What every edit of a run shares.
pub(crate) struct EditCx<'a> {
    pub timings: &'a Timings,
    pub hooks: &'a Hooks,
    pub stats: &'a Arc<LockStats>,
    pub progress: &'a dyn Progress,
    /// Files from before that could not go back to their names, each a
    /// sentence that says where it is: another program made a new one.
    pub set_aside: &'a RefCell<Vec<String>>,
    /// The home folder and the app of the run whose journal has the entries
    /// of these edits. `None`: they keep no journal.
    pub journal: Option<(&'a Path, &'a str)>,
    /// Runs after the journal entry and before the change.
    pub before_change: &'a dyn Fn() -> Result<(), StepError>,
}

impl EditCx<'_> {
    /// Whether a rollback comes back to `file`, in this run or the next: the
    /// journal on the disk names it now.
    fn comes_back_to(&self, file: &Path) -> bool {
        self.journal.is_some_and(|(home, app)| {
            matches!(journal::load(home, app), Ok(Some(journal)) if journal.puts_back(file))
        })
    }
}

/// One edit of `file`. `compute` gets the fresh read and the folders this
/// edit made; `journal` records its result before the change; `holds` says
/// whether the bytes read back still have the change.
pub(crate) fn edit<T>(
    cx: &EditCx<'_>,
    file: &Path,
    lock: LockKind,
    mut compute: impl FnMut(&Snapshot, &[PathBuf]) -> Result<Planned<T>, StepError>,
    mut journal: impl FnMut(&T) -> Result<(), StepError>,
    holds: impl Fn(Option<&[u8]>, &T) -> bool,
) -> Result<T, StepError> {
    // A link to a file that was moved away names no file.
    finish_replaces(cx, &files::end_of_links(file), lock)?;
    // The journal has the name that the setup knows the file by.
    let named = file;
    let file = files::real_path(file).map_err(|error| match error {
        LinkError::Dangling { target } => StepError::DanglingLink {
            link: file.to_path_buf(),
            target,
        },
        LinkError::Io(source) => StepError::Io {
            file: file.to_path_buf(),
            source,
        },
    })?;
    let io_error = StepError::io(&file);
    let parent = file.parent().map(Path::to_path_buf).unwrap_or_default();
    let mut created = Vec::new();
    if !parent.as_os_str().is_empty() && !parent.is_dir() {
        // No file, and no lock can exist in a missing folder.
        let planned = compute(&Snapshot::missing(), &[])?;
        if !matches!(planned.content, Content::Write { .. }) {
            journal(&planned.result)?;
            return Ok(planned.result);
        }
        created = files::missing_folders(&parent);
        fs::create_dir_all(&parent).map_err(&io_error)?;
    }
    let mut runs = 0;
    loop {
        runs += 1;
        if runs > MAX_RUNS {
            return Err(StepError::NotKept { file: file.clone() });
        }
        // Read, compute and write the temporary file with no lock held.
        let snapshot = Snapshot::read(&file).map_err(&io_error)?;
        let planned = compute(&snapshot, &created)?;
        journal(&planned.result)?;
        let temporary = match planned.content {
            Content::Keep => return Ok(planned.result),
            Content::Delete if snapshot.bytes.is_none() => return Ok(planned.result),
            Content::Delete => {
                (cx.before_change)()?;
                None
            }
            Content::Write { bytes, mode } => {
                (cx.before_change)()?;
                let mode = mode.or(snapshot.mode).unwrap_or(0o600);
                Some(files::write_temporary(&file, &bytes, mode).map_err(&io_error)?)
            }
        };
        let replace = if files::replace_can_stop_halfway() && !cx.comes_back_to(named) {
            Replace::Rename
        } else {
            Replace::OneStep
        };
        let placed = place(cx, &file, lock, &snapshot, temporary.as_deref(), replace);
        if !matches!(placed, Ok(true))
            && let Some(temporary) = &temporary
        {
            // Nothing of this try stays beside the file.
            files::drop_temporary(temporary);
        }
        if !placed? {
            finish_replaces(cx, &file, lock)?;
            continue;
        }
        if temporary.is_some() {
            files::sync_parent(&file);
        }
        if let Some(hook) = &cx.hooks.after_rename {
            hook(&file);
        }
        let back = Snapshot::read(&file).map_err(&io_error)?;
        if holds(back.bytes(), &planned.result) {
            return Ok(planned.result);
        }
        if runs >= MAX_RUNS {
            return Err(StepError::NotKept { file: file.clone() });
        }
        cx.progress.line(Line::Info(format!(
            "Another program changed {} at the same time. archestra makes its change again.",
            file.display()
        )));
    }
}

/// How [`place`] replaces a file that is there. A new file is always renamed
/// to its name.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Replace {
    /// [`files::rename_over_existing`]: a file that was deleted right after
    /// the check does not come back.
    OneStep,
    /// [`files::rename`]: a deleted file can come back, but the file is
    /// always at its name.
    Rename,
}

/// Takes the lock of `file`.
fn hold(cx: &EditCx<'_>, file: &Path, lock: LockKind) -> Result<Option<DirLock>, StepError> {
    let path = match lock {
        LockKind::Claude => with_suffix(file, ".lock"),
        LockKind::Archestra => with_suffix(file, ".archestra-lock"),
        LockKind::None => return Ok(None),
    };
    DirLock::acquire(
        &path,
        cx.timings.edit_lock_wait,
        cx.timings.edit_lock_stale,
        Some(cx.stats.clone()),
    )
    .map(Some)
    .map_err(|error| match error {
        LockError::Busy(_) => StepError::Locked {
            file: file.to_path_buf(),
        },
        LockError::Io { source, .. } => StepError::io(file)(source),
    })
}

/// Puts `file` back when a replace on Windows left it at another name
/// ([`files::unfinished_replaces`]). An error says where it is, and the
/// next edit of the file tries again. When another program made a new file
/// at the name, both stay, and the person hears where the one from before
/// is.
fn finish_replaces(cx: &EditCx<'_>, file: &Path, lock: LockKind) -> Result<(), StepError> {
    if files::unfinished_replaces(file).is_empty() {
        return Ok(());
    }
    let _guard = hold(cx, file, lock)?;
    // Listed again: the run that had the lock can have put it back.
    for temporary in files::unfinished_replaces(file) {
        let stays = files::finish_replace(file, &temporary).map_err(StepError::io(file))?;
        if let Some(aside) = stays {
            let text = format!(
                "Another program made a new {} while archestra changed it. The file from before is at {}.",
                file.display(),
                files::plain(&aside)
            );
            cx.progress.line(Line::Warn(text.clone()));
            cx.set_aside.borrow_mut().push(text);
        }
    }
    Ok(())
}

/// The part of an edit that holds the file's lock: the check that the file
/// is still the bytes `snapshot` read, then the rename of `temporary` over
/// it (or, with no temporary file, its removal). `false`: the file changed
/// since the read, or was deleted up to the moment of the rename, and
/// nothing was done.
fn place(
    cx: &EditCx<'_>,
    file: &Path,
    lock: LockKind,
    snapshot: &Snapshot,
    temporary: Option<&Path>,
    replace: Replace,
) -> Result<bool, StepError> {
    let io_error = StepError::io(file);
    let _guard = hold(cx, file, lock)?;
    if let Some(hook) = &cx.hooks.before_rename {
        hook(file);
    }
    if !snapshot.still_at(file) {
        return Ok(false);
    }
    if let Some(hook) = &cx.hooks.after_check {
        hook(file);
    }
    match temporary {
        Some(temporary) if snapshot.bytes.is_some() && replace == Replace::OneStep => {
            return files::rename_over_existing(temporary, file).map_err(&io_error);
        }
        // The edit makes the file, or nothing would come back to it.
        Some(temporary) => files::rename(temporary, file).map_err(&io_error)?,
        None => match fs::remove_file(file) {
            Ok(()) => {}
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(io_error(error)),
        },
    }
    Ok(true)
}

/// What a JSON edit does with the document it read.
pub(crate) enum JsonChange {
    Keep,
    Write(Box<Document>),
    Delete,
}

impl JsonChange {
    pub(crate) fn write(document: Document) -> Self {
        Self::Write(Box::new(document))
    }
}

/// [`edit`] for a JSON object file: `compute` gets the parsed document (a
/// missing file is `{}`). A file that is not a JSON object fails the edit
/// and changes nothing.
pub(crate) fn json_edit<T>(
    cx: &EditCx<'_>,
    file: &Path,
    lock: LockKind,
    mut compute: impl FnMut(&Document, &Snapshot, &[PathBuf]) -> Result<(JsonChange, T), StepError>,
    journal: impl FnMut(&T) -> Result<(), StepError>,
    holds: impl Fn(&Document, &T) -> bool,
) -> Result<T, StepError> {
    let json_error = StepError::json(file);
    edit(
        cx,
        file,
        lock,
        |snapshot, created| {
            let document =
                Document::parse(snapshot.bytes().unwrap_or_default()).map_err(&json_error)?;
            let (change, result) = compute(&document, snapshot, created)?;
            let content = match change {
                JsonChange::Keep => Content::Keep,
                JsonChange::Write(new) if new.text() == document.text() => Content::Keep,
                JsonChange::Write(new) => Content::Write {
                    bytes: new.into_bytes(),
                    mode: None,
                },
                JsonChange::Delete => Content::Delete,
            };
            Ok(Planned { content, result })
        },
        journal,
        |bytes, result| {
            Document::parse(bytes.unwrap_or_default())
                .is_ok_and(|document| holds(&document, result))
        },
    )
}

/// `path` with `suffix` after its file name.
pub(crate) fn with_suffix(path: &Path, suffix: &str) -> PathBuf {
    let mut name = path.file_name().unwrap_or_default().to_owned();
    name.push(suffix);
    path.with_file_name(name)
}

/// What a TOML edit does with the document it read.
pub(crate) enum TomlChange {
    Keep,
    Write(Box<TomlDoc>),
    Delete,
}

impl TomlChange {
    pub(crate) fn write(document: TomlDoc) -> Self {
        Self::Write(Box::new(document))
    }
}

/// [`edit`] for a TOML file (Codex's `config.toml`): `compute` gets the
/// parsed document (a missing file is empty). A file that is not TOML
/// fails the edit and changes nothing.
pub(crate) fn toml_edit<T>(
    cx: &EditCx<'_>,
    file: &Path,
    lock: LockKind,
    mut compute: impl FnMut(&TomlDoc, &Snapshot, &[PathBuf]) -> Result<(TomlChange, T), StepError>,
    journal: impl FnMut(&T) -> Result<(), StepError>,
    holds: impl Fn(&TomlDoc, &T) -> bool,
) -> Result<T, StepError> {
    let toml_error = StepError::toml(file);
    edit(
        cx,
        file,
        lock,
        |snapshot, created| {
            let document =
                TomlDoc::parse(snapshot.bytes().unwrap_or_default()).map_err(&toml_error)?;
            let (change, result) = compute(&document, snapshot, created)?;
            let content = match change {
                TomlChange::Keep => Content::Keep,
                TomlChange::Write(new) if new.text() == document.text() => Content::Keep,
                TomlChange::Write(new) => Content::Write {
                    bytes: new.into_bytes(),
                    mode: None,
                },
                TomlChange::Delete => Content::Delete,
            };
            Ok(Planned { content, result })
        },
        journal,
        |bytes, result| {
            TomlDoc::parse(bytes.unwrap_or_default()).is_ok_and(|document| holds(&document, result))
        },
    )
}
