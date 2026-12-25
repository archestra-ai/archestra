//! Opens a client that runs in a terminal: a click on the line of a client
//! in the menu opens a terminal window that runs its command (`claude`,
//! `codex`).
//!
//! The command runs in the shell of the person, as when they type it in a
//! new terminal: the shell reads its startup files first, so the shell
//! function that the startup check of a connect puts there runs too (it
//! adds the arguments that a connect with the LLM proxy needs).
//!
//! Each system respects the terminal the person chose as their default:
//!
//! - Windows: `TERMINAL` if set, else a new console of Windows PowerShell,
//!   which reads `profile.ps1`, with `-NoExit` (so the window stays when the
//!   client ends). Windows 11 hands that console to the default terminal app
//!   configured in system settings.
//! - macOS: `TERMINAL` if set, else the system default handler for `.command`
//!   scripts (or Unix executables if `.command` is bound to an editor), with
//!   `Terminal.app` as the fallback. Terminals that do not execute `.command`
//!   files directly without prompting (such as Ghostty, WezTerm, kitty,
//!   Alacritty, and Rio) receive the script via their CLI flags instead.
//! - Linux: `TERMINAL` if set, else `xdg-terminal-exec`, else the desktop
//!   environment's configured default terminal (KDE `kdeglobals`, XFCE
//!   `helpers.rc`, GNOME/Cinnamon/MATE `gsettings`), else the first known
//!   terminal on `PATH` (`TERMINALS`).
//!
//! The client starts in the home folder of the person: the tray icon has
//! no project folder to start it in.

use std::ffi::{OsStr, OsString};
use std::io;
use std::path::{Path, PathBuf};

/// Starts an app of the desktop (ChatGPT, Claude Desktop), which has no
/// terminal: by its bundle identifier on macOS (`open -b`), by the program
/// the Store puts in `%LOCALAPPDATA%\Microsoft\WindowsApps` on Windows.
/// Linux has no such app. An error: it did not start.
pub fn open_app(
    app: &crate::connect::apps::DesktopApp,
    env: &crate::connect::paths::Environment,
) -> io::Result<()> {
    open_app_on_this_system(app, env)
}

#[cfg(target_os = "macos")]
fn open_app_on_this_system(
    app: &crate::connect::apps::DesktopApp,
    _: &crate::connect::paths::Environment,
) -> io::Result<()> {
    // Today's identifier first, then those of earlier versions: the first
    // that macOS knows starts.
    let mut last = None;
    for bundle_id in app.bundle_ids {
        let status = open_bundle(bundle_id)?;
        if status.success() {
            return Ok(());
        }
        last = Some(format!("open -b {bundle_id} ended with {status}"));
    }
    Err(io::Error::other(last.unwrap_or_else(|| {
        "the app has no bundle identifier".to_owned()
    })))
}

/// `open` hands the app its own environment on top of the one of the login
/// session, so it runs with none: the app starts as the Dock starts it.
/// With the `HOME` of a run that has a home folder of its own, an app does
/// not find the login keychain and signs the person out.
#[cfg(target_os = "macos")]
fn open_bundle(bundle_id: &str) -> io::Result<std::process::ExitStatus> {
    std::process::Command::new("/usr/bin/open")
        .args(["-b", bundle_id])
        .env_clear()
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()
}

#[cfg(windows)]
fn open_app_on_this_system(
    app: &crate::connect::apps::DesktopApp,
    env: &crate::connect::paths::Environment,
) -> io::Result<()> {
    let local = env
        .var("LOCALAPPDATA")
        .map(PathBuf::from)
        .unwrap_or_else(|| env.home().join(r"AppData\Local"));
    let program = local
        .join(r"Microsoft\WindowsApps")
        .join(app.windows_program);
    start_detached(&program)
}

/// Starts a program as a process of its own: it stays when the tray icon
/// ends.
#[cfg(windows)]
fn start_detached(program: &Path) -> io::Result<()> {
    use std::os::windows::process::CommandExt;
    const DETACHED_PROCESS: u32 = 0x0000_0008;
    std::process::Command::new(program)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .creation_flags(DETACHED_PROCESS)
        .spawn()
        .map(|_| ())
}

#[cfg(not(any(target_os = "macos", windows)))]
fn open_app_on_this_system(
    app: &crate::connect::apps::DesktopApp,
    _: &crate::connect::paths::Environment,
) -> io::Result<()> {
    Err(io::Error::new(
        io::ErrorKind::Unsupported,
        format!("{} has no app on this system", app.windows_program),
    ))
}

/// Starts the first window of the app that this computer has. `false`: it
/// has none that starts, so the app is its command in a terminal.
pub fn open_window(
    windows: &crate::connect::apps::Windows,
    env: &crate::connect::paths::Environment,
) -> bool {
    open_window_on_this_system(windows, env)
}

#[cfg(target_os = "macos")]
fn open_window_on_this_system(
    windows: &crate::connect::apps::Windows,
    _: &crate::connect::paths::Environment,
) -> bool {
    windows
        .bundle_ids
        .iter()
        .any(|bundle_id| open_bundle(bundle_id).is_ok_and(|status| status.success()))
}

