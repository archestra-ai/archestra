//! `archestra dev`: the engine on the home folder with no deployment, for
//! the tests that run the same setups through the installer scripts and
//! through this program. Only a build with the Cargo feature `dev-commands`
//! has it; release builds do not.
//!
//! - `archestra dev apply-plan <plan.json>` carries out a plan file as an
//!   approved `archestra connect` would: the same engine, steps, receipt and
//!   takeover of an earlier version's setup. It asks nothing, installs no
//!   program, and sends nothing to the deployment the plan names.
//! - `archestra dev undo <app>` takes the setup off as `archestra
//!   disconnect <app>` would, and revokes nothing.
//! - `archestra dev terminal [--wait]` says what the process has of a
//!   terminal: the stand-in of a command that runs only in one, for the
//!   tests of the pseudo-terminal of a sign-in.

use std::path::Path;

use super::connecting::ending_lines;
use super::{Exit, Host, known_app, shell_words};
use crate::connect::legacy;
use crate::connect::plan::Plan;
use crate::connect::receipt;
use crate::connect::removal;
use crate::connect::transaction::{ConnectRequest, Engine};

/// Runs `archestra dev apply-plan <plan>`.
pub fn apply_plan(plan_file: &Path, host: &mut Host<'_>) -> Exit {
    let text = match std::fs::read_to_string(plan_file) {
        Ok(text) => text,
        Err(error) => {
            host.terminal.warn(&format!(
                "archestra could not read {}: {error}",
                plan_file.display()
            ));
            return Exit::Usage;
        }
    };
    let plan = match Plan::from_json(&text) {
        Ok(plan) => plan,
        Err(error) => {
            host.terminal
                .warn(&format!("{}: {error}", plan_file.display()));
            return Exit::Usage;
        }
    };
    let app = match known_app(&plan.client_id) {
        Ok(app) => app,
        Err(stop) => {
            host.terminal.warn(&stop.text);
            return stop.exit;
        }
    };
    let engine = engine(host);
    let home = host.env.home();
    // As `archestra connect` does: with no receipt, the setup of an
    // earlier version is taken over.
    let adopted = match receipt::load(home, app.id) {
        Ok(None) => legacy::find(app.id, host.env)
            .map(|setup| setup.entries)
            .unwrap_or_default(),
        _ => Vec::new(),
    };
    let request = ConnectRequest {
        base_url: plan.base_url.clone(),
        adopted,
        off: Vec::new(),
    };
    host.terminal.say(app.label);
    let connected = engine
        .open(app.spec())
        .map_err(|error| error.to_string())
        .and_then(|mut session| {
            session
                .connect(&plan, &request)
                .map_err(|error| error.to_string())
        });
    match connected {
        Ok(outcome) => {
            host.terminal.say("");
            host.terminal.say(&format!("  {}   connected", app.label));
            for line in ending_lines(&plan.ending, &outcome.receipt.parts, &outcome.warned) {
                host.terminal.say(&line);
            }
            for left in &outcome.left_alone {
                host.terminal.say(&format!(
                    "  Of the earlier setup, changed since and left as it is: {left}"
                ));
            }
            if !plan.ending.launch.is_empty() {
                host.terminal.say(&format!(
                    "  Start it with: {}",
                    shell_words(&plan.ending.launch)
                ));
            }
            Exit::Done
        }
        Err(reason) => {
            host.terminal.warn(&reason);
            Exit::Failed
        }
    }
}

/// Runs `archestra dev undo <app>`.
pub fn undo(app_id: &str, host: &mut Host<'_>) -> Exit {
    let app = match known_app(app_id) {
        Ok(app) => app,
        Err(stop) => {
            host.terminal.warn(&stop.text);
            return stop.exit;
        }
    };
    let engine = engine(host);
    let adopted = match receipt::load(host.env.home(), app.id) {
        Ok(None) => match legacy::find(app.id, host.env) {
            Some(setup) => Some(setup.entries),
            None => {
                host.terminal.say(&format!(
                    "{} has no Archestra setup on this computer. There is nothing to remove.",
                    app.label
                ));
                return Exit::Done;
            }
        },
        _ => None,
    };
    host.terminal.say(app.label);
    match removal::disconnect_offline(&engine, app.spec(), adopted) {
        Ok(outcome) => {
            for left in &outcome.left_alone {
                host.terminal.say(&format!(
                    "  Changed since the setup, and left as it is: {left}"
                ));
            }
            if outcome.left_behind.is_empty() {
                host.terminal
                    .say(&format!("  {}   disconnected", app.label));
                Exit::Done
            } else {
                host.terminal.say(&format!(
                    "  {}   disconnected in part: some of its setup could not be removed, as listed above.",
                    app.label
                ));
                Exit::Failed
            }
        }
        Err(error) => {
            host.terminal.warn(&error.to_string());
            Exit::Failed
        }
    }
}

fn engine<'h>(host: &Host<'h>) -> Engine<'h> {
    Engine {
        env: host.env,
        runner: host.runner,
        progress: host.progress,
        options: host.options.clone(),
    }
}

