//! `archestra uninstall`: removes Archestra from this computer.
//!
//! 1. Disconnects the apps that `archestra connect` set up, and those the
//!    installer of an earlier version set up: with no program left, nothing
//!    could take their setups out. As `archestra disconnect` does, each app
//!    is signed out of the MCP gateway first. If an app stays connected,
//!    nothing else is removed.
//! 2. Closes the tray icon, and removes its folder (`~/.archestra/tray`)
//!    and the start at login of an older version. Then stops `archestra` in the
//!    background, with the MCP bridge, and removes it from the start at
//!    login. If one of them fails, nothing else is removed.
//! 3. Asks each Archestra this computer is linked to (each linked context) to
//!    remove the device of this computer, so that its Device tab does not
//!    show it any more. If an Archestra does not answer, the uninstall goes
//!    on and says how to remove the device by hand. Deletes the folder of the
//!    MCP bridge (its config file with the device key, and its log files),
//!    the contexts and their folders.
//! 4. Signs this computer out of each Archestra it keeps a sign-in to
//!    ([`crate::grant`]), and deletes the sign-in here. Only now: an app and
//!    a device can need the sign-in to end theirs. If an Archestra does not
//!    answer, the uninstall goes on and says that the sign-in stays there
//!    until it ends.
//! 5. Deletes what `archestra connect` and the launch checks of the apps
//!    keep in `~/.archestra/connect`, and the other files of the program's
//!    own. A revoke of a setup that still waits there can no longer be sent:
//!    the report says where to revoke it by hand.
//! 6. Deletes the program in `~/.archestra/bin/`.
//! 7. Takes the program off the `PATH` of the user ([`crate::shell_path`]).
//!
//! `~/.archestra` itself is removed only when it is empty. These files stay
//! there:
//!
//! - what the person wrote or made ([`PERSONS_FILES`]). The report names it;
//! - the files of other Archestra tools, such as the `skill-marketplace-cache`
//!   of an Archestra that runs on this computer;
//! - what only a later run can end: a journal of changes in an app's files
//!   that could not be put back, a sign-in that the credential store did not
//!   give up, and the sign-ins and revokes of the other kind of build.
//!
//! There is no `archestra uninstall bridge`: the
//! MCP bridge goes with the program.

use std::io;
use std::path::{Path, PathBuf};
use std::process::ExitCode;

use crate::agent::autostart::{self, AutostartError, Removal};
use crate::bridge::remove::DeviceRemoval;
use crate::connect::antigravity::CLIENT_ID as ANTIGRAVITY;
use crate::connect::apps::APPS;
use crate::connect::commands::{self, Host, ThisComputer};
use crate::connect::pending::{self, PendingRevoke};
use crate::connect::terminal::{StdProgress, StdTerminal};
use crate::connect::{Environment, Options, SystemRunner};
use crate::connect::{journal, legacy};
use crate::contexts::{self, Unlinked};
use crate::grant::{self, EndedSignIn, SignInEnd};
use crate::tray::TrayRemoval;
use crate::{layout, shell_path};

