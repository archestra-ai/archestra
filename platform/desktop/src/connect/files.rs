//! File operations of a run: what identifies the bytes of a file, writes
//! through a temporary file, file modes, and the folders a run makes and
//! removes.
//!
//! Modes are Unix permission bits. On Windows they are not set: files in
//! the user's profile get the profile's own access list, which only the
//! user (and the system's administrators) can read.

use std::fs;
use std::io::{self, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicU64, Ordering};
use std::time::SystemTime;

use crate::program::sha256_hex;

/// The bytes of a file at one moment, and what identifies them.
#[derive(Debug, Clone)]
pub(crate) struct Snapshot {
    /// `None`: there is no file.
    pub bytes: Option<Vec<u8>>,
    /// The permission bits (Unix).
    pub mode: Option<u32>,
    identity: Option<Identity>,
}

/// Length, modification time, the file's inode on Unix, and the SHA-256.
#[derive(Debug, Clone, PartialEq, Eq)]
struct Identity {
    len: u64,
    modified: Option<SystemTime>,
    #[cfg(unix)]
    inode: (u64, u64),
    sha256: String,
}

impl Snapshot {
    pub fn missing() -> Self {
        Self {
            bytes: None,
            mode: None,
            identity: None,
        }
    }

    /// Reads a file. No file is a snapshot with no bytes.
    pub fn read(path: &Path) -> io::Result<Self> {
        let mut file = match fs::File::open(path) {
            Ok(file) => file,
            Err(error) if error.kind() == io::ErrorKind::NotFound => return Ok(Self::missing()),
            Err(error) => return Err(error),
        };
        let metadata = file.metadata()?;
        if metadata.is_dir() {
            return Err(io::Error::other(format!("{} is a folder", path.display())));
        }
        let mut bytes = Vec::with_capacity(usize::try_from(metadata.len()).unwrap_or(0));
        file.read_to_end(&mut bytes)?;
        let identity = Identity {
            len: metadata.len(),
            modified: metadata.modified().ok(),
            #[cfg(unix)]
            inode: {
                use std::os::unix::fs::MetadataExt;
                (metadata.dev(), metadata.ino())
            },
            sha256: sha256_hex(&bytes),
        };
        Ok(Self {
            bytes: Some(bytes),
            mode: Some(mode_of(&metadata)),
            identity: Some(identity),
        })
    }

    /// `true` when both are the same bytes of the same file (or both are no
    /// file).
    #[cfg(test)]
    pub fn same_as(&self, other: &Self) -> bool {
        self.identity == other.identity
    }

    /// `true` when the file at `path` is still the one this snapshot read:
    /// the same length, time and inode, and the same bytes. It runs under a
    /// lock that Claude Code waits for, so it compares the bytes directly
    /// rather than hashing them, and stops at the first difference.
    pub fn still_at(&self, path: &Path) -> bool {
        let Some(identity) = &self.identity else {
            return matches!(fs::metadata(path), Err(error) if error.kind() == io::ErrorKind::NotFound);
        };
        let Ok(mut file) = fs::File::open(path) else {
            return false;
        };
        let Ok(metadata) = file.metadata() else {
            return false;
        };
        #[cfg(unix)]
        let same_inode = {
            use std::os::unix::fs::MetadataExt;
            (metadata.dev(), metadata.ino()) == identity.inode
        };
        #[cfg(not(unix))]
        let same_inode = true;
        if !same_inode
            || metadata.len() != identity.len
            || metadata.modified().ok() != identity.modified
        {
            return false;
        }
        let Some(bytes) = &self.bytes else {
            return false;
        };
        let mut now = Vec::with_capacity(bytes.len());
        file.read_to_end(&mut now).is_ok() && now == *bytes
    }

    pub fn bytes(&self) -> Option<&[u8]> {
        self.bytes.as_deref()
    }
}

