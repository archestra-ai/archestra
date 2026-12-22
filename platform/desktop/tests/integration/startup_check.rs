//! The startup check as a person meets it: a shell on a terminal of its own
//! reads the profile that `archestra connect` wrote, and starts `claude`.
//! The shell function asks the real `archestra` program, the program draws
//! its screen on that terminal, and the stand-in for Claude Code logs how
//! it was started.
//!
//! Unix only: the tests drive bash and zsh on a pseudo-terminal. Each test
//! runs with bash, and with zsh where it is installed.

use std::collections::BTreeSet;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use archestra_desktop::connect::command::{CommandEnv, find_program};
use archestra_desktop::connect::{pending, receipt, removal};
use archestra_desktop::startup_check::{descriptor, refresh};
use serde_json::{Value, json};

use crate::connect::{Computer, FIXTURES, Run, app};
use crate::connect_removal::{Connected, connected};
use crate::harness::{NO_BYTECODE, PYTHON};
use crate::mock_deployment::MockDeployment;

/// The program this build made.
const PROGRAM: &str = env!("CARGO_BIN_EXE_archestra");
/// The stand-in ends a session with this status: the shell function must
/// pass it on.
const SESSION_STATUS: i32 = 7;
const INSTRUCTIONS: &str = "Keep answers short.\nAsk before you delete a file.\n";
const ALL_PARTS: [&str; 5] = ["launch", "plugins", "proxy", "skills", "tools"];

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum Shell {
    Bash,
    Zsh,
}

impl Shell {
    fn name(self) -> &'static str {
        match self {
            Self::Bash => "bash",
            Self::Zsh => "zsh",
        }
    }

    /// The shell's program file. None: it is not installed here.
    fn program(self) -> Option<PathBuf> {
        on_path(self.name())
    }

    /// An interactive shell that reads the profile of `home` and nothing of
    /// the computer's own, then runs `line`.
    fn interactive(self, program: &Path, home: &Path, line: &str) -> Vec<String> {
        let program = program.display().to_string();
        match self {
            Self::Bash => vec![
                program,
                "--rcfile".to_owned(),
                home.join(".bashrc").display().to_string(),
                "-i".to_owned(),
                "-c".to_owned(),
                line.to_owned(),
            ],
            // -d: none of the files in /etc.
            Self::Zsh => vec![
                program,
                "-d".to_owned(),
                "-i".to_owned(),
                "-c".to_owned(),
                line.to_owned(),
            ],
        }
    }
}

fn on_path(name: &str) -> Option<PathBuf> {
    find_program(
        name,
        &CommandEnv {
            path: std::env::var_os("PATH"),
            ..CommandEnv::default()
        },
    )
}

/// Runs `scenario` with bash, and with zsh where it is installed.
fn with_each_shell(scenario: impl Fn(Shell, &Path)) {
    let bash = Shell::Bash.program().expect("bash is on PATH");
    scenario(Shell::Bash, &bash);
    match Shell::Zsh.program() {
        Some(zsh) => scenario(Shell::Zsh, &zsh),
        None => eprintln!("zsh is not installed: only bash was tested"),
    }
}

/// Puts the real program where the shell function looks for it. The
/// scratch computer has a placeholder there.
fn install_program(home: &Path) {
    let path = home.join(".archestra/bin/archestra");
    std::fs::remove_file(&path).expect("placeholder");
    std::os::unix::fs::symlink(PROGRAM, &path).expect("program");
}

/// The placeholder again, so that the tree can be compared.
fn remove_program(home: &Path) {
    let path = home.join(".archestra/bin/archestra");
    std::fs::remove_file(&path).expect("program");
    std::fs::write(&path, "program").expect("placeholder");
}