#[derive(Debug, thiserror::Error)]
pub enum UninstallError {
    #[error("cannot find the home folder")]
    NoHome,
    /// An update of the program is in work: nothing was removed.
    #[error("{0}: nothing was removed. Run `archestra uninstall` again when it ends.")]
    Updating(String),
    #[error(
        "An app is still connected to Archestra (see above), and only this program can disconnect it.\nNothing else was removed. Run `archestra uninstall` again after that is solved."
    )]
    Apps,
    #[error("the tray icon could not be closed: {0}\nNothing else was removed.")]
    Tray(#[source] io::Error),
    #[error("{0}\nNothing else was removed.")]
    Bridge(#[from] AutostartError),
    #[error("cannot start the runtime: {0}")]
    Runtime(#[source] io::Error),
    #[error("cannot delete the files of the MCP bridge in {path}: {source}")]
    BridgeFiles { path: PathBuf, source: io::Error },
    #[error("cannot delete the program {path}: {source}")]
    Program { path: PathBuf, source: io::Error },
    #[error("the files are deleted, but the `archestra` command is still on the PATH: {0}")]
    ShellPath(#[source] io::Error),
}

/// Runs `archestra uninstall`. Nothing to remove is a success.
pub fn run() -> Result<ExitCode, UninstallError> {
    let home = std::env::home_dir().ok_or(UninstallError::NoHome)?;
    // An install that runs now would put the program or `archestra` in the
    // background back after this removed them: this waits for it, and holds
    // the lock until the end, so no update starts meanwhile.
    let update_lock = crate::update::UpdateLock::for_install(&home, crate::update::INSTALL_TIMEOUT)
        .map_err(UninstallError::Updating)?;
    let env = Environment::of_this_process(&home);
    let connected = has_a_setup(&home, &env);
    if connected && !disconnect_apps(&env) {
        return Err(UninstallError::Apps);
    }
    // Before the MCP bridge: the tray icon would show it stopped, and on
    // Windows its program file could not be deleted while it runs.
    let tray = crate::tray::remove(&home).map_err(UninstallError::Tray)?;
    let bridge = autostart::remove()?;
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
        .map_err(UninstallError::Runtime)?;
    // Only now: a tray icon or an agent that does not stop ends the
    // uninstall, and a connect again then still needs these setups.
    if !connected {
        end_setups_of_no_app(&home, &runtime);
    }
    // Before the folders go: the report names only what was in them.
    let bridge_files = bridge_files(&home);
    let context_files = context_files(&home);
    let unlinked = runtime
        .block_on(contexts::unlink_all(&home))
        .map_err(|source| UninstallError::BridgeFiles {
            path: layout::archestra_dir(&home),
            source,
        })?;
    // After the apps and the devices: what ends them can need the sign-in.
    let sign_ins = runtime.block_on(grant::end_every_sign_in(&home));
    let revokes = remove_connect_state(&home);
    remove_nocturne_state(&home);
    crate::sessions::privacy::remove_default(&home);
    // The rooms, where a `rooms connect` put them on this device: what it
    // wrote into the files of the coding agents, and the connection.
    if let Err(error) = crate::rooms::remove_from_device(&home) {
        eprintln!("archestra: the files of the rooms were left as they are: {error}");
    }
    // The log, lock and pid files of the agent.
    if let Err(error) = std::fs::remove_dir_all(layout::agent_dir(&home))
        && error.kind() != io::ErrorKind::NotFound
    {
        eprintln!("archestra: the folder of archestra in the background stays: {error}");
    }
    // What the updates keep: the address of Archestra and the last try.
    for path in [
        layout::archestra_url_path(&home),
        crate::update::tried_path(&home),
    ] {
        let _ = std::fs::remove_file(path);
    }
    let program = remove_program(&home).map_err(|source| UninstallError::Program {
        path: layout::program_path(&home),
        source,
    })?;
    let off_the_path = shell_path::remove(&home).map_err(UninstallError::ShellPath)?;
    // Links are a convenience: an entry that stays is only a debug line.
    let link_type = crate::links::register::unregister(&home)
        .inspect_err(|error| tracing::debug!(%error, "the archestra:// link type stays"))
        .unwrap_or(false);
    // The same for the entry among the apps of the system.
    let launcher = crate::tray::remove_launcher(&home)
        .inspect_err(|error| tracing::debug!(%error, "the entry among the apps stays"))
        .unwrap_or(false);
    println!(
        "{}",
        report(
            &home,
            tray,
            bridge,
            InArchestra {
                devices: &unlinked,
                sign_ins: &sign_ins,
                revokes: &revokes,
            },
            Deleted {
                bridge: bridge_files,
                contexts: context_files,
                link_type,
                launcher,
            },
            program,
            off_the_path
        )
    );
    for line in [journals_line(&home), persons_files_line(&home)]
        .into_iter()
        .flatten()
    {
        println!("{line}");
    }
    // The lock goes last. Its file is deleted while it is held: a process
    // that waits for it and then locks the deleted file sees that the name
    // is gone, and opens it again ([`crate::update::UpdateLock`]).
    let _ = std::fs::remove_file(crate::update::lock_path(&home));
    drop(update_lock);
    let _ = std::fs::remove_dir(layout::archestra_dir(&home));
    Ok(ExitCode::SUCCESS)
}

/// Disconnects every app that `archestra connect` or the installer of an
/// earlier version set up, and puts back what a run that was killed left.
/// `false`: an app is still connected.
fn disconnect_apps(env: &Environment) -> bool {
    let mut host = Host {
        env,
        runner: &SystemRunner,
        progress: &StdProgress,
        terminal: &mut StdTerminal,
        system: &ThisComputer,
        options: Options::default(),
    };
    let all_out = commands::disconnect_all(&mut host);
    println!();
    all_out
}

/// Ends what [`commands::disconnect_all`] ends besides the connected apps,
/// where none is connected: the revokes that wait, and the setups that
/// contexts remember since a disconnect.
fn end_setups_of_no_app(home: &Path, runtime: &tokio::runtime::Runtime) {
    runtime.block_on(pending::send_all(home));
    commands::end_what_contexts_remember(home);
}

/// A setup of an app is on this computer, or a part of one that a run left
/// when it was killed: no later run recovers it once the program is gone.
fn has_a_setup(home: &Path, env: &Environment) -> bool {
    std::fs::read_dir(layout::connections_dir(home))
        .map(|entries| entries.flatten().next().is_some())
        .unwrap_or(false)
        || APPS.iter().any(|app| {
            legacy::find(app.id, env).is_some() || !matches!(journal::load(home, app.id), Ok(None))
        })
}

/// The files in `~/.archestra` that the person wrote or made, which an
/// uninstall keeps: the settings of this device, the list of what is private
/// in sessions, the copies of the files that Nocturne proposals changed, and
/// the local app's database with its model key.
const PERSONS_FILES: [&str; 4] = ["config.yaml", "privacy.md", "nocturne", "local"];

/// What the report says of [`PERSONS_FILES`], where one of them is there.
fn persons_files_line(home: &Path) -> Option<String> {
    let folder = layout::archestra_dir(home);
    let kept: Vec<&str> = PERSONS_FILES
        .into_iter()
        .filter(|name| folder.join(name).exists())
        .collect();
    (!kept.is_empty()).then(|| {
        format!(
            "- Kept your own files in {}: {}. Delete them by hand if you do not need them.",
            folder.display(),
            kept.join(", ")
        )
    })
}

/// What the report says of the journals that stay ([`remove_connect_state`]).
fn journals_line(home: &Path) -> Option<String> {
    let apps: Vec<&str> = APPS
        .iter()
        .filter(|app| journal::journal_path(home, app.id).exists())
        .map(|app| app.label)
        .collect();
    (!apps.is_empty()).then(|| {
        format!(
            "- Some changes in the files of {} could not be put back. {} lists them.",
            apps.join(", "),
            layout::connect_dir(home).join("journal").display()
        )
    })
}

/// Deletes what `archestra connect` keeps in `~/.archestra/connect`: the
/// files of the launch checks, the records of what was put into the apps, the
/// chosen parts, the locks and the revokes that wait, which it returns. Every
/// app is disconnected by now ([`disconnect_apps`]). A journal stays: it
/// lists changes in the files of an app that no run put back. The one of
/// Antigravity needs the names of the files that the program wrote, which
/// are in the folder of Antigravity.
fn remove_connect_state(home: &Path) -> Vec<PendingRevoke> {
    let revokes = pending::load(home);
    // A dev build cannot reach a token that the release keeps in the
    // Keychain: the release can still send that revoke.
    let for_the_release = revokes
        .iter()
        .any(|revoke| grant::kept_out_of_reach(&revoke.token));
    let folder = layout::connect_dir(home);
    let journals = folder.join("journal");
    let _ = std::fs::remove_dir(&journals);
    let mut kept = vec![journals];
    if for_the_release {
        kept.push(pending::pending_path(home));
    }
    if journal::journal_path(home, ANTIGRAVITY).exists() {
        kept.push(folder.join(ANTIGRAVITY));
    }
    for entry in std::fs::read_dir(&folder).into_iter().flatten().flatten() {
        let path = entry.path();
        if kept.contains(&path) {
            continue;
        }
        let removed = if entry.file_type().is_ok_and(|kind| kind.is_dir()) {
            std::fs::remove_dir_all(&path)
        } else {
            std::fs::remove_file(&path)
        };
        if let Err(error) = removed {
            eprintln!("archestra: {} stays: {error}", path.display());
        }
    }
    let _ = std::fs::remove_dir(folder);
    let _ = std::fs::remove_dir(layout::connections_dir(home));
    if for_the_release {
        return Vec::new();
    }
    for revoke in &revokes {
        grant::forget_kept(&revoke.token);
    }
    revokes
}

/// Deletes what the program keeps to apply Nocturne proposals. The history
/// of the files they changed is the person's, and what was applied stays
/// with it, so that a later program does not write a change twice.
fn remove_nocturne_state(home: &Path) {
    let _ = std::fs::remove_file(layout::nocturne_watch_lock_path(home));
    if !layout::nocturne_history_dir(home).exists() {
        let _ = std::fs::remove_file(layout::nocturne_handled_path(home));
        let _ = std::fs::remove_dir(layout::archestra_dir(home).join("nocturne"));
    }
}

/// What the folder of the MCP bridge holds.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct BridgeFiles {
    /// The config file with the device key.
    config: bool,
    /// The log file, or one put aside.
    logs: bool,
}

/// The files in the folder of the MCP bridge. `None`: there is no folder.
fn bridge_files(home: &Path) -> Option<BridgeFiles> {
    let folder = layout::bridge_dir(home);
    if let Err(error) = std::fs::symlink_metadata(&folder)
        && error.kind() == io::ErrorKind::NotFound
    {
        return None;
    }
    let log = layout::bridge_log_path(home);
    let log_name = log
        .file_name()
        .and_then(|name| name.to_str())
        .unwrap_or_default();
    let logs = std::fs::read_dir(&folder).is_ok_and(|entries| {
        entries.flatten().any(|entry| {
            entry.file_name().to_str().is_some_and(|name| {
                name == log_name
                    || name
                        .strip_prefix(log_name)
                        .is_some_and(|rest| rest.starts_with('.'))
            })
        })
    });
    Some(BridgeFiles {
        config: layout::bridge_config_path(home).exists(),
        logs,
    })
}

/// What the contexts left: `contexts.json`, and the folder with the config
/// files of their MCP bridges.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
struct ContextFiles {
    file: bool,
    folder: bool,
}

fn context_files(home: &Path) -> ContextFiles {
    ContextFiles {
        file: layout::contexts_path(home).exists(),
        folder: layout::contexts_dir(home).exists(),
    }
}

/// What the uninstall ended in each Archestra, for the report.
#[derive(Debug, Clone, Copy)]
struct InArchestra<'a> {
    devices: &'a [Unlinked],
    sign_ins: &'a [EndedSignIn],
    /// The setups that an Archestra did not revoke.
    revokes: &'a [PendingRevoke],
}

/// The files that the uninstall deleted, for the report.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct Deleted {
    bridge: Option<BridgeFiles>,
    contexts: ContextFiles,
    /// The entry that opens `archestra://` links with the program.
    link_type: bool,
    /// The entry of Archestra among the apps of the system.
    launcher: bool,
}

