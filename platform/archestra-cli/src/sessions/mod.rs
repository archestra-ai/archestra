//! `archestra sessions`: the upload of the person's Claude Code sessions to
//! the Archestra of the current context, with the rule files and skills of
//! their folders. An upload sends every session that Archestra does not
//! have as it is here: the new ones, and those that changed since their
//! upload. The skip list ([`skip`]) leaves sessions out by project, folder
//! or session, for this upload and the later ones. A session that the
//! person or Claude left out (`archestra sessions leave-out`) stays out too,
//! even when it changes. `archestra sessions filter` has Claude Code leave
//! the private sessions out with the privacy prompt ([`privacy`]) and
//! upload the rest; the periodic upload does the same every 12 hours, when
//! it is on ([`claude`]). The upload carries the device key of this computer,
//! which the MCP bridge uses too: a computer with none signs in when the
//! upload starts. No app needs to be connected.
//!
//! The tray icon uses the same parts: [`tray_line`] for its menu, a child
//! process with [`UPLOAD_ARGS`] for the upload, [`current_progress`] for how
//! far it is, and [`review`] for the periodic upload.

pub(crate) mod api;
mod claude;
pub(crate) mod device;
pub mod privacy;
mod progress;
mod scan;
pub mod skip;
mod store;
mod upload;

use std::collections::BTreeSet;
use std::io::{self, BufRead, IsTerminal};
use std::path::Path;
use std::process::ExitCode;
use std::time::SystemTime;

use self::progress::{plural, size};
use self::scan::Found;
use self::skip::{Rule, SkipList};
use self::store::{LeftOut, Periodic, Store};
use crate::bridge::timestamp;
use crate::contexts::{self, Context, ContextError};

pub use self::claude::{Reviewed, review, take_periodic};

pub use self::api::ApiError;
pub use self::progress::{Outcome, Progress};
pub use self::store::SessionState;
pub use self::upload::UploadError;

/// The arguments of `archestra` that upload the new sessions at once, for
/// a child process of the tray icon. It writes its progress where
/// [`current_progress`] reads it.
pub const UPLOAD_ARGS: [&str; 3] = ["sessions", "upload", "--now"];

/// [`UPLOAD_ARGS`] for the periodic upload: only the sessions Claude read.
pub const UPLOAD_REVIEWED_ARGS: [&str; 4] = ["sessions", "upload", "--now", "--reviewed"];

#[derive(Debug, Clone, PartialEq, Eq)]
pub enum SessionsCommand {
    /// Count the new sessions, then upload once the person presses Enter.
    /// `now`: upload at once.
    Upload {
        now: bool,
        /// Only the sessions the periodic upload had Claude read.
        reviewed: bool,
    },
    Status,
    /// Every session with its state. `new`: only what the next upload
    /// sends. `unreviewed`: of those, the ones the periodic upload did not
    /// have Claude read as they are.
    List {
        new: bool,
        unreviewed: bool,
    },
    /// Leaves sessions out of every upload, with the reason. `undo`: takes
    /// the mark off.
    LeaveOut {
        ids: Vec<String>,
        why: Option<String>,
        undo: bool,
    },
    /// Marks sessions as checked by Claude as they are now: the periodic
    /// upload sends only those.
    Checked {
        ids: Vec<String>,
    },
    /// Claude Code in this terminal, with the privacy prompt.
    Filter,
    /// Prints the privacy prompt as Claude gets it.
    Prompt,
    /// Turns the upload every 12 hours on or off. `ask`: Claude only leaves
    /// sessions out, and the person uploads the rest.
    Periodic {
        on: bool,
        ask: bool,
    },
}