/// The permission bits of a file (Unix). On Windows: 0600, the mode a
/// private file has in a receipt.
pub(crate) fn mode_of(metadata: &fs::Metadata) -> u32 {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        metadata.permissions().mode() & 0o7777
    }
    #[cfg(windows)]
    {
        let _ = metadata;
        0o600
    }
}

/// Sets the permission bits of a file (Unix only).
pub(crate) fn set_mode(path: &Path, mode: u32) -> io::Result<()> {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        fs::set_permissions(path, fs::Permissions::from_mode(mode))
    }
    #[cfg(windows)]
    {
        let _ = (path, mode);
        Ok(())
    }
}

/// `true` when two modes are the same for this system (always on Windows).
pub(crate) fn same_mode(a: u32, b: u32) -> bool {
    cfg!(windows) || a == b
}

/// A new temporary file beside `path` with `bytes` and `mode`, synced to
/// the disk.
pub(crate) fn write_temporary(path: &Path, bytes: &[u8], mode: u32) -> io::Result<PathBuf> {
    static COUNTER: AtomicU64 = AtomicU64::new(0);
    let mut name = path.file_name().unwrap_or_default().to_owned();
    name.push(format!(
        ".{}.{}.archestra-tmp",
        std::process::id(),
        COUNTER.fetch_add(1, Ordering::Relaxed)
    ));
    let temporary = path.with_file_name(name);
    let written = (|| {
        let mut options = fs::OpenOptions::new();
        options.write(true).create_new(true);
        #[cfg(unix)]
        {
            use std::os::unix::fs::OpenOptionsExt;
            options.mode(0o600);
        }
        let mut file = options.open(&temporary)?;
        file.write_all(bytes)?;
        // The umask can take bits away at the open; set them exactly.
        set_mode(&temporary, mode)?;
        file.sync_all()
    })();
    match written {
        Ok(()) => Ok(temporary),
        Err(error) => {
            let _ = fs::remove_file(&temporary);
            Err(error)
        }
    }
}

/// Removes the temporary files beside these files that a process left when
/// it died between the write and the rename. An edit of a link writes beside
/// the file that the link names. The file of a process that is still running
/// stays, as does every file of this process, and one that a moved file
/// waits for ([`drop_temporary`]).
pub(crate) fn remove_dead_temporaries(files: &[PathBuf]) {
    let mut folders: Vec<PathBuf> = files
        .iter()
        .flat_map(|file| [file.clone(), end_of_links(file)])
        .filter_map(|file| file.parent().map(Path::to_path_buf))
        .collect();
    folders.sort();
    folders.dedup();
    for folder in folders {
        let Ok(entries) = fs::read_dir(folder) else {
            continue;
        };
        for entry in entries.flatten() {
            let name = entry.file_name();
            let Some((_, pid)) = name.to_str().and_then(temporary_parts) else {
                continue;
            };
            let is_file = entry.file_type().is_ok_and(|kind| kind.is_file());
            if is_file && pid != std::process::id() && !is_running(pid) {
                drop_temporary(&entry.path());
            }
        }
    }
}

/// The temporary files beside `path` whose replace on Windows left `path`
/// without its file ([`put_back`]), because it failed or its process died:
/// the file from before is still at [`aside_of`] each of them. Only under
/// the lock of the file it is certain that no replace is just at it. A
/// replace that is done has no temporary file any more. An old copy alone
/// is not listed: the person can have deleted the file since.
pub(crate) fn unfinished_replaces(path: &Path) -> Vec<PathBuf> {
    // The exchange of the other systems has no halfway.
    if !cfg!(any(windows, test)) {
        return Vec::new();
    }
    let (Some(folder), Some(file)) = (path.parent(), path.file_name()) else {
        return Vec::new();
    };
    // The full form of a path has no length limit.
    let Ok(entries) = fs::canonicalize(folder).and_then(fs::read_dir) else {
        return Vec::new();
    };
    entries
        .flatten()
        .filter(|entry| {
            let name = entry.file_name();
            let parts = name.to_str().and_then(temporary_parts);
            parts.is_some_and(|(of, _)| file == of)
        })
        .map(|entry| entry.path())
        .filter(|temporary| aside_of(temporary).exists())
        .collect()
}