#[cfg(windows)]
fn open_window_on_this_system(
    windows: &crate::connect::apps::Windows,
    env: &crate::connect::paths::Environment,
) -> bool {
    windows
        .windows_programs
        .iter()
        .map(|rel| env.home().join(rel.replace('/', r"\")))
        .filter(|program| program.is_file())
        .any(|program| start_detached(&program).is_ok())
}

#[cfg(not(any(target_os = "macos", windows)))]
fn open_window_on_this_system(
    windows: &crate::connect::apps::Windows,
    env: &crate::connect::paths::Environment,
) -> bool {
    use std::os::unix::process::CommandExt;
    let command_env = crate::connect::command::CommandEnv {
        path: env.var("PATH").map(ToOwned::to_owned),
        ..Default::default()
    };
    let on_path = windows
        .linux_commands
        .iter()
        .filter_map(|name| crate::connect::command::find_program(name, &command_env));
    let in_home = windows
        .linux_programs
        .iter()
        .map(|rel| env.home().join(rel))
        .filter(|program| program.is_file());
    on_path.chain(in_home).any(|program| {
        let started = std::process::Command::new(program)
            .current_dir(env.home())
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            // A group of its own: the app stays when the tray icon ends.
            .process_group(0)
            .spawn();
        match started {
            Ok(mut child) => {
                // So that it leaves no zombie when it ends.
                std::thread::spawn(move || {
                    let _ = child.wait();
                });
                true
            }
            Err(_) => false,
        }
    })
}

/// Opens a terminal window that runs `command` in `folder`: the name of a
/// command that the shell finds on `PATH`, or the path of a program file.
/// An error: no terminal started.
pub fn open(command: &OsStr, folder: &Path) -> io::Result<()> {
    open_on_this_system(command, folder)
}

#[cfg(windows)]
fn open_on_this_system(command: &OsStr, folder: &Path) -> io::Result<()> {
    use std::os::windows::ffi::OsStrExt;
    use std::os::windows::process::CommandExt;

    use windows_sys::Win32::Foundation::CloseHandle;
    use windows_sys::Win32::System::Threading::{
        CREATE_BREAKAWAY_FROM_JOB, CREATE_NEW_CONSOLE, CreateProcessW, PROCESS_INFORMATION,
        STARTUPINFOW,
    };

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
    let command_text = command.to_string_lossy();

    // Respect an explicit `TERMINAL` override if set and resolvable; fall back
    // to Windows' native console handoff (which respects the OS Default
    // Terminal Application setting on Windows 11) if it is unset or fails.
    if let Ok(raw) = std::env::var("TERMINAL")
        && let Some((program, extra_args)) =
            parse_windows_terminal_spec(&raw, is_windows_file_or_alias)
        && let Some(resolved) = resolve_windows_executable(&program)
    {
        let args = windows_terminal_args(&program, &extra_args, folder, &shell, &command_text);
        let spawn_with = |flags: u32| {
            std::process::Command::new(&resolved)
                .args(&args)
                .current_dir(folder)
                .env_remove(crate::update::LOCK_HELD_VAR)
                .env_remove(crate::update::LOCK_FD_VAR)
                .stdin(std::process::Stdio::null())
                .stdout(std::process::Stdio::null())
                .stderr(std::process::Stdio::null())
                .creation_flags(flags)
                .spawn()
        };
        match spawn_with(CREATE_BREAKAWAY_FROM_JOB).or_else(|_| spawn_with(0)) {
            Ok(mut child) => {
                std::thread::spawn(move || {
                    let _ = child.wait();
                });
                return Ok(());
            }
            Err(error) => {
                tracing::warn!(
                    terminal = %resolved.display(),
                    %error,
                    "configured TERMINAL did not start; falling back to default Windows console"
                );
            }
        }
    }

    let wide = |text: &OsStr| -> Vec<u16> { text.encode_wide().chain([0]).collect() };
    let mut line = OsString::from("\"");
    line.push(&shell);
    line.push("\" ");
    line.push(powershell_words(&command_text));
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

/// Returns `true` for regular files AND Windows Store App Execution Aliases
/// (such as `%LOCALAPPDATA%\Microsoft\WindowsApps\wt.exe`, which are
/// `IO_REPARSE_TAG_APPEXECLINK` reparse points where `Path::is_file()` can
/// return `false`).
#[cfg(windows)]
fn is_windows_file_or_alias(path: &Path) -> bool {
    std::fs::symlink_metadata(path).is_ok_and(|meta| !meta.is_dir())
}

#[cfg(windows)]
fn resolve_windows_executable(name: &str) -> Option<PathBuf> {
    let pathext: Vec<String> = std::env::var("PATHEXT")
        .unwrap_or_else(|_| ".COM;.EXE;.BAT;.CMD".to_owned())
        .split(';')
        .map(str::trim)
        .filter(|ext| !ext.is_empty())
        .map(str::to_owned)
        .collect();

    let probe_dir = |dir: Option<&Path>, candidate_name: &str| -> Option<PathBuf> {
        let base = match dir {
            Some(dir) => dir.join(candidate_name),
            None => PathBuf::from(candidate_name),
        };
        if is_windows_file_or_alias(&base) {
            return Some(base);
        }
        for ext in &pathext {
            let mut with_ext = base.as_os_str().to_os_string();
            with_ext.push(ext);
            let candidate = PathBuf::from(with_ext);
            if is_windows_file_or_alias(&candidate) {
                return Some(candidate);
            }
        }
        None
    };

    if name.contains('\\') || name.contains('/') {
        return probe_dir(None, name);
    }

    let path = std::env::var_os("PATH")?;
    for dir in std::env::split_paths(&path) {
        if let Some(found) = probe_dir(Some(&dir), name) {
            return Some(found);
        }
    }
    None
}

/// Escapes all characters PowerShell treats as single-quote delimiters
/// (ASCII `'` plus Unicode single quotes `\u{2018}`..=`\u{201B}`) by doubling
/// them, and removes line breaks that would terminate a `-Command` expression.
#[cfg(any(windows, test))]
fn escape_powershell_single_quoted(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    for ch in text.chars() {
        match ch {
            '\'' | '\u{2018}' | '\u{2019}' | '\u{201A}' | '\u{201B}' => {
                out.push(ch);
                out.push(ch);
            }
            '\r' | '\n' => {}
            other => out.push(other),
        }
    }
    out
}

/// Escapes `"` (and any preceding backslashes) according to Windows
/// `CommandLineToArgvW` rules so embedded `"` or `\"` cannot break out of a
/// double-quoted argument passed to `CreateProcessW`.
#[cfg(any(windows, test))]
fn escape_windows_double_quoted(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut backslashes = 0usize;
    for ch in text.chars() {
        if ch == '\\' {
            backslashes += 1;
        } else if ch == '"' {
            for _ in 0..(backslashes * 2 + 1) {
                out.push('\\');
            }
            out.push('"');
            backslashes = 0;
        } else {
            for _ in 0..backslashes {
                out.push('\\');
            }
            backslashes = 0;
            out.push(ch);
        }
    }
    for _ in 0..backslashes {
        out.push('\\');
    }
    out
}

/// The words after `powershell.exe` that run `command` and keep the window.
/// `& '<command>'` calls the shell function of that name when the profile
/// has one, else the program: a name or a path, in single quotes, which
/// keep a space, `&` or `$` as they are (any PowerShell single-quote
/// character is doubled, and `"` / preceding `\` are escaped for
/// `CreateProcessW`).
#[cfg(any(windows, test))]
fn powershell_words(command: &str) -> String {
    let escaped = escape_windows_double_quoted(&escape_powershell_single_quoted(command));
    format!("-NoLogo -NoExit -Command \"& '{escaped}'\"")
}

/// Escapes `;` as `\;` in arguments passed to Windows Terminal (`wt.exe`)
/// before `--`, because `wt` otherwise splits on `;` as a subcommand separator.
#[cfg(any(windows, test))]
fn escape_wt_arg(value: &OsStr) -> OsString {
    OsString::from(value.to_string_lossy().replace(';', r"\;"))
}

/// The arguments passed to a `TERMINAL`-configured terminal app on Windows
/// so it launches PowerShell in `folder` and runs `command`.
#[cfg(any(windows, test))]
fn windows_terminal_args(
    terminal: &str,
    extra_args: &[String],
    folder: &Path,
    shell: &OsStr,
    command: &str,
) -> Vec<OsString> {
    let mut args: Vec<OsString> = extra_args.iter().map(OsString::from).collect();
    if !has_command_separator(extra_args) {
        let stem = binary_stem(terminal);
        match stem.as_str() {
            "wt" => {
                args.push(OsString::from("-d"));
                args.push(escape_wt_arg(folder.as_os_str()));
                args.push(OsString::from("--"));
            }
            "wezterm" | "wezterm-gui" => {
                args.push(OsString::from("start"));
                args.push(OsString::from("--cwd"));
                args.push(folder.as_os_str().to_os_string());
                args.push(OsString::from("--"));
            }
            "alacritty" => {
                args.push(OsString::from("--working-directory"));
                args.push(folder.as_os_str().to_os_string());
                args.push(OsString::from("-e"));
            }
            "rio" => {
                args.push(OsString::from("--working-dir"));
                args.push(folder.as_os_str().to_os_string());
                args.push(OsString::from("-e"));
            }
            _ => {
                args.extend(terminal_words(terminal).iter().map(OsString::from));
            }
        }
    }
    args.push(shell.to_os_string());
    args.push(OsString::from("-NoLogo"));
    args.push(OsString::from("-NoExit"));
    args.push(OsString::from("-Command"));
    args.push(OsString::from(format!(
        "& '{}'",
        escape_powershell_single_quoted(command)
    )));
    args
}

/// Parses a Windows `TERMINAL` specification without POSIX backslash-escaping
/// (so paths like `C:\Users\ada\bin\alacritty.exe --option x=1` and UNC paths
/// keep their backslashes intact).
#[cfg(any(windows, test))]
fn parse_windows_terminal_spec(
    raw: &str,
    path_exists: impl Fn(&Path) -> bool,
) -> Option<(String, Vec<String>)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if path_exists(Path::new(trimmed)) {
        return Some((trimmed.to_owned(), Vec::new()));
    }
    let mut parts = split_windows_args(trimmed);
    if parts.is_empty() {
        return None;
    }
    let program = parts.remove(0);
    Some((program, parts))
}

#[cfg(any(windows, test))]
fn split_windows_args(input: &str) -> Vec<String> {
    let mut args = Vec::new();
    let mut current = String::new();
    let mut in_quotes = false;
    let mut started = false;
    let mut chars = input.chars().peekable();

    while let Some(ch) = chars.next() {
        match ch {
            '\\' => {
                let mut backslashes = 1usize;
                while chars.peek() == Some(&'\\') {
                    chars.next();
                    backslashes += 1;
                }
                if chars.peek() == Some(&'"') {
                    // Per CommandLineToArgvW: 2n backslashes + `"` -> n backslashes and
                    // toggle quote; 2n+1 backslashes + `"` -> n backslashes and literal `"`.
                    for _ in 0..(backslashes / 2) {
                        current.push('\\');
                    }
                    chars.next();
                    if backslashes % 2 == 1 {
                        current.push('"');
                    } else {
                        in_quotes = !in_quotes;
                    }
                } else {
                    for _ in 0..backslashes {
                        current.push('\\');
                    }
                }
                started = true;
            }
            '"' => {
                in_quotes = !in_quotes;
                started = true;
            }
            c if c.is_whitespace() && !in_quotes => {
                if started {
                    args.push(std::mem::take(&mut current));
                    started = false;
                }
            }
            other => {
                current.push(other);
                started = true;
            }
        }
    }
    if started {
        args.push(current);
    }
    args
}

#[cfg(target_os = "macos")]
fn open_on_this_system(command: &OsStr, folder: &Path) -> io::Result<()> {
    use std::io::Write;
    use std::os::unix::fs::{DirBuilderExt, OpenOptionsExt, PermissionsExt};

    // A script in the folder of the tray icon, in the home folder (the one
    // the client starts in): no other account can put a file of its own, or
    // a link, at its name, as it could in a temporary folder that every
    // account shares.
    let name = sanitize_script_name(command);
    let scripts = crate::layout::tray_dir(folder);
    if !scripts.exists() {
        let mut builder = std::fs::DirBuilder::new();
        builder.recursive(true).mode(0o700);
        builder.create(&scripts)?;
    }
    let script = scripts.join(format!("open-{name}.command"));
    let (shell, words) = crate::user_path::terminal_shell();
    let body = shell_script(&shell, words, command, folder);
    let mut file = std::fs::OpenOptions::new()
        .create(true)
        .write(true)
        .truncate(true)
        .mode(0o700)
        .open(&script)?;
    file.write_all(body.as_bytes())?;
    file.set_permissions(std::fs::Permissions::from_mode(0o700))?;
    drop(file);

    if let Some(target) = resolve_macos_terminal(&script, folder) {
        match target {
            MacTerminalTarget::App {
                app,
                kind,
                extra_args,
            } => {
                let args = macos_open_args(&app, kind, &extra_args, &script, folder);
                let status = std::process::Command::new("/usr/bin/open")
                    .args(&args)
                    .current_dir(folder)
                    .stdin(std::process::Stdio::null())
                    .stdout(std::process::Stdio::null())
                    .stderr(std::process::Stdio::null())
                    .status();
                match status {
                    Ok(status) if status.success() => return Ok(()),
                    Ok(status) => {
                        tracing::warn!(
                            app = %app.display(),
                            %status,
                            "default macOS terminal did not open; falling back to Terminal.app"
                        );
                    }
                    Err(error) => {
                        tracing::warn!(
                            app = %app.display(),
                            %error,
                            "default macOS terminal failed to start; falling back to Terminal.app"
                        );
                    }
                }
            }
            MacTerminalTarget::Binary {
                program,
                extra_args,
            } => {
                let argv = build_unix_terminal_argv(&program, &extra_args, &shell, words, command);
                match spawn_detached_in_folder(&program, &argv, Some(folder)) {
                    Ok(()) => return Ok(()),
                    Err(error) => {
                        tracing::warn!(
                            terminal = %program.display(),
                            %error,
                            "configured TERMINAL binary did not start; falling back to Terminal.app"
                        );
                    }
                }
            }
        }
    }

    let status = std::process::Command::new("/usr/bin/open")
        .args(["-a", "Terminal"])
        .arg(&script)
        .current_dir(folder)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .status()?;
    if status.success() {
        Ok(())
    } else {
        Err(io::Error::other(format!(
            "open -a Terminal ended with {status}"
        )))
    }
}

#[cfg(target_os = "macos")]
enum MacTerminalTarget {
    App {
        app: PathBuf,
        kind: MacTerminalKind,
        extra_args: Vec<String>,
    },
    Binary {
        program: PathBuf,
        extra_args: Vec<String>,
    },
}

/// Resolves the macOS terminal to launch:
/// 1. `TERMINAL` environment variable (app bundle, bundle ID, app name, or CLI binary).
/// 2. Launch Services default handler for `.command` (`com.apple.terminal.shell-script`).
/// 3. Launch Services default handler for `/bin/sh` (`public.unix-executable`), in case
///    `.command` was bound to a text editor like Xcode or VS Code.
///
/// Returns `None` to fall back to `Terminal.app`.
#[cfg(target_os = "macos")]
fn resolve_macos_terminal(script: &Path, home: &Path) -> Option<MacTerminalTarget> {
    if let Ok(raw) = std::env::var("TERMINAL")
        && let Some(target) = resolve_macos_env_terminal(&raw, home)
    {
        return Some(target);
    }

    for probe in [script, Path::new("/bin/sh")] {
        if let Some(app) = default_app_for_path(probe) {
            let info = read_macos_app_info(&app);
            if let Some(kind) = classify_macos_terminal(&app, &info) {
                return Some(MacTerminalTarget::App {
                    app,
                    kind,
                    extra_args: Vec::new(),
                });
            }
        }
    }

    None
}

#[cfg(target_os = "macos")]
fn resolve_macos_env_terminal(raw: &str, home: &Path) -> Option<MacTerminalTarget> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }

    // Match multi-word macOS app names (e.g. `Warp Preview`) before splitting.
    if !trimmed.contains('/')
        && let Some(app) = find_macos_app_by_name(trimmed, home)
    {
        let info = read_macos_app_info(&app);
        let kind = classify_macos_terminal(&app, &info).unwrap_or(MacTerminalKind::OpenScript);
        return Some(MacTerminalTarget::App {
            app,
            kind,
            extra_args: Vec::new(),
        });
    }

    let (program, extra_args) = parse_terminal_spec(trimmed, |path| path.exists())?;
    let path = PathBuf::from(&program);

    if is_macos_app_bundle(&path) {
        let info = read_macos_app_info(&path);
        let kind = classify_macos_terminal(&path, &info).unwrap_or(MacTerminalKind::OpenScript);
        return Some(MacTerminalTarget::App {
            app: path,
            kind,
            extra_args,
        });
    }
    if path.is_file() {
        // Direct execution of the `ghostty` binary is unsupported on macOS;
        // launch `Ghostty.app` via `open -na` instead.
        if binary_stem(&program) == "ghostty"
            && let Some(app) = find_ghostty_app(&path, home)
        {
            return Some(MacTerminalTarget::App {
                app,
                kind: MacTerminalKind::Ghostty,
                extra_args,
            });
        }
        return Some(MacTerminalTarget::Binary {
            program: path,
            extra_args,
        });
    }

    // Bundle identifier, e.g. `com.mitchellh.ghostty`.
    if program.contains('.')
        && strip_app_suffix(&program).is_none()
        && let Some(app) = app_for_bundle_id(&program)
    {
        let info = read_macos_app_info(&app);
        let kind = classify_macos_terminal(&app, &info).unwrap_or(MacTerminalKind::OpenScript);
        return Some(MacTerminalTarget::App {
            app,
            kind,
            extra_args,
        });
    }

    // Application name, e.g. `Ghostty` or `Ghostty.app`.
    if !program.contains('/')
        && let Some(app) = find_macos_app_by_name(&program, home)
    {
        let info = read_macos_app_info(&app);
        let kind = classify_macos_terminal(&app, &info).unwrap_or(MacTerminalKind::OpenScript);
        return Some(MacTerminalTarget::App {
            app,
            kind,
            extra_args,
        });
    }

    // CLI binary on `PATH`, e.g. `kitty` or `alacritty`.
    if !program.contains('/')
        && let Some(binary) = find_on_path(&program)
    {
        if binary_stem(&program) == "ghostty"
            && let Some(app) = find_ghostty_app(&binary, home)
        {
            return Some(MacTerminalTarget::App {
                app,
                kind: MacTerminalKind::Ghostty,
                extra_args,
            });
        }
        return Some(MacTerminalTarget::Binary {
            program: binary,
            extra_args,
        });
    }

    None
}

#[cfg(target_os = "macos")]
fn find_ghostty_app(binary: &Path, home: &Path) -> Option<PathBuf> {
    let canonical = std::fs::canonicalize(binary).unwrap_or_else(|_| binary.to_path_buf());
    for ancestor in canonical.ancestors() {
        if is_macos_app_bundle(ancestor) {
            return Some(ancestor.to_path_buf());
        }
    }
    app_for_bundle_id("com.mitchellh.ghostty").or_else(|| find_macos_app_by_name("Ghostty", home))
}

#[cfg(target_os = "macos")]
fn is_macos_app_bundle(path: &Path) -> bool {
    path.is_dir()
        && (path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
            || path.join("Contents/Info.plist").is_file())
}

#[cfg(any(target_os = "macos", test))]
fn strip_app_suffix(name: &str) -> Option<&str> {
    let tail = name.len().checked_sub(4)?;
    let (head, suffix) = name.split_at_checked(tail)?;
    suffix.eq_ignore_ascii_case(".app").then_some(head)
}

#[cfg(target_os = "macos")]
fn find_macos_app_by_name(name: &str, home: &Path) -> Option<PathBuf> {
    let target = strip_app_suffix(name).unwrap_or(name);
    let dirs = [
        PathBuf::from("/Applications"),
        home.join("Applications"),
        PathBuf::from("/System/Applications/Utilities"),
        PathBuf::from("/System/Applications"),
    ];
    for dir in dirs {
        let Ok(entries) = std::fs::read_dir(&dir) else {
            continue;
        };
        for entry in entries.flatten() {
            let candidate = entry.path();
            if candidate
                .extension()
                .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
                && candidate
                    .file_stem()
                    .and_then(OsStr::to_str)
                    .is_some_and(|stem| stem.eq_ignore_ascii_case(target))
            {
                return Some(candidate);
            }
        }
    }
    None
}

#[cfg(target_os = "macos")]
fn default_app_for_path(path: &Path) -> Option<PathBuf> {
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::{NSString, NSURL};

    objc2::rc::autoreleasepool(|_| {
        let path = path.to_str()?;
        let url = NSURL::fileURLWithPath(&NSString::from_str(path));
        let app = NSWorkspace::sharedWorkspace().URLForApplicationToOpenURL(&url)?;
        app.path().map(|path| PathBuf::from(path.to_string()))
    })
}

#[cfg(target_os = "macos")]
fn app_for_bundle_id(bundle_id: &str) -> Option<PathBuf> {
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::NSString;

    objc2::rc::autoreleasepool(|_| {
        let app = NSWorkspace::sharedWorkspace()
            .URLForApplicationWithBundleIdentifier(&NSString::from_str(bundle_id))?;
        app.path().map(|path| PathBuf::from(path.to_string()))
    })
}

/// Reads `CFBundleIdentifier` and `CFBundleDocumentTypes` from `Contents/Info.plist`
/// using `plutil -extract`, so unrelated `<data>` or `<date>` keys in the plist
/// never cause JSON conversion to fail.
#[cfg(target_os = "macos")]
fn read_macos_app_info(app: &Path) -> MacAppInfo {
    let plist = app.join("Contents/Info.plist");
    if !plist.is_file() {
        return MacAppInfo::default();
    }
    let bundle_id = std::process::Command::new("/usr/bin/plutil")
        .args(["-extract", "CFBundleIdentifier", "raw", "-o", "-"])
        .arg(&plist)
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| {
            let text = String::from_utf8_lossy(&output.stdout).trim().to_owned();
            (!text.is_empty()).then_some(text)
        });
    let doc_types = std::process::Command::new("/usr/bin/plutil")
        .args(["-extract", "CFBundleDocumentTypes", "json", "-o", "-"])
        .arg(&plist)
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()
        .filter(|output| output.status.success())
        .and_then(|output| serde_json::from_slice::<serde_json::Value>(&output.stdout).ok());
    let has_shell_role = doc_types
        .as_ref()
        .is_some_and(document_types_have_shell_role);
    MacAppInfo {
        bundle_id,
        has_shell_role,
    }
}

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, Default, PartialEq, Eq)]
struct MacAppInfo {
    bundle_id: Option<String>,
    has_shell_role: bool,
}

