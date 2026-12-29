//! The `PATH` and the `CODEX_HOME` of the user's terminal, for a run that
//! the OS started.
//!
//! An app that macOS starts (the tray icon at login, a link from the
//! browser, a double-click) gets the `PATH` of launchd:
//! `/usr/bin:/bin:/usr/sbin:/sbin`. A Linux desktop session may not read the
//! startup files of the shell either. The commands of the apps are where
//! the person installed them (`claude` in `~/.local/bin`, Homebrew in
//! `/opt/homebrew/bin`), and a terminal finds them only because those files
//! put the folders on its `PATH`. With the `PATH` of launchd, `claude plugin
//! marketplace add` of a connect is not found. A `CODEX_HOME` that those
//! files set is the folder that Codex reads in a terminal ([`codex_home`]).
//!
//! [`start`] asks the shell of the user for the two, once, on a thread of
//! its own, at the start of such a run. The answer is the shell's `PATH`
//! first, then the folders of this process that it does not have, then the
//! usual install folders that are on this computer. A shell that fails or
//! takes longer than [`SHELL_LIMIT`](unix::SHELL_LIMIT) leaves this
//! process's `PATH` and those folders. [`path`] waits for the answer;
//! [`path_now`] does not, for the main thread of the tray icon.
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

/// The `PATH` for the commands of this run, when [`start`] ran. It waits for
/// the shell, at most a little longer than the shell may take, and never
/// runs the shell itself. `None`: this process's own `PATH` is the one.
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

/// [`path`] with no wait: while the shell runs, this process's `PATH` and
/// the usual install folders. For the main thread of the tray icon, where
/// AppKit builds the menu.
pub fn path_now() -> Option<OsString> {
    #[cfg(unix)]
    {
        unix::path_now()
    }
    #[cfg(not(unix))]
    {
        None
    }
}

/// The `CODEX_HOME` that the user's shell sets, with the wait of [`path`].
/// `None`: it sets none, or this run did not ask the shell.
pub fn codex_home() -> Option<OsString> {
    #[cfg(unix)]
    {
        unix::codex_home()
    }
    #[cfg(not(unix))]
    {
        None
    }
}

/// [`codex_home`] with no wait: `None` too while the shell runs
/// ([`pending`]).
pub fn codex_home_now() -> Option<OsString> {
    #[cfg(unix)]
    {
        unix::codex_home_now()
    }
    #[cfg(not(unix))]
    {
        None
    }
}

/// Whether [`start`] asked the shell and it has not answered yet.
pub fn pending() -> bool {
    #[cfg(unix)]
    {
        unix::pending()
    }
    #[cfg(not(unix))]
    {
        false
    }
}

/// The shell of the user, and the words before a command for it, as a new
/// terminal starts it: a login shell that is interactive, which reads the
/// startup files of a terminal (the shell functions of the startup check
/// among them).
#[cfg(unix)]
pub fn terminal_shell() -> (std::path::PathBuf, &'static [&'static str]) {
    let shell = unix::login_shell();
    let words = unix::shell_args(&shell);
    (shell, words)
}

#[cfg(unix)]
mod unix {
    use std::ffi::OsString;
    use std::path::{Path, PathBuf};
    use std::sync::atomic::{AtomicBool, Ordering};
    use std::sync::{Condvar, Mutex, PoisonError};
    use std::time::{Duration, Instant};

    /// How long the shell of the user may take to say its `PATH`.
    pub(super) const SHELL_LIMIT: Duration = Duration::from_secs(5);

    /// How much longer than [`SHELL_LIMIT`] [`path`] waits for the answer.
    const WAIT_GRACE: Duration = Duration::from_secs(1);

    /// The line before and after the values in what the shell prints: its
    /// startup files may print more.
    const MARKER: &str = "__ARCHESTRA_USER_PATH__";

    /// The start of the line with the `CODEX_HOME`, after the `PATH`.
    const CODEX_HOME_LINE: &str = "CODEX_HOME=";

    /// Set for the shell: startup files that do slow work can skip it.
    const RESOLVING: &str = "ARCHESTRA_RESOLVING_ENVIRONMENT";

    static STARTED: AtomicBool = AtomicBool::new(false);
    static ANSWER: Answer<Shell> = Answer::new();

    /// What the user's shell has in a new terminal.
    #[derive(Debug, Clone, PartialEq, Eq)]
    struct Shell {
        path: OsString,
        codex_home: Option<OsString>,
    }