/// Ends a replace that [`unfinished_replaces`] lists for `path`: its file
/// goes back to its name. When another program made a new file there, the
/// one from before stays where it is, and this gives its path. An error says
/// where the file is, and leaves all as it is for the next try.
pub(crate) fn finish_replace(path: &Path, temporary: &Path) -> io::Result<Option<PathBuf>> {
    let path = temporary.with_file_name(path.file_name().unwrap_or_default());
    let aside = aside_of(temporary);
    let cause = io::Error::other("an earlier replace did not end");
    let end = put_back(temporary, &path, &aside, cause)?;
    let _ = fs::remove_file(temporary);
    Ok(matches!(end, Exchange::Gone).then_some(aside))
}

/// Removes a temporary file that did not get its place. One whose replace
/// moved the file away stays: it tells the next edit of the file to put
/// that file back ([`unfinished_replaces`]).
pub(crate) fn drop_temporary(temporary: &Path) {
    if aside_of(temporary).exists() {
        return;
    }
    let _ = fs::remove_file(temporary);
}

/// A path as a person writes it: without what the full form of a path on
/// Windows starts with.
pub(crate) fn plain(path: &Path) -> String {
    let text = path.display().to_string();
    match text.strip_prefix(r"\\?\") {
        Some(rest) if !rest.starts_with("UNC") => rest.to_owned(),
        _ => text,
    }
}

/// Where a replace on Windows moves the old file while the new one is still
/// at `temporary`.
fn aside_of(temporary: &Path) -> PathBuf {
    let mut aside = temporary.as_os_str().to_owned();
    aside.push(".old");
    PathBuf::from(aside)
}

/// The file and the process in the name of a temporary file that
/// [`write_temporary`] made: `<name>.<pid>.<n>.archestra-tmp`.
fn temporary_parts(name: &str) -> Option<(&str, u32)> {
    let rest = name.strip_suffix(".archestra-tmp")?;
    let (rest, counter) = rest.rsplit_once('.')?;
    let (file, pid) = rest.rsplit_once('.')?;
    counter.parse::<u64>().ok()?;
    (!file.is_empty()).then_some(())?;
    Some((file, pid.parse().ok()?))
}

/// `false` only when no process has this id.
#[cfg(unix)]
pub(crate) fn is_running(pid: u32) -> bool {
    use rustix::process::{Pid, test_kill_process};
    let Some(pid) = i32::try_from(pid).ok().and_then(Pid::from_raw) else {
        return true;
    };
    // Another user's process answers "not permitted": it is running.
    !matches!(test_kill_process(pid), Err(rustix::io::Errno::SRCH))
}

/// `false` only when no process has this id, or its process has ended.
#[cfg(windows)]
pub(crate) fn is_running(pid: u32) -> bool {
    use std::os::windows::io::AsRawHandle;

    use windows_sys::Win32::Foundation::{ERROR_INVALID_PARAMETER, FALSE, STILL_ACTIVE};
    use windows_sys::Win32::System::Threading::{
        GetExitCodeProcess, OpenProcess, PROCESS_QUERY_LIMITED_INFORMATION,
    };

    use crate::bridge::win32::owned_handle;

    // SAFETY: plain values; the handle it returns is owned below.
    let handle = unsafe { OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, FALSE, pid) };
    let process = match owned_handle(handle) {
        Ok(process) => process,
        // No process has this id. Any other refusal, such as the process
        // of another user, means it is there.
        Err(error) => return error.raw_os_error() != Some(ERROR_INVALID_PARAMETER as i32),
    };
    let mut code = 0u32;
    // SAFETY: the handle is open for queries, and `code` is a valid place
    // for the answer.
    let answered = unsafe { GetExitCodeProcess(process.as_raw_handle(), &mut code) } != FALSE;
    // A process that cannot be asked counts as running. One that ended
    // with the code 259 does too: it is the code of a running process.
    !answered || code == STILL_ACTIVE as u32
}