#[derive(Debug, thiserror::Error)]
pub enum SessionsError {
    #[error("archestra cannot find the home folder.")]
    NoHome,
    #[error(transparent)]
    Context(#[from] ContextError),
    #[error(transparent)]
    Upload(#[from] UploadError),
    #[error("archestra could not read or write its files of the sessions: {0}")]
    Files(#[from] io::Error),
    #[error("{0}")]
    SkipList(String),
    #[error("{0}")]
    Claude(String),
    #[error("{0}")]
    LeaveOut(String),
}

/// The sessions that Archestra does not have as they are here, before the
/// skip list.
#[derive(Debug, Clone, Default)]
pub struct Pending {
    pub sessions: Vec<PendingSession>,
    /// The rule files and skills that go with them, by their paths from
    /// `~`.
    pub setup: Vec<String>,
    /// An upload runs now.
    pub uploading: bool,
}

#[derive(Debug, Clone)]
pub struct PendingSession {
    pub id: String,
    pub project: String,
    /// The folder it ran in.
    pub cwd: String,
    pub size: u64,
    /// The folder of its transcript, from `~`.
    pub transcripts: String,
}

/// What an upload sends with a skip list.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct Count {
    pub to_upload: usize,
    /// The projects of the sessions it sends.
    pub projects: usize,
    pub bytes: u64,
    /// New sessions that the skip list leaves out.
    pub skipped: usize,
}

impl Pending {
    pub fn count(&self, home: &Path, skip: &SkipList) -> Count {
        let mut count = Count::default();
        let mut projects = BTreeSet::new();
        for session in &self.sessions {
            let subject = skip::Subject {
                id: &session.id,
                project: &session.project,
                cwd: &session.cwd,
            };
            if skip.skips(home, subject) {
                count.skipped += 1;
            } else {
                count.to_upload += 1;
                count.bytes += session.size;
                projects.insert(session.project.as_str());
            }
        }
        count.projects = projects.len();
        count
    }
}

/// The line that says what an upload sends, the same in the terminal and
/// in the tray icon.
pub fn count_line(count: &Count, target: &str) -> String {
    let skipped = match count.skipped {
        0 => String::new(),
        n if count.to_upload == 0 => format!(" The skip list leaves out {}.", plural(n, "session")),
        n => format!(" The skip list leaves out {n} more."),
    };
    if count.to_upload == 0 {
        return format!("No new Claude Code sessions to upload to {target}.{skipped}");
    }
    let sessions = match count.to_upload {
        1 => "1 new Claude Code session".to_owned(),
        n => format!("{n} new Claude Code sessions"),
    };
    let from = match count.skipped {
        0 => "all projects".to_owned(),
        _ => plural(count.projects, "project"),
    };
    format!("Upload {sessions} from {from} to {target}.{skipped}")
}

/// Runs a command of `archestra sessions`.
pub fn run(command: &SessionsCommand) -> Result<ExitCode, SessionsError> {
    let home = std::env::home_dir().ok_or(SessionsError::NoHome)?;
    let context = current_context(&home)?;
    let store = Store::of(&home, &context);
    match command {
        SessionsCommand::Upload {
            now: true,
            reviewed,
        } => upload_here(&home, &context, *reviewed),
        SessionsCommand::Upload { now: false, .. } => upload_on_terminal(&home, &context),
        SessionsCommand::Status => {
            for line in status_lines(&home, &context, &store)? {
                println!("{line}");
            }
            Ok(ExitCode::SUCCESS)
        }
        SessionsCommand::List { new, unreviewed } => {
            migrate(&home, &store).map_err(SessionsError::SkipList)?;
            let skip = SkipList::read(&home).map_err(SessionsError::SkipList)?;
            let found = scan::scan(&home, &store)?;
            let mut shown = 0;
            for session in &found {
                let skipped = skip.skips(&home, upload::subject(session));
                if *new {
                    let waits = session.entry.waits() && !skipped;
                    if !waits || (*unreviewed && !session.entry.needs_review()) {
                        continue;
                    }
                    println!("{}", new_line(&home, session));
                } else {
                    println!("{}", list_line(&home, skipped, session));
                }
                shown += 1;
            }
            if shown == 0 {
                println!(
                    "{}",
                    if *new {
                        "Nothing waits for the upload."
                    } else {
                        "This computer has no Claude Code sessions."
                    }
                );
            }
            Ok(ExitCode::SUCCESS)
        }
        SessionsCommand::LeaveOut { ids, why, undo } => {
            leave_out(&home, &store, ids, why.as_deref(), *undo)
        }
        SessionsCommand::Checked { ids } => checked(&home, &store, ids),
        SessionsCommand::Filter => {
            claude::filter(&home, context.app_name.as_deref().unwrap_or("Archestra"))
        }
        SessionsCommand::Prompt => {
            println!(
                "{}",
                privacy::prompt(
                    "archestra",
                    context.app_name.as_deref().unwrap_or("Archestra"),
                    privacy::Run::Filter,
                    &privacy::list(&home),
                )
            );
            println!(
                "\nWhat counts as private comes from {}: change it there.",
                crate::agent_files::tilde(&home, &privacy::file(&home))
            );
            Ok(ExitCode::SUCCESS)
        }
        SessionsCommand::Periodic { on, ask } => {
            println!("{}", set_periodic(&home, *on, *ask)?);
            Ok(ExitCode::SUCCESS)
        }
    }
}

/// Turns the periodic upload of the current context on or off, for
/// `archestra sessions periodic` and the menu of the tray icon. It says
/// what it does now.
pub fn set_periodic(home: &Path, on: bool, ask: bool) -> Result<&'static str, SessionsError> {
    let store = Store::of(home, &current_context(home)?);
    let mut state = store.state();
    state.periodic = on.then(|| Periodic {
        ask,
        last_run: state.periodic.as_ref().and_then(|old| old.last_run.clone()),
        failed: state.periodic.as_ref().and_then(|old| old.failed.clone()),
    });
    store.save_state(&state)?;
    Ok(periodic_line(state.periodic.as_ref()))
}

/// What the periodic upload does, in one line.
fn periodic_line(periodic: Option<&Periodic>) -> &'static str {
    match periodic {
        None => "Periodic upload is off.",
        Some(Periodic { ask: false, .. }) => {
            "Periodic upload is on: every 12 hours Claude leaves the private sessions out and uploads the rest."
        }
        Some(Periodic { ask: true, .. }) => {
            "Periodic upload is on: every 12 hours Claude leaves the private sessions out, and you choose when the rest goes."
        }
    }
}

