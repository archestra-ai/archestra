//! Running the app's own command (or `git`): found on `PATH` (with
//! `PATHEXT` on Windows), started with no shell, and never while a lock is
//! held. Its output is shown with each secret replaced.
//!
//! [`CommandRunner`] is the seam: [`SystemRunner`] starts real programs, a
//! unit test gives a stand-in.

use std::ffi::OsString;
use std::io;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use super::cancel::CancelRequest;

/// What replaces a secret in printed text.
pub const REDACTED: &str = "***";

/// The environment a command starts with: the variables of this process,
/// with these set or removed.
#[derive(Debug, Clone, Default, PartialEq, Eq)]
pub struct CommandEnv {
    /// `PATH`, to find the program and for the program itself.
    pub path: Option<OsString>,
    /// `PATHEXT` (Windows).
    pub pathext: Option<OsString>,
    pub set: Vec<(String, OsString)>,
    pub remove: Vec<String>,
}

/// How a command ended, and what it printed (stdout, then stderr).
#[derive(Debug, Clone, PartialEq, Eq)]
pub struct CommandOutput {
    pub success: bool,
    pub code: Option<i32>,
    pub output: String,
}

pub trait CommandRunner: Send + Sync {
    /// The program file of `name`, when it is on `PATH`.
    fn find(&self, name: &str, env: &CommandEnv) -> Option<PathBuf>;
    /// Runs `program` with `args` and waits for it.
    fn run(&self, program: &Path, args: &[String], env: &CommandEnv) -> io::Result<CommandOutput>;
    /// [`Self::run`], ended after `limit`: an error then. For a command that
    /// the run does without when it does not answer. The answer may have no
    /// exit code.
    fn run_within(
        &self,
        program: &Path,
        args: &[String],
        env: &CommandEnv,
        limit: std::time::Duration,
    ) -> io::Result<CommandOutput> {
        let _ = limit;
        self.run(program, args, env)
    }
}

/// Starts real programs.
pub struct SystemRunner;

impl CommandRunner for SystemRunner {
    fn find(&self, name: &str, env: &CommandEnv) -> Option<PathBuf> {
        find_program(name, env)
    }

    fn run(&self, program: &Path, args: &[String], env: &CommandEnv) -> io::Result<CommandOutput> {
        let mut command = Command::new(program);
        command
            .args(args)
            .stdin(Stdio::null())
            .stdout(Stdio::piped())
            .stderr(Stdio::piped());
        if let Some(path) = &env.path {
            command.env("PATH", path);
        }
        for name in &env.remove {
            command.env_remove(name);
        }
        for (name, value) in &env.set {
            command.env(name, value);
        }
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            // No console window of its own.
            command.creation_flags(windows_sys::Win32::System::Threading::CREATE_NO_WINDOW);
        }
        let output = command.output()?;
        let mut text = String::from_utf8_lossy(&output.stdout).into_owned();
        text.push_str(&String::from_utf8_lossy(&output.stderr));
        Ok(CommandOutput {
            success: output.status.success(),
            code: output.status.code(),
            output: text,
        })
    }

    fn run_within(
        &self,
        program: &Path,
        args: &[String],
        env: &CommandEnv,
        limit: std::time::Duration,
    ) -> io::Result<CommandOutput> {
        let mut output = String::new();
        let ended = run_limited(program, args, env, limit, false, &mut |line| {
            output.push_str(line);
            output.push('\n');
        })?;
        match ended {
            Limited::Ended(success) => Ok(CommandOutput {
                success,
                code: None,
                output,
            }),
            Limited::TimedOut | Limited::Cancelled => Err(io::ErrorKind::TimedOut.into()),
        }
    }
}

/// How a command with a time limit ended.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Limited {
    /// It ended by itself. `true`: with success.
    Ended(bool),
    /// The time ran out, and it was ended.
    TimedOut,
    /// The run was asked to cancel, and it was ended.
    Cancelled,
}

/// How often a command that can be cancelled is looked at for the request.
const CANCEL_TICK: std::time::Duration = std::time::Duration::from_millis(200);