/// Puts a temporary file in the place of `path` in one rename, and syncs
/// the folder (Unix) so that the rename survives a power loss.
pub(crate) fn rename_into_place(temporary: &Path, path: &Path) -> io::Result<()> {
    if let Err(error) = rename(temporary, path) {
        let _ = fs::remove_file(temporary);
        return Err(error);
    }
    sync_parent(path);
    Ok(())
}

/// Puts a temporary file in the place of `path` in one rename. An edit
/// does this under the file's lock, and syncs the folder after the lock.
pub(crate) fn rename(temporary: &Path, path: &Path) -> io::Result<()> {
    fs::rename(temporary, path)
}

/// Puts a temporary file in the place of the file at `path`, in one step
/// that needs that file to be there. `false`: the file is gone (it was
/// deleted, even a moment ago), none is made, and the temporary file is
/// still there; the caller reads `path` again. [`rename`] makes the file
/// again in that case, and no check before it can help: the file can be
/// deleted after the check. A delete that meets the exchange itself can
/// fail on macOS ("no such file"), and the file stays then; one that
/// succeeded there is never undone.
///
/// An error does not say that `path` still has its file: on Windows it can
/// be under another name, which the error gives then ([`put_back`]).
pub(crate) fn rename_over_existing(temporary: &Path, path: &Path) -> io::Result<bool> {
    #[cfg(test)]
    use tests::exchange_unless_it_fails as exchange;
    match exchange(temporary, path)? {
        Exchange::Done => return Ok(true),
        Exchange::Gone => return Ok(false),
        // Some file systems (a network folder) cannot do it: a check and a
        // rename are the best there is.
        Exchange::Unable(error) => {
            tracing::debug!(%error, file = %path.display(), "no exchange of files");
        }
    }
    if matches!(fs::metadata(path), Err(error) if error.kind() == io::ErrorKind::NotFound) {
        return Ok(false);
    }
    rename(temporary, path).map(|()| true)
}

/// Whether [`rename_over_existing`] can fail with the file at another name
/// ([`put_back`]): only on Windows.
pub(crate) fn replace_can_stop_halfway() -> bool {
    #[cfg(test)]
    if tests::REPLACE_FAILS.get() {
        return true;
    }
    cfg!(windows)
}

/// What [`exchange`] did.
#[derive(Debug)]
enum Exchange {
    Done,
    /// The file to replace is gone, and what is at `path` now, nothing or a
    /// new file, was left alone.
    Gone,
    /// It cannot be done here, and nothing changed.
    Unable(io::Error),
}

impl Exchange {
    /// After a failure that changed nothing.
    fn not_done(error: io::Error) -> Self {
        if error.kind() == io::ErrorKind::NotFound {
            Self::Gone
        } else {
            Self::Unable(error)
        }
    }
}

/// Gives `path` the file `temporary` and removes the file that was there.
/// An error is the one end that leaves `path` without the file it had
/// (Windows only, [`put_back`]).
#[cfg(unix)]
fn exchange(temporary: &Path, path: &Path) -> io::Result<Exchange> {
    use rustix::fs::{CWD, RenameFlags, renameat_with};
    if let Err(error) = renameat_with(CWD, temporary, CWD, path, RenameFlags::EXCHANGE) {
        return Ok(Exchange::not_done(error.into()));
    }
    // The temporary name has the file that was replaced now.
    let _ = fs::remove_file(temporary);
    Ok(Exchange::Done)
}

