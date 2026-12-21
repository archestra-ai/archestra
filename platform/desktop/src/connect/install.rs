//! The program in `~/.archestra/bin`. The shell function of a connected app
//! runs it from there at each start, so `archestra connect` puts itself
//! there before it sets up the first app: a program that was downloaded and
//! run from another folder then stays usable after the download is gone.
//!
//! It also puts that folder on the user's `PATH`, as `archestra install`
//! does. It never starts the MCP bridge. `archestra` that runs in the
//! background is started again on the new program.

use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};
use std::time::{Duration, Instant};

use super::plan::PROGRAM_VERSION;
use crate::bridge::autostart;
use crate::{layout, shell_path, update};

/// How long the installed program may take to say its version.
pub(crate) const VERSION_WAIT: Duration = Duration::from_secs(5);

/// What [`install`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Installed {
    /// This program runs from `~/.archestra/bin` already.
    InPlace,
    /// The program there is this build or a newer version: it stays.
    Kept,
    /// This program is there now.
    Copied {
        to: PathBuf,
        /// A new terminal finds the `archestra` command from now on.
        on_path_now: bool,
    },
}

impl Installed {
    /// What to tell the person. None: nothing changed. `at_terminal`: the
    /// person reads it in a terminal, so the line can say what a new one
    /// finds; a run with no terminal (the tray icon) says where only.
    pub fn line(&self, at_terminal: bool) -> Option<String> {
        match self {
            Self::Copied { to, on_path_now } => Some(if *on_path_now && at_terminal {
                format!(
                    "Installed archestra in {}. A new terminal finds the `archestra` command.",
                    to.display()
                )
            } else {
                format!("Installed archestra in {}.", to.display())
            }),
            _ => None,
        }
    }
}

/// Which program in `~/.archestra/bin` gives way to the one that installs
/// itself.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Replaces {
    /// An older version, and another build of the same version. A newer
    /// version stays: a run from another folder does not take the program
    /// back.
    Older,
    /// Any other program, a newer version too: the downloaded app that a
    /// person opened on macOS, which is an installer. The person got this
    /// download to have it: the tray icon and the app of this user are of
    /// this program from then on, not of the one before.
    Any,
}

/// Puts the program that runs now into `~/.archestra/bin`, unless the
/// program there is the same build or a newer version. `by_double_click`: a
/// person opened this program from the desktop. The downloaded app of macOS
/// then replaces a newer version too ([`Replaces::Any`]).
pub fn install(home: &Path, by_double_click: bool) -> io::Result<Installed> {
    let current = std::env::current_exe()?;
    let replaces = if by_double_click && is_of_an_app(&current) {
        Replaces::Any
    } else {
        Replaces::Older
    };
    install_from(
        home,
        &program_to_install_at(home, current),
        PROGRAM_VERSION,
        replaces,
    )
}

/// `current` is the program of an app of macOS (`Archestra.app`).
fn is_of_an_app(current: &Path) -> bool {
    #[cfg(any(target_os = "macos", test))]
    {
        crate::tray::launcher::app_of_program(current).is_some()
    }
    #[cfg(not(any(target_os = "macos", test)))]
    {
        let _ = current;
        false
    }
}

/// [`program_to_install`] for the home folder `home`. The program of the
/// app of this user, when it is the installed one itself (a hard link to
/// it), is that: never an older served copy that the app may still carry.
/// A release's app that the person dragged there, before an install, gives
/// its served copy as any release's app does.
pub(crate) fn program_to_install_at(home: &Path, current: PathBuf) -> PathBuf {
    if !in_the_app_of_this_user(home, &current) {
        return program_to_install(current);
    }
    let installed = layout::program_path(home);
    if same_file(&current, &installed) {
        return current;
    }
    let served = program_to_install(current.clone());
    if served != current {
        return served;
    }
    // Another file in the app of this user: a copy of the program, as an
    // older tray icon made and signed ad hoc after an update. It takes the
    // place of the installed program only when it is newer: the same
    // version there is the program as served.
    if installed.is_file() && !newer_than(&installed) {
        return installed;
    }
    current
}