#[cfg(any(target_os = "macos", test))]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum MacTerminalKind {
    /// Opens `.command` scripts directly via `/usr/bin/open -a <app> <script>`
    /// (Terminal.app, iTerm2, Warp, and any other `.app` with Shell role).
    OpenScript,
    /// Ghostty: passes `-e <script>` so Ghostty executes immediately without
    /// showing an interactive file-execution confirmation modal.
    Ghostty,
    /// WezTerm: `open -na <app> --args start --cwd <folder> -- <script>`.
    WezTerm,
    /// kitty: `open -na <app> --args --directory <folder> -- <script>`.
    Kitty,
    /// Alacritty: `open -na <app> --args --working-directory <folder> -e <script>`.
    Alacritty,
    /// Rio: `open -na <app> --args --working-dir <folder> -e <script>`.
    Rio,
}

#[cfg(any(target_os = "macos", test))]
fn document_types_have_shell_role(doc_types: &serde_json::Value) -> bool {
    doc_types.as_array().is_some_and(|docs| {
        docs.iter().any(|doc| {
            doc.get("CFBundleTypeRole")
                .and_then(serde_json::Value::as_str)
                .is_some_and(|role| role.eq_ignore_ascii_case("shell"))
        })
    })
}

/// Classifies a macOS `.app` bundle as a terminal emulator (and how to invoke
/// it), or `None` if the bundle is not a terminal (for example Xcode, VS Code,
/// or TextEdit bound to `.command` for editing).
#[cfg(any(target_os = "macos", test))]
fn classify_macos_terminal(app: &Path, info: &MacAppInfo) -> Option<MacTerminalKind> {
    if let Some(bundle_id) = info.bundle_id.as_deref() {
        match bundle_id.to_ascii_lowercase().as_str() {
            "com.mitchellh.ghostty" | "com.mitchellh.ghostty.debug" => {
                return Some(MacTerminalKind::Ghostty);
            }
            "com.github.wez.wezterm" => return Some(MacTerminalKind::WezTerm),
            "net.kovidgoyal.kitty" => return Some(MacTerminalKind::Kitty),
            "org.alacritty" => return Some(MacTerminalKind::Alacritty),
            "com.raphaelamorim.rio" => return Some(MacTerminalKind::Rio),
            "com.apple.terminal"
            | "com.googlecode.iterm2"
            | "dev.warp.warp-stable"
            | "dev.warp.warp-preview"
            | "dev.warp.warp"
            | "co.zeit.hyper"
            | "org.tabby"
            | "dev.commandline.waveterm"
            | "org.contourterminal.contour" => return Some(MacTerminalKind::OpenScript),
            _ => {}
        }
    }

    if let Some(stem) = app.file_stem().and_then(OsStr::to_str) {
        match stem.to_ascii_lowercase().as_str() {
            "ghostty" => return Some(MacTerminalKind::Ghostty),
            "wezterm" => return Some(MacTerminalKind::WezTerm),
            "kitty" => return Some(MacTerminalKind::Kitty),
            "alacritty" => return Some(MacTerminalKind::Alacritty),
            "rio" => return Some(MacTerminalKind::Rio),
            "terminal" | "iterm" | "iterm2" | "warp" | "warppreview" | "warp preview" | "hyper"
            | "tabby" | "wave" | "contour" | "cmux" => return Some(MacTerminalKind::OpenScript),
            _ => {}
        }
    }

    info.has_shell_role.then_some(MacTerminalKind::OpenScript)
}

