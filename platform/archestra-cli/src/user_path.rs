//! The `PATH` of the user's terminal, for a run that the OS started.
//!
//! An app that macOS starts (the tray icon at login, a link from the
//! browser, a double-click) gets the `PATH` of launchd:
//! `/usr/bin:/bin:/usr/sbin:/sbin`. A Linux desktop session may not read the
//! startup files of the shell either. The commands of the apps are where
//! the person installed them (`claude` in `~/.local/bin`, Homebrew in
//! `/opt/homebrew/bin`), and a terminal finds them only because those files
//! put the folders on its `PATH`. With the `PATH` of launchd, `claude plugin
//! marketplace add` of a connect is not found.
//!
//! [`start`] asks the shell of the user for its `PATH`, once and off the
//! thread that calls it, at the start of such a run. [`path`] gives the
//! answer, and waits for it while the shell runs: the shell's `PATH` first,
//! then the folders of this process that it does not have, then the usual
//! install folders that are on this computer. A shell that fails or takes
//! longer than [`SHELL_LIMIT`] leaves this process's `PATH` and those
//! folders.
//!
//! The answer is not put in the environment of this process: the tray icon
//! knows it is one only after AppKit started its threads. The environment
//! of a run ([`crate::connect::Environment::of_this_process`]) and the
//! processes that the tray icon starts take it from [`path`].

use std::ffi::OsString;

/// Asks the shell of the user for its `PATH`, in the background. For a run
/// that the OS started: a terminal has the `PATH` already. Nothing on
/// Windows, where an app gets the `Path` of the user.
pub fn start() {
    #[cfg(unix)]
    unix::start();
}

/// The `PATH` for the commands of this run, when [`start`] ran: it waits
/// for the shell. `None`: this process's own `PATH` is the one.
pub fn path() -> Option<OsString> {
    #[cfg(unix)]
    {
        unix::path()
    }
    #[cfg(not(unix))]
    {
        None
    }
}

#[cfg(unix)]
mod unix {
    use std::ffi::OsString;
    use std::path::{Path, PathBuf};
    use std::sync::OnceLock;
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::time::Duration;

    /// How long the shell of the user may take to say its `PATH`.
    const SHELL_LIMIT: Duration = Duration::from_secs(5);

    /// The line before and after the `PATH` in what the shell prints: its
    /// startup files may print more.
    const MARKER: &str = "__ARCHESTRA_USER_PATH__";

    /// Set for the shell: startup files that do slow work can skip it.
    const RESOLVING: &str = "ARCHESTRA_RESOLVING_ENVIRONMENT";

    static STARTED: AtomicBool = AtomicBool::new(false);
    static RESOLVED: OnceLock<OsString> = OnceLock::new();

    pub(super) fn start() {
        if !STARTED.swap(true, Ordering::SeqCst) {
            let started = std::thread::Builder::new()
                .name("user-path".to_owned())
                .spawn(|| {
                    RESOLVED.get_or_init(resolve);
                });
            if let Err(error) = started {
                // [`path`] asks on the thread that needs it.
                tracing::debug!(%error, "cannot ask the shell for its PATH in the background");
            }
        }
    }

    pub(super) fn path() -> Option<OsString> {
        STARTED
            .load(Ordering::SeqCst)
            .then(|| RESOLVED.get_or_init(resolve).clone())
    }

    fn resolve() -> OsString {
        let own = std::env::var_os("PATH").unwrap_or_default();
        let shell = login_shell();
        let from_shell = ask_shell(&shell, SHELL_LIMIT);
        match &from_shell {
            Ok(_) => {
                tracing::info!(shell = %shell.display(), "the PATH of the user's shell is used")
            }
            Err(reason) => tracing::warn!(
                shell = %shell.display(),
                reason,
                "cannot get the PATH of the user's shell: the usual install folders are added"
            ),
        }
        let known = std::env::home_dir()
            .map(|home| known_folders(&home))
            .unwrap_or_default();
        let path = merged(
            [from_shell.unwrap_or_default(), own],
            known.into_iter().filter(|folder| folder.is_dir()),
        );
        tracing::debug!(path = %Path::new(&path).display(), "the PATH of the commands");
        path
    }

    /// Folders where the apps' commands are installed, after the shell's.
    fn known_folders(home: &Path) -> Vec<PathBuf> {
        vec![
            // `claude` of the native installer, `pipx`, `uv tool`.
            home.join(".local/bin"),
            // `claude` of an earlier installer.
            home.join(".claude/local"),
            PathBuf::from("/opt/homebrew/bin"),
            PathBuf::from("/usr/local/bin"),
        ]
    }

