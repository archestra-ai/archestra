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
//!   terminal on `PATH` ([`TERMINALS`]).
//!
//! The client starts in the home folder of the person: the tray icon has
//! no project folder to start it in.

use std::ffi::{OsStr, OsString};
use std::io;
use std::path::{Path, PathBuf};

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
        && let Some((program, extra_args)) = parse_terminal_spec(&raw, |path| path.is_file())
        && let Some(resolved) = resolve_windows_executable(&program)
    {
        let args = windows_terminal_args(&program, &extra_args, folder, &shell, &command_text);
        match std::process::Command::new(&resolved)
            .args(&args)
            .current_dir(folder)
            .stdin(std::process::Stdio::null())
            .stdout(std::process::Stdio::null())
            .stderr(std::process::Stdio::null())
            .spawn()
        {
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

#[cfg(windows)]
fn resolve_windows_executable(name: &str) -> Option<PathBuf> {
    let direct = PathBuf::from(name);
    if direct.is_file() {
        return Some(direct);
    }
    if name.contains('\\') || name.contains('/') {
        let with_exe = PathBuf::from(format!("{name}.exe"));
        return with_exe.is_file().then_some(with_exe);
    }
    let path = std::env::var_os("PATH")?;
    let has_ext = Path::new(name).extension().is_some();
    for dir in std::env::split_paths(&path) {
        let candidate = dir.join(name);
        if candidate.is_file() {
            return Some(candidate);
        }
        if !has_ext {
            let with_exe = dir.join(format!("{name}.exe"));
            if with_exe.is_file() {
                return Some(with_exe);
            }
        }
    }
    None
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
                args.push(folder.as_os_str().to_os_string());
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
        command.replace('\'', "''")
    )));
    args
}

#[cfg(target_os = "macos")]
fn open_on_this_system(command: &OsStr, folder: &Path) -> io::Result<()> {
    use std::os::unix::fs::PermissionsExt;

    // A script in the folder of the tray icon, in the home folder (the one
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

    if let Some(target) = resolve_macos_terminal(&script, folder) {
        match target {
            MacTerminalTarget::App { app, kind } => {
                let args = macos_open_args(&app, kind, &script, folder);
                let status = std::process::Command::new("/usr/bin/open")
                    .args(&args)
                    .current_dir(folder)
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
                return Some(MacTerminalTarget::App { app, kind });
            }
        }
    }

    None
}

#[cfg(target_os = "macos")]
fn resolve_macos_env_terminal(raw: &str, home: &Path) -> Option<MacTerminalTarget> {
    let (program, extra_args) = parse_terminal_spec(raw, |path| path.exists())?;
    let path = PathBuf::from(&program);

    if is_macos_app_bundle(&path) {
        let info = read_macos_app_info(&path);
        let kind = classify_macos_terminal(&path, &info).unwrap_or(MacTerminalKind::OpenScript);
        return Some(MacTerminalTarget::App { app: path, kind });
    }
    if path.is_file() {
        return Some(MacTerminalTarget::Binary {
            program: path,
            extra_args,
        });
    }

    // Bundle identifier, e.g. `com.mitchellh.ghostty`.
    if program.contains('.')
        && !program.to_ascii_lowercase().ends_with(".app")
        && let Some(app) = app_for_bundle_id(&program)
    {
        let info = read_macos_app_info(&app);
        let kind = classify_macos_terminal(&app, &info).unwrap_or(MacTerminalKind::OpenScript);
        return Some(MacTerminalTarget::App { app, kind });
    }

    // Application name, e.g. `Ghostty` or `Ghostty.app`.
    if !program.contains('/')
        && let Some(app) = find_macos_app_by_name(&program, home)
    {
        let info = read_macos_app_info(&app);
        let kind = classify_macos_terminal(&app, &info).unwrap_or(MacTerminalKind::OpenScript);
        return Some(MacTerminalTarget::App { app, kind });
    }

    // CLI binary on `PATH`, e.g. `kitty` or `alacritty`.
    if !program.contains('/')
        && let Some(binary) = find_on_path(&program)
    {
        return Some(MacTerminalTarget::Binary {
            program: binary,
            extra_args,
        });
    }

    None
}