/// Runs `program` with no window, ended after `limit` and when this
/// process ends (the cancel of a run): on Windows by a job object, on Linux
/// by the signal of a parent that ends.
///
/// - With no `terminal`: stdin is empty, and stdout and stderr are pipes.
///   macOS has no parent signal: there the time limit ends it.
/// - With `terminal`: in a pseudo-terminal that no person sees
///   ([`super::pty`]), for a command that runs only in a terminal. On
///   macOS the end of this process hangs the terminal up, and that ends it.
///
/// Each line it prints goes to `line` as it comes, as plain text: no
/// terminal control sequences.
pub fn run_limited(
    program: &Path,
    args: &[String],
    env: &CommandEnv,
    limit: std::time::Duration,
    terminal: bool,
    line: &mut dyn FnMut(&str),
) -> io::Result<Limited> {
    run_cancellable(
        program,
        args,
        env,
        limit,
        terminal,
        &CancelRequest::default(),
        line,
    )
}

/// [`run_limited`], ended too when the run is asked to cancel.
pub fn run_cancellable(
    program: &Path,
    args: &[String],
    env: &CommandEnv,
    limit: std::time::Duration,
    terminal: bool,
    cancel: &CancelRequest,
    line: &mut dyn FnMut(&str),
) -> io::Result<Limited> {
    if terminal {
        return super::pty::run(program, args, env, limit, cancel, line);
    }
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    runtime.block_on(limited(program, args, env, limit, cancel, line))
}

async fn limited(
    program: &Path,
    args: &[String],
    env: &CommandEnv,
    limit: std::time::Duration,
    cancel: &CancelRequest,
    line: &mut dyn FnMut(&str),
) -> io::Result<Limited> {
    use tokio::io::{AsyncRead, AsyncReadExt};

    let mut command = tokio::process::Command::new(program);
    command
        .args(args)
        .stdin(Stdio::null())
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .kill_on_drop(true);
    if let Some(path) = &env.path {
        command.env("PATH", path);
    }
    for name in &env.remove {
        command.env_remove(name);
    }
    for (name, value) in &env.set {
        command.env(name, value);
    }
    // No console window of its own (Windows).
    crate::bridge::process_tree::configure(&mut command);
    #[cfg(target_os = "linux")]
    // SAFETY: the closure runs in the child between fork and exec, and only
    // makes one system call.
    unsafe {
        command.pre_exec(|| {
            rustix::process::set_parent_process_death_signal(Some(rustix::process::Signal::TERM))
                .map_err(io::Error::from)
        });
    }
    let mut child = command.spawn()?;
    // Windows: its processes end with the job, also when this one is ended.
    let _tree = crate::bridge::process_tree::attach(&child);

    let (sender, mut lines) = tokio::sync::mpsc::unbounded_channel::<String>();
    fn read(
        stream: Option<impl AsyncRead + Unpin + Send + 'static>,
        sender: &tokio::sync::mpsc::UnboundedSender<String>,
    ) {
        let Some(stream) = stream else {
            return;
        };
        let sender = sender.clone();
        tokio::spawn(async move {
            let mut stream = stream;
            let mut cutter = super::plain_lines::LineCutter::new();
            let mut buffer = [0u8; 4096];
            while let Ok(count) = stream.read(&mut buffer).await
                && count > 0
            {
                for text in cutter.feed(&buffer[..count]) {
                    let _ = sender.send(text);
                }
            }
            if let Some(text) = cutter.finish() {
                let _ = sender.send(text);
            }
        });
    }
    read(child.stdout.take(), &sender);
    read(child.stderr.take(), &sender);
    drop(sender);

    let deadline = tokio::time::sleep(limit);
    tokio::pin!(deadline);
    let mut tick = tokio::time::interval(CANCEL_TICK);
    let ended = loop {
        tokio::select! {
            Some(text) = lines.recv() => line(&text),
            status = child.wait() => break Limited::Ended(status?.success()),
            () = &mut deadline => {
                let _ = child.kill().await;
                break Limited::TimedOut;
            }
            _ = tick.tick() => {
                if cancel.is_requested() {
                    let _ = child.kill().await;
                    break Limited::Cancelled;
                }
            }
        }
    };
    // The last lines, unless a process it started keeps its output open.
    let rest = tokio::time::timeout(std::time::Duration::from_secs(2), async {
        while let Some(text) = lines.recv().await {
            line(&text);
        }
    });
    let _ = rest.await;
    Ok(ended)
}