    pub(super) fn start() {
        if STARTED.swap(true, Ordering::SeqCst) {
            return;
        }
        let started = std::thread::Builder::new()
            .name("user-path".to_owned())
            .spawn(|| ANSWER.give(resolve()));
        if let Err(error) = started {
            tracing::warn!(%error, "cannot ask the shell for its PATH: the usual install folders are added");
            ANSWER.give(fallback());
        }
    }

    pub(super) fn path() -> Option<OsString> {
        Some(shell()?.path)
    }

    pub(super) fn path_now() -> Option<OsString> {
        Some(shell_now()?.path)
    }

    pub(super) fn codex_home() -> Option<OsString> {
        shell()?.codex_home
    }

    pub(super) fn codex_home_now() -> Option<OsString> {
        shell_now()?.codex_home
    }

    pub(super) fn pending() -> bool {
        STARTED.load(Ordering::SeqCst) && !ANSWER.is_given()
    }

    fn shell() -> Option<Shell> {
        STARTED
            .load(Ordering::SeqCst)
            .then(|| ANSWER.wait(SHELL_LIMIT + WAIT_GRACE, fallback))
    }

    fn shell_now() -> Option<Shell> {
        STARTED.load(Ordering::SeqCst).then(|| ANSWER.now(fallback))
    }

    /// The answer of the thread that asks the shell, once it has one.
    struct Answer<T> {
        value: Mutex<Option<T>>,
        given: Condvar,
    }

    impl<T: Clone> Answer<T> {
        const fn new() -> Self {
            Self {
                value: Mutex::new(None),
                given: Condvar::new(),
            }
        }

        fn give(&self, value: T) {
            *self.value.lock().unwrap_or_else(PoisonError::into_inner) = Some(value);
            self.given.notify_all();
        }

        fn is_given(&self) -> bool {
            self.value
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .is_some()
        }

        /// The answer, or `instead` when none comes within `limit`.
        fn wait(&self, limit: Duration, instead: impl FnOnce() -> T) -> T {
            let until = Instant::now() + limit;
            let mut value = self.value.lock().unwrap_or_else(PoisonError::into_inner);
            loop {
                if let Some(given) = value.as_ref() {
                    return given.clone();
                }
                let left = until.saturating_duration_since(Instant::now());
                if left.is_zero() {
                    return instead();
                }
                value = self
                    .given
                    .wait_timeout(value, left)
                    .map_or_else(|error| error.into_inner().0, |(value, _)| value);
            }
        }

        /// The answer, or `instead` while there is none.
        fn now(&self, instead: impl FnOnce() -> T) -> T {
            self.value
                .lock()
                .unwrap_or_else(PoisonError::into_inner)
                .clone()
                .unwrap_or_else(instead)
        }
    }

    fn resolve() -> Shell {
        let shell = login_shell();
        let from_shell = ask_shell(&shell, SHELL_LIMIT);
        let found = match from_shell {
            Ok(from_shell) => {
                tracing::info!(shell = %shell.display(), "the PATH of the user's shell is used");
                Shell {
                    path: with_known_folders(Some(from_shell.path)),
                    ..from_shell
                }
            }
            Err(reason) => {
                tracing::warn!(
                    shell = %shell.display(),
                    reason,
                    "cannot get the PATH of the user's shell: the usual install folders are added"
                );
                fallback()
            }
        };
        tracing::debug!(path = %Path::new(&found.path).display(), "the PATH of the commands");
        found
    }

    /// This process's `PATH` and the usual install folders: the answer while
    /// the shell has not given one, and when it cannot.
    fn fallback() -> Shell {
        Shell {
            path: with_known_folders(None),
            codex_home: None,
        }
    }

