//! The `archestra` command on the `PATH` of the user, so that `archestra
//! bridge stop` works in any terminal, with no `~/.archestra/bin/` before it.
//!
//! [`add`] runs at each `archestra install` and each `archestra bridge start`
//! of the user, and [`remove`] at `archestra uninstall`.
//!
//! - macOS and Linux: two lines in the startup file of the shell of the user
//!   (`$SHELL`): `~/.zshrc`, `~/.bashrc` (`~/.bash_profile` on macOS),
//!   `~/.profile` for another shell, or a file of its own for fish. The file
//!   decides, not the `PATH` of the terminal that runs the install: a
//!   terminal that was open before an uninstall still has the folder on its
//!   `PATH`, but new terminals do not. A terminal that is open already does
//!   not see the change.
//! - Windows: the folder of the program in the `Path` value of the user
//!   (`HKEY_CURRENT_USER\Environment`), with no administrator rights. A
//!   terminal that is open already does not see the change.
//!
//! The parts take the home folder and the environment, so that a test never
//! writes to the real home folder.

use std::io;
use std::path::Path;
#[cfg(unix)]
use std::path::PathBuf;

#[cfg(windows)]
use crate::layout;

/// What [`add`] did.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum Added {
    /// The `Path` value of the user has the folder already: nothing changed.
    #[cfg(windows)]
    AlreadyOnPath,
    /// A startup file of the shell has the lines now (or had them already).
    #[cfg(unix)]
    StartupFile(PathBuf),
    /// The `Path` value of the user has the folder now.
    #[cfg(windows)]
    UserPath,
}

/// Puts the folder of the program on the `PATH` of the user.
pub fn add(home: &Path) -> io::Result<Added> {
    #[cfg(unix)]
    {
        unix::add(home, &unix::Environment::of_this_process())
    }
    #[cfg(windows)]
    {
        windows::add(home)
    }
}

/// [`add`] for an install: a failure is only a warning, as the program works
/// with its full path.
pub fn put_the_program_on_the_path(home: &Path) {
    match add(home) {
        Ok(added) => tracing::info!(?added, "the `archestra` command is on the PATH"),
        Err(error) => {
            tracing::warn!(%error, "cannot put the `archestra` command on the PATH");
        }
    }
}

/// Takes the folder of the program off the `PATH` of the user. `false`:
/// nothing was there.
pub fn remove(home: &Path) -> io::Result<bool> {
    #[cfg(unix)]
    {
        unix::remove(home, &unix::Environment::of_this_process())
    }
    #[cfg(windows)]
    {
        windows::remove(home)
    }
}

#[cfg(unix)]
mod unix {
    use std::ffi::OsString;
    use std::fs;

    use super::{Added, Path, PathBuf, io};

    /// The lines of one variant ([`crate::variant`]): a macOS dev build puts
    /// its own folder on the `PATH`, under its own marker, so that each
    /// variant adds and removes only its own lines.
    struct Lines {
        /// The first line: it says who added the lines, and how they go away.
        marker: &'static str,
        /// The first line when [`add`] made the file: [`remove`] then
        /// removes the file too, when nothing else is in it. A file that was
        /// there keeps `marker`, and stays, also when it is empty.
        made_marker: &'static str,
        sh: &'static str,
        fish: &'static str,
        /// The file of fish in `~/.config/fish/conf.d`.
        fish_file: &'static str,
    }

    const RELEASE: Lines = Lines {
        marker: "# Added by archestra: the `archestra` command. `archestra uninstall` removes these two lines.",
        made_marker: "# Added by archestra, which made this file: the `archestra` command. `archestra uninstall` removes these two lines, and the file when nothing else is in it.",
        sh: "export PATH=\"$HOME/.archestra/bin:$PATH\"",
        fish: "set -gx PATH \"$HOME/.archestra/bin\" $PATH",
        fish_file: "archestra.fish",
    };