/// `archestra sessions leave-out`: the mark on each session, with the
/// reason and the time.
fn leave_out(
    home: &Path,
    store: &Store,
    ids: &[String],
    why: Option<&str>,
    undo: bool,
) -> Result<ExitCode, SessionsError> {
    let why = why.map(str::trim).filter(|why| !why.is_empty());
    if !undo && why.is_none() {
        return Err(SessionsError::LeaveOut(
            "Say why: `archestra sessions leave-out <id> --why \"<reason>\"`.".to_owned(),
        ));
    }
    // The sessions found, so that an id from `list` has its entry.
    let found = scan::scan(home, store)?;
    for id in ids {
        let Some(session) = found.iter().find(|session| session.id == *id) else {
            return Err(SessionsError::LeaveOut(format!(
                "No Claude Code session {id} on this computer. `archestra sessions list` shows them."
            )));
        };
        let mut entry = session.entry.clone();
        entry.left_out = match why {
            Some(why) if !undo => Some(LeftOut {
                why: why.to_owned(),
                at: timestamp::format(SystemTime::now()),
            }),
            _ => None,
        };
        store.save_entry(id, &entry)?;
        match &entry.left_out {
            Some(left_out) => println!("Left out {id}: {}", left_out.why),
            None => println!("{id} goes with the next upload again."),
        }
    }
    Ok(ExitCode::SUCCESS)
}

/// `archestra sessions checked`: Claude read each session as it is now and
/// kept it, so the periodic upload may send it.
fn checked(home: &Path, store: &Store, ids: &[String]) -> Result<ExitCode, SessionsError> {
    let found = scan::scan(home, store)?;
    for id in ids {
        let Some(session) = found.iter().find(|session| session.id == *id) else {
            return Err(SessionsError::LeaveOut(format!(
                "No Claude Code session {id} on this computer. `archestra sessions list` shows them."
            )));
        };
        let mut entry = session.entry.clone();
        entry.reviewed = entry.scanned.hashes();
        store.save_entry(id, &entry)?;
        println!("Checked {id}");
    }
    Ok(ExitCode::SUCCESS)
}