    /// The folders of each `PATH` in order, then the extra folders, each once.
    /// An empty part, a relative folder and a folder that cannot be on a `PATH`
    /// are left out.
    fn merged(
        paths: impl IntoIterator<Item = OsString>,
        extra: impl IntoIterator<Item = PathBuf>,
    ) -> OsString {
        let mut folders: Vec<PathBuf> = Vec::new();
        let all = paths
            .into_iter()
            .flat_map(|path| std::env::split_paths(&path).collect::<Vec<_>>())
            .chain(extra);
        for folder in all {
            let fits = folder.is_absolute() && std::env::join_paths([&folder]).is_ok();
            if fits && !folders.contains(&folder) {
                folders.push(folder);
            }
        }
        std::env::join_paths(folders).unwrap_or_default()
    }

    /// The shell of the user: `$SHELL`, else the one of the account
    /// (`/etc/passwd`), else the default shell of terminals.
    fn login_shell() -> PathBuf {
        std::env::var_os("SHELL")
            .map(PathBuf::from)
            .filter(|shell| shell.is_absolute())
            .or_else(shell_of_account)
            .unwrap_or_else(|| {
                PathBuf::from(if cfg!(target_os = "macos") {
                    "/bin/zsh"
                } else {
                    "/bin/sh"
                })
            })
    }

    /// The shell of this account in `/etc/passwd`. macOS keeps its accounts in
    /// Directory Services: there it is not found.
    fn shell_of_account() -> Option<PathBuf> {
        let uid = rustix::process::getuid().as_raw().to_string();
        let text = std::fs::read_to_string("/etc/passwd").ok()?;
        text.lines()
            .map(|line| line.split(':').collect::<Vec<_>>())
            .find(|fields| fields.len() == 7 && fields[2] == uid)
            .map(|fields| PathBuf::from(fields[6]))
            .filter(|shell| shell.is_absolute())
    }

    /// The `PATH` that `shell` has in a new terminal: a login shell that is
    /// interactive reads the same startup files (`.zprofile` and `.zshrc`,
    /// `.bash_profile`, fish's `config.fish`). It reads no input, and a shell
    /// that takes longer than `limit` is ended with what it started.
    fn ask_shell(shell: &Path, limit: Duration) -> Result<OsString, String> {
        use std::io::Read;
        use std::os::unix::process::CommandExt;
        use std::process::{Command, Stdio};
        use std::sync::mpsc;

        let script = format!("echo {MARKER}; printenv PATH; echo {MARKER}");
        let mut child = Command::new(shell)
            .args(["-l", "-i", "-c", &script])
            .env(RESOLVING, "1")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            // A group of its own: no terminal for the interactive shell to take,
            // and one signal ends what its startup files started.
            .process_group(0)
            .spawn()
            .map_err(|error| format!("it did not start: {error}"))?;
        let mut stdout = child.stdout.take().ok_or("it has no output")?;
        let (sender, received) = mpsc::channel();
        // Up to the second marker: a process that the startup files started may
        // keep the output open after the shell ends.
        std::thread::spawn(move || {
            let mut text = Vec::new();
            let mut chunk = [0_u8; 4096];
            loop {
                match stdout.read(&mut chunk) {
                    Ok(0) | Err(_) => break,
                    Ok(read) => {
                        text.extend_from_slice(&chunk[..read]);
                        if between_markers(&text).is_some() {
                            break;
                        }
                    }
                }
            }
            let _ = sender.send(text);
        });
        let answer = received.recv_timeout(limit);
        end_group(&mut child);
        let text = answer.map_err(|_| format!("it took longer than {} s", limit.as_secs()))?;
        between_markers(&text).ok_or_else(|| "it printed no PATH".to_owned())
    }

    /// Ends the shell and its group, and waits for the shell.
    fn end_group(child: &mut std::process::Child) {
        use rustix::process::{Pid, Signal, kill_process_group};

        if matches!(child.try_wait(), Ok(None))
            && let Some(group) = i32::try_from(child.id()).ok().and_then(Pid::from_raw)
        {
            let _ = kill_process_group(group, Signal::KILL);
        }
        let _ = child.wait();
    }