    #[cfg_attr(not(target_os = "macos"), allow(dead_code))]
    const DEV: Lines = Lines {
        marker: "# Added by the archestra dev build: the `archestra` command. Its `archestra uninstall` removes these two lines.",
        made_marker: "# Added by the archestra dev build, which made this file: the `archestra` command. Its `archestra uninstall` removes these two lines, and the file when nothing else is in it.",
        sh: "export PATH=\"$HOME/.archestra-dev/bin:$PATH\"",
        fish: "set -gx PATH \"$HOME/.archestra-dev/bin\" $PATH",
        fish_file: "archestra-dev.fish",
    };

    fn lines() -> &'static Lines {
        if crate::variant::is_dev() {
            &DEV
        } else {
            &RELEASE
        }
    }

    #[cfg(test)]
    const MARKER: &str = RELEASE.marker;
    #[cfg(test)]
    const MADE_MARKER: &str = RELEASE.made_marker;
    #[cfg(test)]
    const SH_LINE: &str = RELEASE.sh;
    #[cfg(test)]
    const FISH_LINE: &str = RELEASE.fish;

    /// What decides the startup file. [`Environment::of_this_process`] is the
    /// real one; a test gives its own.
    #[derive(Debug, Default)]
    pub(super) struct Environment {
        /// `$SHELL`: the shell of the user.
        pub shell: Option<OsString>,
        /// `$ZDOTDIR`: where zsh reads `.zshrc` from, when it is not the
        /// home folder.
        pub zdotdir: Option<OsString>,
        /// Terminals on macOS start a login shell: bash then reads
        /// `~/.bash_profile`, not `~/.bashrc`.
        pub macos: bool,
    }

    impl Environment {
        pub(super) fn of_this_process() -> Self {
            Self {
                // An app that the Finder opened may have no `SHELL`:
                // terminals on macOS start zsh unless the person chose
                // another shell.
                shell: std::env::var_os("SHELL")
                    .or_else(|| cfg!(target_os = "macos").then(|| OsString::from("/bin/zsh"))),
                zdotdir: std::env::var_os("ZDOTDIR").filter(|value| !value.is_empty()),
                macos: cfg!(target_os = "macos"),
            }
        }
    }

    pub(super) fn add(home: &Path, environment: &Environment) -> io::Result<Added> {
        let (path, line) = startup_file(home, environment);
        let (text, marker) = match fs::read_to_string(&path) {
            Ok(text) => (text, lines().marker),
            Err(error) if error.kind() == io::ErrorKind::NotFound => {
                (String::new(), lines().made_marker)
            }
            Err(error) => return Err(error),
        };
        if !text.lines().any(|existing| existing == line) {
            if let Some(parent) = path.parent() {
                fs::create_dir_all(parent)?;
            }
            fs::write(&path, with_lines(&text, marker, line))?;
        }
        Ok(Added::StartupFile(path))
    }

    /// Removes the lines from each startup file that [`add`] can write to:
    /// the shell of the user can be another one now.
    pub(super) fn remove(home: &Path, environment: &Environment) -> io::Result<bool> {
        let mut removed = false;
        let mut sh_files = vec![
            home.join(".zshrc"),
            home.join(".bashrc"),
            home.join(".bash_profile"),
            home.join(".profile"),
        ];
        if let Some(zdotdir) = &environment.zdotdir {
            sh_files.push(PathBuf::from(zdotdir).join(".zshrc"));
        }
        for path in sh_files {
            let text = match fs::read_to_string(&path) {
                Ok(text) => text,
                // No such file, or one that is not text: not ours.
                Err(_) => continue,
            };
            if let Some(Without { text, made }) = without_lines(&text, lines().sh) {
                // A file that archestra made, with nothing of the user in
                // it, goes; a file of the user stays, also when empty.
                if made && text.trim().is_empty() {
                    fs::remove_file(&path)?;
                } else {
                    fs::write(&path, text)?;
                }
                removed = true;
            }
        }
        // The fish file has only our lines.
        match fs::remove_file(fish_file(home)) {
            Ok(()) => removed = true,
            Err(error) if error.kind() == io::ErrorKind::NotFound => {}
            Err(error) => return Err(error),
        }
        Ok(removed)
    }

    /// The startup file of the shell of the user, and the line for it.
    fn startup_file(home: &Path, environment: &Environment) -> (PathBuf, &'static str) {
        let shell = environment
            .shell
            .as_deref()
            .map(Path::new)
            .and_then(Path::file_name)
            .and_then(|name| name.to_str());
        match shell {
            Some("zsh") => {
                let folder = environment
                    .zdotdir
                    .as_ref()
                    .map_or_else(|| home.to_owned(), PathBuf::from);
                (folder.join(".zshrc"), lines().sh)
            }
            Some("bash") if environment.macos => (home.join(".bash_profile"), lines().sh),
            Some("bash") => (home.join(".bashrc"), lines().sh),
            Some("fish") => (fish_file(home), lines().fish),
            _ => (home.join(".profile"), lines().sh),
        }
    }

    /// fish reads each file of this folder at its start.
    fn fish_file(home: &Path) -> PathBuf {
        home.join(".config/fish/conf.d").join(lines().fish_file)
    }

    /// `text` with the two lines at its end, after an empty line when the
    /// file has other text.
    fn with_lines(text: &str, marker: &str, line: &str) -> String {
        let mut text = text.to_owned();
        if !text.is_empty() {
            if !text.ends_with('\n') {
                text.push('\n');
            }
            text.push('\n');
        }
        text.push_str(marker);
        text.push('\n');
        text.push_str(line);
        text.push('\n');
        text
    }

    /// A startup file's text after [`without_lines`].
    #[derive(Debug, PartialEq, Eq)]
    struct Without {
        text: String,
        /// The lines said that archestra made the file.
        made: bool,
    }

    /// `text` with no marker line, no `line`, and no empty line that
    /// [`with_lines`] put before them. Each other byte stays. `None`: the
    /// text has no such lines.
    fn without_lines(text: &str, line: &str) -> Option<Without> {
        let mut kept: Vec<&str> = Vec::new();
        let (mut removed, mut made) = (false, false);
        for part in text.split_inclusive('\n') {
            let content = part.trim_end_matches(['\n', '\r']);
            if content == lines().marker || content == lines().made_marker {
                removed = true;
                made |= content == lines().made_marker;
                if kept.last().is_some_and(|last| last.trim().is_empty()) {
                    kept.pop();
                }
            } else if content == line {
                removed = true;
            } else {
                kept.push(part);
            }
        }
        removed.then(|| Without {
            text: kept.concat(),
            made,
        })
    }

    #[cfg(test)]
    mod tests {
        use super::*;
        use crate::layout;

        fn environment(shell: &str) -> Environment {
            Environment {
                shell: Some(OsString::from(shell)),
                ..Environment::default()
            }
        }

        #[test]
        fn add_appends_two_lines_to_the_startup_file_of_the_shell_one_time() {
            let home = tempfile::tempdir().expect("temp home");
            let zshrc = home.path().join(".zshrc");
            fs::write(&zshrc, "alias ll='ls -l'").expect("write");

            let added = add(home.path(), &environment("/bin/zsh")).expect("add");

            assert_eq!(added, Added::StartupFile(zshrc.clone()));
            let expected = format!("alias ll='ls -l'\n\n{MARKER}\n{SH_LINE}\n");
            assert_eq!(fs::read_to_string(&zshrc).expect("read"), expected);
            // A second install does not add the lines again.
            add(home.path(), &environment("/bin/zsh")).expect("add again");
            assert_eq!(fs::read_to_string(&zshrc).expect("read"), expected);
        }

        #[test]
        fn each_shell_has_its_startup_file() {
            let home = Path::new("/h");
            let file_of = |environment: &Environment| startup_file(home, environment).0;
            assert_eq!(file_of(&environment("/bin/zsh")), home.join(".zshrc"));
            assert_eq!(
                file_of(&Environment {
                    zdotdir: Some(OsString::from("/h/.config/zsh")),
                    ..environment("/usr/local/bin/zsh")
                }),
                PathBuf::from("/h/.config/zsh/.zshrc")
            );
            assert_eq!(file_of(&environment("/bin/bash")), home.join(".bashrc"));
            assert_eq!(
                file_of(&Environment {
                    macos: true,
                    ..environment("/bin/bash")
                }),
                home.join(".bash_profile")
            );
            assert_eq!(
                startup_file(home, &environment("/usr/bin/fish")),
                (home.join(".config/fish/conf.d/archestra.fish"), FISH_LINE)
            );
            // Another shell, or none: the file that each POSIX shell reads.
            assert_eq!(file_of(&environment("/bin/dash")), home.join(".profile"));
            assert_eq!(file_of(&Environment::default()), home.join(".profile"));
        }

        #[test]
        fn remove_gives_the_startup_files_back_as_they_were() {
            let home = tempfile::tempdir().expect("temp home");
            let zshrc = home.path().join(".zshrc");
            let original = "export EDITOR=vim\n\n# my aliases\nalias ll='ls -l'\n";
            fs::write(&zshrc, original).expect("write");
            add(home.path(), &environment("/bin/zsh")).expect("add zsh");
            // The user changed the shell later, and has more lines after ours.
            add(home.path(), &environment("/bin/bash")).expect("add bash");
            let bashrc = home.path().join(".bashrc");
            let with_more = format!(
                "{}alias g=git\n",
                fs::read_to_string(&bashrc).expect("read")
            );
            fs::write(&bashrc, with_more).expect("write");
            add(home.path(), &environment("/usr/bin/fish")).expect("add fish");

            assert!(remove(home.path(), &Environment::default()).expect("remove"));

            assert_eq!(fs::read_to_string(&zshrc).expect("read"), original);
            assert_eq!(fs::read_to_string(&bashrc).expect("read"), "alias g=git\n");
            assert!(
                !home
                    .path()
                    .join(".config/fish/conf.d/archestra.fish")
                    .exists()
            );
            // Nothing is left to remove.
            assert!(!remove(home.path(), &Environment::default()).expect("remove again"));
            assert_eq!(fs::read_to_string(&zshrc).expect("read"), original);
        }

        #[test]
        fn remove_leaves_a_file_with_no_lines_of_ours_untouched() {
            assert_eq!(
                without_lines("export PATH=\"$HOME/bin:$PATH\"\n", SH_LINE),
                None
            );
            // A file with Windows line ends keeps them.
            let text = format!("a\r\n\r\n{MARKER}\r\n{SH_LINE}\r\nb\r\n");
            assert_eq!(
                without_lines(&text, SH_LINE),
                Some(Without {
                    text: "a\r\nb\r\n".to_owned(),
                    made: false
                })
            );
        }

        #[test]
        fn remove_deletes_a_startup_file_that_add_made_when_nothing_else_is_in_it() {
            let home = tempfile::tempdir().expect("temp home");
            let profile = home.path().join(".profile");

            add(home.path(), &environment("/bin/sh")).expect("add");

            assert_eq!(
                fs::read_to_string(&profile).expect("read"),
                format!("{MADE_MARKER}\n{SH_LINE}\n")
            );
            assert!(remove(home.path(), &Environment::default()).expect("remove"));
            assert!(!profile.exists(), "the file that add made is gone");
        }

        #[test]
        fn remove_keeps_a_made_file_that_the_user_wrote_to() {
            let home = tempfile::tempdir().expect("temp home");
            let profile = home.path().join(".profile");
            add(home.path(), &environment("/bin/sh")).expect("add");
            let with_more = format!("{}umask 022\n", fs::read_to_string(&profile).expect("read"));
            fs::write(&profile, with_more).expect("write");

            assert!(remove(home.path(), &Environment::default()).expect("remove"));

            assert_eq!(fs::read_to_string(&profile).expect("read"), "umask 022\n");
        }

        #[test]
        fn remove_keeps_an_empty_startup_file_that_the_user_had() {
            let home = tempfile::tempdir().expect("temp home");
            let profile = home.path().join(".profile");
            fs::write(&profile, "").expect("write");
            add(home.path(), &environment("/bin/sh")).expect("add");
            assert_eq!(
                fs::read_to_string(&profile).expect("read"),
                format!("{MARKER}\n{SH_LINE}\n")
            );

            assert!(remove(home.path(), &Environment::default()).expect("remove"));

            assert_eq!(fs::read_to_string(&profile).expect("read"), "");
        }

        #[test]
        fn zsh_puts_the_program_on_its_path_from_the_lines() {
            if !Path::new("/bin/zsh").exists() {
                return;
            }
            // A real zsh that reads only the `.zshrc` of a temp folder.
            let home = tempfile::tempdir().expect("temp home");
            let environment = Environment {
                zdotdir: Some(home.path().as_os_str().to_owned()),
                ..environment("/bin/zsh")
            };
            add(home.path(), &environment).expect("add");

            let output = std::process::Command::new("/bin/zsh")
                .args(["-i", "-c", "print -r -- $PATH"])
                .env_clear()
                .env("HOME", home.path())
                .env("ZDOTDIR", home.path())
                .env("PATH", "/usr/bin:/bin")
                .output()
                .expect("zsh runs");
            let path = String::from_utf8_lossy(&output.stdout);
            let expected = format!("{}:/usr/bin:/bin", layout::bin_dir(home.path()).display());
            assert_eq!(path.trim(), expected, "{output:?}");
        }
    }
}