/// The sessions in the menu of the tray icon, from what the last
/// [`refresh_waiting`] found. `None`: no context.
#[derive(Debug, Clone, Copy, Default, PartialEq, Eq)]
pub struct TrayLine {
    /// The sessions the next upload sends.
    pub waiting: usize,
    /// No session went yet and the periodic upload is off: the menu asks
    /// for the first upload at its top.
    pub first: bool,
    /// The periodic upload: `Some(ask)` when it is on.
    pub periodic: Option<bool>,
    /// Of the waiting sessions, the ones Claude checked.
    pub checked: usize,
    pub uploaded: usize,
    /// Left out one by one.
    pub left_out: usize,
    /// The last periodic check did not finish.
    pub failed: bool,
}

pub fn tray_line(home: &Path) -> Option<TrayLine> {
    let context = current_context(home).ok()?;
    let state = Store::of(home, &context).state();
    let waiting = state.waiting.unwrap_or_default();
    Some(TrayLine {
        waiting,
        first: waiting > 0 && !state.uploaded_any && state.periodic.is_none(),
        periodic: state.periodic.as_ref().map(|periodic| periodic.ask),
        checked: state.checked,
        uploaded: state.uploaded,
        left_out: state.left_out,
        failed: state
            .periodic
            .as_ref()
            .is_some_and(|periodic| periodic.failed.is_some()),
    })
}

/// The log of the last periodic check: what Claude said.
pub fn periodic_log(home: &Path) -> Option<std::path::PathBuf> {
    let context = current_context(home).ok()?;
    Some(Store::of(home, &context).dir().join("periodic.log"))
}

/// Counts the sessions the next upload sends, for the menu of the tray
/// icon. It reads every new or changed file of the sessions, so the tray
/// icon runs it off its main thread.
pub fn refresh_waiting(home: &Path) -> Result<(), SessionsError> {
    let context = current_context(home)?;
    let store = Store::of(home, &context);
    migrate(home, &store).map_err(SessionsError::SkipList)?;
    let skip = SkipList::read(home).map_err(SessionsError::SkipList)?;
    let found = scan::scan(home, &store)?;
    let waits: Vec<_> = found
        .iter()
        .filter(|session| session.entry.waits() && !skip.skips(home, upload::subject(session)))
        .collect();
    let waiting = waits.len();
    let checked = waits
        .iter()
        .filter(|session| !session.entry.needs_review())
        .count();
    let uploaded = found
        .iter()
        .filter(|session| session.entry.state() == SessionState::Uploaded)
        .count();
    let left_out = found
        .iter()
        .filter(|session| session.entry.left_out.is_some())
        .count();
    let uploaded_any = found
        .iter()
        .any(|session| !session.entry.uploaded.is_empty());
    let mut state = store.state();
    if state.waiting != Some(waiting)
        || state.uploaded_any != uploaded_any
        || (state.checked, state.uploaded, state.left_out) != (checked, uploaded, left_out)
    {
        state.waiting = Some(waiting);
        state.uploaded_any = uploaded_any;
        state.checked = checked;
        state.uploaded = uploaded;
        state.left_out = left_out;
        store.save_state(&state)?;
    }
    Ok(())
}

fn current_context(home: &Path) -> Result<Context, SessionsError> {
    let contexts = contexts::load(home).ready()?;
    Ok(contexts::current_of(&contexts)?.clone())
}

/// The sessions of the current context that an upload would send before
/// the skip list. It reads every new or changed file of the sessions, so it
/// can take a while the first time.
pub fn pending(home: &Path) -> Result<Pending, SessionsError> {
    let context = current_context(home)?;
    let store = Store::of(home, &context);
    migrate(home, &store).map_err(SessionsError::SkipList)?;
    let found = scan::scan(home, &store)?;
    let mut pending = pending_of(home, &store, &found);
    let folders: Vec<(&str, &str)> = pending
        .sessions
        .iter()
        .map(|session| (session.cwd.as_str(), session.project.as_str()))
        .collect();
    pending.setup =
        crate::agent_files::setup::collect(home, &crate::agent_files::claude_dir(home), &folders)
            .into_iter()
            .map(|item| item.path)
            .collect();
    Ok(pending)
}