#[cfg(target_os = "macos")]
fn is_macos_app_bundle(path: &Path) -> bool {
    path.is_dir()
        && (path
            .extension()
            .is_some_and(|ext| ext.eq_ignore_ascii_case("app"))
            || path.join("Contents/Info.plist").is_file())
}

#[cfg(target_os = "macos")]
fn find_macos_app_by_name(name: &str, home: &Path) -> Option<PathBuf> {
    let target = name
        .strip_suffix(".app")
        .or_else(|| name.strip_suffix(".APP"))
        .unwrap_or(name);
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

    let path = path.to_str()?;
    let url = NSURL::fileURLWithPath(&NSString::from_str(path));
    let app = NSWorkspace::sharedWorkspace().URLForApplicationToOpenURL(&url)?;
    app.path().map(|path| PathBuf::from(path.to_string()))
}

#[cfg(target_os = "macos")]
fn app_for_bundle_id(bundle_id: &str) -> Option<PathBuf> {
    use objc2_app_kit::NSWorkspace;
    use objc2_foundation::NSString;

    let app = NSWorkspace::sharedWorkspace()
        .URLForApplicationWithBundleIdentifier(&NSString::from_str(bundle_id))?;
    app.path().map(|path| PathBuf::from(path.to_string()))
}

#[cfg(target_os = "macos")]
fn read_macos_app_info(app: &Path) -> MacAppInfo {
    let plist = app.join("Contents/Info.plist");
    if !plist.is_file() {
        return MacAppInfo::default();
    }
    let output = std::process::Command::new("/usr/bin/plutil")
        .args(["-convert", "json", "-o", "-"])
        .arg(&plist)
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output();
    let Some(output) = output.ok().filter(|output| output.status.success()) else {
        return MacAppInfo::default();
    };
    let Ok(json) = serde_json::from_slice::<serde_json::Value>(&output.stdout) else {
        return MacAppInfo::default();
    };
    parse_macos_info_plist(&json)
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
    /// kitty: `open -na <app> --args --directory <folder> <script>`.
    Kitty,
    /// Alacritty: `open -na <app> --args --working-directory <folder> -e <script>`.
    Alacritty,
    /// Rio: `open -na <app> --args --working-dir <folder> -e <script>`.
    Rio,
}

