//! Claude Code leaves the private sessions out before an upload, with the
//! privacy prompt ([`super::privacy`]). `archestra sessions filter` starts
//! it in the terminal, where the person watches it upload the rest; the
//! periodic upload runs it with no one watching (`claude -p`) every 12
//! hours, when it is on. Both let it read the transcripts, list the
//! sessions and leave some out with no question; an upload asks first.

use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::time::{Duration, SystemTime};

use super::privacy::{self, Run};
use super::scan;
use super::skip::SkipList;
use super::store::{Periodic, Store};
use super::{SessionsError, current_context, upload};
use crate::bridge::timestamp;
use crate::connect::command::{CommandEnv, find_program};

/// How often the periodic upload runs.
pub const EVERY: Duration = Duration::from_secs(12 * 60 * 60);

/// The command that runs this program, as Claude types it: `archestra`
/// when that is this program on `PATH`, its path otherwise.
fn program_word(home: &Path, path: Option<&OsString>) -> String {
    let installed = crate::layout::program_path(home);
    let program = if installed.is_file() {
        installed
    } else {
        std::env::current_exe().unwrap_or(installed)
    };
    let same = |found: PathBuf| {
        fs::canonicalize(found).ok() == fs::canonicalize(&program).ok() && program.exists()
    };
    if find_program("archestra", &command_env(path)).is_some_and(same) {
        return "archestra".to_owned();
    }
    program.to_string_lossy().into_owned()
}

fn command_env(path: Option<&OsString>) -> CommandEnv {
    CommandEnv {
        path: path.cloned(),
        pathext: std::env::var_os("PATHEXT"),
        set: Vec::new(),
        remove: Vec::new(),
    }
}

/// The `PATH` of the person's shell: the tray icon, which the OS started,
/// has a short one.
fn user_path() -> Option<OsString> {
    crate::user_path::path().or_else(|| std::env::var_os("PATH"))
}

/// What Claude may do with no question: read the transcripts, list the
/// sessions, leave some out and mark the rest checked. An upload always
/// asks the person first.
fn allowed_tools(program: &str) -> String {
    [
        "Read(~/.claude/projects/**)".to_owned(),
        format!("Bash({program} sessions list:*)"),
        format!("Bash({program} sessions leave-out:*)"),
        format!("Bash({program} sessions checked:*)"),
    ]
    .join(",")
}

fn claude(path: Option<&OsString>) -> Result<PathBuf, SessionsError> {
    find_program("claude", &command_env(path)).ok_or_else(|| {
        SessionsError::Claude(
            "Claude Code is not on this computer: `claude` is not on PATH.".to_owned(),
        )
    })
}

/// Claude Code updates the marketplaces of its setup by itself in a session:
/// git keeps the credential of Archestra's marketplace out of the
/// credential helpers of the user ([`crate::connect::git_credentials`]).
fn keep_from_credential_helpers(home: &Path, command: &mut Command) {
    let addresses = crate::connect::receipt::load(home, "claude-code")
        .ok()
        .flatten()
        .map(|receipt| crate::connect::git_credentials::registered_addresses(&receipt.undo))
        .unwrap_or_default();
    crate::connect::git_credentials::keep_from_credential_store(command, &addresses);
}

/// `archestra sessions filter`: Claude Code in this terminal, with the
/// privacy prompt. It leaves the private sessions out and uploads the rest.
pub(super) fn filter(home: &Path) -> Result<ExitCode, SessionsError> {
    let path = user_path();
    let claude = claude(path.as_ref())?;
    let program = program_word(home, path.as_ref());
    let mut command = Command::new(claude);
    command
        .arg(privacy::prompt(&program, Run::Filter, &privacy::list(home)))
        .arg("--allowedTools")
        .arg(allowed_tools(&program))
        .current_dir(home);
    keep_from_credential_helpers(home, &mut command);
    let status = command.status()?;
    Ok(if status.success() {
        ExitCode::SUCCESS
    } else {
        ExitCode::FAILURE
    })
}