/// This program is newer than the program at `program`, or that one names
/// no version or does not start. One that did not answer in time may be of
/// any version: not older.
pub(crate) fn newer_than(program: &Path) -> bool {
    match probe_version(program) {
        Probe::Named(theirs) => {
            update::version_core(PROGRAM_VERSION).is_some_and(|own| own > theirs)
        }
        Probe::Unnamed | Probe::Broken => true,
        Probe::Unknown => false,
    }
}

/// The file that puts the program that runs into `~/.archestra/bin`: the
/// program itself, or, in the release's macOS app, the served program that
/// the app carries ([`crate::tray::launcher::app_served_program`]). The
/// app's own executable has the signature of the app, so its bytes differ
/// from the program that Archestra serves, and the update check compares
/// checksums: an installed copy of it would be an update at once.
pub(crate) fn program_to_install(current: PathBuf) -> PathBuf {
    #[cfg(any(target_os = "macos", test))]
    {
        use crate::tray::launcher;
        if let Some(served) = launcher::app_of_program(&current)
            .map(launcher::app_served_program)
            .filter(|served| served.is_file())
        {
            return served;
        }
    }
    current
}

/// As [`install`], with the program file, its version and the programs it
/// replaces given.
pub fn install_from(
    home: &Path,
    current: &Path,
    own_version: &str,
    replaces: Replaces,
) -> io::Result<Installed> {
    let target = layout::program_path(home);
    if same_file(current, &target) || in_the_app_of_this_user(home, current) {
        return Ok(Installed::InPlace);
    }
    // One update at a time: the version that is looked at here is still the
    // one in place at the copy (an automatic update waits).
    let _lock = update::UpdateLock::for_install(home, std::time::Duration::from_secs(60))
        .map_err(io::Error::other)?;
    if target.is_file() && stays(current, &target, own_version, replaces) {
        return Ok(Installed::Kept);
    }
    if runs_in_the_background(home) {
        // `archestra install` puts the program there and starts `archestra`
        // in the background again on it, as `archestra update` does.
        let mut command = Command::new(current);
        command
            .args(update::install_arguments())
            .stdin(Stdio::null());
        // The lock of the update is held for that install: by this run, by
        // the one that started it, or by this process.
        update::hand_the_lock(&mut command, update::version_core(own_version));
        crate::bridge::process_tree::share_console(&mut command);
        let child = command.spawn()?;
        let _ends_with_this = update::end_with_this_process(&child);
        let Some(status) = update::wait_at_most(child, update::INSTALL_TIMEOUT) else {
            return Err(io::Error::other(
                "archestra did not finish installing itself in time and was stopped",
            ));
        };
        if !status.success() {
            return Err(io::Error::other(format!(
                "archestra did not start again in the background on the new program ({status})"
            )));
        }
        return Ok(Installed::Copied {
            to: target,
            on_path_now: false,
        });
    }
    replace_installed(home, current)?;
    // The program works without it: the shell functions use its full path.
    let on_path_now = shell_path::add(home)
        .inspect_err(|error| tracing::warn!(%error, "archestra is not on the PATH"))
        .is_ok_and(|added| newly_on_path(&added));
    Ok(Installed::Copied {
        to: target,
        on_path_now,
    })
}

/// The installed program at `target` stays, and `current` does not take
/// its place.
fn stays(current: &Path, target: &Path, own_version: &str, replaces: Replaces) -> bool {
    match replaces {
        // The versions do not count: only the same bytes are the same
        // program, and there is nothing to replace then.
        Replaces::Any => same_bytes(current, target),
        Replaces::Older => {
            // A program from before `--version` gives none: it is older. One
            // that does not answer in time may be newer: it stays.
            let installed = probe_version(target);
            let own = update::version_core(own_version);
            // The same version with other bytes is another build of it: the
            // one the person runs now wins, or the installed program could
            // lack what this one registers it for (links, for one).
            let same_build = matches!(installed, Probe::Named(theirs) if Some(theirs) == own)
                && same_bytes(current, target);
            keeps_installed(installed, own) || same_build
        }
    }
}