    fn with_known_folders(from_shell: Option<OsString>) -> OsString {
        let own = std::env::var_os("PATH").unwrap_or_default();
        let known = std::env::home_dir()
            .map(|home| known_folders(&home))
            .unwrap_or_default();
        merged(
            from_shell.into_iter().chain([own]),
            known.into_iter().filter(|folder| folder.is_dir()),
        )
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
    pub(super) fn login_shell() -> PathBuf {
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

    /// How `shell` starts as in a new terminal, before the command. A login
    /// shell that is interactive reads the startup files of a terminal
    /// (`.zprofile` and `.zshrc`, `.bash_profile`, fish's `config.fish`,
    /// nushell's `config.nu`). csh and tcsh take `-l` only as their one
    /// flag, and read `.cshrc` for every shell.
    pub(super) fn shell_args(shell: &Path) -> &'static [&'static str] {
        match shell.file_name().and_then(|name| name.to_str()) {
            Some("csh" | "tcsh") => &["-c"],
            _ => &["-l", "-i", "-c"],
        }
    }

    /// The command for the shell: one program with quoted arguments, which
    /// sh, zsh, bash, fish, csh and nushell all read the same way. `/bin/sh`
    /// gets what the shell exports, and prints it between the markers.
    fn script() -> String {
        format!(
            "/bin/sh -c 'echo {MARKER}; echo \"$PATH\"; echo \"{CODEX_HOME_LINE}$CODEX_HOME\"; echo {MARKER}'"
        )
    }

    /// What `shell` has in a new terminal. The shell reads no
    /// input, and runs in a process group of its own: no terminal for the
    /// interactive shell to take, and one signal ends what its startup
    /// files started. The output is read on this thread up to `limit`.
    fn ask_shell(shell: &Path, limit: Duration) -> Result<Shell, String> {
        use std::os::unix::process::CommandExt;
        use std::process::{Command, Stdio};

        let until = Instant::now() + limit;
        let mut child = Command::new(shell)
            .args(shell_args(shell))
            .arg(script())
            .env(RESOLVING, "1")
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::null())
            .process_group(0)
            .spawn()
            .map_err(|error| format!("it did not start: {error}"))?;
        let read = match child.stdout.take() {
            Some(stdout) => read_until_markers(&stdout, until, limit),
            None => Err("it has no output".to_owned()),
        };
        end(&mut child);
        between_markers(&read?).ok_or_else(|| "it printed no PATH".to_owned())
    }

    /// What `stdout` gives up to the second marker, the end of the output,
    /// or `until`. A process that the startup files started may keep the
    /// output open after the shell ends: the second marker is enough.
    fn read_until_markers(
        stdout: &std::process::ChildStdout,
        until: Instant,
        limit: Duration,
    ) -> Result<Vec<u8>, String> {
        use rustix::event::{PollFd, PollFlags, Timespec, poll};
        use rustix::io::Errno;

        let mut text = Vec::new();
        let mut chunk = [0_u8; 4096];
        while between_markers(&text).is_none() {
            let left = until.saturating_duration_since(Instant::now());
            if left.is_zero() {
                return Err(format!("it took longer than {} s", limit.as_secs()));
            }
            let wait = Timespec {
                tv_sec: left.as_secs().try_into().unwrap_or(i64::MAX),
                tv_nsec: left.subsec_nanos().into(),
            };
            let mut fds = [PollFd::new(stdout, PollFlags::IN)];
            match poll(&mut fds, Some(&wait)) {
                Ok(0) | Err(Errno::INTR) => continue,
                Ok(_) => {}
                Err(error) => return Err(format!("its output cannot be read: {error}")),
            }
            match rustix::io::read(stdout, &mut chunk) {
                Ok(0) => break,
                Ok(read) => text.extend_from_slice(&chunk[..read]),
                Err(Errno::INTR | Errno::AGAIN) => {}
                Err(error) => return Err(format!("its output cannot be read: {error}")),
            }
        }
        Ok(text)
    }

    /// Ends the shell and its process group, and waits for the shell. The
    /// group goes first: until the wait, the shell's process id, which is
    /// the group's, cannot be another process's.
    fn end(child: &mut std::process::Child) {
        use rustix::process::{Pid, Signal, kill_process_group};

        if let Some(group) = i32::try_from(child.id()).ok().and_then(Pid::from_raw) {
            let _ = kill_process_group(group, Signal::KILL);
        }
        let _ = child.kill();
        let _ = child.wait();
    }