/// Looks for a program on the `PATH` of `env`. A name with a folder in it
/// is not looked up. On Windows a name with no extension is tried with each
/// extension of `PATHEXT`.
pub fn find_program(name: &str, env: &CommandEnv) -> Option<PathBuf> {
    let path = env.path.clone().unwrap_or_default();
    #[cfg(windows)]
    {
        let extensions = env
            .pathext
            .as_ref()
            .and_then(|value| value.to_str().map(str::to_owned))
            .unwrap_or_else(|| crate::bridge::command_line::DEFAULT_PATHEXT.to_owned());
        crate::bridge::command_line::find_on_path(name, &path, &extensions, Path::is_file)
    }
    #[cfg(unix)]
    {
        use std::os::unix::fs::PermissionsExt;
        if name.is_empty() || name.contains('/') {
            return None;
        }
        std::env::split_paths(&path)
            .filter(|folder| !folder.as_os_str().is_empty())
            .map(|folder| folder.join(name))
            .find(|candidate| {
                std::fs::metadata(candidate)
                    .is_ok_and(|meta| meta.is_file() && meta.permissions().mode() & 0o111 != 0)
            })
    }
}

/// `text` with each secret replaced, and with what has the form of a
/// credential replaced too: the user part of an address
/// (`https://user:password@host`) and the tokens of a skills marketplace
/// (`archestra_skl_...`, `archestra_mkt_...`), wherever they show and in
/// whatever form.
pub fn redact(text: &str, secrets: &[String]) -> String {
    let mut secrets: Vec<&String> = secrets.iter().filter(|secret| !secret.is_empty()).collect();
    // The longest first, so that a secret inside another goes with it.
    secrets.sort_by_key(|secret| std::cmp::Reverse(secret.len()));
    let text = secrets.into_iter().fold(text.to_owned(), |text, secret| {
        text.replace(secret.as_str(), REDACTED)
    });
    without_share_tokens(&without_user_parts(&text))
}

/// The starts of the tokens of a skills marketplace, as Archestra makes
/// them: that of a share link, which is a path segment of the clone
/// address, and the credential of a setup, which is in the user part of its
/// clone address.
const MARKETPLACE_TOKENS: [&str; 2] = ["archestra_skl_", "archestra_mkt_"];

/// `text` with the user part of each address replaced.
fn without_user_parts(text: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find("://") {
        let (head, tail) = rest.split_at(at + 3);
        out.push_str(head);
        let end = tail
            .find(|c: char| c == '/' || c == '@' || c.is_whitespace())
            .unwrap_or(tail.len());
        if end > 0 && tail[end..].starts_with('@') {
            out.push_str(REDACTED);
            rest = &tail[end..];
        } else {
            rest = tail;
        }
    }
    out.push_str(rest);
    out
}

/// `text` with each marketplace token replaced.
fn without_share_tokens(text: &str) -> String {
    MARKETPLACE_TOKENS
        .iter()
        .fold(text.to_owned(), |text, start| without_tokens(&text, start))
}

/// `text` with each token that begins with `start` replaced.
fn without_tokens(text: &str, start: &str) -> String {
    let mut out = String::with_capacity(text.len());
    let mut rest = text;
    while let Some(at) = rest.find(start) {
        out.push_str(&rest[..at]);
        let tail = &rest[at + start.len()..];
        let end = tail
            .find(|c: char| !(c.is_ascii_alphanumeric() || c == '_' || c == '-'))
            .unwrap_or(tail.len());
        out.push_str(if end == 0 { start } else { REDACTED });
        rest = &tail[end..];
    }
    out.push_str(rest);
    out
}