/// Runs `archestra dev terminal [--wait]`: what this process has of a
/// terminal, for the tests of the pseudo-terminal of a sign-in. It prints a
/// line with colour and a link too, as a program for a person does, so a
/// test sees that the reader keeps only the text. With `wait`, it then
/// waits until it is ended.
pub fn terminal(wait: bool) -> Exit {
    use std::io::{IsTerminal, Write};

    let said = |yes: bool| if yes { "terminal" } else { "not a terminal" };
    let mut lines = Vec::new();
    #[cfg(windows)]
    lines.push(standard_handles());
    lines.push(format!("input: {}", said(std::io::stdin().is_terminal())));
    lines.push(format!("output: {}", said(std::io::stdout().is_terminal())));
    lines.extend(terminal_details());
    // Bold, and a link (OSC 8), as a terminal program writes them.
    lines.push(
        "\u{1b}[1mbold\u{1b}[0m and \u{1b}]8;;https://archestra.example\u{7}a link\u{1b}]8;;\u{7}"
            .to_owned(),
    );
    if wait {
        lines.push(format!("pid: {}", std::process::id()));
        lines.push("waiting".to_owned());
    }
    let mut out = std::io::stdout().lock();
    for line in lines {
        let _ = writeln!(out, "{line}");
    }
    let _ = out.flush();
    drop(out);
    if wait {
        loop {
            std::thread::sleep(std::time::Duration::from_secs(60));
        }
    }
    Exit::Done
}

/// Whether the terminal is this process's controlling terminal, its size,
/// and whether it echoes what is typed.
#[cfg(unix)]
fn terminal_details() -> Vec<String> {
    use rustix::termios::{LocalModes, tcgetattr, tcgetwinsize};

    let controlling = std::fs::OpenOptions::new()
        .read(true)
        .write(true)
        .open("/dev/tty")
        .is_ok();
    let mut lines = vec![format!(
        "controlling terminal: {}",
        if controlling { "yes" } else { "no" }
    )];
    if let Ok(size) = tcgetwinsize(rustix::stdio::stdout()) {
        lines.push(format!("size: {}x{}", size.ws_col, size.ws_row));
    }
    if let Ok(modes) = tcgetattr(rustix::stdio::stdin()) {
        let echo = modes.local_modes.contains(LocalModes::ECHO);
        lines.push(format!("echo: {}", if echo { "on" } else { "off" }));
    }
    lines
}

/// Whether this process got its standard handles. Windows gives a command
/// in a pseudo-console the console's when they are none; Wine gives none.
/// With none, this opens the console itself, so that what it writes still
/// comes, and says so.
#[cfg(windows)]
fn standard_handles() -> String {
    use windows_sys::Win32::Foundation::{GENERIC_READ, GENERIC_WRITE, INVALID_HANDLE_VALUE};
    use windows_sys::Win32::Storage::FileSystem::{
        CreateFileW, FILE_SHARE_READ, FILE_SHARE_WRITE, OPEN_EXISTING,
    };
    use windows_sys::Win32::System::Console::{
        GetStdHandle, STD_ERROR_HANDLE, STD_INPUT_HANDLE, STD_OUTPUT_HANDLE, SetStdHandle,
    };

    let open = |name: &str| {
        let name = crate::bridge::win32::wide(name);
        // SAFETY: the name is NUL-terminated and lives for the call; the
        // handle stays open for the life of this process.
        let handle = unsafe {
            CreateFileW(
                name.as_ptr(),
                GENERIC_READ | GENERIC_WRITE,
                FILE_SHARE_READ | FILE_SHARE_WRITE,
                std::ptr::null(),
                OPEN_EXISTING,
                0,
                std::ptr::null_mut(),
            )
        };
        (handle != INVALID_HANDLE_VALUE).then_some(handle)
    };
    // SAFETY: reads and sets this process's standard handles.
    unsafe {
        if !GetStdHandle(STD_OUTPUT_HANDLE).is_null() {
            return "standard handles: given".to_owned();
        }
        if let Some(input) = open("CONIN$") {
            SetStdHandle(STD_INPUT_HANDLE, input);
        }
        if let Some(output) = open("CONOUT$") {
            SetStdHandle(STD_OUTPUT_HANDLE, output);
            SetStdHandle(STD_ERROR_HANDLE, output);
        }
    }
    "standard handles: none, the console opened".to_owned()
}

/// The size of the console window, and its escape sequences turned on as a
/// terminal program does (else Windows would print them as they are).
#[cfg(windows)]
fn terminal_details() -> Vec<String> {
    use windows_sys::Win32::System::Console::{
        CONSOLE_SCREEN_BUFFER_INFO, ENABLE_VIRTUAL_TERMINAL_PROCESSING, GetConsoleMode,
        GetConsoleScreenBufferInfo, GetStdHandle, STD_OUTPUT_HANDLE, SetConsoleMode,
    };

    let mut lines = Vec::new();
    // SAFETY: the standard output handle of this process, and the mode and
    // the information live for the calls.
    unsafe {
        let output = GetStdHandle(STD_OUTPUT_HANDLE);
        let mut mode = 0u32;
        if GetConsoleMode(output, &mut mode) != 0 {
            SetConsoleMode(output, mode | ENABLE_VIRTUAL_TERMINAL_PROCESSING);
        }
        let mut info: CONSOLE_SCREEN_BUFFER_INFO = std::mem::zeroed();
        if GetConsoleScreenBufferInfo(output, &mut info) != 0 {
            let window = info.srWindow;
            lines.push(format!(
                "size: {}x{}",
                window.Right - window.Left + 1,
                window.Bottom - window.Top + 1
            ));
        }
    }
    lines
}