/// Builds the argument list for `/usr/bin/open` to launch `script` in `folder`
/// using the given macOS terminal app.
#[cfg(any(target_os = "macos", test))]
fn macos_open_args(
    app: &Path,
    kind: MacTerminalKind,
    extra_args: &[String],
    script: &Path,
    folder: &Path,
) -> Vec<OsString> {
    let app = app.as_os_str().to_os_string();
    let script = script.as_os_str().to_os_string();
    match kind {
        MacTerminalKind::OpenScript => vec![OsString::from("-a"), app, script],
        MacTerminalKind::Ghostty => {
            let mut args = vec![OsString::from("-na"), app, OsString::from("--args")];
            args.extend(extra_args.iter().map(OsString::from));
            if !has_command_separator(extra_args) {
                let mut working_dir = OsString::from("--working-directory=");
                working_dir.push(folder.as_os_str());
                args.push(working_dir);
                args.push(OsString::from("-e"));
            }
            args.push(script);
            args
        }
        MacTerminalKind::WezTerm => {
            let mut args = vec![OsString::from("-na"), app, OsString::from("--args")];
            args.extend(extra_args.iter().map(OsString::from));
            if !has_command_separator(extra_args) {
                args.push(OsString::from("start"));
                args.push(OsString::from("--cwd"));
                args.push(folder.as_os_str().to_os_string());
                args.push(OsString::from("--"));
            }
            args.push(script);
            args
        }
        MacTerminalKind::Kitty => {
            let mut args = vec![OsString::from("-na"), app, OsString::from("--args")];
            args.extend(extra_args.iter().map(OsString::from));
            if !has_command_separator(extra_args) {
                args.push(OsString::from("--directory"));
                args.push(folder.as_os_str().to_os_string());
                args.push(OsString::from("--"));
            }
            args.push(script);
            args
        }
        MacTerminalKind::Alacritty => {
            let mut args = vec![OsString::from("-na"), app, OsString::from("--args")];
            args.extend(extra_args.iter().map(OsString::from));
            if !has_command_separator(extra_args) {
                args.push(OsString::from("--working-directory"));
                args.push(folder.as_os_str().to_os_string());
                args.push(OsString::from("-e"));
            }
            args.push(script);
            args
        }
        MacTerminalKind::Rio => {
            let mut args = vec![OsString::from("-na"), app, OsString::from("--args")];
            args.extend(extra_args.iter().map(OsString::from));
            if !has_command_separator(extra_args) {
                args.push(OsString::from("--working-dir"));
                args.push(folder.as_os_str().to_os_string());
                args.push(OsString::from("-e"));
            }
            args.push(script);
            args
        }
    }
}

/// Sanitizes the basename of `command` into a safe filename stem for
/// `open-<name>.command`.
#[cfg(any(target_os = "macos", test))]
fn sanitize_script_name(command: &OsStr) -> String {
    let raw = Path::new(command)
        .file_name()
        .map_or_else(|| "client".into(), |name| name.to_string_lossy());
    let cleaned: String = raw
        .chars()
        .map(|ch| {
            if ch.is_ascii_alphanumeric() || matches!(ch, '-' | '_') {
                ch
            } else {
                '-'
            }
        })
        .collect();
    let trimmed = cleaned.trim_matches('-');
    if trimmed.is_empty() {
        "client".to_owned()
    } else {
        trimmed.to_owned()
    }
}

/// The script that a macOS terminal runs: the shell of the person, in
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
        "#!/bin/sh\ncd -- {} || exit 1\n{line}\n",
        quoted(&folder.to_string_lossy())
    )
}

#[cfg(not(any(windows, target_os = "macos")))]
fn open_on_this_system(command: &OsStr, folder: &Path) -> io::Result<()> {
    let (shell, words) = crate::user_path::terminal_shell();
    let mut argv = vec![shell.into_os_string()];
    argv.extend(words.iter().map(OsString::from));
    argv.push(OsString::from(command_text(command)));
    open_command_on_linux(&argv, Some(folder))
}

#[cfg(any(not(any(windows, target_os = "macos")), test))]
#[derive(Debug, Clone, PartialEq, Eq)]
struct LinuxCandidate {
    program: String,
    extra_args: Vec<String>,
    separator_explicit: bool,
}

#[cfg(any(not(any(windows, target_os = "macos")), test))]
impl LinuxCandidate {
    fn from_spec(raw: &str, path_exists: impl Fn(&Path) -> bool) -> Option<Self> {
        let (program, extra_args) = parse_terminal_spec(raw, path_exists)?;
        let separator_explicit = has_command_separator(&extra_args);
        Some(Self {
            program,
            extra_args,
            separator_explicit,
        })
    }

    fn named(program: impl Into<String>) -> Self {
        Self {
            program: program.into(),
            extra_args: Vec::new(),
            separator_explicit: false,
        }
    }