/// Gives `path` the file `temporary` and removes the file that was there.
/// An error is the one end that leaves `path` without the file it had
/// ([`put_back`]).
#[cfg(windows)]
fn exchange(temporary: &Path, path: &Path) -> io::Result<Exchange> {
    use windows_sys::Win32::Foundation::{ERROR_UNABLE_TO_MOVE_REPLACEMENT_2, FALSE};
    use windows_sys::Win32::Storage::FileSystem::{
        REPLACEFILE_IGNORE_ACL_ERRORS, REPLACEFILE_IGNORE_MERGE_ERRORS, ReplaceFileW,
    };

    use crate::bridge::win32::wide;

    // The full form of a path has no length limit.
    let (path, temporary) = match (fs::canonicalize(path), fs::canonicalize(temporary)) {
        (Ok(path), Ok(temporary)) => (path, temporary),
        (Err(error), _) | (_, Err(error)) => return Ok(Exchange::not_done(error)),
    };
    // Windows moves the file that was there to this name first. It is not
    // the name of a temporary file: should this process die right then, it
    // is the only copy, and the next edit of the file puts it back.
    let aside = aside_of(&temporary);
    // SAFETY: the three names are NUL-terminated and live for the call; the
    // last two parameters are reserved.
    let replaced = unsafe {
        ReplaceFileW(
            wide(&path).as_ptr(),
            wide(&temporary).as_ptr(),
            wide(&aside).as_ptr(),
            REPLACEFILE_IGNORE_MERGE_ERRORS | REPLACEFILE_IGNORE_ACL_ERRORS,
            std::ptr::null(),
            std::ptr::null(),
        )
    };
    if replaced != FALSE {
        remove_aside(&aside);
        return Ok(Exchange::Done);
    }
    let error = io::Error::last_os_error();
    // The one failure after which the file is not at its own name.
    if error.raw_os_error() == Some(ERROR_UNABLE_TO_MOVE_REPLACEMENT_2 as i32) {
        return put_back(&temporary, &path, &aside, error);
    }
    Ok(Exchange::not_done(error))
}

/// How often, and how long apart, a file that another program holds for a
/// moment (a scanner) is tried again.
pub(crate) const HELD_TRIES: usize = 5;
const HELD_PAUSE: std::time::Duration = std::time::Duration::from_millis(20);

/// After a replace that moved the file of `path` to `aside` and then failed
/// (`cause`): `path` is empty, and nobody deleted its file. Puts the file
/// back, or puts `temporary` there when `aside` cannot be moved (a scanner
/// holds it). A file that another program made at `path` meanwhile stays,
/// and only that is [`Exchange::Gone`]: it can have less in it than the file
/// of before, so `aside` stays too, and the log names it. When nothing works
/// for a moment, the error names `aside`, which keeps the file: the next edit
/// of the file tries again ([`unfinished_replaces`]).
fn put_back(temporary: &Path, path: &Path, aside: &Path, cause: io::Error) -> io::Result<Exchange> {
    #[cfg(test)]
    use tests::rename_unless_refused as rename_to_empty;
    let is_taken = |error: &io::Error| error.kind() == io::ErrorKind::AlreadyExists;
    let mut tries = 0;
    loop {
        let held = match rename_to_empty(aside, path) {
            Ok(()) => return Ok(Exchange::Unable(cause)),
            Err(error) if is_taken(&error) => break,
            Err(error) => error,
        };
        match rename_to_empty(temporary, path) {
            Ok(()) => {
                remove_aside(aside);
                return Ok(Exchange::Done);
            }
            Err(error) if is_taken(&error) => break,
            Err(_) => {}
        }
        tries += 1;
        if tries == HELD_TRIES {
            // Still true once the file is back: the message of a run can
            // have both.
            return Err(io::Error::other(format!(
                "another program held it ({held}), and it was moved to {}",
                plain(aside)
            )));
        }
        std::thread::sleep(HELD_PAUSE);
    }
    tracing::warn!(
        file = %path.display(),
        kept = %aside.display(),
        "another program made a new file during the replace: the file from before is kept"
    );
    Ok(Exchange::Gone)
}