/// What a shell of the scratch computer starts with: nothing of this
/// process but what is named here. `PATH` has the stand-ins only, so the
/// real `claude` cannot run.
fn environment(command: &mut Command, computer: &Computer) {
    command
        .env_clear()
        .env("ARCHESTRA_CLI_CREDENTIAL_STORE", "file")
        .env("HOME", computer.home())
        .env("PATH", computer.home().with_file_name("bin"))
        .env("TERM", "xterm-256color")
        .env("NO_COLOR", "1")
        .env("HISTFILE", "/dev/null")
        .env("CLAUDE_STUB_SESSION_EXIT", SESSION_STATUS.to_string());
}

/// What a terminal showed, and how its shell ended.
struct Terminal {
    status: i64,
    output: String,
    sent: usize,
}

/// Runs `line` in an interactive shell on a terminal of its own. `keys`:
/// `(text, keys)` pairs; the keys are typed when the text shows.
fn on_a_terminal(
    computer: &Computer,
    shell: Shell,
    program: &Path,
    line: &str,
    keys: &[(&str, &str)],
) -> Terminal {
    let steps: Vec<Value> = keys
        .iter()
        .map(|(expect, send)| json!({ "expect": expect, "send": send }))
        .collect();
    let steps_file = computer.home().with_file_name("steps.json");
    std::fs::write(&steps_file, serde_json::to_string(&steps).expect("steps")).expect("steps file");
    let mut command = Command::new(on_path(PYTHON).expect("python is on PATH"));
    command
        .arg(NO_BYTECODE)
        .arg(Path::new(FIXTURES).join("pty_drive.py"))
        .arg("60")
        .arg(&steps_file)
        .args(shell.interactive(program, &computer.home(), line))
        .stdin(Stdio::null())
        .stderr(Stdio::inherit());
    environment(&mut command, computer);
    let output = command.output().expect("the terminal driver runs");
    let result: Value = serde_json::from_slice(&output.stdout).expect("the driver's result");
    let terminal = Terminal {
        status: result["status"].as_i64().expect("status"),
        output: result["output"].as_str().expect("output").to_owned(),
        sent: usize::try_from(result["sent"].as_u64().expect("sent")).expect("sent"),
    };
    assert_eq!(
        result["timedOut"],
        false,
        "{}: the shell did not end:\n{}",
        shell.name(),
        terminal.output
    );
    assert_eq!(
        terminal.sent,
        keys.len(),
        "{}: a text to type at did not show:\n{}",
        shell.name(),
        terminal.output
    );
    terminal
}

/// The calls of the stand-in after the first `skip`.
fn calls_after(computer: &Computer, skip: usize) -> Vec<String> {
    computer.calls()[skip..]
        .iter()
        .map(|call| call.0.clone())
        .collect()
}

/// The parts the receipt holds. Empty: no receipt.
fn parts(home: &Path) -> BTreeSet<String> {
    receipt::load(home, "claude-code")
        .expect("receipt")
        .map(|receipt| {
            removal::connected_parts(&receipt)
                .map(|part| part.name().to_owned())
                .collect()
        })
        .unwrap_or_default()
}

fn names(parts: &[&str]) -> BTreeSet<String> {
    parts.iter().map(|part| (*part).to_owned()).collect()
}

/// The commands that bring the marketplace of the setup up to date.
fn refresh_calls(home: &Path) -> Vec<String> {
    let descriptor = descriptor::load(&home.join(".archestra"), "claude-code").expect("descriptor");
    refresh::commands(&descriptor.refresh.expect("refresh"))
        .iter()
        .map(|command| command.join(" "))
        .collect()
}

fn prompt_file(home: &Path) -> PathBuf {
    descriptor::prompt_path(&home.join(".archestra"), "claude-code")
}