/// The text of the `Path` value: its folders, with `;` between them. Kept
/// apart from the registry calls, so that a test on each OS covers it.
#[cfg(any(windows, test))]
mod path_value {
    /// `value` with `folder` at its end. `None`: it has the folder already.
    pub(super) fn with_folder(value: &str, folder: &str) -> Option<String> {
        if value
            .split(';')
            .any(|existing| same_folder(existing, folder))
        {
            return None;
        }
        let value = value.trim_end_matches(';');
        Some(if value.is_empty() {
            folder.to_owned()
        } else {
            format!("{value};{folder}")
        })
    }

    /// `value` with no `folder`. Each other folder stays, in its order and
    /// as it is written. `None`: it does not have the folder.
    pub(super) fn without_folder(value: &str, folder: &str) -> Option<String> {
        let kept: Vec<&str> = value
            .split(';')
            .filter(|existing| !same_folder(existing, folder))
            .collect();
        (kept.len() != value.split(';').count()).then(|| kept.join(";"))
    }

    /// Windows paths: no difference between upper and lower case, and a `\`
    /// at the end means the same folder.
    fn same_folder(a: &str, b: &str) -> bool {
        let clean = |folder: &str| folder.trim().trim_end_matches('\\').to_lowercase();
        !a.trim().is_empty() && clean(a) == clean(b)
    }