/// Each argument with each secret replaced.
pub fn redact_all(args: &[String], secrets: &[String]) -> Vec<String> {
    args.iter().map(|arg| redact(arg, secrets)).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn secrets_are_replaced_longest_first() {
        let secrets = vec!["abc".to_owned(), "abcdef".to_owned(), String::new()];
        assert_eq!(redact("x abcdef y abc", &secrets), "x *** y ***");
        assert_eq!(redact("nothing", &secrets), "nothing");
    }

    /// A command that hangs is ended at the limit, and its answer is none.
    #[cfg(unix)]
    #[test]
    fn a_command_with_a_limit_gives_its_output_or_an_error() {
        let env = CommandEnv {
            path: std::env::var_os("PATH"),
            pathext: None,
            set: Vec::new(),
            remove: Vec::new(),
        };
        let run = |script: &str, limit: u64| {
            let began = std::time::Instant::now();
            let answer = SystemRunner.run_within(
                Path::new("/bin/sh"),
                &["-c".to_owned(), script.to_owned()],
                &env,
                std::time::Duration::from_millis(limit),
            );
            (answer, began.elapsed())
        };
        let answer = run("echo codex-cli 0.152.0", 10_000).0.expect("an answer");
        assert!(answer.success);
        assert_eq!(answer.output, "codex-cli 0.152.0\n");
        assert!(!run("exit 3", 10_000).0.expect("an answer").success);
        let (answer, took) = run("echo codex-cli 0.152.0; sleep 30", 300);
        assert_eq!(
            answer.expect_err("no answer").kind(),
            io::ErrorKind::TimedOut
        );
        assert!(took < std::time::Duration::from_secs(10), "{took:?}");
    }

    #[test]
    fn a_credential_that_no_plan_named_is_replaced_by_its_form() {
        let token = "archestra_skl_Ab3-x_9";
        for (text, shown) in [
            // The marketplace token alone, in the address with or without
            // `.git`, and in a path of the clone.
            (
                format!("Cloning https://archestra.example/skill-marketplace/{token}/repo"),
                "Cloning https://archestra.example/skill-marketplace/***/repo",
            ),
            (format!("token {token}."), "token ***."),
            // The credential of a setup's marketplace, outside an address.
            (
                "invalid credential archestra_mkt_Ab3-x_9.".to_owned(),
                "invalid credential ***.",
            ),
            (
                "the archestra_mkt_ prefix".to_owned(),
                "the archestra_mkt_ prefix",
            ),
            (
                format!("~/.claude/plugins/marketplaces/{token}-repo"),
                "~/.claude/plugins/marketplaces/***",
            ),
            // The user part of an address.
            (
                "Removed https://user:p%40ss@archestra.example/x.git".to_owned(),
                "Removed https://***@archestra.example/x.git",
            ),
            // Text of that form that holds no credential.
            (
                "https://archestra.example/a@b and me@example.com".to_owned(),
                "https://archestra.example/a@b and me@example.com",
            ),
            (
                "the archestra_skl_ prefix".to_owned(),
                "the archestra_skl_ prefix",
            ),
        ] {
            assert_eq!(redact(&text, &[]), shown);
        }
        // A secret of the plan goes first.
        assert_eq!(
            redact("https://user:pw@host/r", &["pw".to_owned()]),
            "https://***@host/r"
        );
    }

    #[cfg(unix)]
    #[test]
    fn finds_an_executable_file_on_path_only() {
        use std::os::unix::fs::PermissionsExt;

        let dir = tempfile::tempdir().expect("dir");
        let first = dir.path().join("first");
        let second = dir.path().join("second");
        std::fs::create_dir_all(&first).expect("mkdir");
        std::fs::create_dir_all(&second).expect("mkdir");
        std::fs::write(first.join("tool"), "not executable").expect("write");
        std::fs::write(second.join("tool"), "#!/bin/sh\n").expect("write");
        std::fs::set_permissions(second.join("tool"), std::fs::Permissions::from_mode(0o755))
            .expect("chmod");
        let env = CommandEnv {
            path: Some(std::env::join_paths([&first, &second]).expect("join")),
            ..CommandEnv::default()
        };
        assert_eq!(find_program("tool", &env), Some(second.join("tool")));
        assert_eq!(find_program("missing", &env), None);
        assert_eq!(find_program("second/tool", &env), None);
    }

    #[cfg(unix)]
    #[test]
    fn runs_with_no_shell_and_the_given_variables() {
        let runner = SystemRunner;
        let env = CommandEnv {
            path: std::env::var_os("PATH"),
            set: vec![("ARCHESTRA_TEST_VALUE".to_owned(), "a b;c".into())],
            ..CommandEnv::default()
        };
        let printf = runner.find("printf", &env).expect("printf");
        let output = runner
            .run(
                &printf,
                &["%s|".to_owned(), "$ARCHESTRA_TEST_VALUE".to_owned()],
                &env,
            )
            .expect("run");
        assert!(output.success);
        // No shell: the variable is not expanded.
        assert_eq!(output.output, "$ARCHESTRA_TEST_VALUE|");
    }
}