#[test]
fn a_start_runs_the_check_and_passes_the_instructions() {
    with_each_shell(|shell, program| {
        let mock = MockDeployment::start();
        mock.set_instructions(Some(INSTRUCTIONS));
        let Connected { computer, .. } = connected(&mock);
        let home = computer.home();
        install_program(&home);
        let refresh = refresh_calls(&home);
        let connect_calls = computer.calls().len();

        let terminal = on_a_terminal(&computer, shell, program, "claude hello 'two words'", &[]);

        let name = shell.name();
        let shown = &terminal.output;
        assert_eq!(
            terminal.status,
            i64::from(SESSION_STATUS),
            "{name}:\n{shown}"
        );
        for row in [
            "✓ LLM proxy (Anthropic)",
            "✓ MCP gateway (prod_gateway)",
            "✓ Skills + plugins marketplace (acme-skills)",
        ] {
            assert!(shown.contains(row), "{name}: no \"{row}\" in:\n{shown}");
        }
        // The app got the instructions before the user's own arguments, and
        // after it ended its marketplace was brought up to date.
        let prompt = prompt_file(&home);
        assert_eq!(
            std::fs::read_to_string(&prompt).expect("instructions"),
            INSTRUCTIONS
        );
        let mut expected = vec![format!(
            "--append-system-prompt-file {} hello two words",
            prompt.display()
        )];
        expected.extend(refresh);
        assert_eq!(calls_after(&computer, connect_calls), expected, "{name}");
        let stamp = descriptor::refresh_stamp_path(&home.join(".archestra"), "claude-code");
        assert!(stamp.exists(), "{name}: no time of the refresh");

        assert_eq!(
            mock.health_queries(),
            vec!["mcp=prod-gateway&llm=profile-123".to_owned()],
            "{name}"
        );
        assert_eq!(
            mock.instruction_requests(),
            vec!["Bearer cmi1_instructions_token".to_owned()],
            "{name}"
        );
        assert_eq!(parts(&home), names(&ALL_PARTS), "{name}");
        assert!(mock.revokes().is_empty(), "{name}");
    });
}