/// [`rename`] that fails with `AlreadyExists` when there is a file at `to`.
#[cfg(windows)]
fn rename_to_empty(from: &Path, to: &Path) -> io::Result<()> {
    use windows_sys::Win32::Foundation::FALSE;
    use windows_sys::Win32::Storage::FileSystem::MoveFileExW;

    use crate::bridge::win32::wide;

    // SAFETY: both names are NUL-terminated and live for the call. With no
    // flag it does not replace a file.
    if unsafe { MoveFileExW(wide(from).as_ptr(), wide(to).as_ptr(), 0) } == FALSE {
        return Err(io::Error::last_os_error());
    }
    Ok(())
}

/// [`rename`] that fails with `AlreadyExists` when there is a file at `to`.
#[cfg(unix)]
fn rename_to_empty(from: &Path, to: &Path) -> io::Result<()> {
    use rustix::fs::{CWD, RenameFlags, renameat_with};
    Ok(renameat_with(CWD, from, CWD, to, RenameFlags::NOREPLACE)?)
}

/// Removes the old copy that a replace left at `aside`. It can hold secrets
/// and no cleanup looks for it, so one that stays is logged.
fn remove_aside(aside: &Path) {
    let mut tries = 0;
    while let Err(error) = fs::remove_file(aside) {
        if error.kind() == io::ErrorKind::NotFound {
            return;
        }
        tries += 1;
        if tries == HELD_TRIES {
            tracing::warn!(%error, file = %aside.display(), "an old copy of the file stays");
            return;
        }
        std::thread::sleep(HELD_PAUSE);
    }
}

/// Syncs the folder of `path` (Unix), so that a rename in it survives a
/// power loss. Best effort: the rename is done either way.
pub(crate) fn sync_parent(path: &Path) {
    #[cfg(unix)]
    if let Some(parent) = path.parent() {
        let _ = fs::File::open(parent).and_then(|folder| folder.sync_all());
    }
    #[cfg(not(unix))]
    let _ = path;
}

/// Writes a file that only the user reads (receipts, the journal): a
/// temporary file with mode 0600, a sync and a rename. Missing folders are
/// made.
pub(crate) fn write_private(path: &Path, bytes: &[u8]) -> io::Result<()> {
    if let Some(parent) = path.parent() {
        fs::create_dir_all(parent)?;
    }
    let temporary = write_temporary(path, bytes, 0o600)?;
    rename_into_place(&temporary, path)
}

/// The folders from the top down that are missing above (and including)
/// `folder`.
pub(crate) fn missing_folders(folder: &Path) -> Vec<PathBuf> {
    let mut missing: Vec<PathBuf> = folder
        .ancestors()
        .take_while(|ancestor| !ancestor.as_os_str().is_empty() && !ancestor.exists())
        .map(Path::to_path_buf)
        .collect();
    missing.reverse();
    missing
}

/// Removes the folders that are empty, the deepest first. A folder that has
/// something in it, or is gone, stays as it is.
pub(crate) fn remove_empty_folders(folders: &[PathBuf]) {
    let mut folders: Vec<&PathBuf> = folders.iter().collect();
    folders.sort_by_key(|folder| std::cmp::Reverse(folder.components().count()));
    for folder in folders {
        // `remove_dir` removes only an empty folder.
        let _ = fs::remove_dir(folder);
    }
}

/// The SHA-256 of bytes, as undo entries keep it.
pub(crate) fn bytes_hash(bytes: &[u8]) -> String {
    sha256_hex(bytes)
}

/// Why the file behind a symbolic link cannot be changed.
#[derive(Debug)]
pub(crate) enum LinkError {
    /// The link points at a file that is not there (a dotfiles folder that
    /// is not cloned or not mounted yet). Writing would replace the link.
    Dangling {
        target: PathBuf,
    },
    Io(io::Error),
}