    #[cfg(test)]
    mod tests {
        use super::*;

        const FOLDER: &str = r"C:\Users\Anna Maria\.archestra\bin";

        #[test]
        fn with_folder_adds_it_one_time_at_the_end() {
            assert_eq!(with_folder("", FOLDER).as_deref(), Some(FOLDER));
            assert_eq!(
                with_folder(r"%USERPROFILE%\bin;C:\Tools;", FOLDER).as_deref(),
                Some(r"%USERPROFILE%\bin;C:\Tools;C:\Users\Anna Maria\.archestra\bin")
            );
            // It is there, written in another way.
            assert_eq!(
                with_folder(r"C:\Tools;c:\users\anna maria\.ARCHESTRA\bin\", FOLDER),
                None
            );
        }

        #[test]
        fn without_folder_removes_only_it() {
            assert_eq!(
                without_folder(
                    r"%USERPROFILE%\bin;C:\Users\Anna Maria\.archestra\bin;C:\Tools",
                    FOLDER
                )
                .as_deref(),
                Some(r"%USERPROFILE%\bin;C:\Tools")
            );
            assert_eq!(without_folder(FOLDER, FOLDER).as_deref(), Some(""));
            assert_eq!(without_folder(r"%USERPROFILE%\bin;C:\Tools", FOLDER), None);
            // A folder that only starts with the same text stays.
            assert_eq!(
                without_folder(r"C:\Users\Anna Maria\.archestra\bin2", FOLDER),
                None
            );
        }
    }
}

#[cfg(windows)]
mod windows {
    use windows_sys::Win32::System::Registry::{
        REG_EXPAND_SZ, REG_VALUE_TYPE, RRF_NOEXPAND, RRF_RT_REG_EXPAND_SZ, RRF_RT_REG_SZ,
    };