    fn build_argv(&self, command_argv: &[OsString]) -> Vec<OsString> {
        let mut args: Vec<OsString> = self.extra_args.iter().map(OsString::from).collect();
        if !self.separator_explicit {
            args.extend(terminal_words(&self.program).iter().map(OsString::from));
        }
        // `lxterminal -e` concatenates trailing arguments and re-parses them
        // with `g_shell_parse_argv`, so pass one POSIX-quoted command string.
        if binary_stem(&self.program) == "lxterminal" && !self.separator_explicit {
            let joined = command_argv
                .iter()
                .map(|arg| quoted(&arg.to_string_lossy()))
                .collect::<Vec<_>>()
                .join(" ");
            args.push(OsString::from(joined));
        } else {
            args.extend(command_argv.iter().cloned());
        }
        args
    }
}

/// Opens a Linux terminal window running `command_argv` directly (used both
/// by [`open`] for CLI clients and by `tray::linux::desktop::open_terminal`
/// for `archestra://` links).
#[cfg(not(any(windows, target_os = "macos")))]
pub(in crate::tray) fn open_command_on_linux(
    command_argv: &[OsString],
    folder: Option<&Path>,
) -> io::Result<()> {
    let candidates = collect_linux_terminal_candidates();
    let mut last_error: Option<io::Error> = None;

    for candidate in candidates {
        let resolved = if candidate.program.contains('/') {
            let path = PathBuf::from(&candidate.program);
            if is_executable_file(&path) {
                Some(path)
            } else {
                None
            }
        } else {
            find_on_path(&candidate.program)
        };
        let Some(binary) = resolved else {
            continue;
        };

        let args = candidate.build_argv(command_argv);
        match spawn_detached_in_folder(&binary, &args, folder) {
            Ok(()) => return Ok(()),
            Err(error) => {
                tracing::warn!(terminal = %binary.display(), %error, "the terminal did not start");
                last_error = Some(error);
            }
        }
    }

    Err(last_error
        .unwrap_or_else(|| io::Error::new(io::ErrorKind::NotFound, "no terminal app was found")))
}

#[cfg(not(any(windows, target_os = "macos")))]
fn collect_linux_terminal_candidates() -> Vec<LinuxCandidate> {
    let mut candidates: Vec<LinuxCandidate> = Vec::new();
    let mut push_unique = |candidate: LinuxCandidate| {
        if !candidates.contains(&candidate) {
            candidates.push(candidate);
        }
    };

    if let Ok(named) = std::env::var("TERMINAL")
        && let Some(candidate) = LinuxCandidate::from_spec(&named, is_executable_file)
    {
        push_unique(candidate);
    }

    // FreeDesktop standard default terminal launcher.
    push_unique(LinuxCandidate::named("xdg-terminal-exec"));

    // Desktop-environment configured defaults.
    let home = std::env::home_dir();
    let xdg_config = std::env::var_os("XDG_CONFIG_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| home.as_ref().map(|home| home.join(".config")));
    let xdg_data = std::env::var_os("XDG_DATA_HOME")
        .filter(|value| !value.is_empty())
        .map(PathBuf::from)
        .or_else(|| home.as_ref().map(|home| home.join(".local/share")));
    let desktop = std::env::var("XDG_CURRENT_DESKTOP").unwrap_or_default();

    if let Some(config_dir) = xdg_config.as_deref() {
        for raw in desktop_config_terminals(&desktop, config_dir, xdg_data.as_deref()) {
            if let Some(candidate) = LinuxCandidate::from_spec(&raw, is_executable_file) {
                push_unique(candidate);
            }
        }
    }

    for schema in linux_gsettings_schemas(&desktop) {
        if let Some(candidate) = read_gsettings_terminal(schema) {
            push_unique(candidate);
        }
    }

    for terminal in TERMINALS {
        push_unique(LinuxCandidate::named(*terminal));
    }

    candidates
}

#[cfg(not(any(windows, target_os = "macos")))]
fn read_gsettings_terminal(schema: &str) -> Option<LinuxCandidate> {
    let output = std::process::Command::new("gsettings")
        .args(["get", schema, "exec"])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()?;
    if !output.status.success() {
        return None;
    }
    let exec = parse_gsettings_string(&String::from_utf8_lossy(&output.stdout))?;
    // For known terminals, `terminal_words` already knows the modern flags;
    // for unknown terminals, also consult `exec-arg` if configured.
    if is_known_unix_terminal(&exec) {
        return Some(LinuxCandidate::named(exec));
    }
    let exec_arg = std::process::Command::new("gsettings")
        .args(["get", schema, "exec-arg"])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()
        .filter(|out| out.status.success())
        .and_then(|out| parse_gsettings_string(&String::from_utf8_lossy(&out.stdout)));
    Some(gsettings_candidate(exec, exec_arg))
}

#[cfg(any(not(any(windows, target_os = "macos")), test))]
fn gsettings_candidate(exec: String, exec_arg: Option<String>) -> LinuxCandidate {
    match exec_arg {
        Some(arg) if !arg.is_empty() => LinuxCandidate {
            program: exec,
            extra_args: shlex::split(&arg).unwrap_or_else(|| vec![arg]),
            separator_explicit: true,
        },
        _ => LinuxCandidate::named(exec),
    }
}

/// Reads desktop-environment terminal configuration files (KDE `kdeglobals`,
/// XFCE `helpers.rc`) when `desktop` matches that environment (or as a
/// fallback when `XDG_CURRENT_DESKTOP` is unset).
#[cfg(any(not(any(windows, target_os = "macos")), test))]
fn desktop_config_terminals(
    desktop: &str,
    config_dir: &Path,
    data_dir: Option<&Path>,
) -> Vec<String> {
    let mut found = Vec::new();
    let lower = desktop.to_ascii_lowercase();
    let is_kde = lower.contains("kde") || lower.contains("plasma") || lower.is_empty();
    let is_xfce = lower.contains("xfce") || lower.is_empty();

    if is_kde
        && let Ok(text) = std::fs::read_to_string(config_dir.join("kdeglobals"))
        && let Some(terminal) = parse_kdeglobals_terminal(&text)
    {
        found.push(terminal);
    }

    if is_xfce
        && let Ok(text) = std::fs::read_to_string(config_dir.join("xfce4/helpers.rc"))
        && let Some(helper) = parse_xfce_helpers_terminal(&text)
    {
        if helper == "custom-TerminalEmulator" {
            if let Some(data_dir) = data_dir
                && let Ok(desktop_file) = std::fs::read_to_string(
                    data_dir.join("xfce4/helpers/custom-TerminalEmulator.desktop"),
                )
                && let Some(binary) = parse_xfce_custom_helper(&desktop_file)
            {
                found.push(binary);
            }
        } else {
            found.push(helper);
        }
    }

    found
}

/// Extracts `TerminalApplication=` (or `TerminalApplication[$e]=`) from the
/// `[General]` section of KDE's `kdeglobals`.
#[cfg(any(not(any(windows, target_os = "macos")), test))]
fn parse_kdeglobals_terminal(text: &str) -> Option<String> {
    let mut in_general = false;
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') || line.starts_with(';') {
            continue;
        }
        if line.starts_with('[') && line.ends_with(']') {
            in_general = line == "[General]";
            continue;
        }
        if in_general
            && let Some((key, value)) = line.split_once('=')
            && matches!(
                key.trim(),
                "TerminalApplication" | "TerminalApplication[$e]"
            )
        {
            let value = value.trim();
            if !value.is_empty() {
                return Some(value.to_owned());
            }
        }
    }
    None
}

/// Extracts `TerminalEmulator=` from XFCE's `xfce4/helpers.rc`, mapping
/// XFCE's built-in helper aliases to their binary names.
#[cfg(any(not(any(windows, target_os = "macos")), test))]
fn parse_xfce_helpers_terminal(text: &str) -> Option<String> {
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if line.is_empty() || line.starts_with('#') {
            continue;
        }
        if let Some((key, value)) = line.split_once('=')
            && key.trim() == "TerminalEmulator"
        {
            let value = value.trim();
            if value.is_empty() {
                return None;
            }
            let mapped = match value {
                "debian-x-terminal-emulator" => "x-terminal-emulator",
                "Terminal" => "xfce4-terminal",
                other => other,
            };
            return Some(mapped.to_owned());
        }
    }
    None
}

/// Extracts the first binary from `X-XFCE-Binaries=` (or falls back to
/// `X-XFCE-Commands=`) in an XFCE custom helper `.desktop` file.
#[cfg(any(not(any(windows, target_os = "macos")), test))]
fn parse_xfce_custom_helper(text: &str) -> Option<String> {
    let mut fallback_command = None;
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if let Some((key, value)) = line.split_once('=') {
            match key.trim() {
                "X-XFCE-Binaries" => {
                    if let Some(binary) = value
                        .split(';')
                        .map(str::trim)
                        .find(|entry| !entry.is_empty())
                    {
                        return Some(binary.to_owned());
                    }
                }
                "X-XFCE-Commands" if fallback_command.is_none() => {
                    fallback_command = value
                        .split(';')
                        .map(str::trim)
                        .find(|entry| !entry.is_empty())
                        .map(str::to_owned);
                }
                _ => {}
            }
        }
    }
    fallback_command
}

