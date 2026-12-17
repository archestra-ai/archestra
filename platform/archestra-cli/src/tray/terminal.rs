//! Opens a client that runs in a terminal: a click on the line of a client
//! in the menu opens a terminal window that runs its command (`claude`,
//! `codex`).
//!
//! The command runs in the shell of the person, as when they type it in a
//! new terminal: the shell reads its startup files first, so the shell
//! function that the startup check of a connect puts there runs too (it
//! adds the arguments that a connect with the LLM proxy needs).
//!
//! - Windows: a new console of Windows PowerShell, which reads `profile.ps1`,
//!   with `-NoExit`: the window stays when the client ends, so that what it
//!   printed last can be read. Windows 11 shows it in the terminal app that
//!   the person chose as the default one.
//! - macOS: Terminal opens a script, in the folder of the tray icon, that
//!   starts the shell of the person.
//! - Linux: the terminal that `TERMINAL` names, else the first known one on
//!   `PATH` ([`TERMINALS`]), starts the shell of the person.
//!
//! The client starts in the home folder of the person: the tray icon has
//! no project folder to start it in.

use std::ffi::OsStr;
use std::io;
use std::path::Path;

/// Opens a terminal window that runs `command` in `folder`: the name of a
/// command that the shell finds on `PATH`, or the path of a program file.
/// An error: no terminal started.
pub fn open(command: &OsStr, folder: &Path) -> io::Result<()> {
    open_on_this_system(command, folder)
}

#[cfg(windows)]
fn open_on_this_system(command: &OsStr, folder: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;

    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        CREATE_BREAKAWAY_FROM_JOB, CREATE_NEW_CONSOLE, CreateProcessW, PROCESS_INFORMATION,
        STARTUPINFOW,
    };

    let wide = |text: &OsStr| -> Vec<u16> { text.encode_wide().chain([0]).collect() };
    // Windows PowerShell is part of Windows, in this folder; the profiles of
    // the startup check are written for it.
    let shell = std::env::var_os("SystemRoot")
        .map(|root| {
            Path::new(&root)
                .join(r"System32\WindowsPowerShell\v1.0\powershell.exe")
                .into_os_string()
        })
        .filter(|shell| Path::new(shell).is_file())
        .unwrap_or_else(|| "powershell.exe".into());
    let mut line = std::ffi::OsString::from("\"");
    line.push(&shell);
    line.push("\" ");
    line.push(powershell_words(&command.to_string_lossy()));
    let folder = wide(folder.as_os_str());
    // Not `std::process::Command`: it hands the child the standard handles
    // of this program, and the tray icon has none of a console. The shell
    // then reads the end of its input at once, and the window closes as
    // soon as it opens. Started with no handles named, the child gets the
    // ones of its new console.
    let start = |flags: u32| -> io::Result<()> {
        // `CreateProcessW` may write to the command line.
        let mut line = wide(&line);
        // SAFETY: an all-zero STARTUPINFOW is the empty one.
        let mut startup: STARTUPINFOW = unsafe { std::mem::zeroed() };
        startup.cb = size_of::<STARTUPINFOW>() as u32;
        // SAFETY: an all-zero PROCESS_INFORMATION is the empty one.
        let mut info: PROCESS_INFORMATION = unsafe { std::mem::zeroed() };
        // SAFETY: the strings are NUL-terminated and live for the call; the
        // command line is writable, as the function wants; no handle is
        // inherited.
        let created = unsafe {
            CreateProcessW(
                std::ptr::null(),
                line.as_mut_ptr(),
                std::ptr::null(),
                std::ptr::null(),
                0,
                flags,
                std::ptr::null(),
                folder.as_ptr(),
                &startup,
                &mut info,
            )
        };
        if created == 0 {
            return Err(io::Error::last_os_error());
        }
        // SAFETY: both handles are valid and this program's; the terminal
        // runs on without them.
        unsafe {
            CloseHandle(info.hThread);
            CloseHandle(info.hProcess);
        }
        Ok(())
    };
    // A console window of its own. Out of the job of the tray icon where
    // the job allows that, so that the terminal stays when the tray icon
    // starts again; else in it.
    start(CREATE_NEW_CONSOLE | CREATE_BREAKAWAY_FROM_JOB).or_else(|_| start(CREATE_NEW_CONSOLE))
}

