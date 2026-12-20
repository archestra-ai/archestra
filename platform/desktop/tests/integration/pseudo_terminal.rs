//! The pseudo-terminal of a sign-in that runs only in a terminal, on every
//! system: `archestra dev terminal` stands in for such a command and says
//! what it has of a terminal.

use std::path::Path;
use std::time::{Duration, Instant};

use archestra_desktop::connect::command::{CommandEnv, Limited, run_limited};

fn probe() -> &'static Path {
    Path::new(env!("CARGO_BIN_EXE_archestra"))
}

fn words(list: &[&str]) -> Vec<String> {
    list.iter().map(|word| (*word).to_owned()).collect()
}

/// Runs the probe; its end and its lines.
fn run(args: &[&str], limit: Duration, terminal: bool) -> (Limited, Vec<String>) {
    let mut lines = Vec::new();
    let ended = run_limited(
        probe(),
        &words(args),
        &CommandEnv::default(),
        limit,
        terminal,
        &mut |line| lines.push(line.to_owned()),
    )
    .expect("the probe runs");
    (ended, lines)
}

#[test]
fn a_command_that_needs_a_terminal_gets_one_and_its_lines_are_plain() {
    let (ended, lines) = run(&["dev", "terminal"], Duration::from_secs(30), true);
    assert_eq!(ended, Limited::Ended(true), "{lines:#?}");
    let has = |line: &str| lines.iter().any(|seen| seen == line);
    for line in [
        "input: terminal",
        "output: terminal",
        "size: 240x50",
        // Bold and a link, with no sequence left.
        "bold and a link",
    ] {
        assert!(has(line), "{line:?} in {lines:#?}");
    }
    #[cfg(unix)]
    assert!(has("echo: off"), "{lines:#?}");
    // Linux ends the command with this program by a signal of its own, and
    // keeps the hangup of its end from a browser in its group; macOS ends
    // it through its controlling terminal.
    #[cfg(target_os = "linux")]
    assert!(has("controlling terminal: no"), "{lines:#?}");
    #[cfg(all(unix, not(target_os = "linux")))]
    assert!(has("controlling terminal: yes"), "{lines:#?}");
    // Windows gives the command the console's standard handles (Wine gives
    // none: there the probe opens the console itself and this fails).
    #[cfg(windows)]
    assert!(has("standard handles: given"), "{lines:#?}");
    assert!(
        lines
            .iter()
            .all(|line| !line.contains(['\u{1b}', '\u{7}', '\r'])),
        "{lines:#?}"
    );
}

#[test]
fn a_command_with_no_terminal_has_none_and_its_lines_are_plain_too() {
    let (ended, lines) = run(&["dev", "terminal"], Duration::from_secs(30), false);
    assert_eq!(ended, Limited::Ended(true), "{lines:#?}");
    for line in [
        "input: not a terminal",
        "output: not a terminal",
        "bold and a link",
    ] {
        assert!(
            lines.iter().any(|seen| seen == line),
            "{line:?} in {lines:#?}"
        );
    }
}