/// `current` is the program of `~/Applications/Archestra.app` on macOS: a
/// copy of the installed program, signed for this computer
/// ([`crate::tray::launcher::AppBundle`]). It counts as the installed
/// program: its bytes differ by the signature only, and the app follows
/// the installed program, never the other way.
fn in_the_app_of_this_user(home: &Path, current: &Path) -> bool {
    #[cfg(any(target_os = "macos", test))]
    {
        use crate::tray::launcher;
        launcher::app_of_program(current)
            .is_some_and(|app| same_file(app, &launcher::app_path(home)))
    }
    #[cfg(not(any(target_os = "macos", test)))]
    {
        let _ = (home, current);
        false
    }
}

/// The `PATH` of the user got the folder of the program with this run. A
/// startup file of a shell does not say whether it had the lines before.
fn newly_on_path(added: &shell_path::Added) -> bool {
    #[cfg(windows)]
    {
        *added != shell_path::Added::AlreadyOnPath
    }
    #[cfg(unix)]
    {
        let _ = added;
        true
    }
}

/// `archestra` runs in the background, and `archestra install` can start it
/// again: this computer knows the Archestra that its program comes from.
pub(crate) fn runs_in_the_background(home: &Path) -> bool {
    autostart::status_at(home).is_ok_and(|status| status.running)
        && update::archestra_url(home).is_some()
}

/// Puts `from` in place of the installed program of `home`
/// ([`replace_program`]). On macOS the app of this user, where there is
/// one, runs the new program from then on: its program is a hard link to
/// the file that this replaces.
pub(crate) fn replace_installed(home: &Path, from: &Path) -> io::Result<()> {
    replace_program(from, &layout::program_path(home))?;
    #[cfg(target_os = "macos")]
    crate::tray::launcher::refresh_app(home);
    Ok(())
}

/// Puts the program file `from` in the place of the installed program.
/// The shell functions of the connected apps run the installed program at
/// each start of an app. Windows does not let the file of a running
/// program be replaced, but it lets it be renamed: there the old file is
/// moved aside first, and a later run deletes it.
pub(crate) fn replace_program(from: &Path, to: &Path) -> io::Result<()> {
    #[cfg(windows)]
    {
        remove_programs_put_aside(to);
        if autostart::copy_program(from, to).is_ok() {
            return Ok(());
        }
        let aside = to.with_extension(format!("old-{}.exe", std::process::id()));
        std::fs::rename(to, &aside)?;
        let copied = autostart::copy_program(from, to);
        if copied.is_err() {
            // Best effort: the error of the copy is the one to report.
            let _ = std::fs::rename(&aside, to);
        }
        copied
    }
    #[cfg(not(windows))]
    autostart::copy_program(from, to)
}

/// Deletes the programs that an earlier run moved aside and that run no
/// more. One that still runs stays for a later run.
#[cfg(windows)]
fn remove_programs_put_aside(program: &Path) {
    let Some(entries) = program.parent().and_then(|bin| std::fs::read_dir(bin).ok()) else {
        return;
    };
    for entry in entries.flatten() {
        let name = entry.file_name();
        let name = name.to_string_lossy();
        if name.starts_with("archestra.old-") && name.ends_with(".exe") {
            let _ = std::fs::remove_file(entry.path());
        }
    }
}

/// The two paths name one file: the same path, or a hard link to the same
/// file (the program in the macOS app of this user).
pub(crate) fn same_file(a: &Path, b: &Path) -> bool {
    if matches!(
        (std::fs::canonicalize(a), std::fs::canonicalize(b)),
        (Ok(a), Ok(b)) if a == b
    ) {
        return true;
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::MetadataExt;
        if let (Ok(a), Ok(b)) = (std::fs::metadata(a), std::fs::metadata(b)) {
            return a.dev() == b.dev() && a.ino() == b.ino();
        }
    }
    false
}

/// Whether two files hold the same bytes. A file that cannot be read is
/// not the same.
pub(crate) fn same_bytes(a: &Path, b: &Path) -> bool {
    let length = |path: &Path| std::fs::metadata(path).map(|metadata| metadata.len()).ok();
    length(a).is_some()
        && length(a) == length(b)
        && matches!((std::fs::read(a), std::fs::read(b)), (Ok(a), Ok(b)) if a == b)
}

