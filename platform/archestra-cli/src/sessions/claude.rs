//! Claude Code leaves the private sessions out before an upload, with the
//! privacy prompt ([`super::privacy`]). `archestra sessions filter` starts
//! it in the terminal, where the person watches it upload the rest; the
//! periodic upload runs it with no one watching (`claude -p`) every 12
//! hours, when it is on. Both only let it read the transcripts and run
//! `archestra sessions` with no question.

use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, ExitCode, Stdio};
use std::time::{Duration, SystemTime};

use super::privacy::{self, Run};
use super::scan;
use super::skip::SkipList;
use super::store::{FileHash, Periodic, Store};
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

/// What Claude may do with no question: read the transcripts and run
/// `archestra sessions`. A filter also uploads.
fn allowed_tools(program: &str, run: Run) -> String {
    let mut tools = vec![
        "Read(~/.claude/projects/**)".to_owned(),
        format!("Bash({program} sessions list:*)"),
        format!("Bash({program} sessions leave-out:*)"),
    ];
    if run == Run::Filter {
        tools.push(format!("Bash({program} sessions upload:*)"));
    }
    tools.join(",")
}

fn claude(path: Option<&OsString>) -> Result<PathBuf, SessionsError> {
    find_program("claude", &command_env(path)).ok_or_else(|| {
        SessionsError::Claude(
            "Claude Code is not on this computer: `claude` is not on PATH.".to_owned(),
        )
    })
}

/// `archestra sessions filter`: Claude Code in this terminal, with the
/// privacy prompt. It leaves the private sessions out and uploads the rest.
pub(super) fn filter(home: &Path, product: &str) -> Result<ExitCode, SessionsError> {
    let path = user_path();
    let claude = claude(path.as_ref())?;
    let program = program_word(home, path.as_ref());
    let status = Command::new(claude)
        .arg(privacy::prompt(&program, product, Run::Filter))
        .arg("--allowedTools")
        .arg(allowed_tools(&program, Run::Filter))
        .current_dir(home)
        .status()?;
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

/// What a periodic review left.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Reviewed {
    /// The sessions Claude read.
    pub read: usize,
    /// Of those, the ones it left out.
    pub left_out: usize,
    /// The sessions the next upload sends.
    pub ready: usize,
    /// The person uploads them: "Ask before each upload" is on.
    pub ask: bool,
}

/// The periodic review: Claude reads the sessions that changed since it
/// last read them and leaves the private ones out. It uploads nothing.
/// `Ok(None)`: the periodic upload is off.
pub fn review(home: &Path) -> Result<Option<Reviewed>, SessionsError> {
    let context = current_context(home)?;
    let store = Store::of(home, &context);
    let Some(Periodic { ask, .. }) = store.state().periodic else {
        return Ok(None);
    };
    let skip = SkipList::read(home).map_err(SessionsError::SkipList)?;
    let found = scan::scan(home, &store)?;
    let to_read: Vec<(String, Vec<FileHash>)> = found
        .iter()
        .filter(|session| {
            session.entry.needs_review() && !skip.skips(home, upload::subject(session))
        })
        .map(|session| (session.id.clone(), session.entry.scanned.hashes()))
        .collect();
    if !to_read.is_empty() {
        let path = user_path();
        let claude = claude(path.as_ref())?;
        let program = program_word(home, path.as_ref());
        let product = context.app_name.as_deref().unwrap_or("Archestra");
        let log = fs::File::create(store.dir().join("periodic.log"))?;
        let status = Command::new(claude)
            .arg("-p")
            .arg(privacy::prompt(&program, product, Run::Periodic))
            .arg("--allowedTools")
            .arg(allowed_tools(&program, Run::Periodic))
            .current_dir(home)
            .env("PATH", path.unwrap_or_default())
            .stdin(Stdio::null())
            .stdout(log.try_clone()?)
            .stderr(log)
            .status()?;
        if !status.success() {
            return Err(SessionsError::Claude(format!(
                "Claude Code ended with {status}. What it said is in {}.",
                crate::agent_files::tilde(home, &store.dir().join("periodic.log"))
            )));
        }
    }
    let mut left_out = 0;
    for (id, hashes) in &to_read {
        let Some(mut entry) = store.entry(id) else {
            continue;
        };
        if entry.left_out.is_some() {
            left_out += 1;
        } else {
            entry.reviewed = hashes.clone();
            store.save_entry(id, &entry)?;
        }
    }
    let ready = scan::scan(home, &store)?
        .iter()
        .filter(|session| session.entry.waits() && !skip.skips(home, upload::subject(session)))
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
    fn claude_may_read_the_transcripts_and_run_the_sessions_commands_only() {
        assert_eq!(
            allowed_tools("archestra", Run::Periodic),
            "Read(~/.claude/projects/**),Bash(archestra sessions list:*),Bash(archestra sessions leave-out:*)"
        );
        assert!(
            allowed_tools("archestra", Run::Filter).ends_with(",Bash(archestra sessions upload:*)")
        );
    }
}