    use super::{Added, Path, io, layout, path_value};
    use crate::bridge::win32::{registry_text, set_registry_value, wide};

    const SUBKEY: &str = "Environment";
    const VALUE: &str = "Path";

    pub(super) fn add(home: &Path) -> io::Result<Added> {
        let folder = folder_text(home)?;
        let (value, kind) = read_user_path()?;
        match path_value::with_folder(&value, &folder) {
            None => Ok(Added::AlreadyOnPath),
            Some(value) => {
                write_user_path(&value, kind)?;
                Ok(Added::UserPath)
            }
        }
    }

    pub(super) fn remove(home: &Path) -> io::Result<bool> {
        let folder = folder_text(home)?;
        let (value, kind) = read_user_path()?;
        match path_value::without_folder(&value, &folder) {
            None => Ok(false),
            Some(value) => {
                write_user_path(&value, kind)?;
                Ok(true)
            }
        }
    }

    fn folder_text(home: &Path) -> io::Result<String> {
        layout::bin_dir(home)
            .into_os_string()
            .into_string()
            .map_err(|_| {
                io::Error::new(
                    io::ErrorKind::InvalidInput,
                    "the folder of the program has characters that the Path value cannot hold",
                )
            })
    }

    /// The `Path` value of the user as it is written, with its `%NAME%`
    /// parts not replaced, and its type. No value: empty text, and the type
    /// that a new value gets.
    fn read_user_path() -> io::Result<(String, REG_VALUE_TYPE)> {
        let flags = RRF_RT_REG_SZ | RRF_RT_REG_EXPAND_SZ | RRF_NOEXPAND;
        Ok(registry_text(SUBKEY, VALUE, flags)?.unwrap_or((String::new(), REG_EXPAND_SZ)))
    }

    /// Writes the `Path` value with the type that it had, and tells the open
    /// programs that the environment changed: a terminal that starts after
    /// this gets the new `Path`.
    fn write_user_path(value: &str, kind: REG_VALUE_TYPE) -> io::Result<()> {
        use windows_sys::Win32::UI::WindowsAndMessaging::{
            HWND_BROADCAST, SMTO_ABORTIFHUNG, SendMessageTimeoutW, WM_SETTINGCHANGE,
        };

        set_registry_value(SUBKEY, VALUE, kind, value)?;
        let area = wide(SUBKEY);
        // SAFETY: the string is NUL-terminated UTF-16 that lives for the
        // call, and the call returns in 5 seconds at most. A program that
        // does not answer is not important: the value is written.
        unsafe {
            SendMessageTimeoutW(
                HWND_BROADCAST,
                WM_SETTINGCHANGE,
                0,
                area.as_ptr() as isize,
                SMTO_ABORTIFHUNG,
                5_000,
                std::ptr::null_mut(),
            );
        }
        Ok(())
    }
}