/// What happened to the program in `~/.archestra/bin/`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum ProgramRemoval {
    Removed,
    NotThere,
    /// Windows cannot delete the file of a program that runs: it goes away a
    /// few seconds after this command ends.
    #[cfg(windows)]
    AfterExit,
}

/// Deletes the program, then its folder and `~/.archestra` when they are
/// empty.
fn remove_program(home: &Path) -> io::Result<ProgramRemoval> {
    let program = layout::program_path(home);
    // What updates downloaded and left there goes with the program.
    crate::update::remove_all_downloads(home);
    let folders = [layout::bin_dir(home), layout::archestra_dir(home)];
    #[cfg(windows)]
    if is_this_program(&program) {
        delete_after_exit(home, &program, &folders)?;
        return Ok(ProgramRemoval::AfterExit);
    }
    let removed = match std::fs::remove_file(&program) {
        Ok(()) => true,
        Err(error) if error.kind() == io::ErrorKind::NotFound => false,
        Err(error) => return Err(error),
    };
    for folder in &folders {
        // A folder with other files stays: that is not an error.
        let _ = std::fs::remove_dir(folder);
    }
    Ok(if removed {
        ProgramRemoval::Removed
    } else {
        ProgramRemoval::NotThere
    })
}

/// This process runs from `program`.
#[cfg(windows)]
fn is_this_program(program: &Path) -> bool {
    let (Ok(current), Ok(program)) = (
        std::env::current_exe().and_then(std::fs::canonicalize),
        std::fs::canonicalize(program),
    ) else {
        return false;
    };
    current == program
}