#[cfg(any(target_os = "macos", test))]
fn parse_macos_info_plist(json: &serde_json::Value) -> MacAppInfo {
    let bundle_id = json
        .get("CFBundleIdentifier")
        .and_then(serde_json::Value::as_str)
        .map(str::to_owned);
    let has_shell_role = json
        .get("CFBundleDocumentTypes")
        .and_then(serde_json::Value::as_array)
        .is_some_and(|docs| {
            docs.iter().any(|doc| {
                doc.get("CFBundleTypeRole")
                    .and_then(serde_json::Value::as_str)
                    .is_some_and(|role| role.eq_ignore_ascii_case("shell"))
            })
        });
    MacAppInfo {
        bundle_id,
        has_shell_role,
    }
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
            "terminal" | "iterm" | "iterm2" | "warp" | "warppreview" | "hyper" | "tabby"
            | "wave" | "contour" | "cmux" => return Some(MacTerminalKind::OpenScript),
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
    script: &Path,
    folder: &Path,
) -> Vec<OsString> {
    let app = app.as_os_str().to_os_string();
    let script = script.as_os_str().to_os_string();
    match kind {
        MacTerminalKind::OpenScript => vec![OsString::from("-a"), app, script],
        MacTerminalKind::Ghostty => {
            let mut working_dir = OsString::from("--working-directory=");
            working_dir.push(folder.as_os_str());
            vec![
                OsString::from("-na"),
                app,
                OsString::from("--args"),
                working_dir,
                OsString::from("-e"),
                script,
            ]
        }
        MacTerminalKind::WezTerm => vec![
            OsString::from("-na"),
            app,
            OsString::from("--args"),
            OsString::from("start"),
            OsString::from("--cwd"),
            folder.as_os_str().to_os_string(),
            OsString::from("--"),
            script,
        ],
        MacTerminalKind::Kitty => vec![
            OsString::from("-na"),
            app,
            OsString::from("--args"),
            OsString::from("--directory"),
            folder.as_os_str().to_os_string(),
            script,
        ],
        MacTerminalKind::Alacritty => vec![
            OsString::from("-na"),
            app,
            OsString::from("--args"),
            OsString::from("--working-directory"),
            folder.as_os_str().to_os_string(),
            OsString::from("-e"),
            script,
        ],
        MacTerminalKind::Rio => vec![
            OsString::from("-na"),
            app,
            OsString::from("--args"),
            OsString::from("--working-dir"),
            folder.as_os_str().to_os_string(),
            OsString::from("-e"),
            script,
        ],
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
        "#!/bin/sh\ncd {} || exit 1\n{line}\n",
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

    for raw in candidates {
        let Some((program, extra_args)) = parse_terminal_spec(&raw, |path| path.is_file()) else {
            continue;
        };
        let resolved = if program.contains('/') {
            let path = PathBuf::from(&program);
            if path.is_file() { Some(path) } else { None }
        } else {
            find_on_path(&program)
        };
        let Some(binary) = resolved else {
            continue;
        };

        let mut args: Vec<OsString> = extra_args.iter().map(OsString::from).collect();
        if !has_command_separator(&extra_args) {
            args.extend(terminal_words(&program).iter().map(OsString::from));
        }
        args.extend(command_argv.iter().cloned());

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
fn collect_linux_terminal_candidates() -> Vec<String> {
    let mut candidates = Vec::new();
    let mut push_unique = |value: String| {
        let trimmed = value.trim();
        if !trimmed.is_empty() && !candidates.iter().any(|existing| existing == trimmed) {
            candidates.push(trimmed.to_owned());
        }
    };

    if let Ok(named) = std::env::var("TERMINAL") {
        push_unique(named);
    }

    // FreeDesktop standard default terminal launcher.
    push_unique("xdg-terminal-exec".to_owned());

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
        for candidate in desktop_config_terminals(&desktop, config_dir, xdg_data.as_deref()) {
            push_unique(candidate);
        }
    }

    for schema in linux_gsettings_schemas(&desktop) {
        if let Some(terminal) = read_gsettings_terminal(schema) {
            push_unique(terminal);
        }
    }

    for terminal in TERMINALS {
        push_unique((*terminal).to_owned());
    }

    candidates
}

#[cfg(not(any(windows, target_os = "macos")))]
fn read_gsettings_terminal(schema: &str) -> Option<String> {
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
        return Some(exec);
    }
    let arg_output = std::process::Command::new("gsettings")
        .args(["get", schema, "exec-arg"])
        .stdin(std::process::Stdio::null())
        .stderr(std::process::Stdio::null())
        .output()
        .ok()
        .filter(|out| out.status.success())
        .and_then(|out| parse_gsettings_string(&String::from_utf8_lossy(&out.stdout)));
    match arg_output {
        Some(arg) => Some(format!("{exec} {arg}")),
        None => Some(exec),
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

/// Extracts `TerminalApplication=` from the `[General]` section of KDE's
/// `kdeglobals`.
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
            && key.trim() == "TerminalApplication"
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
                "gnome-terminal" => "gnome-terminal",
                other => other,
            };
            return Some(mapped.to_owned());
        }
    }
    None
}