/// The periodic upload is on and did not run for 12 hours: `true` keeps
/// `now` as its last run, so that it runs once in 12 hours, even when it
/// fails.
pub fn take_periodic(home: &Path, now: SystemTime) -> bool {
    let Ok(context) = current_context(home) else {
        return false;
    };
    let store = Store::of(home, &context);
    let mut state = store.state();
    let Some(periodic) = state.periodic.as_mut() else {
        return false;
    };
    let due = periodic
        .last_run
        .as_deref()
        .and_then(timestamp::parse)
        .is_none_or(|last| now.duration_since(last).unwrap_or_default() >= EVERY);
    if !due {
        return false;
    }
    periodic.last_run = Some(timestamp::format(now));
    store.save_state(&state).is_ok()
}

/// What a periodic check left.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Reviewed {
    /// The sessions Claude was to read.
    pub read: usize,
    /// Of those, the ones it left out.
    pub left_out: usize,
    /// The checked sessions that wait: "Upload N checked sessions" sends
    /// them.
    pub ready: usize,
    /// The person uploads them: "Ask before each upload" is on.
    pub ask: bool,
}

/// The periodic check: Claude reads the sessions that changed since it
/// last checked them, leaves the private ones out and marks the rest
/// checked (`archestra sessions checked`). It uploads nothing. A session
/// Claude did not mark stays unchecked, so no upload sends it; when Claude
/// ends with any left, the check failed and says so in the menu.
/// `Ok(None)`: the periodic upload is off, or another check runs.
pub fn review(home: &Path) -> Result<Option<Reviewed>, SessionsError> {
    let context = current_context(home)?;
    let store = Store::of(home, &context);
    let Some(Periodic { ask, .. }) = store.state().periodic else {
        return Ok(None);
    };
    let Some(_lock) = store.lock_review()? else {
        return Ok(None);
    };
    let skip = SkipList::read(home).map_err(SessionsError::SkipList)?;
    let found = scan::scan(home, &store)?;
    let to_read: Vec<String> = found
        .iter()
        .filter(|session| {
            session.entry.needs_review() && !skip.skips(home, upload::subject(session))
        })
        .map(|session| session.id.clone())
        .collect();
    let log_path = store.dir().join("periodic.log");
    let mut failure = None;
    if !to_read.is_empty() {
        let path = user_path();
        let claude = claude(path.as_ref())?;
        let program = program_word(home, path.as_ref());
        let log = fs::File::create(&log_path)?;
        let mut command = Command::new(claude);
        command
            .arg("-p")
            .arg(privacy::prompt(
                &program,
                Run::Periodic,
                &privacy::list(home),
            ))
            .arg("--allowedTools")
            .arg(allowed_tools(&program))
            .current_dir(home)
            .env("PATH", path.unwrap_or_default())
            .stdin(Stdio::null())
            .stdout(log.try_clone()?)
            .stderr(log);
        keep_from_credential_helpers(home, &mut command);
        let status = command.status()?;
        if !status.success() {
            failure = Some(format!("Claude Code ended with {status}."));
        }
    }
    let found = scan::scan(home, &store)?;
    let mut left_out = 0;
    let mut unread = 0;
    for id in &to_read {
        match found.iter().find(|session| session.id == *id) {
            Some(session) if session.entry.left_out.is_some() => left_out += 1,
            Some(session) if session.entry.needs_review() => unread += 1,
            _ => {}
        }
    }
    if failure.is_none() && unread > 0 {
        failure = Some(format!(
            "Claude did not check {unread} of {} sessions.",
            to_read.len()
        ));
    }
    let mut state = store.state();
    if let Some(periodic) = state.periodic.as_mut() {
        periodic.failed = failure.clone();
        store.save_state(&state)?;
    }
    if let Some(failure) = failure {
        return Err(SessionsError::Claude(format!(
            "{failure} Nothing was uploaded. What Claude said is in {}.",
            crate::agent_files::tilde(home, &log_path)
        )));
    }
    let ready = found
        .iter()
        .filter(|session| {
            session.entry.waits()
                && !session.entry.needs_review()
                && !skip.skips(home, upload::subject(session))
        })
        .count();
    Ok(Some(Reviewed {
        read: to_read.len(),
        left_out,
        ready,
        ask,
    }))
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn claude_may_read_list_leave_out_and_check_but_never_upload_unasked() {
        assert_eq!(
            allowed_tools("archestra"),
            "Read(~/.claude/projects/**),Bash(archestra sessions list:*),Bash(archestra sessions leave-out:*),Bash(archestra sessions checked:*)"
        );
    }
}