/// What a program file says for `--version`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Probe {
    /// It names its version (`archestra 0.2.0`).
    Named((u64, u64, u64)),
    /// It answered with no version: a program from before `--version`,
    /// older than every program that names one.
    Unnamed,
    /// It does not start: no program that runs on this computer.
    Broken,
    /// It did not answer in time, or its end is not known: it may be of any
    /// version. A decision that could put an older program in place of a
    /// newer one does not take it as older.
    Unknown,
}

/// What the program file at `program` says for `--version`, within
/// [`VERSION_WAIT`].
pub fn probe_version(program: &Path) -> Probe {
    probe_version_within(program, VERSION_WAIT)
}

/// [`probe_version`] with a wait of `wait`.
pub(crate) fn probe_version_within(program: &Path, wait: Duration) -> Probe {
    let mut command = Command::new(program);
    command
        .arg("--version")
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    crate::bridge::process_tree::share_console(&mut command);
    let mut child = match command.spawn() {
        Ok(child) => child,
        Err(error) if not_a_program(program, &error) => return Probe::Broken,
        // Busy, out of handles, held by a scan: it may be any program.
        Err(_) => return Probe::Unknown,
    };
    let deadline = Instant::now() + wait;
    // Read within the wait, with no thread: a process that the program
    // started may keep the pipe open after the program ended.
    let read = match child.stdout.take() {
        Some(stdout) => crate::pipes::read_all_until(&mut [stdout], deadline, 64 * 1024),
        None => Some(vec![Vec::new()]),
    };
    let stdout = match read {
        Some(mut texts) => texts.pop().unwrap_or_default(),
        None => {
            let _ = child.kill();
            let _ = child.wait();
            return Probe::Unknown;
        }
    };
    let status = loop {
        match child.try_wait() {
            Ok(Some(status)) => break status,
            Ok(None) if Instant::now() < deadline => {
                std::thread::sleep(Duration::from_millis(20));
            }
            _ => {
                let _ = child.kill();
                let _ = child.wait();
                return Probe::Unknown;
            }
        }
    };
    let output = std::process::Output {
        status,
        stdout,
        stderr: Vec::new(),
    };
    let Some(code) = output.status.code() else {
        // Ended by a signal: not an answer.
        return Probe::Unknown;
    };
    if code != 0 {
        // A program from before `--version` answers it as an argument it
        // does not know: a usage error, exit code 2. Any other failure (a
        // panic, a missing library, a crash) says nothing of its version.
        return if code == LEGACY_USAGE_EXIT {
            Probe::Unnamed
        } else {
            Probe::Unknown
        };
    }
    version_line(&String::from_utf8_lossy(&output.stdout)).map_or(Probe::Unnamed, Probe::Named)
}

/// The exit code of a program from before `--version` for an argument it
/// does not know.
const LEGACY_USAGE_EXIT: i32 = 2;

/// The file cannot run as a program at all: missing, not a program of this
/// system, or (on Unix) with no right to run for anyone. Any other failure
/// to start says nothing of its version: a program that a policy of the
/// system does not let run (an executable file refused all the same) may be
/// a newer one.
fn not_a_program(program: &Path, error: &io::Error) -> bool {
    // ENOEXEC on Unix, ERROR_BAD_EXE_FORMAT on Windows.
    let bad_format = if cfg!(windows) { 193 } else { 8 };
    error.kind() == io::ErrorKind::NotFound
        || error.raw_os_error() == Some(bad_format)
        || (error.kind() == io::ErrorKind::PermissionDenied && !executable(program))
}

/// The file has a right to run for someone. Windows has no such right.
fn executable(program: &Path) -> bool {
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        std::fs::metadata(program).is_ok_and(|metadata| metadata.permissions().mode() & 0o111 != 0)
    }
    #[cfg(not(unix))]
    {
        let _ = program;
        true
    }
}

/// The version a program file names for `--version`. None: it named none,
/// or could not be asked.
pub fn program_version(program: &Path) -> Option<(u64, u64, u64)> {
    match probe_version(program) {
        Probe::Named(version) => Some(version),
        Probe::Unnamed | Probe::Broken | Probe::Unknown => None,
    }
}

