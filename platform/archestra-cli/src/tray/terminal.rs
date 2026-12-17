//! Opens a client that runs in a terminal: a click on the line of a client
//! in the menu opens a terminal window that runs its command (`claude`,
//! `codex`).
//!
//! - Windows: a new console of `cmd.exe /K <program>`. Windows 11 shows it
//!   in the terminal app that the person chose as the default one. `/K`
//!   keeps the window when the client ends, so that what it printed last
//!   can be read.
//! - macOS: `open -a Terminal <program>`: Terminal runs a program file
//!   that it is asked to open, in a new window.
//! - Linux: the terminal that `TERMINAL` names, else the first known one
//!   on `PATH` ([`TERMINALS`]).
//!
//! The client starts in the home folder of the person: the tray icon has
//! no project folder to start it in.

use std::io;
use std::path::Path;

/// Opens a terminal window that runs `program` in `folder`. An error: no
/// terminal started.
pub fn open(program: &Path, folder: &Path) -> io::Result<()> {
    open_on_this_system(program, folder)
}

#[cfg(windows)]
fn open_on_this_system(program: &Path, folder: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;

    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        CREATE_BREAKAWAY_FROM_JOB, CREATE_NEW_CONSOLE, CreateProcessW, PROCESS_INFORMATION,
        STARTUPINFOW,
    };

    let wide = |text: &std::ffi::OsStr| -> Vec<u16> { text.encode_wide().chain([0]).collect() };
    let shell = std::env::var_os("COMSPEC").unwrap_or_else(|| "cmd.exe".into());
    let mut line = std::ffi::OsString::from("\"");
    line.push(&shell);
    line.push("\" ");
    line.push(shell_words(program));
    let folder = wide(folder.as_os_str());
    // Not `std::process::Command`: it hands the child the standard handles
    // of this program, and the tray icon has none of a console. `cmd.exe`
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

/// The words after `cmd.exe` that run `program` and keep the window. `/S`
/// with a pair of quotes around the quoted path: `cmd.exe` then takes off
/// the outer pair only, whatever the path has in it (a space, `&`, a
/// bracket). `/D`: no AutoRun command of the registry runs first. A path of
/// Windows has no quote in it.
#[cfg(any(windows, test))]
fn shell_words(program: &Path) -> String {
    format!("/D /S /K \"\"{}\"\"", program.display())
}

#[cfg(target_os = "macos")]
fn open_on_this_system(program: &Path, folder: &Path) -> io::Result<()> {
    let status = std::process::Command::new("/usr/bin/open")
        .args(["-a", "Terminal"])
        .arg(program)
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

#[cfg(not(any(windows, target_os = "macos")))]
fn open_on_this_system(program: &Path, folder: &Path) -> io::Result<()> {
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
    let mut child = std::process::Command::new(terminal)
        .args(terminal_words(&name))
        .arg(program)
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

/// The words between a terminal app and the program it runs. GNOME's
/// terminals take the command after `--`, WezTerm after `start --`; the
/// others after `-e`.
#[cfg(any(not(any(windows, target_os = "macos")), test))]
fn terminal_words(terminal: &str) -> &'static [&'static str] {
    let name = terminal.rsplit('/').next().unwrap_or(terminal);
    match name {
        "gnome-terminal" | "kgx" => &["--"],
        "wezterm" => &["start", "--"],
        _ => &["-e"],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// `cmd.exe` gets the path in two pairs of quotes after `/S`: a path
    /// with a space or an ampersand runs as one program.
    #[test]
    fn the_console_of_windows_runs_the_program_whatever_its_path_has() {
        assert_eq!(
            shell_words(Path::new(
                r"C:\Users\Ada & Co\AppData\Local\Programs\codex.exe"
            )),
            r#"/D /S /K ""C:\Users\Ada & Co\AppData\Local\Programs\codex.exe"""#
        );
    }

    /// Each terminal app gets the program after the words it wants.
    #[test]
    fn each_terminal_takes_the_command_after_its_own_words() {
        assert_eq!(terminal_words("gnome-terminal"), ["--"]);
        assert_eq!(terminal_words("/usr/bin/kgx"), ["--"]);
        assert_eq!(terminal_words("wezterm"), ["start", "--"]);
        for other in ["x-terminal-emulator", "konsole", "kitty", "xterm", "foot"] {
            assert_eq!(terminal_words(other), ["-e"], "{other}");
            assert!(TERMINALS.contains(&other));
        }
    }
}