#[test]
fn the_time_limit_ends_a_command_in_the_pseudo_terminal() {
    let started = Instant::now();
    let (ended, lines) = run(&["dev", "terminal", "--wait"], Duration::from_secs(3), true);
    assert_eq!(ended, Limited::TimedOut, "{lines:#?}");
    assert!(started.elapsed() < Duration::from_secs(20));
    assert!(lines.iter().any(|line| line == "waiting"), "{lines:#?}");
    let pid: u32 = lines
        .iter()
        .find_map(|line| line.strip_prefix("pid: "))
        .and_then(|pid| pid.parse().ok())
        .expect("its process id");
    let gone = Instant::now();
    while runs(pid) {
        assert!(
            gone.elapsed() < Duration::from_secs(10),
            "the command outlived its time"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
}

/// The cancel of a run (the tray icon ends the program) ends a sign-in that
/// runs in a pseudo-terminal, on every system: Windows by the job object,
/// Linux by the signal of a parent that ends, macOS by the hangup of the
/// terminal. The real program runs `archestra connect claude-code
/// --sign-in` for a setup whose sign-in is the probe, which waits.
#[test]
fn the_end_of_the_program_ends_a_sign_in_in_the_pseudo_terminal() {
    use std::io::{BufRead, BufReader};
    use std::process::{Command, Stdio};

    use archestra_desktop::connect::receipt;
    use serde_json::{Value, json};

    let folder = tempfile::tempdir().expect("a folder");
    let home = folder.path().join("home");
    // The setup of Claude Code as a connect leaves it, with the probe as its
    // sign-in and no check (the probe says nothing of a sign-in).
    let mut setup: Value = serde_json::from_str(include_str!(
        "../fixtures/receipts/claude-code-with-status.json"
    ))
    .expect("the receipt fixture");
    let under = |name: &str| home.join(name).to_string_lossy().into_owned();
    setup["paths"] = json!({
        "archestraDir": under(".archestra"),
        "claudeConfigDir": under(".claude"),
        "claudeConfigHome": home.to_string_lossy(),
        "home": home.to_string_lossy(),
    });
    setup["signIn"] = json!({
        "state": "needed",
        "argv": ["archestra", "dev", "terminal", "--wait"],
        "howTo": "Run the probe.",
        "terminal": true,
    });
    let path = receipt::receipt_path(&home, "claude-code");
    std::fs::create_dir_all(path.parent().expect("its folder")).expect("the folder");
    std::fs::write(&path, setup.to_string()).expect("the receipt");

    let mut command = Command::new(probe());
    command
        .args(["connect", "claude-code", "--sign-in", "--yes", "--events"])
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());
    #[cfg(unix)]
    command
        .env_clear()
        .env("ARCHESTRA_CLI_CREDENTIAL_STORE", "file")
        .env("HOME", &home);
    #[cfg(windows)]
    command.env("USERPROFILE", &home).env("HOME", &home);
    let mut program = command
        .env("PATH", probe().parent().expect("its folder"))
        .spawn()
        .expect("the program runs");

    let stdout = program.stdout.take().expect("stdout");
    let (sender, events) = std::sync::mpsc::channel();
    std::thread::spawn(move || {
        for line in BufReader::new(stdout).lines().map_while(Result::ok) {
            let _ = sender.send(line);
        }
    });
    let mut seen = Vec::new();
    let pid = loop {
        let Ok(line) = events.recv_timeout(Duration::from_secs(30)) else {
            let _ = program.kill();
            panic!("no process id of the probe: {seen:#?}");
        };
        let event: Value = serde_json::from_str(&line).expect("JSON");
        let pid = event["text"]
            .as_str()
            .filter(|_| event["level"] == "output")
            .and_then(|text| text.strip_prefix("pid: "))
            .and_then(|pid| pid.parse::<u32>().ok());
        seen.push(event);
        if let Some(pid) = pid {
            break pid;
        }
    };
    assert!(
        seen.iter()
            .any(|event| event["event"] == "signIn" && event["state"] == "waiting"),
        "{seen:#?}"
    );
    assert!(runs(pid), "{seen:#?}");

    program.kill().expect("the cancel");
    program.wait().expect("the end");
    let ended = Instant::now();
    while runs(pid) {
        assert!(
            ended.elapsed() < Duration::from_secs(10),
            "the sign-in outlived the run"
        );
        std::thread::sleep(Duration::from_millis(50));
    }
    // The end of the sign-in was never kept: it is still needed.
    let kept = receipt::load(&home, "claude-code")
        .expect("the receipt")
        .expect("a receipt");
    assert_eq!(
        kept.sign_in.map(|sign_in| sign_in.state).as_deref(),
        Some("needed")
    );
}

#[cfg(unix)]
fn runs(pid: u32) -> bool {
    let id = rustix::process::Pid::from_raw(pid as i32).expect("a process id");
    if rustix::process::test_kill_process(id).is_err() {
        return false;
    }
    // Ended, and not yet waited for by its parent.
    #[cfg(target_os = "linux")]
    if std::fs::read_to_string(format!("/proc/{pid}/stat")).is_ok_and(|stat| stat.contains(") Z "))
    {
        return false;
    }
    true
}

#[cfg(windows)]
fn runs(pid: u32) -> bool {
    use windows_sys::Win32::Foundation::{CloseHandle, WAIT_TIMEOUT};
    use windows_sys::Win32::System::Threading::{
        OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject,
    };

    // SAFETY: a process handle for waiting only, closed below.
    unsafe {
        let process = OpenProcess(PROCESS_SYNCHRONIZE, 0, pid);
        if process.is_null() {
            return false;
        }
        let running = WaitForSingleObject(process, 0) == WAIT_TIMEOUT;
        CloseHandle(process);
        running
    }
}