#[test]
fn a_part_that_is_down_is_disconnected_from_the_screen() {
    with_each_shell(|shell, program| {
        let mock = MockDeployment::start();
        mock.set_instructions(Some(INSTRUCTIONS));
        mock.set_health(r#"{"status":"ok","mcp":"down","llm":"ok"}"#);
        let Connected { computer, .. } = connected(&mock);
        let home = computer.home();
        install_program(&home);
        let refresh = refresh_calls(&home);
        let connect_calls = computer.calls().len();

        let terminal = on_a_terminal(&computer, shell, program, "claude hello", &[("(Y/n)", "y")]);

        let name = shell.name();
        let shown = &terminal.output;
        assert_eq!(
            terminal.status,
            i64::from(SESSION_STATUS),
            "{name}:\n{shown}"
        );
        for text in [
            "✗ Failed to connect to MCP gateway (prod-gateway)",
            "Disconnect MCP gateway (prod-gateway) from Claude now? (Y/n)",
            "✓ Disconnected MCP gateway (prod_gateway)",
        ] {
            assert!(shown.contains(text), "{name}: no \"{text}\" in:\n{shown}");
        }
        // The gateway is out, and its instructions with it; the rest stays
        // connected, and the setup stays valid in Archestra.
        assert_eq!(
            parts(&home),
            names(&["launch", "plugins", "proxy", "skills"]),
            "{name}"
        );
        assert!(!prompt_file(&home).exists(), "{name}");
        let (claude_json, _) = computer.claude_files();
        assert_eq!(
            computer.json(&claude_json)["mcpServers"]["prod_gateway"],
            Value::Null,
            "{name}"
        );
        // The Tools part went: the app was signed out of the MCP gateway
        // first, then the session started.
        let mut expected = vec!["mcp logout prod_gateway".to_owned(), "hello".to_owned()];
        expected.extend(refresh);
        assert_eq!(calls_after(&computer, connect_calls), expected, "{name}");
        assert!(mock.revokes().is_empty(), "{name}");
    });
}

#[test]
fn the_whole_app_is_disconnected_from_the_screen() {
    with_each_shell(|shell, program| {
        let mock = MockDeployment::start();
        mock.set_instructions(Some(INSTRUCTIONS));
        let Connected {
            computer,
            plan,
            before,
        } = connected(&mock);
        let home = computer.home();
        install_program(&home);
        let connect_calls = computer.calls().len();

        let terminal = on_a_terminal(&computer, shell, program, "claude hello", &[("[D]", "d")]);

        let name = shell.name();
        let shown = &terminal.output;
        assert_eq!(
            terminal.status,
            i64::from(SESSION_STATUS),
            "{name}:\n{shown}"
        );
        assert!(
            !shown.contains("Disconnect Claude Code from Archestra?"),
            "{name}:\n{shown}"
        );
        for text in [
            "✓ Claude Code is fully disconnected from Archestra",
            "Disconnected Claude Code from Archestra.",
            "To connect again, use the Connect page in Archestra.",
        ] {
            assert!(shown.contains(text), "{name}: no \"{text}\" in:\n{shown}");
        }
        // The app started all the same, with the user's arguments only.
        assert_eq!(
            computer.calls().last().map(|call| call.0.clone()),
            Some("hello".to_owned()),
            "{name}"
        );
        // The disconnect signed the app out of the MCP gateway first, and
        // had nothing to note of it.
        assert!(
            calls_after(&computer, connect_calls).contains(&"mcp logout prod_gateway".to_owned()),
            "{name}: {:?}",
            computer.calls()
        );
        assert!(
            !shown.contains("may still hold its sign-in"),
            "{name}:\n{shown}"
        );
        assert_eq!(mock.revokes(), vec![plan.revoke_token.clone()], "{name}");
        assert!(pending::load(&home).is_empty(), "{name}");
        remove_program(&home);
        let now = computer.tree();
        assert!(
            now == before,
            "{name}: the disconnect left a change\n{}",
            crate::connect::differences(&before, &now)
        );
    });
}

/// A shell with no terminal: a script, or `claude -p` in a pipe.
fn without_a_terminal(computer: &Computer, line: &str) -> std::process::Output {
    let bash = Shell::Bash.program().expect("bash is on PATH");
    let mut command = Command::new(bash);
    command
        .arg("-c")
        .arg(format!("source \"$HOME/.bashrc\"; {line}"))
        .stdin(Stdio::null());
    environment(&mut command, computer);
    command.output().expect("bash runs")
}

#[test]
fn a_start_with_no_person_at_the_terminal_warns_and_goes_on() {
    let mock = MockDeployment::start();
    mock.set_instructions(Some(INSTRUCTIONS));
    mock.set_health(r#"{"status":"ok","mcp":"down","llm":"ok"}"#);
    let Connected { computer, .. } = connected(&mock);
    let home = computer.home();
    install_program(&home);
    let connect_calls = computer.calls().len();

    let output = without_a_terminal(&computer, "claude -p hello");

    assert_eq!(output.status.code(), Some(SESSION_STATUS));
    assert_eq!(String::from_utf8_lossy(&output.stdout), "");
    let warnings = String::from_utf8_lossy(&output.stderr);
    assert!(
        warnings.contains(
            "archestra: failed to connect to MCP gateway (prod-gateway) — claude is configured to use it and may fail."
        ),
        "{warnings}"
    );
    // Nothing was disconnected, and `-p` starts no refresh.
    assert_eq!(
        calls_after(&computer, connect_calls),
        vec![format!(
            "--append-system-prompt-file {} -p hello",
            prompt_file(&home).display()
        )]
    );
    assert_eq!(parts(&home), names(&ALL_PARTS));
}

#[test]
fn a_program_that_cannot_run_never_stops_the_app() {
    let mock = MockDeployment::start();
    let Connected { computer, .. } = connected(&mock);
    let connect_calls = computer.calls().len();

    // The placeholder is no program: the function starts the app plainly.
    let output = without_a_terminal(&computer, "claude -p hello");

    assert_eq!(output.status.code(), Some(SESSION_STATUS));
    assert_eq!(calls_after(&computer, connect_calls), vec!["-p hello"]);
    assert!(mock.health_queries().is_empty());
}

#[test]
fn the_permission_rules_follow_a_new_tool_prefix() {
    let mock = MockDeployment::start();
    mock.set_health(r#"{"status":"ok","mcpToolPrefix":"acme__"}"#);
    let Connected {
        computer, before, ..
    } = connected(&mock);
    let home = computer.home();
    install_program(&home);
    let (_, settings) = computer.claude_files();
    let rules = |prefix: &str| -> Vec<String> {
        [
            "run_tool",
            "get_remedy_plans",
            "execute_remedy_plan",
            "list_peer_messages",
            "read_peer_message",
            "yell",
            "ask_user",
        ]
        .iter()
        .map(|tool| format!("mcp__prod_gateway__{prefix}{tool}"))
        .collect()
    };
    let allow = |computer: &Computer| -> Vec<String> {
        computer.json(&settings)["permissions"]["allow"]
            .as_array()
            .expect("allow")
            .iter()
            .map(|rule| rule.as_str().expect("rule").to_owned())
            .collect()
    };
    let old = allow(&computer);
    assert!(rules("archestra__").iter().all(|rule| old.contains(rule)));

    let output = without_a_terminal(&computer, "claude -p hello");
    assert_eq!(output.status.code(), Some(SESSION_STATUS));

    // Each rule of the setup has its new name in its place; the user's own
    // rules stay as they were.
    let expected: Vec<String> = old
        .iter()
        .map(|rule| {
            rule.replace(
                "mcp__prod_gateway__archestra__",
                "mcp__prod_gateway__acme__",
            )
        })
        .collect();
    assert_eq!(allow(&computer), expected);
    let descriptor = descriptor::load(&home.join(".archestra"), "claude-code").expect("descriptor");
    assert_eq!(descriptor.tool_prefix.as_deref(), Some("acme__"));

    // The next start has nothing to change.
    let tree = computer.tree();
    let output = without_a_terminal(&computer, "claude -p hello");
    assert_eq!(output.status.code(), Some(SESSION_STATUS));
    assert_eq!(computer.tree(), tree);

    // A disconnect takes out the rules under their new names.
    let run = Run::new(&computer, false);
    removal::disconnect_app(
        &run.engine(),
        app(),
        None,
        removal::RevokeWait::COMMAND,
        &mut || {},
    )
    .unwrap_or_else(|error| panic!("{error}\n{}", run.progress.text()));
    remove_program(&home);
    let now = computer.tree();
    assert!(
        now == before,
        "the disconnect left a change\n{}",
        crate::connect::differences(&before, &now)
    );
    assert!(
        rules("acme__")
            .iter()
            .all(|rule| !allow(&computer).contains(rule))
    );
}

#[test]
fn the_program_answers_for_codex_too() {
    let home = tempfile::tempdir().expect("home");
    let ask = |app: &str| {
        Command::new(PROGRAM)
            .args([
                "startup-check",
                "run",
                app,
                "--shell",
                "sh",
                "--protocol",
                "1",
            ])
            .args(["--", "exec", "hello"])
            .env_clear()
            .env("ARCHESTRA_CLI_CREDENTIAL_STORE", "file")
            .env("HOME", home.path())
            .env("PATH", home.path())
            .env("ARCHESTRA_CODEX_GUARD", "0")
            .stdin(Stdio::null())
            .output()
            .expect("the program runs")
    };
    // Not connected on this computer: Codex starts plainly.
    let codex = ask("codex");
    assert_eq!(codex.status.code(), Some(0));
    assert_eq!(codex.stdout, b"R\0");
    // An app without a check is a usage error: the function starts it
    // plainly on its own.
    let other = ask("gemini");
    assert_eq!(other.status.code(), Some(2));
    assert!(other.stdout.is_empty());
}