fn pending_of(home: &Path, store: &Store, found: &[Found]) -> Pending {
    Pending {
        sessions: found
            .iter()
            .filter(|session| session.entry.waits())
            .map(|session| PendingSession {
                id: session.id.clone(),
                project: session.entry.scanned.project.clone(),
                cwd: session.entry.scanned.cwd.clone(),
                size: session.entry.scanned.size(),
                transcripts: session
                    .paths
                    .first()
                    .and_then(|(_, main)| main.parent())
                    .map(|folder| crate::agent_files::tilde(home, folder))
                    .unwrap_or_default(),
            })
            .collect(),
        setup: Vec::new(),
        uploading: progress::read(store).is_some_and(|progress| progress.is_running()),
    }
}

/// The progress of the upload of the current context, if one ran.
pub fn current_progress(home: &Path) -> Option<Progress> {
    progress::of_current(home)
}

/// Once for each context: moves what the reviews of an older program left
/// out to the skip list, so that no upload sends it. The sessions keep
/// their ids; the projects and folders left out become lines too. A review
/// named the sessions with no folder by "": that name becomes no line, and
/// their ids keep them out.
pub(crate) fn migrate(home: &Path, store: &Store) -> Result<(), String> {
    let mut state = store.state();
    if state.skip_list_migrated {
        return Ok(());
    }
    const WHY: &str = "left out in an earlier review";
    let sessions: Vec<String> = store
        .entries()
        .into_iter()
        .filter(|(_, entry)| entry.was_left_out())
        .map(|(id, _)| id)
        .collect();
    let mut lines: Vec<(Rule, &str)> = state
        .excluded_projects
        .iter()
        .map(|name| {
            // The review named a folder that is no repo by its path.
            let rule = if name.starts_with(['~', '/', '\\']) || name.contains(":\\") {
                Rule::Folder(name.clone())
            } else {
                Rule::Project(name.clone())
            };
            (rule, WHY)
        })
        .collect();
    lines.extend(sessions.into_iter().map(|id| (Rule::Session(id), WHY)));
    skip::append(home, &lines)?;
    state.skip_list_migrated = true;
    store
        .save_state(&state)
        .map_err(|error| format!("archestra could not write its files of the sessions: {error}"))
}

fn status_lines(
    home: &Path,
    context: &Context,
    store: &Store,
) -> Result<Vec<String>, SessionsError> {
    migrate(home, store).map_err(SessionsError::SkipList)?;
    let skip = SkipList::read(home).map_err(SessionsError::SkipList)?;
    let found = scan::scan(home, store)?;
    let pending = pending_of(home, store, &found);
    let count = pending.count(home, &skip);
    let uploaded = found.len() - pending.sessions.len();
    let left_out = found
        .iter()
        .filter(|session| session.entry.left_out.is_some())
        .count();
    let mut lines = vec![format!(
        "Sessions of {}: {uploaded} uploaded, {} new or changed, {} left out by the skip list ({}), {left_out} left out one by one.",
        context.name,
        count.to_upload,
        count.skipped,
        skip::SHOWN_PATH
    )];
    lines.push(periodic_line(store.state().periodic.as_ref()).to_owned());
    if let Some(progress) = progress::read(store) {
        lines.push(progress.line());
    }
    let api = api::Api::new(home, context).ok();
    if !api.as_ref().is_some_and(api::Api::is_signed_in) {
        // With `archestra login` the upload signs the computer in with no
        // approval.
        let logged_in = api.as_ref().is_some_and(|api| {
            crate::grant::signed_in(home, &crate::connect::remote::origin_of(api.base_url()))
                .is_some()
        });
        lines.push(if logged_in {
            format!(
                "This computer is not connected to {}. The upload connects it with the credential it has.",
                context.name
            )
        } else {
            format!(
                "This computer is not connected to {}. The upload connects it: you approve it in the browser.",
                context.name
            )
        });
    }
    if count.to_upload > 0 {
        lines.push("Upload them: `archestra sessions upload`.".to_owned());
    }
    Ok(lines)
}