/// Parses and unescapes a GVariant string returned by `gsettings get`.
#[cfg(any(not(any(windows, target_os = "macos")), test))]
fn parse_gsettings_string(text: &str) -> Option<String> {
    let trimmed = text.trim();
    let inner = trimmed
        .strip_prefix('\'')
        .and_then(|s| s.strip_suffix('\''))
        .or_else(|| trimmed.strip_prefix('"').and_then(|s| s.strip_suffix('"')))
        .unwrap_or(trimmed);
    let mut unescaped = String::with_capacity(inner.len());
    let mut chars = inner.chars();
    while let Some(ch) = chars.next() {
        if ch == '\\' {
            match chars.next() {
                Some('\'') => unescaped.push('\''),
                Some('"') => unescaped.push('"'),
                Some('\\') => unescaped.push('\\'),
                Some(other) => {
                    unescaped.push('\\');
                    unescaped.push(other);
                }
                None => unescaped.push('\\'),
            }
        } else {
            unescaped.push(ch);
        }
    }
    let trimmed = unescaped.trim();
    (!trimmed.is_empty()).then(|| trimmed.to_owned())
}

/// Returns the `gsettings` terminal schema(s) relevant to `XDG_CURRENT_DESKTOP`.
#[cfg(any(not(any(windows, target_os = "macos")), test))]
fn linux_gsettings_schemas(desktop: &str) -> Vec<&'static str> {
    let mut schemas = Vec::new();
    for part in desktop.split(':') {
        let schema = match part.trim().to_ascii_lowercase().as_str() {
            "cinnamon" | "x-cinnamon" => Some("org.cinnamon.desktop.default-applications.terminal"),
            "mate" => Some("org.mate.applications-terminal"),
            "gnome" | "ubuntu" | "unity" | "budgie" | "pantheon" | "pop" => {
                Some("org.gnome.desktop.default-applications.terminal")
            }
            _ => None,
        };
        if let Some(schema) = schema
            && !schemas.contains(&schema)
        {
            schemas.push(schema);
        }
    }
    schemas
}

#[cfg(unix)]
fn is_executable_file(path: &Path) -> bool {
    use std::os::unix::fs::PermissionsExt;

    std::fs::metadata(path)
        .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
}

#[cfg(unix)]
fn find_on_path(name: &str) -> Option<PathBuf> {
    let path = crate::user_path::path()
        .or_else(|| std::env::var_os("PATH"))
        .unwrap_or_default();
    std::env::split_paths(&path)
        .map(|folder| folder.join(name))
        .find(|file| is_executable_file(file))
}

#[cfg(unix)]
fn spawn_detached_in_folder(
    program: &Path,
    args: &[OsString],
    folder: Option<&Path>,
) -> io::Result<()> {
    use std::os::unix::process::CommandExt;

    let mut command = std::process::Command::new(program);
    command
        .args(args)
        .env_remove(crate::update::LOCK_HELD_VAR)
        .env_remove(crate::update::LOCK_FD_VAR)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        // A process group of its own so tray restarts or signals never kill
        // open terminal windows.
        .process_group(0);
    if let Some(path) = crate::user_path::path() {
        command.env("PATH", path);
    }
    if let Some(folder) = folder {
        command.current_dir(folder);
    }
    let mut child = command.spawn()?;
    let label = program.display().to_string();
    // The terminal runs for as long as the person keeps it: a thread waits
    // for it, so that it leaves no dead process behind.
    std::thread::spawn(move || {
        if let Ok(status) = child.wait()
            && !status.success()
        {
            tracing::warn!(terminal = %label, %status, "terminal exited with non-zero status");
        }
    });
    Ok(())
}

#[cfg(target_os = "macos")]
fn build_unix_terminal_argv(
    program: &Path,
    extra_args: &[String],
    shell: &Path,
    words: &[&str],
    command: &OsStr,
) -> Vec<OsString> {
    let mut args: Vec<OsString> = extra_args.iter().map(OsString::from).collect();
    if !has_command_separator(extra_args) {
        args.extend(
            terminal_words(&program.to_string_lossy())
                .iter()
                .map(OsString::from),
        );
    }
    args.push(shell.as_os_str().to_os_string());
    args.extend(words.iter().map(OsString::from));
    args.push(OsString::from(command_text(command)));
    args
}

/// Parses a POSIX `TERMINAL` specification into `(program, extra_args)`.
/// If the raw trimmed string is itself an existing file or bundle path (e.g.
/// containing spaces), it is kept intact with no extra arguments.
#[cfg(any(unix, test))]
fn parse_terminal_spec(
    raw: &str,
    path_exists: impl Fn(&Path) -> bool,
) -> Option<(String, Vec<String>)> {
    let trimmed = raw.trim();
    if trimmed.is_empty() {
        return None;
    }
    if path_exists(Path::new(trimmed)) {
        return Some((trimmed.to_owned(), Vec::new()));
    }
    let mut parts = shlex::split(trimmed).unwrap_or_else(|| {
        trimmed
            .split_whitespace()
            .map(str::to_owned)
            .collect::<Vec<_>>()
    });
    if parts.is_empty() {
        return None;
    }
    let program = parts.remove(0);
    Some((program, parts))
}

fn has_command_separator(extra_args: &[String]) -> bool {
    extra_args
        .last()
        .is_some_and(|last| matches!(last.as_str(), "-e" | "--" | "-x"))
}

fn binary_stem(terminal: &str) -> String {
    let base = terminal.rsplit(['/', '\\']).next().unwrap_or(terminal);
    let lower = base.to_ascii_lowercase();
    match lower.strip_suffix(".exe") {
        Some(stripped) => stripped.to_owned(),
        None => lower,
    }
}