/// The file a path names, through symbolic links, so that an edit
/// replaces the file and keeps the link. A path that does not exist is
/// its own. A link whose file is not there is an error: an edit must not
/// put a file in the place of the user's link.
pub(crate) fn real_path(path: &Path) -> Result<PathBuf, LinkError> {
    match fs::symlink_metadata(path) {
        Ok(metadata) if metadata.file_type().is_symlink() => match fs::canonicalize(path) {
            Ok(real) => Ok(real),
            Err(error) if error.kind() == io::ErrorKind::NotFound => Err(LinkError::Dangling {
                target: fs::read_link(path).unwrap_or_default(),
            }),
            Err(error) => Err(LinkError::Io(error)),
        },
        _ => Ok(path.to_path_buf()),
    }
}

/// The file that a path names through symbolic links, also when that file
/// is not there: a run that died in a replace on Windows moved it away.
pub(crate) fn end_of_links(path: &Path) -> PathBuf {
    let mut end = path.to_path_buf();
    // Links can name each other in a circle.
    for _ in 0..40 {
        let Ok(target) = fs::read_link(&end) else {
            break;
        };
        end = end.parent().unwrap_or(Path::new("")).join(target);
    }
    end
}

#[cfg(test)]
pub(crate) mod tests {
    use super::*;

    thread_local! {
        /// How many more moves of [`put_back`] fail on this thread, as they
        /// do while another program holds the file. A try is two moves.
        pub(crate) static REFUSED_MOVES: std::cell::Cell<usize> =
            const { std::cell::Cell::new(0) };
        /// The next replace on this thread moves the file away and fails, as
        /// one on Windows can.
        pub(crate) static REPLACE_FAILS: std::cell::Cell<bool> =
            const { std::cell::Cell::new(false) };
    }

    pub(super) fn exchange_unless_it_fails(temporary: &Path, path: &Path) -> io::Result<Exchange> {
        if !REPLACE_FAILS.take() {
            return exchange(temporary, path);
        }
        let aside = aside_of(temporary);
        fs::rename(path, &aside)?;
        put_back(temporary, path, &aside, io::Error::other("it failed"))
    }

    pub(super) fn rename_unless_refused(from: &Path, to: &Path) -> io::Result<()> {
        let refused = REFUSED_MOVES.get();
        if refused > 0 {
            REFUSED_MOVES.set(refused - 1);
            return Err(io::Error::other("refused"));
        }
        rename_to_empty(from, to)
    }

    #[test]
    fn a_snapshot_sees_a_replaced_file() {
        let dir = tempfile::tempdir().expect("dir");
        let path = dir.path().join("a.json");
        assert!(
            Snapshot::read(&path)
                .expect("read")
                .same_as(&Snapshot::missing())
        );
        fs::write(&path, "{}").expect("write");
        let first = Snapshot::read(&path).expect("read");
        assert_eq!(first.bytes(), Some(&b"{}"[..]));
        assert!(first.same_as(&Snapshot::read(&path).expect("read")));
        // Same length, other bytes, put in place by a rename.
        let temporary = write_temporary(&path, b"[]", 0o644).expect("temp");
        rename_into_place(&temporary, &path).expect("rename");
        assert!(!first.same_as(&Snapshot::read(&path).expect("read")));
    }

    /// A file that is deleted right before the rename stays deleted; one
    /// that is there is replaced, and nothing else stays in the folder.
    #[test]
    fn a_rename_over_an_existing_file_makes_no_new_file() {
        let dir = tempfile::tempdir().expect("dir");
        let path = dir.path().join("a.json");
        let names = || {
            let mut names: Vec<_> = fs::read_dir(dir.path())
                .expect("read")
                .map(|entry| entry.expect("entry").path())
                .collect();
            names.sort();
            names
        };
        let temporary = write_temporary(&path, b"new", 0o600).expect("temp");
        assert!(!rename_over_existing(&temporary, &path).expect("no file"));
        assert_eq!(names(), std::slice::from_ref(&temporary));

        fs::write(&path, "old").expect("write");
        assert!(rename_over_existing(&temporary, &path).expect("a file"));
        assert_eq!(fs::read_to_string(&path).expect("read"), "new");
        assert_eq!(names(), std::slice::from_ref(&path));

        // The system does it in one step, not with the check and the rename.
        // The temporary folder of a Unix may be on a file system that cannot.
        let temporary = write_temporary(&path, b"newer", 0o600).expect("temp");
        let end = exchange(&temporary, &path);
        if cfg!(unix) && matches!(end, Ok(Exchange::Unable(_))) {
            return;
        }
        assert!(matches!(end, Ok(Exchange::Done)), "{end:?}");
        assert_eq!(fs::read_to_string(&path).expect("read"), "newer");
        assert_eq!(names(), std::slice::from_ref(&path));
    }