/// A line of `archestra sessions list`: the session, its state, when it
/// last ran, and when it went or why it stays.
fn list_line(home: &Path, skipped: bool, session: &Found) -> String {
    let scanned = &session.entry.scanned;
    let state = match session.entry.state() {
        _ if skipped => "skipped",
        _ if session.entry.left_out.is_some() => "left-out",
        SessionState::New => "new",
        SessionState::Changed => "changed",
        SessionState::Uploaded => "uploaded",
    };
    let activity = scanned
        .ended_at
        .as_deref()
        .or(scanned.started_at.as_deref())
        .map(progress::shown_time)
        .unwrap_or_default();
    let folder = crate::agent_files::tilde(home, Path::new(&scanned.cwd));
    let mut line = format!(
        "{}  {state:<8}  {activity:<16}  {}  {folder}  {}  {}",
        session.id,
        scanned.project,
        size(scanned.size()),
        scanned.title
    );
    if let Some(left_out) = &session.entry.left_out {
        line.push_str(&format!(
            "  (left out {}: {})",
            progress::shown_time(&left_out.at),
            left_out.why
        ));
    } else if let Some(at) = &session.entry.uploaded_at {
        line.push_str(&format!("  (uploaded {})", progress::shown_time(at)));
    }
    line
}

/// A line of `archestra sessions list --new`: what the next upload sends,
/// with the path of its transcript to read.
fn new_line(home: &Path, session: &Found) -> String {
    let scanned = &session.entry.scanned;
    let folder = crate::agent_files::tilde(home, Path::new(&scanned.cwd));
    let transcript = session
        .paths
        .first()
        .map(|(_, path)| path.display().to_string())
        .unwrap_or_default();
    format!(
        "{}  {}  {folder}  {}  {}  {transcript}",
        session.id,
        scanned.project,
        size(scanned.size()),
        scanned.title
    )
}

/// `archestra sessions upload`: how many sessions go, then the upload once
/// the person presses Enter. With no terminal to wait in, it says how to
/// upload later.
fn upload_on_terminal(home: &Path, context: &Context) -> Result<ExitCode, SessionsError> {
    eprintln!("Looking for new Claude Code sessions…");
    let pending = pending(home)?;
    let skip = SkipList::read(home).map_err(SessionsError::SkipList)?;
    // The product name, as the tray icon says it.
    let product = context.app_name.as_deref().unwrap_or("Archestra");
    let count = pending.count(home, &skip);
    println!("{}", count_line(&count, product));
    if count.to_upload == 0 {
        return Ok(ExitCode::SUCCESS);
    }
    println!(
        "To have Claude leave the private sessions out first, run `archestra sessions filter`."
    );
    if !io::stdin().is_terminal() || !io::stdout().is_terminal() {
        println!("Upload them: `archestra sessions upload --now`.");
        return Ok(ExitCode::SUCCESS);
    }
    println!("Press Enter to upload them. Ctrl-C cancels.");
    let mut line = String::new();
    io::stdin().lock().read_line(&mut line)?;
    upload_here(home, context, false)
}

/// An upload in this process, with a line for each session.
fn upload_here(home: &Path, context: &Context, reviewed: bool) -> Result<ExitCode, SessionsError> {
    let runtime = tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()?;
    let mut shown = None;
    let mut on_progress = |progress: &Progress| {
        if progress.finished_at.is_none() && progress.current.is_some() && progress.current != shown
        {
            shown.clone_from(&progress.current);
            eprintln!(
                "Uploading {} of {}: {}",
                progress.sessions_done + progress.sessions_failed + 1,
                progress.sessions_total,
                progress.current.as_deref().unwrap_or_default()
            );
        }
    };
    let progress = runtime.block_on(upload::run(
        home,
        context,
        &upload::RETRY,
        upload::SignIn::Allowed { open_browser: true },
        reviewed,
        &mut on_progress,
    ))?;
    println!("{}", progress.line());
    Ok(match progress.outcome {
        Some(Outcome::Done) => ExitCode::SUCCESS,
        _ => ExitCode::FAILURE,
    })
}

#[cfg(test)]
mod tests;