    /// The lines between the two marker lines, when the first is a `PATH`.
    fn between_markers(text: &[u8]) -> Option<Shell> {
        let text = String::from_utf8_lossy(text);
        let mut lines = text.lines().map(str::trim);
        lines.find(|line| *line == MARKER)?;
        let mut inside = Vec::new();
        for line in lines {
            if line == MARKER {
                let path = inside.iter().find(|line: &&&str| !line.is_empty())?;
                let codex_home = inside
                    .iter()
                    .find_map(|line| line.strip_prefix(CODEX_HOME_LINE))
                    .filter(|folder| folder.starts_with('/'));
                return path.starts_with('/').then(|| Shell {
                    path: OsString::from(path),
                    codex_home: codex_home.map(OsString::from),
                });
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
            let shell = |codex_home: Option<&str>| {
                Some(Shell {
                    path: OsString::from("/a/bin:/usr/bin"),
                    codex_home: codex_home.map(OsString::from),
                })
            };
            assert_eq!(between_markers(text.as_bytes()), shell(None));
            for (value, codex_home) in [
                ("/Users/u/work/codex", Some("/Users/u/work/codex")),
                ("", None),
                ("work", None),
            ] {
                let text =
                    format!("{MARKER}\n/a/bin:/usr/bin\n{CODEX_HOME_LINE}{value}\n{MARKER}\n");
                assert_eq!(between_markers(text.as_bytes()), shell(codex_home));
            }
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

        #[test]
        fn csh_and_tcsh_take_only_the_command_flag() {
            assert_eq!(shell_args(Path::new("/bin/tcsh")), ["-c"]);
            assert_eq!(shell_args(Path::new("/bin/csh")), ["-c"]);
            for shell in [
                "/bin/zsh",
                "/bin/bash",
                "/opt/homebrew/bin/fish",
                "/usr/bin/nu",
            ] {
                assert_eq!(shell_args(Path::new(shell)), ["-l", "-i", "-c"], "{shell}");
            }
        }

        mod answer {
            use std::sync::Arc;
            use std::time::Instant;

            use super::super::*;

            #[test]
            fn now_does_not_wait_for_the_shell() {
                let answer = Answer::new();
                let began = Instant::now();
                assert_eq!(answer.now(|| OsString::from("/fallback")), "/fallback");
                assert!(began.elapsed() < Duration::from_millis(100));
                assert!(!answer.is_given());
                answer.give(OsString::from("/from/the/shell"));
                assert!(answer.is_given());
                assert_eq!(
                    answer.now(|| OsString::from("/fallback")),
                    "/from/the/shell"
                );
            }

            #[test]
            fn wait_gives_the_fallback_when_no_answer_comes_in_time() {
                let answer = Answer::new();
                let began = Instant::now();
                let path = answer.wait(Duration::from_millis(200), || OsString::from("/fallback"));
                assert_eq!(path, "/fallback");
                assert!(began.elapsed() >= Duration::from_millis(200));
            }

            #[test]
            fn wait_wakes_when_the_answer_comes() {
                let answer = Arc::new(Answer::new());
                let giver = Arc::clone(&answer);
                let given = std::thread::spawn(move || {
                    std::thread::sleep(Duration::from_millis(100));
                    giver.give(OsString::from("/from/the/shell"));
                });
                let began = Instant::now();
                let path = answer.wait(Duration::from_secs(10), || OsString::from("/fallback"));
                assert_eq!(path, "/from/the/shell");
                assert!(began.elapsed() < Duration::from_secs(5));
                given.join().unwrap();
            }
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
                let shell = fake_shell(
                    folder.path(),
                    "echo 'a greeting of the startup files'\nexport CODEX_HOME=\"/work/my codex\"",
                );
                assert_eq!(
                    ask_shell(&shell, Duration::from_secs(10)),
                    Ok(Shell {
                        path: OsString::from("/from/the/shell:/usr/bin:/bin"),
                        codex_home: Some(OsString::from("/work/my codex")),
                    })
                );
            }

            #[test]
            fn a_process_that_keeps_the_output_open_does_not_hold_the_answer() {
                let folder = tempfile::tempdir().unwrap();
                let shell = fake_shell(folder.path(), "sleep 30 &");
                let began = Instant::now();
                assert_eq!(
                    ask_shell(&shell, Duration::from_secs(10)).map(|shell| shell.path),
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

            /// A process in a group of its own keeps the output open after the
            /// shell's group is ended: the read stops at the limit all the same.
            #[test]
            fn a_process_outside_the_group_does_not_hold_a_shell_that_takes_too_long() {
                let folder = tempfile::tempdir().unwrap();
                let shell = fake_shell(
                    folder.path(),
                    "perl -e 'setpgrp(0, 0); sleep 30' &\nsleep 30",
                );
                let began = Instant::now();
                let answer = ask_shell(&shell, Duration::from_millis(300));
                assert!(answer.unwrap_err().contains("longer"));
                assert!(began.elapsed() < Duration::from_secs(5));
            }

            /// The shell of every Mac, with the flags and the command of a
            /// real start.
            #[cfg(target_os = "macos")]
            #[test]
            fn zsh_gives_its_path() {
                let shell = ask_shell(Path::new("/bin/zsh"), Duration::from_secs(10)).unwrap();
                assert!(Path::new(&shell.path).is_absolute(), "{shell:?}");
            }

            #[test]
            fn a_shell_that_does_not_start_says_so() {
                let answer = ask_shell(Path::new("/nonexistent/shell"), Duration::from_secs(1));
                assert!(answer.unwrap_err().contains("did not start"));
            }
        }
    }
}