/// Extracts the first binary from `X-XFCE-Binaries=` in an XFCE custom
/// helper `.desktop` file.
#[cfg(any(not(any(windows, target_os = "macos")), test))]
fn parse_xfce_custom_helper(text: &str) -> Option<String> {
    for raw_line in text.lines() {
        let line = raw_line.trim();
        if let Some((key, value)) = line.split_once('=')
            && key.trim() == "X-XFCE-Binaries"
        {
            return value
                .split(';')
                .map(str::trim)
                .find(|entry| !entry.is_empty())
                .map(str::to_owned);
        }
    }
    None
}

/// Parses a single-quoted string returned by `gsettings get`.
#[cfg(any(not(any(windows, target_os = "macos")), test))]
fn parse_gsettings_string(text: &str) -> Option<String> {
    let trimmed = text.trim();
    let unquoted = trimmed
        .strip_prefix('\'')
        .and_then(|s| s.strip_suffix('\''))
        .or_else(|| trimmed.strip_prefix('"').and_then(|s| s.strip_suffix('"')))
        .unwrap_or(trimmed)
        .trim();
    (!unquoted.is_empty()).then(|| unquoted.to_owned())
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
fn find_on_path(name: &str) -> Option<PathBuf> {
    let path = std::env::var_os("PATH").unwrap_or_default();
    std::env::split_paths(&path)
        .map(|folder| folder.join(name))
        .find(|file| file.is_file())
}

#[cfg(unix)]
fn spawn_detached_in_folder(
    program: &Path,
    args: &[OsString],
    folder: Option<&Path>,
) -> io::Result<()> {
    let mut command = std::process::Command::new(program);
    command
        .args(args)
        .stdin(std::process::Stdio::null())
        .stdout(std::process::Stdio::null())
        .stderr(std::process::Stdio::null());
    if let Some(folder) = folder {
        command.current_dir(folder);
    }
    let mut child = command.spawn()?;
    // The terminal runs for as long as the person keeps it: a thread waits
    // for it, so that it leaves no dead process behind.
    std::thread::spawn(move || {
        let _ = child.wait();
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

/// Parses a `TERMINAL` specification into `(program, extra_args)`.
/// If the raw trimmed string is itself an existing file or bundle path (e.g.
/// containing spaces), it is kept intact with no extra arguments.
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
    lower
        .strip_suffix(".exe")
        .map_or(lower.clone(), str::to_owned)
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
/// GNOME's terminals (`gnome-terminal`, `kgx`, `ptyxis`) take it after `--`,
/// WezTerm after `start --`, Xfce/MATE after `-x` (their `-e` takes one
/// word), `xdg-terminal-exec`, `kitty` and `foot` with no word; the others
/// (including `ghostty`, `alacritty`, `konsole`, `rio`, `xterm`) after `-e`.
fn terminal_words(terminal: &str) -> &'static [&'static str] {
    match binary_stem(terminal).as_str() {
        "xdg-terminal-exec" | "kitty" | "foot" => &[],
        "gnome-terminal" | "kgx" | "ptyxis" => &["--"],
        "wezterm" | "wezterm-gui" => &["start", "--"],
        "xfce4-terminal" | "mate-terminal" => &["-x"],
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

    /// Windows `TERMINAL` overrides get the working directory and command
    /// separator expected by Windows Terminal, WezTerm, Alacritty, Rio, and
    /// generic terminals.
    #[test]
    fn windows_terminal_override_builds_per_app_arguments() {
        let folder = Path::new(r"C:\Users\ada");
        let shell = OsStr::new(r"C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe");

        assert_eq!(
            windows_terminal_args("wt.exe", &[], folder, shell, "claude"),
            vec![
                OsString::from("-d"),
                OsString::from(r"C:\Users\ada"),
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

    /// `Info.plist` JSON is parsed for bundle ID and Shell document role so
    /// known and unknown terminal apps are accepted while editors are rejected.
    #[test]
    fn macos_terminal_classification_accepts_terminals_and_rejects_editors() {
        let ghostty_plist = serde_json::json!({
            "CFBundleIdentifier": "com.mitchellh.ghostty",
            "CFBundleDocumentTypes": [
                { "CFBundleTypeRole": "Editor", "CFBundleTypeExtensions": ["command"] },
                { "CFBundleTypeRole": "Shell", "LSItemContentTypes": ["public.unix-executable"] }
            ]
        });
        let ghostty_info = parse_macos_info_plist(&ghostty_plist);
        assert_eq!(
            ghostty_info,
            MacAppInfo {
                bundle_id: Some("com.mitchellh.ghostty".into()),
                has_shell_role: true,
            }
        );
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
        let custom_terminal_plist = serde_json::json!({
            "CFBundleIdentifier": "dev.example.newterm",
            "CFBundleDocumentTypes": [
                { "CFBundleTypeRole": "Shell", "LSItemContentTypes": ["public.unix-executable"] }
            ]
        });
        assert_eq!(
            classify_macos_terminal(
                Path::new("/Applications/NewTerm.app"),
                &parse_macos_info_plist(&custom_terminal_plist)
            ),
            Some(MacTerminalKind::OpenScript)
        );

        // Editors (Xcode, VS Code, TextEdit) do not declare Shell role and are rejected.
        let xcode_plist = serde_json::json!({
            "CFBundleIdentifier": "com.apple.dt.Xcode",
            "CFBundleDocumentTypes": [
                { "CFBundleTypeRole": "Editor", "LSItemContentTypes": ["public.shell-script"] }
            ]
        });
        assert_eq!(
            classify_macos_terminal(
                Path::new("/Applications/Xcode.app"),
                &parse_macos_info_plist(&xcode_plist)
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
                script,
                folder
            ),
            vec![
                OsString::from("-na"),
                OsString::from("/Applications/Ghostty.app"),
                OsString::from("--args"),
                OsString::from("--working-directory=/Users/ada"),
                OsString::from("-e"),
                script.as_os_str().to_os_string(),
            ]
        );
        assert_eq!(
            macos_open_args(
                Path::new("/Applications/iTerm.app"),
                MacTerminalKind::OpenScript,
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
                script,
                folder
            ),
            vec![
                OsString::from("-na"),
                OsString::from("/Applications/kitty.app"),
                OsString::from("--args"),
                OsString::from("--directory"),
                OsString::from("/Users/ada"),
                script.as_os_str().to_os_string(),
            ]
        );
    }

    /// Each terminal app gets the command after the words it wants.
    #[test]
    fn each_terminal_takes_the_command_after_its_own_words() {
        assert!(terminal_words("xdg-terminal-exec").is_empty());
        assert_eq!(terminal_words("gnome-terminal"), ["--"]);
        assert_eq!(terminal_words("/usr/bin/kgx"), ["--"]);
        assert_eq!(terminal_words("ptyxis"), ["--"]);
        assert_eq!(terminal_words("wezterm"), ["start", "--"]);
        assert_eq!(terminal_words("xfce4-terminal"), ["-x"]);
        assert_eq!(terminal_words("mate-terminal"), ["-x"]);
        assert!(terminal_words("kitty").is_empty());
        assert!(terminal_words("foot").is_empty());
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

        let xfce_custom = "\
[Desktop Entry]
Type=X-XFCE-Helper
X-XFCE-Binaries=ghostty;ghostty-bin;
";
        assert_eq!(
            parse_xfce_custom_helper(xfce_custom).as_deref(),
            Some("ghostty")
        );

        assert_eq!(
            parse_gsettings_string("'ghostty'\n").as_deref(),
            Some("ghostty")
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

    /// On macOS, `read_macos_app_info` parses Apple's binary `Terminal.app`
    /// `Info.plist` via `plutil`, and `NSWorkspace` resolves a terminal handler
    /// for Unix executables (`/bin/sh`).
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

        let resolved = default_app_for_path(Path::new("/bin/sh")).expect("default app for /bin/sh");
        let resolved_info = read_macos_app_info(&resolved);
        assert!(
            classify_macos_terminal(&resolved, &resolved_info).is_some(),
            "expected terminal handler for /bin/sh, got {} ({resolved_info:?})",
            resolved.display()
        );
    }
}