/// The words after `powershell.exe` that run `command` and keep the window.
/// `& '<command>'` calls the shell function of that name when the profile
/// has one, else the program: a name or a path, in single quotes, which
/// keep a space, `&` or `$` as they are (a quote in it is doubled). The
/// double quotes make it one argument; a path of Windows has none.
#[cfg(any(windows, test))]
fn powershell_words(command: &str) -> String {
    format!(
        "-NoLogo -NoExit -Command \"& '{}'\"",
        command.replace('\'', "''")
    )
}

#[cfg(target_os = "macos")]
fn open_on_this_system(command: &OsStr, folder: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;

    // Terminal runs a script that it is asked to open, in a new window. The
    // script is in the folder of the tray icon, in the home folder (the one
    // the client starts in): no other account can put a file of its own, or
    // a link, at its name, as it could in a temporary folder that every
    // account shares.
    let name = Path::new(command)
        .file_name()
        .map_or_else(|| "client".into(), |name| name.to_string_lossy());
    let scripts = crate::layout::tray_dir(folder);
    std::fs::create_dir_all(&scripts)?;
    let script = scripts.join(format!("open-{name}.command"));
    let (shell, words) = crate::user_path::terminal_shell();
    std::fs::write(&script, shell_script(&shell, words, command, folder))?;
    std::fs::set_permissions(&script, std::fs::Permissions::from_mode(0o700))?;
    let status = std::process::Command::new("/usr/bin/open")
        .args(["-a", "Terminal"])
        .arg(&script)
        .current_dir(folder)
        .status()?;
    if status.success() {
        Ok(())
    } else {
        Err(io::Error::other(format!(
            "open -a Terminal ended with {status}"
        )))
    }
}

/// The script that Terminal of macOS runs: the shell of the person, in
/// `folder`, with the command.
#[cfg(any(target_os = "macos", test))]
fn shell_script(shell: &Path, words: &[&str], command: &OsStr, folder: &Path) -> String {
    let mut line = format!("exec {}", quoted(&shell.to_string_lossy()));
    for word in words {
        line.push(' ');
        line.push_str(word);
    }
    line.push(' ');
    line.push_str(&quoted(&command_text(command)));
    format!(
        "#!/bin/sh\ncd {} || exit 1\n{line}\n",
        quoted(&folder.to_string_lossy())
    )
}

#[cfg(not(any(windows, target_os = "macos")))]
fn open_on_this_system(command: &OsStr, folder: &Path) -> io::Result<()> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    let on_path = |name: &str| {
        std::env::split_paths(&path)
            .map(|folder| folder.join(name))
            .find(|file| file.is_file())
    };
    let named = std::env::var("TERMINAL")
        .ok()
        .filter(|name| !name.trim().is_empty());
    let (terminal, name) = named
        .iter()
        .map(String::as_str)
        .chain(TERMINALS)
        .find_map(|name| {
            let file = if name.contains('/') {
                Some(std::path::PathBuf::from(name)).filter(|file| file.is_file())
            } else {
                on_path(name)
            }?;
            Some((file, name.to_owned()))
        })
        .ok_or_else(|| io::Error::new(io::ErrorKind::NotFound, "no terminal app was found"))?;
    let (shell, words) = crate::user_path::terminal_shell();
    let mut child = std::process::Command::new(terminal)
        .args(terminal_words(&name))
        .arg(shell)
        .args(words)
        .arg(command_text(command))
        .current_dir(folder)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .spawn()?;
    // The terminal runs for as long as the person keeps it: a thread waits
    // for it, so that it leaves no dead process behind.
    std::thread::spawn(move || {
        let _ = child.wait();
    });
    Ok(())
}

/// What the shell runs: a name as it is, which the shell looks up as the
/// person's typing would be (its functions first); a path in quotes.
#[cfg(any(not(windows), test))]
fn command_text(command: &OsStr) -> String {
    let text = command.to_string_lossy();
    if text.contains('/') {
        quoted(&text)
    } else {
        text.into_owned()
    }
}