/// A setup keeps the installed program that `installed` describes in
/// place of the program of `own` version: a newer one, and one that could
/// not be asked, which may be newer. One that names no version, or does
/// not start, is replaced.
pub(crate) fn keeps_installed(installed: Probe, own: Option<(u64, u64, u64)>) -> bool {
    match installed {
        Probe::Named(theirs) => own.is_some_and(|own| theirs > own),
        Probe::Unknown => true,
        Probe::Unnamed | Probe::Broken => false,
    }
}

/// The text of `archestra --version`.
pub fn version_text() -> String {
    format!("archestra {PROGRAM_VERSION}")
}

/// The version of the first line of `archestra --version`, as every
/// updater reads one ([`update::version_core`]): a build `0.6.0-dev` or
/// `0.6.0+build.1` is of version `0.6.0`.
fn version_line(text: &str) -> Option<(u64, u64, u64)> {
    update::version_core(text.lines().next()?.strip_prefix("archestra ")?)
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn the_version_line_is_read_back() {
        assert_eq!(
            version_line(&version_text()),
            update::version_core(PROGRAM_VERSION)
        );
        assert_eq!(version_line("archestra 0.2.0\n"), Some((0, 2, 0)));
        assert_eq!(version_line("unknown command: --version"), None);
        assert_eq!(version_line(""), None);
    }

    /// The version that the program at `path` names, asked again while a
    /// busy test run keeps it from answering (`Probe::Unknown`).
    #[cfg(unix)]
    fn settled_version(path: &Path) -> Option<(u64, u64, u64)> {
        for _ in 0..5 {
            match probe_version(path) {
                Probe::Named(version) => return Some(version),
                Probe::Unknown => std::thread::sleep(Duration::from_millis(200)),
                Probe::Unnamed | Probe::Broken => return None,
            }
        }
        None
    }

    #[cfg(unix)]
    fn program(folder: &Path, name: &str, script: &str) -> PathBuf {
        use std::os::unix::fs::PermissionsExt;
        let path = folder.join(name);
        std::fs::write(&path, script).expect("program");
        std::fs::set_permissions(&path, std::fs::Permissions::from_mode(0o755)).expect("mode");
        path
    }

    /// The answer to `--version` says why a program has no version: one
    /// that answered with none is from before `--version`; one that did
    /// not answer in time may be of any version.
    #[cfg(unix)]
    #[test]
    fn the_version_of_a_program_says_why_it_has_none() {
        let dir = tempfile::tempdir().expect("dir");
        let wait = Duration::from_secs(2);
        // A script that was just written can be busy for a moment while
        // other tests start processes: that is no answer (Unknown), so a
        // case that expects an answer asks again.
        let answered = |program: &Path| {
            let mut probe = probe_version_within(program, wait);
            for _ in 0..5 {
                if probe != Probe::Unknown {
                    break;
                }
                std::thread::sleep(Duration::from_millis(100));
                probe = probe_version_within(program, wait);
            }
            probe
        };
        let named = program(dir.path(), "named", "#!/bin/sh\necho 'archestra 0.3.1'\n");
        assert_eq!(answered(&named), Probe::Named((0, 3, 1)));
        let unnamed = program(dir.path(), "unnamed", "#!/bin/sh\nexit 2\n");
        assert_eq!(answered(&unnamed), Probe::Unnamed);
        // A panic (101) or a missing library (127) says nothing of the
        // version: it may be a newer program.
        let panicked = program(dir.path(), "panicked", "#!/bin/sh\nexit 101\n");
        assert_eq!(answered(&panicked), Probe::Unknown);
        let no_library = program(dir.path(), "no-library", "#!/bin/sh\nexit 127\n");
        assert_eq!(answered(&no_library), Probe::Unknown);
        // A build of a developer, or with build metadata, is of its version:
        // it is no program from before `--version`.
        let dev = program(dir.path(), "dev", "#!/bin/sh\necho 'archestra 0.6.0-dev'\n");
        assert_eq!(answered(&dev), Probe::Named((0, 6, 0)));
        let built = program(
            dir.path(),
            "built",
            "#!/bin/sh\necho 'archestra 0.6.0+build.1'\n",
        );
        assert_eq!(answered(&built), Probe::Named((0, 6, 0)));
        let garbled = program(dir.path(), "garbled", "#!/bin/sh\necho 'something else'\n");
        assert_eq!(answered(&garbled), Probe::Unnamed);
        let slow = program(
            dir.path(),
            "slow",
            "#!/bin/sh\nsleep 5\necho 'archestra 0.3.1'\n",
        );
        assert_eq!(
            probe_version_within(&slow, Duration::from_millis(300)),
            Probe::Unknown
        );
        // A file that is not there cannot run at all: broken.
        assert_eq!(answered(&dir.path().join("missing")), Probe::Broken);
        // A file that no one may run is no program: broken.
        let not_allowed = dir.path().join("not-allowed");
        std::fs::write(&not_allowed, "#!/bin/sh\necho 'archestra 9.9.9'\n").expect("file");
        assert_eq!(answered(&not_allowed), Probe::Broken);
    }

    /// A setup keeps an installed program that is newer, or that could not
    /// be asked and may be newer; it replaces one from before `--version`
    /// and one that does not start.
    #[test]
    fn a_setup_never_replaces_a_program_that_may_be_newer() {
        let own = Some((0, 3, 0));
        assert!(keeps_installed(Probe::Named((0, 3, 1)), own));
        assert!(!keeps_installed(Probe::Named((0, 3, 0)), own));
        assert!(!keeps_installed(Probe::Named((0, 2, 9)), own));
        assert!(keeps_installed(Probe::Unknown, own));
        assert!(!keeps_installed(Probe::Unnamed, own));
        assert!(!keeps_installed(Probe::Broken, own));
    }

    /// A program that leaves a process holding its output when it ends
    /// does not hold the probe past its wait.
    #[cfg(unix)]
    #[test]
    fn a_probe_ends_in_its_wait_when_another_process_holds_the_output() {
        let dir = tempfile::tempdir().expect("dir");
        let held = program(
            dir.path(),
            "archestra",
            "#!/bin/sh\necho 'archestra 1.0.0'\nsleep 30 &\n",
        );
        let started = Instant::now();
        let _ = probe_version_within(&held, Duration::from_secs(1));
        assert!(started.elapsed() < Duration::from_secs(5));
    }

    #[cfg(unix)]
    #[test]
    fn a_program_from_another_folder_installs_itself_once() {
        let dir = tempfile::tempdir().expect("dir");
        let home = dir.path().join("home");
        std::fs::create_dir_all(&home).expect("home");
        let downloaded = program(
            dir.path(),
            "archestra",
            "#!/bin/sh\necho 'archestra 0.2.0'\n",
        );
        let target = layout::program_path(&home);

        // No program yet: it is copied.
        let installed =
            install_from(&home, &downloaded, "0.2.0", Replaces::Older).expect("install");
        assert!(matches!(installed, Installed::Copied { ref to, .. } if *to == target));
        let line = installed.line(true).expect("line");
        assert!(line.starts_with("Installed archestra in "), "{line}");
        // With no terminal, no word about one.
        let line = installed.line(false).expect("line");
        assert!(!line.contains("terminal"), "{line}");
        assert_eq!(settled_version(&target), Some((0, 2, 0)));

        // The same build is there: it stays, and so does a newer version.
        assert_eq!(
            install_from(&home, &downloaded, "0.2.0", Replaces::Older).expect("again"),
            Installed::Kept
        );
        program(
            target.parent().expect("bin"),
            "archestra",
            "#!/bin/sh\necho 'archestra 0.3.1'\n",
        );
        assert_eq!(
            install_from(&home, &downloaded, "0.2.0", Replaces::Older).expect("newer"),
            Installed::Kept
        );
        assert_eq!(settled_version(&target), Some((0, 3, 1)));

        // A program from before `--version`, or an older one, is replaced.
        program(
            target.parent().expect("bin"),
            "archestra",
            "#!/bin/sh\nexit 2\n",
        );
        assert!(matches!(
            install_from(&home, &downloaded, "0.2.0", Replaces::Older).expect("older"),
            Installed::Copied { .. }
        ));
        assert_eq!(settled_version(&target), Some((0, 2, 0)));

        // Another build of the same version is replaced by the one that
        // runs now.
        program(
            target.parent().expect("bin"),
            "archestra",
            "#!/bin/sh\n# an earlier build\necho 'archestra 0.2.0'\n",
        );
        assert!(matches!(
            install_from(&home, &downloaded, "0.2.0", Replaces::Older).expect("another build"),
            Installed::Copied { .. }
        ));
        assert!(same_bytes(&downloaded, &target));
        assert_eq!(
            install_from(&home, &downloaded, "0.2.0", Replaces::Older).expect("the same build"),
            Installed::Kept
        );

        // From its own place it changes nothing.
        assert_eq!(
            install_from(&home, &target, "0.2.0", Replaces::Older).expect("in place"),
            Installed::InPlace
        );

        // Nor from the app of this user on macOS, whose copy of the
        // program has the signature of this computer: another build of
        // the same version to the check of the bytes.
        let in_app = home.join("Applications/Archestra.app/Contents/MacOS");
        std::fs::create_dir_all(&in_app).expect("the app");
        let in_app = program(
            &in_app,
            "archestra",
            "#!/bin/sh\n# signed here\necho 'archestra 0.2.0'\n",
        );
        assert_eq!(
            install_from(&home, &in_app, "0.2.0", Replaces::Older).expect("from the app"),
            Installed::InPlace
        );
        assert!(same_bytes(&downloaded, &target));
    }

    /// The release's app signs its own executable as part of the bundle, so
    /// those bytes are not the program that Archestra serves. The setup
    /// installs the served copy the app carries: an installed copy of the
    /// executable would have another checksum, an update at the first check.
    #[cfg(unix)]
    #[test]
    fn the_release_app_installs_the_served_program_it_carries() {
        let dir = tempfile::tempdir().expect("dir");
        let home = dir.path().join("home");
        std::fs::create_dir_all(&home).expect("home");
        let app = dir.path().join("Volumes/Archestra/Archestra.app");
        let macos = app.join("Contents/MacOS");
        std::fs::create_dir_all(&macos).expect("MacOS");
        let executable = program(
            &macos,
            "archestra",
            "#!/bin/sh\n# signed with the app\necho 'archestra 0.2.0'\n",
        );

        // An app with no served copy (one from before it): its executable.
        assert_eq!(program_to_install(executable.clone()), executable);

        let helpers = app.join("Contents/Helpers");
        std::fs::create_dir_all(&helpers).expect("Helpers");
        let served = program(
            &helpers,
            "archestra",
            "#!/bin/sh\n# as served\necho 'archestra 0.2.0'\n",
        );
        assert_eq!(program_to_install(executable.clone()), served);
        let installed = install_from(
            &home,
            &program_to_install(executable),
            "0.2.0",
            Replaces::Older,
        )
        .expect("install");
        assert!(matches!(installed, Installed::Copied { .. }));
        assert!(same_bytes(&served, &layout::program_path(&home)));

        // The app of this user: a release's app dragged there before an
        // install gives its served copy; once its program is the installed
        // one, that, and not an older served copy it still carries.
        #[cfg(unix)]
        {
            let user_app = crate::tray::launcher::app_path(&home);
            let user_macos = user_app.join("Contents/MacOS");
            let user_helpers = user_app.join("Contents/Helpers");
            std::fs::create_dir_all(&user_macos).expect("MacOS");
            std::fs::create_dir_all(&user_helpers).expect("Helpers");
            let own = program(
                &user_macos,
                "archestra",
                "#!/bin/sh\n# signed with the app\n",
            );
            let carried = program(&user_helpers, "archestra", "#!/bin/sh\n# as served\n");
            std::fs::remove_file(layout::program_path(&home)).expect("no install yet");
            assert_eq!(program_to_install_at(&home, own.clone()), carried);
            std::fs::write(layout::program_path(&home), b"newer").expect("install");
            std::fs::remove_file(&own).expect("relink");
            std::fs::hard_link(layout::program_path(&home), &own).expect("link");
            assert_eq!(program_to_install_at(&home, own.clone()), own);
            // A copy in the app (an older tray icon's, signed ad hoc) next to
            // an installed program of the same or a newer version: that one.
            std::fs::remove_file(&own).expect("unlink");
            // The app of this user carries no served copy once it is written.
            std::fs::remove_dir_all(&user_helpers).expect("Helpers");
            let copy = program(&user_macos, "archestra", "#!/bin/sh\n# ad hoc\n");
            std::fs::remove_file(layout::program_path(&home)).expect("installed");
            program(
                &home.join(".archestra/bin"),
                "archestra",
                "#!/bin/sh\necho 'archestra 999.0.0'\n",
            );
            assert_eq!(
                program_to_install_at(&home, copy),
                layout::program_path(&home)
            );
        }

        // A program of no app is itself.
        let bare = program(
            dir.path(),
            "archestra",
            "#!/bin/sh\necho 'archestra 0.2.0'\n",
        );
        assert_eq!(program_to_install(bare.clone()), bare);
    }

    /// The downloaded app that a person opened on macOS replaces whatever
    /// is installed, a newer version too: the person got this download to
    /// have it. The versions do not count, only the bytes: the same bytes
    /// are the program that is there already.
    #[cfg(unix)]
    #[test]
    fn an_opened_download_replaces_a_newer_program_and_another_build() {
        let dir = tempfile::tempdir().expect("dir");
        let home = dir.path().join("home");
        let bin = layout::bin_dir(&home);
        std::fs::create_dir_all(&bin).expect("bin");
        let app = dir.path().join("Applications/Archestra.app");
        let macos = app.join("Contents/MacOS");
        let helpers = app.join("Contents/Helpers");
        std::fs::create_dir_all(&macos).expect("MacOS");
        std::fs::create_dir_all(&helpers).expect("Helpers");
        let executable = program(
            &macos,
            "archestra",
            "#!/bin/sh\n# signed with the app\necho 'archestra 0.2.0'\n",
        );
        let served = program(
            &helpers,
            "archestra",
            "#!/bin/sh\n# as served\necho 'archestra 0.2.0'\n",
        );
        // Only the program of an app replaces any program when a person
        // opened it: the double-click on Windows keeps its rule.
        assert!(is_of_an_app(&executable));
        assert!(!is_of_an_app(&served));
        assert!(!is_of_an_app(&dir.path().join("archestra")));
        let download = program_to_install(executable);
        assert_eq!(download, served);
        let target = layout::program_path(&home);

        // A newer version is installed. A run from a terminal leaves it.
        program(&bin, "archestra", "#!/bin/sh\necho 'archestra 0.3.1'\n");
        assert_eq!(
            install_from(&home, &download, "0.2.0", Replaces::Older).expect("from a terminal"),
            Installed::Kept
        );
        assert_eq!(program_version(&target), Some((0, 3, 1)));
        // The download that a person opened takes its place.
        let installed =
            install_from(&home, &download, "0.2.0", Replaces::Any).expect("over a newer one");
        assert!(matches!(installed, Installed::Copied { ref to, .. } if *to == target));
        assert!(same_bytes(&download, &target));

        // Another build of the same version is replaced too.
        program(
            &bin,
            "archestra",
            "#!/bin/sh\n# an earlier build\necho 'archestra 0.2.0'\n",
        );
        assert!(matches!(
            install_from(&home, &download, "0.2.0", Replaces::Any).expect("over another build"),
            Installed::Copied { .. }
        ));
        assert!(same_bytes(&download, &target));

        // The same bytes are there now: nothing to replace, also for an
        // installed program that says another version than this one names.
        assert_eq!(
            install_from(&home, &download, "0.1.0", Replaces::Any).expect("the same program"),
            Installed::Kept
        );
        // The app of this user is in place, whatever is asked.
        let in_app = home.join("Applications/Archestra.app/Contents/MacOS");
        std::fs::create_dir_all(&in_app).expect("the app");
        let in_app = program(
            &in_app,
            "archestra",
            "#!/bin/sh\n# signed here\necho 'archestra 0.2.0'\n",
        );
        assert_eq!(
            install_from(&home, &in_app, "0.2.0", Replaces::Any).expect("from the app"),
            Installed::InPlace
        );
        assert!(same_bytes(&download, &target));
    }
}