/// Starts a hidden `cmd` that waits a few seconds, until this process ended,
/// and then deletes the program and the empty folders.
#[cfg(windows)]
fn delete_after_exit(home: &Path, program: &Path, folders: &[PathBuf]) -> io::Result<()> {
    use std::os::windows::process::CommandExt;
    use std::process::{Command, Stdio};

    use windows_sys::Win32::System::Threading::CREATE_NO_WINDOW;

    // `ping` is the wait that works with no console.
    let mut script = format!(
        "ping -n 4 127.0.0.1 >nul & del /f /q \"{}\"",
        program.display()
    );
    for folder in folders {
        script.push_str(&format!(" & rmdir \"{}\"", folder.display()));
    }
    Command::new("cmd")
        // `/s` with the whole script in one more pair of quotes: `cmd` takes
        // the text between them as it is.
        .raw_arg(format!("/d /s /c \"{script}\""))
        // Not in a folder that it deletes.
        .current_dir(home)
        .stdin(Stdio::null())
        .stdout(Stdio::null())
        .stderr(Stdio::null())
        .creation_flags(CREATE_NO_WINDOW)
        .spawn()?;
    Ok(())
}

/// What the terminal shows after the uninstall.
fn report(
    home: &Path,
    tray: TrayRemoval,
    bridge: Removal,
    ended: InArchestra<'_>,
    deleted: Deleted,
    program: ProgramRemoval,
    off_the_path: bool,
) -> String {
    let mut lines = vec!["Removed Archestra from this device.".to_owned()];
    // No line where there was no tray icon (no tray icon on this system).
    match (tray.stopped, tray.login_removed) {
        (true, true) => {
            lines.push("- Closed the tray icon and took it out of the start at login.".to_owned());
        }
        (true, false) => lines.push("- Closed the tray icon.".to_owned()),
        (false, true) => {
            lines.push("- Took the tray icon out of the start at login.".to_owned());
        }
        (false, false) => {}
    }
    lines.push(
        if bridge.stopped {
            "- Stopped archestra in the background, with the MCP bridge."
        } else {
            "- archestra did not run in the background."
        }
        .to_owned(),
    );
    if ended.devices.is_empty() {
        lines.push("- This device was not linked to Archestra.".to_owned());
    }
    for Unlinked { shown, removal } in ended.devices {
        lines.push(match removal {
            DeviceRemoval::Removed | DeviceRemoval::NotSignedIn => {
                format!("- Archestra `{shown}` unlinked this device.")
            }
            DeviceRemoval::Failed { base_url, reason } => {
                let devices_page = match base_url {
                    Some(base_url) => format!("{base_url}/account/devices"),
                    None => "the Device tab of Personal Settings in Archestra".to_owned(),
                };
                format!(
                    "- Archestra `{shown}` did not unlink this device ({reason}).\n  \
                     Unlink it by hand: {devices_page}"
                )
            }
        });
    }
    // No line where this computer was not signed in.
    for EndedSignIn { origin, end } in ended.sign_ins {
        let shown = contexts::host_of(origin);
        lines.push(match end {
            SignInEnd::SignedOut => format!("- archestra is signed out of {shown}."),
            SignInEnd::ForgottenHere => format!("- {}", grant::forgotten_here(&shown)),
            SignInEnd::StaysHere(reason) => format!(
                "- archestra could not remove its sign-in to {shown} from this computer: {reason}."
            ),
        });
    }
    // A setup of the sign-in ends with it: the lines above say when.
    for revoke in ended
        .revokes
        .iter()
        .filter(|revoke| grant::marked_setup(&revoke.token).is_none())
    {
        let app = crate::connect::apps::find(&revoke.client_id)
            .map_or(revoke.client_id.as_str(), |app| app.label);
        lines.push(format!(
            "- {} did not revoke the setup of {app}.\n  Revoke it by hand: {}/connection",
            contexts::host_of(&revoke.base_url),
            revoke.base_url.trim_end_matches('/')
        ));
    }
    let bridge_dir = layout::bridge_dir(home);
    let program_path = layout::program_path(home);
    // A folder that was not there has no line: nothing was deleted.
    if let Some(files) = deleted.bridge {
        let held = match (files.config, files.logs) {
            (true, true) => " (the config file with the device key, and the log files)",
            (true, false) => " (the config file with the device key)",
            (false, true) => " (the log files)",
            (false, false) => "",
        };
        lines.push(format!("- Deleted {}{held}.", bridge_dir.display()));
    }
    if deleted.contexts.folder {
        lines.push(format!(
            "- Deleted {} (the config files with the device keys).",
            layout::contexts_dir(home).display()
        ));
    }
    if deleted.contexts.file {
        lines.push(format!(
            "- Deleted {}.",
            layout::contexts_path(home).display()
        ));
    }
    lines.push(match program {
        ProgramRemoval::Removed => format!("- Deleted the program {}.", program_path.display()),
        ProgramRemoval::NotThere => {
            format!("- The program was not in {}.", program_path.display())
        }
        #[cfg(windows)]
        ProgramRemoval::AfterExit => format!(
            "- The program {} goes away in a few seconds.",
            program_path.display()
        ),
    });
    if deleted.link_type {
        lines.push("- Removed the entry that opens archestra:// links.".to_owned());
    }
    if deleted.launcher {
        lines.push(format!(
            "- Removed Archestra from {}.",
            crate::tray::APPS_PLACE
        ));
    }
    if off_the_path {
        lines.push("- Took the `archestra` command off your PATH.".to_owned());
    }
    lines.join("\n")
}