#[cfg(any(not(any(windows, target_os = "macos")), test))]
fn is_known_unix_terminal(terminal: &str) -> bool {
    let stem = binary_stem(terminal);
    TERMINALS.contains(&stem.as_str())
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

/// The terminal apps that the program knows how to start with a command on
/// Linux, in the order it tries them after `TERMINAL`, `xdg-terminal-exec`,
/// and desktop-environment defaults.
#[cfg(any(not(any(windows, target_os = "macos")), test))]
const TERMINALS: &[&str] = &[
    "x-terminal-emulator",
    "ghostty",
    "gnome-terminal",
    "kgx",
    "ptyxis",
    "konsole",
    "xfce4-terminal",
    "mate-terminal",
    "lxterminal",
    "kitty",
    "alacritty",
    "wezterm",
    "foot",
    "rio",
    "xterm",
];

/// The words between a terminal app and the command with its arguments.
/// GNOME's terminals (`gnome-terminal`, `kgx`, `ptyxis`), `xdg-terminal-exec`,
/// `kitty` and `foot` take it after `--` (preventing command flags such as
/// `-c` or `--from-os` from being parsed as terminal options), WezTerm after
/// `start --`, Xfce/MATE after `-x` (their `-e` takes one word); the others
/// (including `ghostty`, `alacritty`, `konsole`, `rio`, `xterm`) after `-e`.
fn terminal_words(terminal: &str) -> &'static [&'static str] {
    match binary_stem(terminal).as_str() {
        "xdg-terminal-exec" | "kitty" | "foot" | "gnome-terminal" | "kgx" | "ptyxis" => &["--"],
        "wezterm" | "wezterm-gui" => &["start", "--"],
        "xfce4-terminal" | "mate-terminal" => &["-x"],
        _ => &["-e"],
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    /// PowerShell gets the command in single quotes after `&`: ASCII and
    /// Unicode single quotes are doubled, and double quotes are escaped for
    /// `CreateProcessW`.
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
        // Unicode right single quote (\u{2019}) is a PowerShell quote delimiter.
        assert_eq!(
            powershell_words("C:\\Users\\O\u{2019}Brien\\codex.exe"),
            "-NoLogo -NoExit -Command \"& 'C:\\Users\\O\u{2019}\u{2019}Brien\\codex.exe'\""
        );
        // Embedded `"` and `\"` cannot break out of `-Command "..."`.
        assert_eq!(
            powershell_words(r#"C:\Users\a"b\codex.exe"#),
            r#"-NoLogo -NoExit -Command "& 'C:\Users\a\"b\codex.exe'""#
        );
        assert_eq!(
            powershell_words(r#"C:\Users\a\"b\codex.exe"#),
            r#"-NoLogo -NoExit -Command "& 'C:\Users\a\\\"b\codex.exe'""#
        );
    }

    /// Windows `TERMINAL` overrides get the working directory and command
    /// separator expected by Windows Terminal (escaping `;`), WezTerm,
    /// Alacritty, Rio, and generic terminals.
    #[test]
    fn windows_terminal_override_builds_per_app_arguments() {
        let folder = Path::new(r"C:\Users\ada");
        let shell = OsStr::new(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe");

        assert_eq!(
            windows_terminal_args("wt.exe", &[], Path::new(r"C:\Users\a;b"), shell, "claude"),
            vec![
                OsString::from("-d"),
                OsString::from(r"C:\Users\a\;b"),
                OsString::from("--"),
                shell.to_os_string(),
                OsString::from("-NoLogo"),
                OsString::from("-NoExit"),
                OsString::from("-Command"),
                OsString::from("& 'claude'"),
            ]
        );
        assert_eq!(
            windows_terminal_args("wezterm-gui.exe", &[], folder, shell, "codex"),
            vec![
                OsString::from("start"),
                OsString::from("--cwd"),
                OsString::from(r"C:\Users\ada"),
                OsString::from("--"),
                shell.to_os_string(),
                OsString::from("-NoLogo"),
                OsString::from("-NoExit"),
                OsString::from("-Command"),
                OsString::from("& 'codex'"),
            ]
        );
        assert_eq!(
            windows_terminal_args("alacritty.exe", &[], folder, shell, "codex"),
            vec![
                OsString::from("--working-directory"),
                OsString::from(r"C:\Users\ada"),
                OsString::from("-e"),
                shell.to_os_string(),
                OsString::from("-NoLogo"),
                OsString::from("-NoExit"),
                OsString::from("-Command"),
                OsString::from("& 'codex'"),
            ]
        );
        assert_eq!(
            windows_terminal_args("rio.exe", &[], folder, shell, "codex"),
            vec![
                OsString::from("--working-dir"),
                OsString::from(r"C:\Users\ada"),
                OsString::from("-e"),
                shell.to_os_string(),
                OsString::from("-NoLogo"),
                OsString::from("-NoExit"),
                OsString::from("-Command"),
                OsString::from("& 'codex'"),
            ]
        );
        // When the user already supplied a separator, do not duplicate it.
        assert_eq!(
            windows_terminal_args(
                "wt",
                &["--profile".into(), "PowerShell".into(), "--".into()],
                folder,
                shell,
                "claude",
            ),
            vec![
                OsString::from("--profile"),
                OsString::from("PowerShell"),
                OsString::from("--"),
                shell.to_os_string(),
                OsString::from("-NoLogo"),
                OsString::from("-NoExit"),
                OsString::from("-Command"),
                OsString::from("& 'claude'"),
            ]
        );
    }

    /// Windows `TERMINAL` spec parsing preserves backslashes in paths,
    /// handles double-quoted paths with spaces, and keeps UNC paths intact.
    #[test]
    fn windows_terminal_spec_preserves_backslashes_and_quotes() {
        assert_eq!(
            parse_windows_terminal_spec(
                r"C:\Users\ada\bin\alacritty.exe --option font.size=12",
                |_| false
            ),
            Some((
                r"C:\Users\ada\bin\alacritty.exe".into(),
                vec!["--option".into(), "font.size=12".into()]
            ))
        );
        assert_eq!(
            parse_windows_terminal_spec(
                r#""C:\Program Files\WezTerm\wezterm-gui.exe" start --"#,
                |_| false
            ),
            Some((
                r"C:\Program Files\WezTerm\wezterm-gui.exe".into(),
                vec!["start".into(), "--".into()]
            ))
        );
        assert_eq!(
            parse_windows_terminal_spec(r#""\\server\share\term.exe""#, |_| false),
            Some((r"\\server\share\term.exe".into(), Vec::new()))
        );
        assert_eq!(
            parse_windows_terminal_spec(r#""C:\dir\\" --flag"#, |_| false),
            Some((r"C:\dir\".into(), vec!["--flag".into()]))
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
    /// does, in the folder, with the command (using `cd --` to guard leading `-`).
    #[test]
    fn the_script_of_macos_starts_the_shell_of_the_person() {
        assert_eq!(
            shell_script(
                Path::new("/bin/zsh"),
                &["-l", "-i", "-c"],
                OsStr::new("codex"),
                Path::new("/Users/ada")
            ),
            "#!/bin/sh\ncd -- '/Users/ada' || exit 1\nexec '/bin/zsh' -l -i -c 'codex'\n"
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
        assert_eq!(sanitize_script_name(OsStr::new("claude")), "claude");
        assert_eq!(
            sanitize_script_name(OsStr::new("archestra sessions filter")),
            "archestra-sessions-filter"
        );
        assert_eq!(sanitize_script_name(OsStr::new("---")), "client");
        assert_eq!(strip_app_suffix("Ghostty.App"), Some("Ghostty"));
        assert_eq!(strip_app_suffix("Ghostty"), None);
    }

    /// `CFBundleDocumentTypes` JSON is checked for the Shell role so known
    /// and unknown terminal apps are accepted while editors are rejected.
    #[test]
    fn macos_terminal_classification_accepts_terminals_and_rejects_editors() {
        let ghostty_docs = serde_json::json!([
            { "CFBundleTypeRole": "Editor", "CFBundleTypeExtensions": ["command"] },
            { "CFBundleTypeRole": "Shell", "LSItemContentTypes": ["public.unix-executable"] }
        ]);
        let ghostty_info = MacAppInfo {
            bundle_id: Some("com.mitchellh.ghostty".into()),
            has_shell_role: document_types_have_shell_role(&ghostty_docs),
        };
        assert!(ghostty_info.has_shell_role);
        assert_eq!(
            classify_macos_terminal(Path::new("/Applications/Ghostty.app"), &ghostty_info),
            Some(MacTerminalKind::Ghostty)
        );
        // Renamed bundle still matches via bundle ID.
        assert_eq!(
            classify_macos_terminal(Path::new("/Applications/MyTerm.app"), &ghostty_info),
            Some(MacTerminalKind::Ghostty)
        );

        let iterm_info = MacAppInfo {
            bundle_id: Some("com.googlecode.iterm2".into()),
            has_shell_role: true,
        };
        assert_eq!(
            classify_macos_terminal(Path::new("/Applications/iTerm.app"), &iterm_info),
            Some(MacTerminalKind::OpenScript)
        );

        // Unknown future terminal that declares CFBundleTypeRole = Shell is accepted.
        let custom_docs = serde_json::json!([
            { "CFBundleTypeRole": "Shell", "LSItemContentTypes": ["public.unix-executable"] }
        ]);
        assert_eq!(
            classify_macos_terminal(
                Path::new("/Applications/NewTerm.app"),
                &MacAppInfo {
                    bundle_id: Some("dev.example.newterm".into()),
                    has_shell_role: document_types_have_shell_role(&custom_docs),
                }
            ),
            Some(MacTerminalKind::OpenScript)
        );

        // Editors (Xcode, VS Code, TextEdit) do not declare Shell role and are rejected.
        let xcode_docs = serde_json::json!([
            { "CFBundleTypeRole": "Editor", "LSItemContentTypes": ["public.shell-script"] }
        ]);
        assert_eq!(
            classify_macos_terminal(
                Path::new("/Applications/Xcode.app"),
                &MacAppInfo {
                    bundle_id: Some("com.apple.dt.Xcode".into()),
                    has_shell_role: document_types_have_shell_role(&xcode_docs),
                }
            ),
            None
        );
    }

    /// Each macOS terminal kind produces the `/usr/bin/open` arguments that
    /// launch the script in the right working directory without confirmation prompts.
    #[test]
    fn macos_open_args_match_each_terminal_convention() {
        let script = Path::new("/Users/ada/.archestra/tray/open-claude.command");
        let folder = Path::new("/Users/ada");

        assert_eq!(
            macos_open_args(
                Path::new("/Applications/Ghostty.app"),
                MacTerminalKind::Ghostty,
                &["--font-size=16".into()],
                script,
                folder
            ),
            vec![
                OsString::from("-na"),
                OsString::from("/Applications/Ghostty.app"),
                OsString::from("--args"),
                OsString::from("--font-size=16"),
                OsString::from("--working-directory=/Users/ada"),
                OsString::from("-e"),
                script.as_os_str().to_os_string(),
            ]
        );
        assert_eq!(
            macos_open_args(
                Path::new("/Applications/Ghostty.app"),
                MacTerminalKind::Ghostty,
                &["-e".into()],
                script,
                folder
            ),
            vec![
                OsString::from("-na"),
                OsString::from("/Applications/Ghostty.app"),
                OsString::from("--args"),
                OsString::from("-e"),
                script.as_os_str().to_os_string(),
            ]
        );
        assert_eq!(
            macos_open_args(
                Path::new("/Applications/iTerm.app"),
                MacTerminalKind::OpenScript,
                &[],
                script,
                folder
            ),
            vec![
                OsString::from("-a"),
                OsString::from("/Applications/iTerm.app"),
                script.as_os_str().to_os_string(),
            ]
        );
        assert_eq!(
            macos_open_args(
                Path::new("/Applications/WezTerm.app"),
                MacTerminalKind::WezTerm,
                &[],
                script,
                folder
            ),
            vec![
                OsString::from("-na"),
                OsString::from("/Applications/WezTerm.app"),
                OsString::from("--args"),
                OsString::from("start"),
                OsString::from("--cwd"),
                OsString::from("/Users/ada"),
                OsString::from("--"),
                script.as_os_str().to_os_string(),
            ]
        );
        assert_eq!(
            macos_open_args(
                Path::new("/Applications/kitty.app"),
                MacTerminalKind::Kitty,
                &[],
                script,
                folder
            ),
            vec![
                OsString::from("-na"),
                OsString::from("/Applications/kitty.app"),
                OsString::from("--args"),
                OsString::from("--directory"),
                OsString::from("/Users/ada"),
                OsString::from("--"),
                script.as_os_str().to_os_string(),
            ]
        );
        assert_eq!(
            macos_open_args(
                Path::new("/Applications/Alacritty.app"),
                MacTerminalKind::Alacritty,
                &[],
                script,
                folder
            ),
            vec![
                OsString::from("-na"),
                OsString::from("/Applications/Alacritty.app"),
                OsString::from("--args"),
                OsString::from("--working-directory"),
                OsString::from("/Users/ada"),
                OsString::from("-e"),
                script.as_os_str().to_os_string(),
            ]
        );
        assert_eq!(
            macos_open_args(
                Path::new("/Applications/Rio.app"),
                MacTerminalKind::Rio,
                &[],
                script,
                folder
            ),
            vec![
                OsString::from("-na"),
                OsString::from("/Applications/Rio.app"),
                OsString::from("--args"),
                OsString::from("--working-dir"),
                OsString::from("/Users/ada"),
                OsString::from("-e"),
                script.as_os_str().to_os_string(),
            ]
        );
    }

    /// Each terminal app gets the command after the words it wants.
    #[test]
    fn each_terminal_takes_the_command_after_its_own_words() {
        for dash_dash in [
            "xdg-terminal-exec",
            "gnome-terminal",
            "/usr/bin/kgx",
            "ptyxis",
            "kitty",
            "foot",
        ] {
            assert_eq!(terminal_words(dash_dash), ["--"], "{dash_dash}");
        }
        assert_eq!(terminal_words("wezterm"), ["start", "--"]);
        assert_eq!(terminal_words("xfce4-terminal"), ["-x"]);
        assert_eq!(terminal_words("mate-terminal"), ["-x"]);
        for other in [
            "x-terminal-emulator",
            "ghostty",
            "konsole",
            "alacritty",
            "lxterminal",
            "rio",
            "xterm",
        ] {
            assert_eq!(terminal_words(other), ["-e"], "{other}");
            assert!(TERMINALS.contains(&other));
        }
        assert!(is_known_unix_terminal("ghostty"));
        assert!(is_known_unix_terminal("/usr/bin/alacritty"));
        assert!(!is_known_unix_terminal("custom-terminal"));
    }

    /// `lxterminal -e` receives a single shell-quoted command string so
    /// arguments containing spaces are not re-split by `g_shell_parse_argv`.
    #[test]
    fn lxterminal_and_gsettings_candidates_build_valid_argv() {
        let cmd = vec![
            OsString::from("/bin/bash"),
            OsString::from("-l"),
            OsString::from("-i"),
            OsString::from("-c"),
            OsString::from("archestra sessions filter"),
        ];
        assert_eq!(
            LinuxCandidate::named("lxterminal").build_argv(&cmd),
            vec![
                OsString::from("-e"),
                OsString::from("'/bin/bash' '-l' '-i' '-c' 'archestra sessions filter'"),
            ]
        );

        let custom = gsettings_candidate("/opt/my term/term".into(), Some("--execute".into()));
        assert_eq!(
            custom.build_argv(&cmd),
            vec![
                OsString::from("--execute"),
                OsString::from("/bin/bash"),
                OsString::from("-l"),
                OsString::from("-i"),
                OsString::from("-c"),
                OsString::from("archestra sessions filter"),
            ]
        );

        let from_spec =
            LinuxCandidate::from_spec("wezterm start --", |_| false).expect("from_spec");
        assert_eq!(
            from_spec.build_argv(&cmd),
            vec![
                OsString::from("start"),
                OsString::from("--"),
                OsString::from("/bin/bash"),
                OsString::from("-l"),
                OsString::from("-i"),
                OsString::from("-c"),
                OsString::from("archestra sessions filter"),
            ]
        );
    }

    /// Linux desktop-environment configuration files (KDE, XFCE, gsettings)
    /// are parsed for the user's configured default terminal.
    #[test]
    fn linux_desktop_defaults_are_parsed_from_kde_xfce_and_gsettings() {
        let kde = "\
[Colors:Window]
BackgroundNormal=255,255,255

[General]
# comment
TerminalApplication=ghostty

[Other]
TerminalApplication=ignored
";
        assert_eq!(parse_kdeglobals_terminal(kde).as_deref(), Some("ghostty"));
        assert_eq!(
            parse_kdeglobals_terminal("[General]\nTerminalApplication[$e]=kitty\n").as_deref(),
            Some("kitty")
        );
        assert_eq!(
            parse_kdeglobals_terminal("[Other]\nTerminalApplication=x\n"),
            None
        );

        let xfce = "\
WebBrowser=firefox
TerminalEmulator=alacritty
";
        assert_eq!(
            parse_xfce_helpers_terminal(xfce).as_deref(),
            Some("alacritty")
        );
        assert_eq!(
            parse_xfce_helpers_terminal("TerminalEmulator=debian-x-terminal-emulator\n").as_deref(),
            Some("x-terminal-emulator")
        );
        assert_eq!(
            parse_xfce_helpers_terminal("TerminalEmulator=Terminal\n").as_deref(),
            Some("xfce4-terminal")
        );

        let xfce_custom = "\
[Desktop Entry]
Type=X-XFCE-Helper
X-XFCE-Binaries=ghostty;ghostty-bin;
";
        assert_eq!(
            parse_xfce_custom_helper(xfce_custom).as_deref(),
            Some("ghostty")
        );
        let xfce_commands_only = "\
[Desktop Entry]
Type=X-XFCE-Helper
X-XFCE-Commands=/opt/bin/myterm;
";
        assert_eq!(
            parse_xfce_custom_helper(xfce_commands_only).as_deref(),
            Some("/opt/bin/myterm")
        );

        assert_eq!(
            parse_gsettings_string("'ghostty'\n").as_deref(),
            Some("ghostty")
        );
        assert_eq!(
            parse_gsettings_string(r"'/opt/o\'brien/term'").as_deref(),
            Some("/opt/o'brien/term")
        );
        assert_eq!(parse_gsettings_string("''\n"), None);

        assert_eq!(
            linux_gsettings_schemas("ubuntu:GNOME"),
            vec!["org.gnome.desktop.default-applications.terminal"]
        );
        assert_eq!(
            linux_gsettings_schemas("X-Cinnamon"),
            vec!["org.cinnamon.desktop.default-applications.terminal"]
        );
        assert_eq!(
            linux_gsettings_schemas("MATE"),
            vec!["org.mate.applications-terminal"]
        );
        assert!(linux_gsettings_schemas("KDE").is_empty());
    }

    /// `desktop_config_terminals` reads KDE and XFCE configs on disk, including
    /// XFCE's `custom-TerminalEmulator.desktop`.
    #[test]
    fn desktop_config_terminals_reads_kde_and_xfce_custom_helper() {
        let tmp = tempfile::tempdir().expect("tempdir");
        let config = tmp.path().join("config");
        let data = tmp.path().join("data");
        std::fs::create_dir_all(config.join("xfce4")).unwrap();
        std::fs::create_dir_all(data.join("xfce4/helpers")).unwrap();
        std::fs::write(
            config.join("kdeglobals"),
            "[General]\nTerminalApplication=ghostty\n",
        )
        .unwrap();
        std::fs::write(
            config.join("xfce4/helpers.rc"),
            "TerminalEmulator=custom-TerminalEmulator\n",
        )
        .unwrap();
        std::fs::write(
            data.join("xfce4/helpers/custom-TerminalEmulator.desktop"),
            "[Desktop Entry]\nX-XFCE-Binaries=kitty;\n",
        )
        .unwrap();

        assert_eq!(
            desktop_config_terminals("KDE", &config, Some(&data)),
            vec!["ghostty"]
        );
        assert_eq!(
            desktop_config_terminals("XFCE", &config, Some(&data)),
            vec!["kitty"]
        );
        assert_eq!(
            desktop_config_terminals("", &config, Some(&data)),
            vec!["ghostty", "kitty"]
        );
        assert!(desktop_config_terminals("GNOME", &config, Some(&data)).is_empty());
    }

    /// `parse_terminal_spec` preserves paths with spaces when they exist, and
    /// splits command + extra args otherwise.
    #[test]
    fn parse_terminal_spec_handles_paths_and_arguments() {
        assert_eq!(parse_terminal_spec("   ", |_| false), None);
        assert_eq!(
            parse_terminal_spec("/Applications/My Term.app", |p| {
                p == Path::new("/Applications/My Term.app")
            }),
            Some(("/Applications/My Term.app".into(), Vec::new()))
        );
        assert_eq!(
            parse_terminal_spec("wezterm start --", |_| false),
            Some(("wezterm".into(), vec!["start".into(), "--".into()]))
        );
        assert!(has_command_separator(&["start".into(), "--".into()]));
        assert!(!has_command_separator(&["--single-instance".into()]));
    }

    /// On macOS, `read_macos_app_info` extracts `CFBundleIdentifier` and
    /// `CFBundleDocumentTypes` from Apple's binary `Terminal.app` plist via
    /// `plutil -extract`, and `NSWorkspace` resolves a handler for `/bin/sh`.
    #[cfg(target_os = "macos")]
    #[test]
    fn macos_real_system_terminal_and_launch_services_resolve() {
        let terminal_app = Path::new("/System/Applications/Utilities/Terminal.app");
        let info = read_macos_app_info(terminal_app);
        assert_eq!(info.bundle_id.as_deref(), Some("com.apple.Terminal"));
        assert!(info.has_shell_role);
        assert_eq!(
            classify_macos_terminal(terminal_app, &info),
            Some(MacTerminalKind::OpenScript)
        );

        assert!(default_app_for_path(Path::new("/bin/sh")).is_some());
    }
}