    /// Windows moved the file away and could not put the new one in its
    /// place: the empty place is never read as a file that was deleted.
    #[test]
    fn a_file_that_a_failed_replace_moved_away_is_not_lost() {
        let dir = tempfile::tempdir().expect("dir");
        let path = dir.path().join("a.json");
        let temporary = dir.path().join("a.json.1.0.archestra-tmp");
        let aside = dir.path().join("a.json.1.0.archestra-tmp.old");
        let cause = || io::Error::other("the replace failed");
        let text = |path: &Path| fs::read_to_string(path).expect("read");

        // The file goes back, and all is as before the replace.
        fs::write(&aside, "old").expect("write");
        fs::write(&temporary, "new").expect("write");
        let end = put_back(&temporary, &path, &aside, cause());
        assert!(matches!(end, Ok(Exchange::Unable(_))), "{end:?}");
        assert_eq!(text(&path), "old");
        assert_eq!(text(&temporary), "new");
        assert!(!aside.exists());

        // It cannot be moved: the new file takes the place.
        fs::remove_file(&path).expect("remove");
        let end = put_back(&temporary, &path, &aside, cause());
        assert!(matches!(end, Ok(Exchange::Done)), "{end:?}");
        assert_eq!(text(&path), "new");

        // Another program made the file meanwhile: it stays, and so does the
        // file of before, which can have more in it.
        fs::write(&path, "saved").expect("write");
        fs::write(&aside, "old").expect("write");
        fs::write(&temporary, "new").expect("write");
        let end = put_back(&temporary, &path, &aside, cause());
        assert!(matches!(end, Ok(Exchange::Gone)), "{end:?}");
        assert_eq!(text(&path), "saved");
        assert_eq!(text(&aside), "old");

        // Neither can take the place (its folder is not there): an error
        // that says where the file is, and the file stays there.
        fs::write(&aside, "old").expect("write");
        let path = dir.path().join("gone").join("a.json");
        let error = put_back(&temporary, &path, &aside, cause()).expect_err("no place");
        assert!(
            error.to_string().contains(&aside.display().to_string()),
            "{error}"
        );
        assert_ne!(error.kind(), io::ErrorKind::NotFound);
        assert_eq!(text(&aside), "old");
    }

    #[test]
    fn private_files_have_mode_0600_and_folders_are_tracked() {
        let dir = tempfile::tempdir().expect("dir");
        let folder = dir.path().join("a").join("b");
        assert_eq!(
            missing_folders(&folder),
            vec![dir.path().join("a"), folder.clone()]
        );
        let file = folder.join("r.json");
        write_private(&file, b"{}").expect("write");
        #[cfg(unix)]
        assert_eq!(mode_of(&fs::metadata(&file).expect("meta")), 0o600);
        // Not empty: stays.
        remove_empty_folders(&[dir.path().join("a"), folder.clone()]);
        assert!(file.exists());
        fs::remove_file(&file).expect("remove");
        remove_empty_folders(&[dir.path().join("a"), folder.clone()]);
        assert!(!dir.path().join("a").exists());
        // No temporary file is left behind.
        assert_eq!(fs::read_dir(dir.path()).expect("read").count(), 0);
    }
}