#[cfg(test)]
mod tests {
    use std::fs;

    use super::*;

    const NO_TRAY: TrayRemoval = TrayRemoval {
        stopped: false,
        login_removed: false,
    };

    const NOTHING_ENDED: InArchestra<'static> = InArchestra {
        devices: &[],
        sign_ins: &[],
        revokes: &[],
    };

    fn revoke(token: &str) -> PendingRevoke {
        PendingRevoke {
            base_url: "https://old.example.com".to_owned(),
            client_id: "codex".to_owned(),
            token: token.to_owned(),
            since: "2026-12-25T00:00:00Z".to_owned(),
        }
    }

    fn sign_in(origin: &str, end: SignInEnd) -> EndedSignIn {
        EndedSignIn {
            origin: origin.to_owned(),
            end,
        }
    }

    fn write(path: &Path) {
        fs::create_dir_all(path.parent().expect("parent")).expect("mkdir");
        fs::write(path, "text").expect("write");
    }

    #[test]
    fn a_first_connect_that_was_killed_is_recovered_before_the_program_goes() {
        let home = tempfile::tempdir().expect("temp home");
        let env = Environment::new(home.path());
        assert!(!has_a_setup(home.path(), &env));

        write(&journal::journal_path(home.path(), "antigravity"));

        assert!(has_a_setup(home.path(), &env));
    }

    #[test]
    fn remove_program_deletes_the_program_and_the_empty_folders() {
        let home = tempfile::tempdir().expect("temp home");
        let program = layout::program_path(home.path());
        write(&program);
        // A program that an update downloaded and left goes too.
        write(&layout::bin_dir(home.path()).join(format!(
            "archestra-update-4242{}",
            std::env::consts::EXE_SUFFIX
        )));

        assert_eq!(
            remove_program(home.path()).expect("remove"),
            ProgramRemoval::Removed
        );

        assert!(!layout::archestra_dir(home.path()).exists());
        // A second uninstall has nothing to do.
        assert_eq!(
            remove_program(home.path()).expect("remove again"),
            ProgramRemoval::NotThere
        );
    }

    /// What the launch checks, `archestra connect` and the background leave
    /// goes. A journal is the only record of changes in an app's files.
    #[test]
    fn the_state_of_the_program_goes_and_a_journal_stays() {
        let home = tempfile::tempdir().expect("temp home");
        let connect = layout::connect_dir(home.path());
        for file in [
            "startup/codex.models.json",
            "startup/claude-code.prompt.md",
            "locks/codex.lock.owner",
            "antigravity/0123.json",
            "claude-desktop/0123.json",
            "choice.json",
            "config.json",
        ] {
            write(&connect.join(file));
        }
        pending::add(home.path(), revoke("archestra_cst_own")).expect("waits");
        write(&layout::nocturne_watch_lock_path(home.path()));
        write(&layout::nocturne_handled_path(home.path()));

        assert_eq!(
            remove_connect_state(home.path()),
            [revoke("archestra_cst_own")]
        );
        remove_nocturne_state(home.path());

        let left = |folder: &Path| fs::read_dir(folder).expect("folder").count();
        assert_eq!(left(&layout::archestra_dir(home.path())), 0);

        assert_eq!(journals_line(home.path()), None);

        // The recovery of the Antigravity one reads the names of the files.
        write(&journal::journal_path(home.path(), "antigravity"));
        write(&connect.join("antigravity/0123.json"));
        write(&connect.join("choice.json"));
        remove_connect_state(home.path());
        assert!(journal::journal_path(home.path(), "antigravity").exists());
        assert!(connect.join("antigravity/0123.json").exists());
        assert_eq!(left(&connect), 2);
        let line = journals_line(home.path()).expect("the line");
        assert!(line.contains("the files of Antigravity could"), "{line}");
    }

    /// After an `archestra disconnect` no app is connected, but the context
    /// keeps the setup for a connect again, and the credential store the
    /// person's Claude subscription. The uninstall ends both.
    #[test]
    fn a_setup_that_only_a_context_remembers_ends_too() {
        use crate::connect::{desktop, remembered};
        let home = tempfile::tempdir().expect("temp home");
        // Nothing listens there, so the revoke stays for the report.
        let origin = "http://127.0.0.1:9";
        let mut contexts = contexts::Contexts::empty();
        let id = contexts.add(origin, None);
        contexts::save(home.path(), &contexts).expect("contexts");
        let context = contexts.by_id(&id).expect("the context");
        let setup = serde_json::from_value(serde_json::json!({
            "format": remembered::FORMAT,
            "clientId": desktop::CLIENT_ID,
            "baseUrl": origin,
            "setupId": "s1",
            "token": "archestra_cst_own",
            "disconnectedAt": "2026-12-25T00:00:00Z",
        }))
        .expect("a remembered setup");
        remembered::save(home.path(), context, &setup).expect("remembered");
        let account = desktop::secret::account(origin);
        let subscription = desktop::secret::Kept {
            token: "subscription".to_owned(),
            subscription: true,
        };
        desktop::secret::write(home.path(), &account, &subscription).expect("kept");

        let runtime = tokio::runtime::Runtime::new().expect("runtime");
        end_setups_of_no_app(home.path(), &runtime);

        assert_eq!(desktop::secret::read(home.path(), &account), Ok(None));
        assert!(remembered::load(home.path(), context, desktop::CLIENT_ID).is_none());
        let revokes = remove_connect_state(home.path());
        assert_eq!(revokes.len(), 1);
        assert_eq!(revokes[0].client_id, desktop::CLIENT_ID);
    }

    #[test]
    fn the_files_of_the_person_stay_and_the_report_names_them() {
        let home = tempfile::tempdir().expect("temp home");
        assert_eq!(persons_files_line(home.path()), None);
        // The list of what is private as the program wrote it is no change
        // of the person.
        let privacy = crate::sessions::privacy::file_to_edit(home.path()).expect("the list");
        crate::sessions::privacy::remove_default(home.path());
        assert!(!privacy.exists());

        let config = layout::device_config_path(home.path());
        let database = layout::local_dir(home.path()).join("nocturne.db");
        let change = layout::nocturne_history_dir(home.path()).join("files/x");
        let handled = layout::nocturne_handled_path(home.path());
        for file in [&config, &privacy, &database, &change, &handled] {
            write(file);
        }
        remove_nocturne_state(home.path());
        crate::sessions::privacy::remove_default(home.path());
        for file in [&config, &privacy, &database, &change, &handled] {
            assert!(file.exists(), "{}", file.display());
        }
        let line = persons_files_line(home.path()).expect("the line");
        assert!(
            line.contains(": config.yaml, privacy.md, nocturne, local."),
            "{line}"
        );
    }

    #[test]
    fn remove_program_keeps_the_files_of_other_tools() {
        let home = tempfile::tempdir().expect("temp home");
        write(&layout::program_path(home.path()));
        let other_tool = layout::archestra_dir(home.path()).join("skill-marketplace-cache/x");
        let beside_the_program = layout::bin_dir(home.path()).join("other-program");
        write(&other_tool);
        write(&beside_the_program);

        remove_program(home.path()).expect("remove");

        assert!(!layout::program_path(home.path()).exists());
        assert!(other_tool.exists());
        assert!(beside_the_program.exists());
    }

    #[test]
    fn report_says_what_went_and_how_to_remove_the_device_by_hand() {
        let home = Path::new("/h");
        let stopped = Removal { stopped: true };
        let report_text = report(
            home,
            TrayRemoval {
                stopped: true,
                login_removed: true,
            },
            stopped,
            InArchestra {
                devices: &[
                    Unlinked {
                        shown: "acme.example.com".to_owned(),
                        removal: DeviceRemoval::Removed,
                    },
                    Unlinked {
                        shown: "staging".to_owned(),
                        removal: DeviceRemoval::Removed,
                    },
                ],
                sign_ins: &[
                    sign_in("https://acme.example.com", SignInEnd::SignedOut),
                    sign_in("https://staging.example.com", SignInEnd::ForgottenHere),
                    sign_in(
                        "https://old.example.com",
                        SignInEnd::StaysHere("the store did not answer".to_owned()),
                    ),
                ],
                // The second one is a setup of a sign-in.
                revokes: &[revoke("archestra_cst_own"), revoke("archestra-grant:s1")],
            },
            Deleted {
                bridge: Some(BridgeFiles {
                    config: true,
                    logs: true,
                }),
                contexts: ContextFiles {
                    file: true,
                    folder: true,
                },
                link_type: true,
                launcher: true,
            },
            ProgramRemoval::Removed,
            true,
        );
        assert!(report_text.ends_with(&format!(
            "- Removed the entry that opens archestra:// links.\n\
             - Removed Archestra from {}.\n\
             - Took the `archestra` command off your PATH.",
            crate::tray::APPS_PLACE
        )));
        assert!(report_text.starts_with(
            "Removed Archestra from this device.\n\
             - Closed the tray icon and took it out of the start at login.\n\
             - Stopped archestra in the background, with the MCP bridge.\n"
        ));
        // One line for each Archestra.
        assert!(report_text.contains(
            "- Archestra `acme.example.com` unlinked this device.\n\
             - Archestra `staging` unlinked this device.\n\
             - archestra is signed out of acme.example.com.\n\
             - archestra forgot its sign-in to staging.example.com on this computer. \
             It stays in Archestra until it ends: an admin can end it there sooner.\n\
             - archestra could not remove its sign-in to old.example.com from this computer: \
             the store did not answer.\n\
             - old.example.com did not revoke the setup of Codex.\n  \
             Revoke it by hand: https://old.example.com/connection\n\
             - Deleted "
        ));
        assert!(report_text.contains(&format!(
            "- Deleted {} (the config files with the device keys).",
            layout::contexts_dir(home).display()
        )));
        assert!(report_text.contains(&format!(
            "- Deleted {}.",
            layout::contexts_path(home).display()
        )));
        assert!(report_text.contains(&format!(
            "Deleted the program {}.",
            layout::program_path(home).display()
        )));
        assert!(report_text.contains(&format!(
            "- Deleted {} (the config file with the device key, and the log files).",
            layout::bridge_dir(home).display()
        )));

        let nothing = Removal { stopped: false };
        let report_text = report(
            home,
            NO_TRAY,
            nothing,
            InArchestra {
                devices: &[Unlinked {
                    shown: "archestra.example.com".to_owned(),
                    removal: DeviceRemoval::Failed {
                        base_url: Some("https://archestra.example.com".to_owned()),
                        reason: "Archestra answered with HTTP status 503".to_owned(),
                    },
                }],
                sign_ins: &[],
                revokes: &[],
            },
            Deleted {
                bridge: None,
                contexts: ContextFiles::default(),
                link_type: false,
                launcher: false,
            },
            ProgramRemoval::NotThere,
            false,
        );
        assert!(!report_text.contains("off your PATH"));
        assert!(!report_text.contains("archestra://"));
        assert!(report_text.contains("archestra did not run in the background."));
        assert!(report_text.contains(
            "Archestra `archestra.example.com` did not unlink this device (Archestra answered with HTTP status 503).\n  \
             Unlink it by hand: https://archestra.example.com/account/devices"
        ));
        // No folder of the MCP bridge, no context and no tray icon: no line
        // about them.
        assert!(!report_text.contains("mcp-bridge"), "{report_text}");
        assert!(!report_text.contains("tray icon"), "{report_text}");
        assert!(!report_text.contains("contexts"), "{report_text}");

        // Linked nowhere.
        let report_text = report(
            home,
            NO_TRAY,
            nothing,
            NOTHING_ENDED,
            Deleted {
                bridge: None,
                contexts: ContextFiles::default(),
                link_type: false,
                launcher: false,
            },
            ProgramRemoval::NotThere,
            false,
        );
        assert!(report_text.contains("- This device was not linked to Archestra."));
        // Signed in nowhere: no line about it.
        assert!(!report_text.contains("sign"), "{report_text}");
    }

    #[test]
    fn the_bridge_line_names_only_what_the_folder_held() {
        let home = tempfile::tempdir().expect("temp home");
        assert_eq!(bridge_files(home.path()), None);

        // A folder with only the files of a running bridge.
        let folder = layout::bridge_dir(home.path());
        write(&layout::bridge_lock_path(home.path()));
        assert_eq!(
            bridge_files(home.path()),
            Some(BridgeFiles {
                config: false,
                logs: false
            })
        );
        // A log file put aside counts as a log file.
        write(&folder.join("mcp-bridge.log.1"));
        assert_eq!(
            bridge_files(home.path()),
            Some(BridgeFiles {
                config: false,
                logs: true
            })
        );
        write(&layout::bridge_config_path(home.path()));
        assert_eq!(
            bridge_files(home.path()),
            Some(BridgeFiles {
                config: true,
                logs: true
            })
        );

        let line = |files: BridgeFiles| {
            let removal = Removal { stopped: false };
            report(
                home.path(),
                NO_TRAY,
                removal,
                NOTHING_ENDED,
                Deleted {
                    bridge: Some(files),
                    contexts: ContextFiles::default(),
                    link_type: false,
                    launcher: false,
                },
                ProgramRemoval::Removed,
                false,
            )
            .lines()
            .find(|line| line.contains("mcp-bridge"))
            .expect("the line")
            .to_owned()
        };
        let shown = folder.display();
        for (config, logs, expected) in [
            (
                true,
                false,
                format!("- Deleted {shown} (the config file with the device key)."),
            ),
            (false, true, format!("- Deleted {shown} (the log files).")),
            (false, false, format!("- Deleted {shown}.")),
        ] {
            assert_eq!(line(BridgeFiles { config, logs }), expected);
        }
    }
}