    /// The line between the two marker lines, when it is a `PATH`.
    fn between_markers(text: &[u8]) -> Option<OsString> {
        let text = String::from_utf8_lossy(text);
        let mut lines = text.lines().map(str::trim);
        lines.find(|line| *line == MARKER)?;
        let mut inside = Vec::new();
        for line in lines {
            if line == MARKER {
                let path = inside.into_iter().find(|line: &&str| !line.is_empty())?;
                return path.starts_with('/').then(|| OsString::from(path));
            }
            inside.push(line);
        }
        None
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        #[test]
        fn the_shell_comes_first_then_this_process_then_known_folders_each_once() {
            let path = merged(
                [
                    OsString::from("/home/u/.local/bin:/usr/bin:/bin"),
                    OsString::from("/usr/bin:/bin:/usr/sbin:/sbin"),
                ],
                [
                    PathBuf::from("/opt/homebrew/bin"),
                    PathBuf::from("/usr/bin"),
                ],
            );
            assert_eq!(
                path,
                OsString::from(
                    "/home/u/.local/bin:/usr/bin:/bin:/usr/sbin:/sbin:/opt/homebrew/bin"
                )
            );
        }

        #[test]
        fn empty_and_relative_folders_are_left_out() {
            let path = merged([OsString::from("::./bin:/usr/bin:bin:")], []);
            assert_eq!(path, OsString::from("/usr/bin"));
        }

        #[test]
        fn the_path_is_read_between_the_markers_only() {
            let text =
                format!("Last login: today\nwelcome\n{MARKER}\n/a/bin:/usr/bin\n{MARKER}\nbye\n");
            assert_eq!(
                between_markers(text.as_bytes()),
                Some(OsString::from("/a/bin:/usr/bin"))
            );
        }

        #[test]
        fn no_path_without_both_markers_or_with_something_else_between_them() {
            let open = format!("{MARKER}\n/a/bin\n");
            assert_eq!(between_markers(open.as_bytes()), None);
            let none = format!("{MARKER}\n{MARKER}\n");
            assert_eq!(between_markers(none.as_bytes()), None);
            let error = format!("{MARKER}\nprintenv: not found\n{MARKER}\n");
            assert_eq!(between_markers(error.as_bytes()), None);
        }

        #[test]
        fn known_folders_are_in_the_home_folder_and_the_usual_places() {
            let folders = known_folders(Path::new("/Users/u"));
            assert!(folders.contains(&PathBuf::from("/Users/u/.local/bin")));
            assert!(folders.contains(&PathBuf::from("/opt/homebrew/bin")));
        }

        mod shell {
            use std::os::unix::fs::PermissionsExt;
            use std::time::Instant;

            use super::super::*;

            /// A "shell" that runs the script it is given with `/bin/sh`, after
            /// `before`, the part of its startup files.
            fn fake_shell(folder: &Path, before: &str) -> PathBuf {
                let shell = folder.join("shell");
                std::fs::write(
                &shell,
                format!(
                    "#!/bin/sh\n# -l -i -c SCRIPT\n[ \"$1 $2 $3\" = '-l -i -c' ] || exit 9\n[ \"${RESOLVING}\" = 1 ] || exit 8\n{before}\nPATH=/from/the/shell:/usr/bin:/bin\nexport PATH\nexec /bin/sh -c \"$4\"\n"
                ),
            )
            .unwrap();
                std::fs::set_permissions(&shell, std::fs::Permissions::from_mode(0o755)).unwrap();
                shell
            }

            #[test]
            fn asks_the_shell_with_the_flags_of_a_terminal() {
                let folder = tempfile::tempdir().unwrap();
                let shell = fake_shell(folder.path(), "echo 'a greeting of the startup files'");
                assert_eq!(
                    ask_shell(&shell, Duration::from_secs(10)),
                    Ok(OsString::from("/from/the/shell:/usr/bin:/bin"))
                );
            }

            #[test]
            fn a_process_that_keeps_the_output_open_does_not_hold_the_answer() {
                let folder = tempfile::tempdir().unwrap();
                let shell = fake_shell(folder.path(), "sleep 30 &");
                let began = Instant::now();
                assert_eq!(
                    ask_shell(&shell, Duration::from_secs(10)),
                    Ok(OsString::from("/from/the/shell:/usr/bin:/bin"))
                );
                assert!(began.elapsed() < Duration::from_secs(10));
            }

            #[test]
            fn a_shell_that_takes_too_long_is_ended() {
                let folder = tempfile::tempdir().unwrap();
                let shell = fake_shell(folder.path(), "sleep 30");
                let began = Instant::now();
                let answer = ask_shell(&shell, Duration::from_millis(300));
                assert!(answer.unwrap_err().contains("longer"));
                assert!(began.elapsed() < Duration::from_secs(5));
            }

            #[test]
            fn a_shell_that_does_not_start_says_so() {
                let answer = ask_shell(Path::new("/nonexistent/shell"), Duration::from_secs(1));
                assert!(answer.unwrap_err().contains("did not start"));
            }
        }
    }
}