/// `text` in single quotes, which sh, bash, zsh and fish read the same way:
/// a quote in it closes the quotes, stands escaped, and opens them again.
#[cfg(any(not(windows), test))]
fn quoted(text: &str) -> String {
    format!("'{}'", text.replace('\'', r"'\''"))
}

/// The terminal apps that the program knows how to start with a command,
/// in the order it tries them: what the system names as its terminal, then
/// the terminal of each desktop, then the ones a person installs.
#[cfg(any(not(any(windows, target_os = "macos")), test))]
const TERMINALS: [&str; 10] = [
    "x-terminal-emulator",
    "gnome-terminal",
    "kgx",
    "konsole",
    "xfce4-terminal",
    "kitty",
    "alacritty",
    "wezterm",
    "foot",
    "xterm",
];

/// The words between a terminal app and the command with its arguments.
/// GNOME's terminals take it after `--`, WezTerm after `start --`, the
/// terminal of Xfce after `-x` (its `-e` takes one word), kitty and foot
/// with no word; the others after `-e`.
#[cfg(any(not(any(windows, target_os = "macos")), test))]
fn terminal_words(terminal: &str) -> &'static [&'static str] {
    let name = terminal.rsplit('/').next().unwrap_or(terminal);
    match name {
        "gnome-terminal" | "kgx" => &["--"],
        "wezterm" => &["start", "--"],
        "xfce4-terminal" => &["-x"],
        "kitty" | "foot" => &[],
        _ => &["-e"],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// PowerShell gets the command in single quotes after `&`: a function
    /// of the profile by that name runs, and a path with a space, an
    /// ampersand or a quote runs as one program.
    #[test]
    fn powershell_runs_the_command_whatever_it_has() {
        assert_eq!(
            powershell_words("codex"),
            r#"-NoLogo -NoExit -Command "& 'codex'""#
        );
        assert_eq!(
            powershell_words(r"C:\Users\O'Brien & Co\AppData\Local\Programs\codex.exe"),
            r#"-NoLogo -NoExit -Command "& 'C:\Users\O''Brien & Co\AppData\Local\Programs\codex.exe'""#
        );
    }

    /// A shell gets a name as it is, so that its function by that name
    /// runs, and a path in quotes.
    #[test]
    fn the_shell_gets_a_name_as_typed_and_a_path_in_quotes() {
        assert_eq!(command_text(OsStr::new("codex")), "codex");
        assert_eq!(
            command_text(OsStr::new("/Users/o'brien/my apps/codex")),
            r"'/Users/o'\''brien/my apps/codex'"
        );
    }

    /// The script of macOS starts the shell of the person as a terminal
    /// does, in the folder, with the command.
    #[test]
    fn the_script_of_macos_starts_the_shell_of_the_person() {
        assert_eq!(
            shell_script(
                Path::new("/bin/zsh"),
                &["-l", "-i", "-c"],
                OsStr::new("codex"),
                Path::new("/Users/ada")
            ),
            "#!/bin/sh\ncd '/Users/ada' || exit 1\nexec '/bin/zsh' -l -i -c 'codex'\n"
        );
        assert!(
            shell_script(
                Path::new("/bin/zsh"),
                &["-l", "-i", "-c"],
                OsStr::new("/opt/my apps/codex"),
                Path::new("/Users/ada")
            )
            .ends_with(concat!(r"-c ''\''/opt/my apps/codex'\'''", "\n"))
        );
    }

    /// Each terminal app gets the command after the words it wants.
    #[test]
    fn each_terminal_takes_the_command_after_its_own_words() {
        assert_eq!(terminal_words("gnome-terminal"), ["--"]);
        assert_eq!(terminal_words("/usr/bin/kgx"), ["--"]);
        assert_eq!(terminal_words("wezterm"), ["start", "--"]);
        assert_eq!(terminal_words("xfce4-terminal"), ["-x"]);
        assert!(terminal_words("kitty").is_empty());
        assert!(terminal_words("foot").is_empty());
        for other in ["x-terminal-emulator", "konsole", "alacritty", "xterm"] {
            assert_eq!(terminal_words(other), ["-e"], "{other}");
            assert!(TERMINALS.contains(&other));
        }
    }
}
